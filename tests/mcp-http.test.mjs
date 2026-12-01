/**
 * 卡 `-302` / `-303`（需求 `R194` · FR-117 P1）：HTTP 传输层 + 多终端写入策略的**单测**。
 *
 * 这里**不起网络、不碰 :3080**：直接调 `createMcpHttpHandler` 与 store 的公开方法，
 * 把「认证 / scope / 幂等 / 版本 / 租约」的判据钉在函数层；真进程与并发由验证台补。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, claimLostReason } from "../src/core/store.mjs";
import { issueToken } from "../src/core/tokens.mjs";
import {
  createMcpHttpHandler, parseScopes, requestFingerprint, requiredScopesFor, scopeCovers,
} from "../src/mcp/http-transport.mjs";

const withStore = (label, fn) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), `tb-mcp-http-${label}-`));
  const store = openStore({ dataDir: dir });
  store.createProject({ id: "p1", name: "P1" });
  const cleanup = () => { try { store.close(); } catch { /* ignore */ } rmSync(dir, { recursive: true, force: true }); };
  try {
    const out = fn(store);
    if (out && typeof out.then === "function") return out.finally(cleanup);
    cleanup();
    return out;
  } catch (error) { cleanup(); throw error; }
};

const header = (token) => ({ authorization: `Bearer ${token}` });
const call = (handler, token, name, args, key = null) => handler({
  method: "POST",
  headers: { ...header(token), ...(key ? { "idempotency-key": key } : {}) },
  body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
});

test("scope 覆盖：read:full 覆盖 read:guest；其余精确匹配", () => {
  assert.equal(scopeCovers(["read:guest"], "read:guest"), true);
  assert.equal(scopeCovers(["read:full"], "read:guest"), true);
  assert.equal(scopeCovers(["read:guest"], "read:full"), false);
  assert.equal(scopeCovers(["claim"], "progress"), false);
  assert.equal(requiredScopesFor("card_progress", { status: "in_review" }).includes("review"), true);
  assert.equal(requiredScopesFor("card_progress", { status: "in_progress" }).includes("review"), false);
});

test("入参指纹与键序无关", () => {
  assert.equal(requestFingerprint({ a: 1, b: [2, 3] }), requestFingerprint({ b: [2, 3], a: 1 }));
  assert.notEqual(requestFingerprint({ a: 1 }), requestFingerprint({ a: 2 }));
});

test("parseScopes 对坏数据 fail-closed", () => {
  assert.deepEqual(parseScopes({ scopes: '["claim"]' }), ["claim"]);
  assert.deepEqual(parseScopes({ scopes: "not-json" }), []);
  assert.deepEqual(parseScopes({}), []);
});

test("HTTP 传输：无令牌 401；只读令牌写 403；写缺键 400", async () => {
  await withStore("auth", async (store) => {
    const handler = createMcpHttpHandler({ store });
    const anon = await call(handler, "", "requirement_upsert", { project: "p1", title: "x" }, "k1");
    assert.equal(anon.status, 401);
    assert.equal(anon.payload.error.code, "UNAUTHORIZED");

    const guest = issueToken(store, { label: "访客", role: "guest" }).token;
    const forbidden = await call(handler, guest, "requirement_upsert", { project: "p1", title: "x" }, "k1");
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.payload.error.code, "FORBIDDEN");

    const agent = issueToken(store, { label: "小张", role: "agent", actor: "agent:zhang", scopes: ["progress"] }).token;
    const noKey = await call(handler, agent, "requirement_upsert", { project: "p1", title: "x" }, null);
    assert.equal(noKey.status, 400);
    assert.equal(noKey.payload.error.code, "MISSING_IDEMPOTENCY_KEY");
  });
});

test("HTTP 传输：同键同参重放 ⇒ 回首次结果且只落一行；同键不同参 ⇒ 409", async () => {
  await withStore("idem", async (store) => {
    const handler = createMcpHttpHandler({ store });
    const agent = issueToken(store, { label: "小张", role: "agent", actor: "agent:zhang", scopes: ["progress"] }).token;

    const first = await call(handler, agent, "requirement_upsert", { project: "p1", title: "条目 A" }, "idem-1");
    assert.equal(first.status, 200);
    const countAfterFirst = store.listRequirementItems({ projectId: "p1" }).length;
    assert.equal(countAfterFirst, 1);

    const replay = await call(handler, agent, "requirement_upsert", { project: "p1", title: "条目 A" }, "idem-1");
    assert.equal(replay.status, 200);
    assert.equal(replay.headers?.["idempotency-replay"], "true");
    assert.deepEqual(replay.payload, first.payload, "重放必须原样回首次响应");
    assert.equal(store.listRequirementItems({ projectId: "p1" }).length, countAfterFirst, "同键重放只落一行");

    const reused = await call(handler, agent, "requirement_upsert", { project: "p1", title: "条目 B" }, "idem-1");
    assert.equal(reused.status, 409);
    assert.equal(reused.payload.error.code, "IDEMPOTENCY_KEY_REUSED");
  });
});

test("HTTP 传输：只读令牌的 tools/list 只剩只读五件（双保险的第一半）", async () => {
  await withStore("tools", async (store) => {
    const handler = createMcpHttpHandler({ store });
    const guest = issueToken(store, { label: "访客", role: "guest" }).token;
    const res = await handler({ method: "POST", headers: header(guest), body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    assert.equal(res.status, 200);
    const names = res.payload.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["flow_start", "norm_get", "project_info", "requirement_list", "workbench_audit"]);
  });
});

test("CLAIM_LOST：四值判据（not-held / expired / stolen / 仍持有）", () => {
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const future = new Date(now + 60_000).toISOString();
  const past = new Date(now - 60_000).toISOString();
  assert.equal(claimLostReason({ claimLock: null }, { now }), "not-held");
  assert.equal(claimLostReason({ claimLock: "L1", claimExpires: past }, { lock: "L1", now }), "expired");
  assert.equal(claimLostReason({ claimLock: "L2", claimExpires: future }, { lock: "L1", now }), "stolen");
  assert.equal(claimLostReason({ claimLock: "L1", claimExpires: future }, { lock: "L1", now }), null);
});

test("teamSetTaskStatus：版本不符 ⇒ 409 VERSION_CONFLICT（带当前版本）；锁不符 ⇒ CLAIM_LOST", () => {
  withStore("status", (store) => {
    const task = store.createTask({ projectId: "p1", title: "格子" });
    const v = store.getTaskById(task.id).version;
    assert.throws(
      () => store.teamSetTaskStatus(task.identifier, { status: "in_progress", actor: "agent:a", expectedVersion: v + 5 }),
      (error) => error.code === "VERSION_CONFLICT" && error.details.currentVersion === v && error.exitCode === 5,
    );
    assert.throws(
      () => store.teamSetTaskStatus(task.identifier, { status: "in_progress", actor: "agent:a", expectLock: "not-mine" }),
      (error) => error.code === "CLAIM_LOST" && ["not-held", "expired", "stolen"].includes(error.details.reason),
    );
    // 版本正确 ⇒ 正常落地
    const after = store.teamSetTaskStatus(task.identifier, { status: "in_progress", actor: "agent:a", expectedVersion: v });
    assert.equal(after.status, "in_progress");
    assert.equal(after.version, v + 1);
  });
});
