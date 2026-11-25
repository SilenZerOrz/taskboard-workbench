/**
 * 卡 `-306`（需求 `R183`）：主会话下发被 rc.5 preset binding 阻断 + 建会话失败写裸 session 指针。
 *
 * 真机事故（2026-11-24 · dsh 0.2.2-rc.5 · pid 58392）：
 *   1. `sessionController.prompt` 对**冷会话**会先 resume → `agentPresets.bind(ctx)` → `scopeOf(ctx)`；
 *      插件自铸的 ctx 不被接受 ⇒ `Agent preset binding requires a scoped context`。
 *      旧实现把这一条和「宿主没有投递通道」混成同一个 `prompt-unavailable`，人无法据此行动。
 *   2. `sessionController.create` 同样因 preset binding 失败后回落到 `sessions().create()`，
 *      产出裸会话 `session-1`（无 cwd / 不可 resume），却被当成「建成」写成项目主会话指针
 *      ⇒ 看板报「重建成功」，点开却报 `session "session-1" not found`。
 *
 * 本文件守三件事：
 *   A. 投递失败必须**分型**（session-cold / session-not-found / prompt-unavailable）；
 *   B. 建会话必须**验**（不存在 / 工作区不符 ⇒ 回 null，不许冒充成功）；
 *   C. 落指针前 API 侧**最后一道**（`SESSION_CREATE_UNVERIFIED`，指针不动）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { openStore } from "../src/core/store.mjs";
import { createApiRouter } from "../src/server/api.mjs";
import { createHostSessionPort } from "../index.js";
import {
  COLD_SESSION_SIGNATURE,
  classifyDeliveryFailure,
  evaluateSessionCreation,
  isSessionNotFound,
} from "../src/core/session-dispatch.mjs";

const sp = (qs = "") => new URLSearchParams(qs);
const coldError = () => new Error(`resume failed for session "session-x": Error: ${COLD_SESSION_SIGNATURE}`);
const notFoundError = (id = "session-1") => Object.assign(new Error(`session "${id}" not found`), { code: "SESSION_QUERY_SESSION_NOT_FOUND" });

// ---------------------------------------------------------------------------
// A. 投递失败分型（纯函数）
// ---------------------------------------------------------------------------

test("投递分型：冷会话签名 ⇒ session-cold（指引人点侧栏，而不是说「宿主没通道」）", () => {
  const verdict = classifyDeliveryFailure([`Error: ${COLD_SESSION_SIGNATURE}`]);
  assert.equal(verdict.code, "session-cold");
  assert.match(verdict.guidance, /冷会话/);
  assert.match(verdict.guidance, /打开该会话/);
});

test("投递分型：会话不存在 ⇒ session-not-found（指引改绑 / 重建）", () => {
  const verdict = classifyDeliveryFailure([`session "session-1" not found`]);
  assert.equal(verdict.code, "session-not-found");
  assert.match(verdict.guidance, /改绑/);
});

test("投递分型：两种通道都不可用 ⇒ prompt-unavailable（能力缺失，不是卡片问题）", () => {
  const verdict = classifyDeliveryFailure(["prompt-method-unavailable", "send-message-unavailable"]);
  assert.equal(verdict.code, "prompt-unavailable");
  assert.match(verdict.guidance, /宿主能力缺失/);
});

test("投递分型：冷会话优先级高于 not-found（同批尝试里出现冷签名就按冷会话报）", () => {
  const verdict = classifyDeliveryFailure([`session "session-1" not found`, `Error: ${COLD_SESSION_SIGNATURE}`]);
  assert.equal(verdict.code, "session-cold");
});

test("投递分型：workspace not found 不得误判成会话不存在", () => {
  const verdict = classifyDeliveryFailure(['workspace "ws-1" not found']);
  assert.equal(verdict.code, "prompt-unavailable");
  assert.equal(isSessionNotFound(new Error('workspace "ws-1" not found')), false);
});

test("会话不存在判定：两种宿主错误码都认（SESSION_QUERY_SESSION_NOT_FOUND / session/not-found）", () => {
  assert.equal(isSessionNotFound(Object.assign(new Error("x"), { code: "SESSION_QUERY_SESSION_NOT_FOUND" })), true);
  assert.equal(isSessionNotFound(Object.assign(new Error("x"), { code: "session/not-found" })), true);
  assert.equal(isSessionNotFound(new Error(`session "abc" not found`)), true);
  assert.equal(isSessionNotFound(new Error("EACCES")), false);
});

// ---------------------------------------------------------------------------
// B. 建会话校验（纯函数）
// ---------------------------------------------------------------------------

test("建会话校验：宿主没回会话标识 ⇒ no-session-id", () => {
  assert.equal(evaluateSessionCreation({ sessionId: null }).reason, "no-session-id");
});

test("建会话校验：宿主声称建好但本机不存在 ⇒ session-not-exists（裸会话事故）", () => {
  const v = evaluateSessionCreation({ sessionId: "session-1", exists: false });
  assert.equal(v.ok, false);
  assert.equal(v.reason, "session-not-exists");
  assert.match(v.detail, /裸会话/);
});

test("建会话校验：落在别的工作区 ⇒ session-other-workspace", () => {
  const v = evaluateSessionCreation({ sessionId: "s-ok", exists: true, requestedCwd: "/ws/p1", originCwd: "/" });
  assert.equal(v.ok, false);
  assert.equal(v.reason, "session-other-workspace");
});

test("建会话校验：判不准（exists/originCwd 为 null）⇒ 不误拦", () => {
  assert.equal(evaluateSessionCreation({ sessionId: "s-ok", exists: null, requestedCwd: "/ws/p1", originCwd: null }).ok, true);
});

test("建会话校验：真存在且工作区相符 ⇒ 通过", () => {
  assert.equal(evaluateSessionCreation({ sessionId: "s-ok", exists: true, requestedCwd: "/ws/p1", originCwd: "/ws/p1" }).ok, true);
});

test("建会话校验：新建会话拿不回 cwd ⇒ session-workspace-missing（裸会话真机签名）", () => {
  const v = evaluateSessionCreation({ sessionId: "session-1", exists: true, requestedCwd: "/ws/p1", originCwd: null, requireWorkspace: true });
  assert.equal(v.ok, false);
  assert.equal(v.reason, "session-workspace-missing");
  assert.match(v.detail, /header\.cwd/);
});

test("建会话校验：requireWorkspace=false 时 cwd 未知不拦（已存在会话的读路径语义不变）", () => {
  assert.equal(evaluateSessionCreation({ sessionId: "s-ok", exists: true, requestedCwd: "/ws/p1", originCwd: null }).ok, true);
});

test("建会话校验：宿主没有 sessionQuery（exists=null）⇒ 判不准不拦，不把整类宿主打死", () => {
  assert.equal(evaluateSessionCreation({ sessionId: "s-ok", exists: null, requestedCwd: "/ws/p1", originCwd: null, requireWorkspace: true }).ok, true);
});

// ---------------------------------------------------------------------------
// C. createHostSessionPort：投递分型 + 回落裸会话不冒充成功（真机事故复现）
// ---------------------------------------------------------------------------

test("投递：prompt 抛冷会话签名 + 无 sendMessage ⇒ session-cold，且两次尝试都留痕", async () => {
  const port = createHostSessionPort({
    getService: (name) => (name === "sessionController" ? { async prompt() { throw coldError(); } } : undefined),
  });
  const r = await port.sendPrompt("session-70a0bcda", "hello");
  assert.equal(r.sent, false);
  assert.equal(r.reason, "session-cold");
  assert.match(r.guidance, /冷会话/);
  assert.equal(r.attempts.length, 2, "sessionController.prompt 与 sessions.sendMessage 各留一条");
  assert.equal(r.attempts[0].reason.includes(COLD_SESSION_SIGNATURE), true);
  assert.equal(r.attempts[1].reason, "send-message-unavailable");
});

test("投递：prompt 通道不存在但与 sendMessage 可用 ⇒ 照旧成功（不误伤）", async () => {
  const sent = [];
  const port = createHostSessionPort({
    getService: (name) => (name === "sessions"
      ? { async sendMessage(id, text) { sent.push({ id, text }); } }
      : undefined),
  });
  const r = await port.sendPrompt("s-1", "hi");
  assert.equal(r.sent, true);
  assert.equal(r.via, "sessions.sendMessage");
  assert.deepEqual(sent, [{ id: "s-1", text: "hi" }]);
});

test("建会话：create 抛 preset binding + 回落裸 session-1 且本机查不到 ⇒ 回 null（不许冒充成功）", async () => {
  const calls = { rename: 0, prompt: 0 };
  const port = createHostSessionPort({
    getService: (name) => {
      if (name === "sessionController") {
        return {
          async create() { throw new Error(`failed to create session: ${COLD_SESSION_SIGNATURE}`); },
          async rename() { calls.rename += 1; return { title: "x", seq: 1 }; },
          async prompt() { calls.prompt += 1; return {}; },
        };
      }
      if (name === "sessions") {
        return { async create() { return "session-1"; }, async sendMessage() { calls.prompt += 1; } };
      }
      if (name === "sessionQuery") {
        return {
          async observeSession() { throw notFoundError("session-1"); },
          async listSessions() { return []; },
        };
      }
      return undefined;
    },
  });
  const r = await port.createSession({ cwd: "/ws/p1", title: "【项目】P1", role: "main", projectId: "p1" });
  assert.equal(r.sessionId, null, "裸会话绝不能被当成建成返回");
  assert.equal(r.reason, "session-not-exists");
  assert.match(r.detail, /裸会话/);
  assert.equal(calls.rename, 0, "验不过就不该给它改名");
  assert.equal(calls.prompt, 0, "验不过就不该往它投开局/预置");
});

test("建会话：回落会话真存在且工作区相符 ⇒ 照旧成功（新校验收窄不误伤）", async () => {
  const port = createHostSessionPort({
    getService: (name) => {
      if (name === "sessionController") {
        return { async create() { throw new Error(`failed to create session: ${COLD_SESSION_SIGNATURE}`); } };
      }
      if (name === "sessions") return { async create() { return "session-9"; } };
      if (name === "sessionQuery") {
        return {
          async observeSession() { return { header: { id: "session-9", cwd: "/ws/p1" } }; },
          async listSessions() { return [{ header: { id: "session-9", cwd: "/ws/p1" } }]; },
        };
      }
      return undefined;
    },
  });
  const r = await port.createSession({ cwd: "/ws/p1" });
  assert.equal(r.sessionId, "session-9");
  assert.equal(r.presetApplied, false);
});

test("建会话：回落会话存在但 header 没有 cwd ⇒ 回 null（真机 pid 1630 复现：exists=true 但 header.cwd undefined）", async () => {
  const port = createHostSessionPort({
    getService: (name) => {
      if (name === "sessionController") return { async create() { throw new Error("failed to create session: boom"); } };
      if (name === "sessions") return { async create() { return "session-1"; } };
      if (name === "sessionQuery") {
        return {
          // 裸会话：会话**在**，但 header 里没有 cwd（宿主 rename 正是因此报 `session "session-1" not found`）
          async observeSession() { return { header: { id: "session-1" } }; },
          async listSessions() { return [{ header: { id: "session-1" } }]; },
        };
      }
      return undefined;
    },
  });
  const r = await port.createSession({ cwd: "/ws/p1" });
  assert.equal(r.sessionId, null, "exists=true 但 cwd 缺失同样不许冒充成功");
  assert.equal(r.reason, "session-workspace-missing");
});

test("建会话：回落会话落在别的工作区 ⇒ 回 null（session-other-workspace）", async () => {
  const port = createHostSessionPort({
    getService: (name) => {
      if (name === "sessionController") return { async create() { throw new Error("boom"); } };
      if (name === "sessions") return { async create() { return "session-9"; } };
      if (name === "sessionQuery") {
        return {
          async observeSession() { return { header: { id: "session-9", cwd: "/" } }; },
          async listSessions() { return [{ header: { id: "session-9", cwd: "/" } }]; },
        };
      }
      return undefined;
    },
  });
  const r = await port.createSession({ cwd: "/ws/p1" });
  assert.equal(r.sessionId, null);
  assert.equal(r.reason, "session-other-workspace");
});

// ---------------------------------------------------------------------------
// D. API 侧最后一道：落指针前再验（真机事故的直接落点）
// ---------------------------------------------------------------------------

function setup({ main = "session-old", workspacePath = "/ws/p1" } = {}) {
  const store = openStore({ dbPath: ":memory:" });
  store.createProject({ id: "p1", name: "P1", workspacePath });
  if (main) store.bindInitialSession("p1", main);
  return { store };
}

function portStub({ exists = true, createReturns = { sessionId: "session-1" }, originCwd = "/ws/p1" } = {}) {
  const calls = { created: 0, prompted: 0 };
  return {
    calls,
    port: {
      available: true,
      async createSession() { calls.created += 1; return createReturns; },
      async sessionExists(id) { return { sessionId: id, exists, source: "stub" }; },
      async sessionOrigin(id) { return { sessionId: id, cwd: originCwd, source: "stub" }; },
      async sendPrompt() { calls.prompted += 1; return { sent: true }; },
      async renameSession() { return { renamed: true }; },
    },
  };
}

const rebindCreate = (store) =>
  createApiRouter({ store }).route({ method: "POST", pathname: "/api/projects/p1/sessions/rebind", searchParams: sp(), body: { confirm: true } });

test("API 重建主会话：宿主回了 session-1 但本机不存在 ⇒ SESSION_CREATE_UNVERIFIED，指针不动", async () => {
  const { store } = setup();
  const { port, calls } = portStub({ exists: false });
  store.hostSessionPort = port;
  await assert.rejects(
    () => rebindCreate(store),
    (e) => e.code === "SESSION_CREATE_UNVERIFIED" && /未被改写/.test(e.message),
  );
  assert.equal(calls.created, 1, "建会话确实发生过");
  assert.equal(store.getProject("p1").initialSessionId, "session-old", "验不过时绝不许写指针");
  assert.equal(calls.prompted, 0, "验不过就不该投开局提示词");
  store.close();
});

test("API 重建主会话：存活判不准（exists=null）⇒ 不误拦，照旧写指针", async () => {
  const { store } = setup();
  const { port } = portStub({ exists: null });
  store.hostSessionPort = port;
  const r = await rebindCreate(store);
  assert.equal(r.payload.rebound, true);
  assert.equal(store.getProject("p1").initialSessionId, "session-1");
  store.close();
});

test("API 重建主会话：存活且工作区相符 ⇒ 照旧成功（新校验不误伤正常路径）", async () => {
  const { store } = setup();
  const { port } = portStub({ exists: true });
  store.hostSessionPort = port;
  const r = await rebindCreate(store);
  assert.equal(r.payload.rebound, true);
  assert.equal(r.payload.after, "session-1");
  store.close();
});
