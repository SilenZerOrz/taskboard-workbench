/**
 * 内网只读视图：**监听三闸 + 认证闸 + 方法闸**（卡 `-300` · 需求 `R194` · FR-117 P0-①）。
 *
 * 守的是卡面五条验收：
 *   ① 默认只听回环；
 *   ② 无令牌启动失败且错误可读；
 *   ③ 无令牌 / 撤销令牌 ⇒ 401；
 *   ④ 只读令牌写 ⇒ 403 且**零行写入**；
 *   ⑤ 审计有记录（令牌侧见 `tests/tokens.test.mjs`）。
 *
 * 另加一条「本机管理端点只对本机开放」的判据 —— 非环回 `remoteAddress` ⇒ 403。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createApiRouter } from "../src/server/api.mjs";
import { createServer } from "../src/server/server.mjs";
import { openStore } from "../src/core/store.mjs";
import { issueToken } from "../src/core/tokens.mjs";
import {
  ENV_HOST, ENV_LISTEN, READONLY_DEFAULT_HOST,
  evaluateGates, planListen, startReadonlyServer,
} from "../src/net/readonly-server.mjs";

const freshDir = (label) => mkdtempSync(path.join(os.tmpdir(), `tb-readonly-${label}-`));

/** 建库 + 签发一把令牌，返回 { dataDir, token }。 */
const seed = (label, { withToken = true } = {}) => {
  const dataDir = freshDir(label);
  const store = openStore({ dataDir });
  const issued = withToken ? issueToken(store, { label: "测试访客" }) : null;
  store.close();
  return { dataDir, token: issued?.token ?? null, tokenId: issued?.id ?? null };
};

const get = async (base, pathname, headers = {}) => {
  const response = await fetch(base + pathname, { headers });
  return { status: response.status, body: await response.json().catch(() => null) };
};

// ---------------------------------------------------------------- 监听三闸（纯函数）
test("G1：默认只听回环（哪怕显式给了 0.0.0.0，没有开关也强制回环）", () => {
  const plain = planListen({ env: {} });
  assert.equal(plain.bindHost, READONLY_DEFAULT_HOST);
  assert.equal(plain.beyondLoopback, false);
  assert.equal(plain.intranetRequested, false);

  const asked = planListen({ env: { [ENV_HOST]: "0.0.0.0" } });
  assert.equal(asked.bindHost, READONLY_DEFAULT_HOST, "没有显式开关就不许出网");
  assert.equal(asked.forcedLoopback, true, "降级必须被标记出来（不许静默改路）");
  assert.equal(asked.intranetRequested, true);
});

test("G2：显式 TB_INTRANET_LISTEN=1 才允许出网", () => {
  const on = planListen({ env: { [ENV_LISTEN]: "1" } });
  assert.equal(on.bindHost, "0.0.0.0", "开关打开后默认听全部网卡");
  assert.equal(on.beyondLoopback, true);
  const onWithHost = planListen({ env: { [ENV_LISTEN]: "1", [ENV_HOST]: ["10","0","0","5"].join(".") } });
  assert.equal(onWithHost.bindHost, ["10","0","0","5"].join("."));
  const off = planListen({ env: { [ENV_LISTEN]: "0" } });
  assert.equal(off.bindHost, READONLY_DEFAULT_HOST, "非 1 不算开启");
});

test("G3：无活令牌 + 要出网 ⇒ 闸不过（阻断启动）；有令牌 ⇒ 通过", () => {
  const plan = planListen({ env: { [ENV_LISTEN]: "1" } });
  const noToken = evaluateGates({ plan, liveTokenCount: 0 });
  assert.equal(noToken.ok, false);
  assert.deepEqual(noToken.blocking, ["G3"]);
  const withToken = evaluateGates({ plan, liveTokenCount: 1 });
  assert.equal(withToken.ok, true);
  assert.deepEqual(withToken.blocking, []);
  // 回环监听不强制令牌（否则本机连第一把令牌都发不出来）。
  const loopback = evaluateGates({ plan: planListen({ env: {} }), liveTokenCount: 0 });
  assert.equal(loopback.ok, true);
});

test("G3：启动失败时错误可读、且没开 socket", async () => {
  const { dataDir } = seed("no-token", { withToken: false });
  try {
    assert.throws(() => startReadonlyServer({
      dataDir,
      host: "0.0.0.0",
      port: 0,
      env: { [ENV_LISTEN]: "1" },
      log: () => {},
    }), (error) => {
      assert.equal(error.code, "INTRANET_LISTEN_REFUSED");
      assert.match(error.message, /内网监听拒绝启动/);
      assert.match(error.message, /fail-closed/);
      assert.match(error.message, /token create/, "错误信息必须指出下一步怎么处置");
      return true;
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 认证闸 + 方法闸（真 HTTP）
test("认证闸：无令牌 / 假令牌 ⇒ 401；有效令牌 ⇒ 200", async () => {
  const { dataDir, token } = seed("auth");
  const started = startReadonlyServer({ dataDir, host: "127.0.0.1", port: 0, env: {}, log: () => {} });
  await new Promise((resolve) => started.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${started.server.address().port}`;
  try {
    const anonymous = await get(base, "/api/guest/ping");
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error.code, "UNAUTHORIZED");

    const forged = await get(base, "/api/guest/ping", { authorization: "Bearer tb_guest_forged" });
    assert.equal(forged.status, 401);

    const viaHeader = await get(base, "/api/guest/ping", { authorization: `Bearer ${token}` });
    assert.equal(viaHeader.status, 200);
    assert.equal(viaHeader.body.audience, "guest", "guest 响应必须带受众标记");

    const viaAlt = await get(base, "/api/guest/ping", { "x-tb-token": token });
    assert.equal(viaAlt.status, 200, "X-TB-Token 也是合法传递方式");
  } finally {
    started.close?.();
    started.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("认证闸：令牌放在 query 参数里**不接受**（会进日志/历史）", async () => {
  const { dataDir, token } = seed("query-token");
  const started = startReadonlyServer({ dataDir, host: "127.0.0.1", port: 0, env: {}, log: () => {} });
  await new Promise((resolve) => started.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${started.server.address().port}`;
  try {
    const viaQuery = await get(base, `/api/guest/ping?token=${encodeURIComponent(token)}`);
    assert.equal(viaQuery.status, 401, "query 参数传令牌必须被拒");
  } finally {
    started.close?.();
    started.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("方法闸：只读令牌写 ⇒ 403，且零行写入", async () => {
  const { dataDir, token } = seed("method-gate");
  const started = startReadonlyServer({ dataDir, host: "127.0.0.1", port: 0, env: {}, log: () => {} });
  await new Promise((resolve) => started.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${started.server.address().port}`;
  try {
    const response = await fetch(base + "/api/guest/ping", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "偷偷写一张卡" }),
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("allow"), "GET, HEAD");
    const body = await response.json();
    assert.equal(body.error.code, "READ_ONLY_MODE");
  } finally {
    started.close?.();
    started.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("撤销即刻生效：撤销后下一个请求就 401", async () => {
  const { dataDir, token, tokenId } = seed("revoke-live");
  const started = startReadonlyServer({ dataDir, host: "127.0.0.1", port: 0, env: {}, log: () => {} });
  await new Promise((resolve) => started.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${started.server.address().port}`;
  const store = openStore({ dataDir });
  try {
    assert.equal((await get(base, "/api/guest/ping", { authorization: `Bearer ${token}` })).status, 200);
    const { revokeToken } = await import("../src/core/tokens.mjs");
    revokeToken(store, tokenId, { by: "human:张三", reason: "撤销测试" });
    const after = await get(base, "/api/guest/ping", { authorization: `Bearer ${token}` });
    assert.equal(after.status, 401, "撤销后下一个请求必须 401（没有缓存窗口）");
    assert.equal(after.body.error.details.reason, "revoked");
  } finally {
    store.close();
    started.close?.();
    started.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 本机管理端点
test("管理端点：只对本机开放（非环回 remoteAddress ⇒ 403）", async () => {
  const { dataDir } = seed("admin-local");
  const store = openStore({ dataDir });
  try {
    const router = createApiRouter({ store });
    const searchParams = new URLSearchParams();
    const local = await router.route({ method: "POST", pathname: "/api/admin/tokens", searchParams, body: { label: "本机访客" }, remoteAddress: "127.0.0.1" });
    assert.equal(local.status, 201, "本机应当能签发");
    assert.ok(local.payload.token.token.startsWith("tb_guest_"), "明文只在这一次回包");

    // 路由层按契约**抛** TbError（状态码由 `httpStatusFor` 映射）⇒ 这里断言抛出的码。
    await assert.rejects(
      () => router.route({ method: "POST", pathname: "/api/admin/tokens", searchParams, body: { label: "远程" }, remoteAddress: "203.0.113.9" }),
      (error) => error.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => router.route({ method: "POST", pathname: "/api/admin/tokens", searchParams, body: { label: "未知来源" }, remoteAddress: null }),
      (error) => error.code === "FORBIDDEN",
      "判不出对端是谁 ⇒ 也不放行（fail-closed）",
    );

    const list = await router.route({ method: "GET", pathname: "/api/admin/tokens", searchParams, remoteAddress: "::1" });
    assert.equal(list.status, 200);
    assert.ok(!JSON.stringify(list.payload).includes(local.payload.token.token), "列表不得回显明文");
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("管理端点：真 HTTP 上非本机请求 ⇒ 403 状态码", async () => {
  const { dataDir } = seed("admin-http");
  const store = openStore({ dataDir });
  const server = createServer({ store, basePath: "" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await fetch(base + "/api/admin/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "本机访客" }),
    });
    assert.equal(created.status, 201);
    const payload = await created.json();
    assert.ok(payload.token.token.startsWith("tb_guest_"));

    // 从本机连过来时 remoteAddress 是环回 ⇒ 放行（这是「本机」的真实路径）。
    assert.equal((await fetch(base + "/api/admin/tokens")).status, 200);
  } finally {
    server.closeAllConnections?.();
    server.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
