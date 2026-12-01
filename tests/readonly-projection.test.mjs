/**
 * 只读视图的四组路由 + 白名单投影 + 四类脱敏 + 方法闸 + 限流（卡 `-301` · 需求 `R194` · FR-117 P0-②）。
 *
 * 用**临时 dataDir + 临时只读连接 + 真 HTTP**，不起浏览器、不碰 `:3080`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { openStore } from "../src/core/store.mjs";
import { issueToken } from "../src/core/tokens.mjs";
import { createReadonlyHandler } from "../src/net/readonly-server.mjs";

const HOME = "/" + "Users" + "/";

const SENSITIVE_KEYS = ["workspacePath", "initialSessionId", "sessionId", "claimLock", "token_hash", "tokenHash", "dataDir", "dbPath"];

function collectKeys(value, out = new Set()) {
  if (Array.isArray(value)) { for (const item of value) collectKeys(item, out); return out; }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) { out.add(key); collectKeys(item, out); }
  }
  return out;
}

async function withServer(handler, fn) {
  const server = http.createServer((request, response) => {
    handler(request, response).catch((error) => { response.writeHead(500); response.end(String(error?.message ?? error)); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await fn(base); }
  finally { server.closeAllConnections?.(); server.close(); }
}

async function json(base, pathname, { method = "GET", token = null, body = null } = {}) {
  const response = await fetch(base + pathname, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) };
}

const dir = mkdtempSync(path.join(os.tmpdir(), "tb-ro-proj-"));
const store = openStore({ dataDir: dir });
store.createProject({ id: "p1", name: "项目一", workspacePath: `${HOME}jlwl/文档/zyqWiki/机密目录` });
store.createProject({ id: "p2", name: "项目二" });
const requirement = store.createRequirementItem({ projectId: "p1", title: "需求一", description: `见 ${HOME}jlwl/文档/zyqWiki/需求.md`, acceptance: "无" });
const task = store.createTask({
  projectId: "p1", title: "卡一", status: "todo", owner: "codex",
  description: `在 ${HOME}jlwl/文档/zyqWiki 下改`, acceptance: "跑 /tmp/x.mjs",
  unattributedReason: "验证台种子",
});
store.addComment(task.identifier, { body: `评论见 ${HOME}jlwl/私密/a.md` });
store.addTaskEvidence(task.identifier, { verdict: "pass", deviation: `见 ${HOME}jlwl/x.md`, boundary: "ok", artifacts: [`${HOME}jlwl/art.txt`], actor: "codex", taskVersion: task.version });
store.startTaskRun(task.identifier, { sessionId: "session-secret", actor: "codex" });
const token = issueToken(store, { label: "验证台访客", role: "guest" }).token;
const scoped = issueToken(store, { label: "只许 p1", role: "guest", projectScope: "p1" }).token;

const db = new DatabaseSync(path.join(dir, "taskboard.sqlite"), { readOnly: true });
const handler = createReadonlyHandler({ db, now: () => Date.now() });

test.after(() => { try { db.close(); } catch { /* ignore */ } store.close(); rmSync(dir, { recursive: true, force: true }); });

test("A 项目总览：白名单之外一个键都不给", async () => {
  await withServer(handler, async (base) => {
    const r = await json(base, "/api/guest/projects", { token });
    assert.equal(r.status, 200);
    assert.equal(r.body.audience, "guest");
    assert.equal(r.body.projects.length, 2);
    const keys = collectKeys(r.body);
    for (const key of SENSITIVE_KEYS) assert.equal(keys.has(key), false, `不得出现 ${key}`);
    assert.equal(JSON.stringify(r.body).includes(HOME), false);
  });
});

test("B 看板列表 / 详情：无会话标识，正文与产物路径被抹掉", async () => {
  await withServer(handler, async (base) => {
    const list = await json(base, "/api/guest/projects/p1/tasks", { token });
    assert.equal(list.status, 200);
    assert.equal(list.body.tasks.length, 1);
    assert.equal(collectKeys(list.body).has("sessionId"), false);
    assert.equal(JSON.stringify(list.body).includes(HOME), false);

    const detail = await json(base, `/api/guest/tasks/${task.identifier}`, { token });
    assert.equal(detail.status, 200);
    const keys = collectKeys(detail.body);
    for (const key of ["sessionId", "claimLock", "token_hash"]) assert.equal(keys.has(key), false, `不得出现 ${key}`);
    assert.equal(detail.body.comments.length, 1);
    assert.equal(detail.body.comments[0].body.includes(HOME), false);
    assert.equal(detail.body.task.description.includes(HOME), false);
    assert.equal(detail.body.task.acceptance.includes("/tmp/"), false);
    assert.equal(detail.body.executionRecord.run?.status, "running");
    assert.equal(JSON.stringify(detail.body.executionRecord.evidence).includes(HOME), false);
    assert.equal(JSON.stringify(detail.body).includes("session-secret"), false);
  });
});

test("C 需求列表 / 详情：正文路径被抹掉", async () => {
  await withServer(handler, async (base) => {
    const list = await json(base, "/api/guest/projects/p1/requirement-items", { token });
    assert.equal(list.status, 200);
    assert.equal(list.body.requirementItems.length, 1);
    assert.equal(JSON.stringify(list.body).includes(HOME), false);
    const detail = await json(base, `/api/guest/requirements/items/${requirement.identifier}`, { token });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.requirementItem.description.includes(HOME), false);
  });
});

test("D ?audience=guest 兼容入口：与命名空间同一份投影", async () => {
  await withServer(handler, async (base) => {
    const ns = await json(base, "/api/guest/projects", { token });
    const alias = await json(base, "/api/projects?audience=guest", { token });
    assert.equal(alias.status, 200);
    assert.deepEqual(alias.body.projects, ns.body.projects);
    // 不带 audience 的同一路径 ⇒ 只读视图不暴露本机端点
    const bare = await json(base, "/api/projects", { token });
    assert.equal(bare.status, 404);
  });
});

test("E 方法闸：非 GET 全拒（403 READ_ONLY_MODE）", async () => {
  await withServer(handler, async (base) => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await json(base, "/api/guest/projects/p1/tasks", { method, token, body: {} });
      assert.equal(r.status, 403, `${method} 必须 403`);
      assert.equal(r.body.error.code, "READ_ONLY_MODE");
      assert.match(String(r.headers.get("allow") ?? ""), /GET/);
    }
  });
});

test("F 令牌项目绑定：越项目 ⇒ 403", async () => {
  await withServer(handler, async (base) => {
    assert.equal((await json(base, "/api/guest/projects/p1/tasks", { token: scoped })).status, 200);
    const other = await json(base, "/api/guest/projects/p2/tasks", { token: scoped });
    assert.equal(other.status, 403);
    assert.equal(other.body.error.code, "FORBIDDEN");
  });
});

test("G 限流：打满档位 ⇒ 429 + Retry-After（计数只在内存）", async () => {
  const tight = createReadonlyHandler({ db, now: () => Date.now(), tiers: { "R-A": { capacity: 2, refillPerSec: 0 } } });
  await withServer(tight, async (base) => {
    assert.equal((await json(base, "/api/guest/projects", { token })).status, 200);
    assert.equal((await json(base, "/api/guest/projects", { token })).status, 200);
    const third = await json(base, "/api/guest/projects", { token });
    assert.equal(third.status, 429);
    assert.equal(third.body.error.code, "RATE_LIMITED");
    assert.ok(Number(third.headers.get("retry-after")) >= 1);
    assert.equal(third.headers.get("x-ratelimit-remaining"), "0");
  });
});

test("H 静态页面：页面本身不要令牌，且不返回库路径", async () => {
  await withServer(handler, async (base) => {
    const page = await fetch(base + "/");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /内网只读视图/);
    assert.equal(html.includes(HOME), false);
    const apiWithoutToken = await json(base, "/api/guest/projects");
    assert.equal(apiWithoutToken.status, 401);
  });
});
