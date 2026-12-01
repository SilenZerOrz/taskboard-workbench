#!/usr/bin/env node
/**
 * 隔离验证台 · **主会话健康度 + 升级盖绑接续**（卡 `-311` / 需求 `R203`）。
 *
 * 守的是什么：主会话坏掉时，配置页只能显示一枚「存在 · 未装载」的黄标，
 * 与「下一步点哪里」之间没有连接；而「重建主会话」在 rc.5 下必失败（preset binding），
 * 唯一能走通的接续路径是**把一条已在线的普通会话升级盖绑**。本台守三件事：
 *   ① 健康度六态判定与只读性（端点不写库、不改指针、不建会话）；
 *   ② 升级盖绑的校验与副作用（批准 + 改绑 + 接任说明投递 + 审计）；
 *   ③ 投递失败/未请求时**如实回报**，不冒充成功。
 *
 * 不起浏览器、不碰 `:3080`、不碰真实 `~/.dsh`：临时 dataDir + 随机端口 + 独立进程内 HTTP + 假宿主端口。
 * 退出码：0 = 全 PASS；1 = 有失败。
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { openStore } from "../src/core/store.mjs";
import { createServer } from "../src/server/server.mjs";

const results = [];
const check = (name, ok, detail) => results.push({ name, ok: Boolean(ok), detail });

const tmp = await mkdtemp(path.join(os.tmpdir(), "tb-bench-main-health-"));
const store = openStore({ dbPath: path.join(tmp, "bench.sqlite") });

/** 假宿主端口：只记录、不真投；exists/live/cwd 全由本表决定。 */
const host = {
  sessions: {
    "sess-main": { exists: true, live: false, cwd: "/repo/work" },
    "sess-live": { exists: true, live: true, cwd: "/repo/work" },
    "sess-other": { exists: true, live: true, cwd: "/repo/other" },
  },
  sent: [],
  sessionState(sid) {
    const s = this.sessions[sid];
    return { sessionId: sid, live: Boolean(s?.live), running: false, status: s?.live ? "idle" : null, pending: 0 };
  },
  async sessionExists(sid) {
    const s = this.sessions[sid];
    return { sessionId: sid, exists: s ? true : false, source: "stub" };
  },
  async sessionOrigin(sid) {
    const s = this.sessions[sid];
    return { sessionId: sid, cwd: s?.cwd ?? null, source: "stub" };
  },
  async sendPrompt(sid, text) { this.sent.push({ sid, text }); return { sent: true }; },
};
store.hostSessionPort = host;

const server = createServer({ store, basePath: "" });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };
const post = async (p, payload) => {
  const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  return { status: r.status, body: await r.json() };
};
const errCode = (r) => r?.body?.error?.code ?? null;

try {
  store.createProject({ id: "p-work", name: "work", workspacePath: "/repo/work" });
  const P = "/api/projects/p-work";

  // A · 未绑定
  const a = await get(`${P}/main-session/health`);
  check("A1 无主会话 ⇒ unbound / danger / 不可下发",
    a.status === 200 && a.body.health?.status === "unbound" && a.body.health?.severity === "danger" && a.body.health?.runnable === false,
    `${a.status} status=${a.body.health?.status} severity=${a.body.health?.severity} runnable=${a.body.health?.runnable}`);
  check("A2 unbound 时给出「升/绑」类动作（不能只报错不给出路）",
    (a.body.health?.actions ?? []).includes("promote") && (a.body.health?.actions ?? []).includes("probe-host"),
    JSON.stringify(a.body.health?.actions));

  // B · 已绑定但未装载（真机 2026-11-25 的形态）
  store.bindInitialSession("p-work", "sess-main");
  const auditsBefore = store.listGovernanceAudit().length;
  const b = await get(`${P}/main-session/health`);
  check("B1 exists=true · live=false ⇒ cold（不得判 healthy）",
    b.body.health?.status === "cold" && b.body.health?.runnable === false && b.body.health?.readings?.live === false,
    `status=${b.body.health?.status} live=${b.body.health?.readings?.live}`);
  check("B2 cold 的首个动作是「打开会话」（唯一能把它热起来的人工动作）",
    b.body.health?.actions?.[0] === "open-session",
    JSON.stringify(b.body.health?.actions));
  const auditsAfterRead = store.listGovernanceAudit().length;
  check("B3 健康度端点**只读**：不写审计、不改主会话指针",
    auditsBefore === auditsAfterRead && store.requireProject("p-work").initialSessionId === "sess-main",
    `audits ${auditsBefore}→${auditsAfterRead} pointer=${store.requireProject("p-work").initialSessionId}`);

  // C · 在线
  host.sessions["sess-main"].live = true;
  const c = await get(`${P}/main-session/health`);
  check("C1 live=true ⇒ healthy / ok / 可下发",
    c.body.health?.status === "healthy" && c.body.health?.severity === "ok" && c.body.health?.runnable === true,
    `${c.body.health?.status}/${c.body.health?.severity}/${c.body.health?.runnable}`);

  // D · 升级盖绑（主用例）
  const d = await post(`${P}/sessions/promote`, { confirm: true, sessionId: "sess-live" });
  check("D1 promote 200：before=sess-main → after=sess-live",
    d.status === 200 && d.body.promoted === true && d.body.before === "sess-main" && d.body.after === "sess-live",
    `${d.status} ${d.body.before}→${d.body.after}`);
  check("D2 新主会话被记进 project_sessions（approved）",
    store.listProjectSessions("p-work").some((s) => s.sessionId === "sess-live" && s.status === "approved"),
    JSON.stringify(store.listProjectSessions("p-work")));
  check("D3 接任说明真投给新会话，且写明「前任主会话」",
    d.body.handover?.delivered === true && host.sent.length === 1 && host.sent[0].sid === "sess-live" && host.sent[0].text.includes("前任主会话：sess-main"),
    `delivered=${d.body.handover?.delivered} sent=${host.sent.length} hit=${host.sent[0]?.text?.includes("前任主会话：sess-main")}`);
  check("D4 审计 promote-main-session 记下 before/after 与交接结果",
    (() => {
      const rows = store.listGovernanceAudit({ action: "promote-main-session" });
      if (!rows.length) return false;
      const d0 = JSON.parse(rows[rows.length - 1].detail);
      return rows[rows.length - 1].target === "p-work" && d0.before === "sess-main" && d0.after === "sess-live" && d0.handoverDelivered === true;
    })(),
    JSON.stringify(store.listGovernanceAudit({ action: "promote-main-session" }).slice(-1)));

  // E · 历史（面板要能显示「前任主会话」）
  const e = await get(`${P}/main-session/health`);
  check("E1 health.history 带出本次接任（from/to）",
    (e.body.history ?? []).some((h) => h.from === "sess-main" && h.to === "sess-live"),
    JSON.stringify(e.body.history));
  check("E2 改绑后健康度按新会话重算（healthy）",
    e.body.mainSessionId === "sess-live" && e.body.health?.status === "healthy",
    `${e.body.mainSessionId}/${e.body.health?.status}`);

  // F · 三条校验
  const f1 = await post(`${P}/sessions/promote`, { confirm: true, sessionId: "sess-live" });
  check("F1 与当前主会话相同 ⇒ MAIN_SESSION_UNCHANGED", errCode(f1) === "MAIN_SESSION_UNCHANGED", `${f1.status} ${errCode(f1)}`);
  const f2 = await post(`${P}/sessions/promote`, { confirm: true, sessionId: "sess-ghost" });
  check("F2 会话不存在 ⇒ SESSION_NOT_FOUND", errCode(f2) === "SESSION_NOT_FOUND", `${f2.status} ${errCode(f2)}`);
  const f3 = await post(`${P}/sessions/promote`, { confirm: true, sessionId: "sess-other" });
  check("F3 跨工作区未 force ⇒ SESSION_OTHER_WORKSPACE（不制造第二个错绑）", errCode(f3) === "SESSION_OTHER_WORKSPACE", `${f3.status} ${errCode(f3)}`);
  check("F4 三次被拒都没有改写指针", store.requireProject("p-work").initialSessionId === "sess-live", store.requireProject("p-work").initialSessionId);

  // G · force 才能跨工作区；handover:false 时不投递
  const sentBefore = host.sent.length;
  const g = await post(`${P}/sessions/promote`, { confirm: true, sessionId: "sess-other", force: true, handover: false });
  check("G1 force 显式放行跨工作区，并在审计 reason 标注",
    g.status === 200 && g.body.promoted === true && store.listGovernanceAudit({ action: "promote-main-session" }).slice(-1)[0].reason === "force-other-workspace",
    `${g.status} reason=${store.listGovernanceAudit({ action: "promote-main-session" }).slice(-1)[0]?.reason}`);
  check("G2 handover:false ⇒ 明确回 not-requested 且不投递",
    g.body.handover?.reason === "not-requested" && host.sent.length === sentBefore,
    `reason=${g.body.handover?.reason} sentDelta=${host.sent.length - sentBefore}`);

  // H · 未确认不得改绑
  const h = await post(`${P}/sessions/promote`, { sessionId: "sess-main" });
  check("H1 缺 confirm ⇒ confirm-required（不写库）",
    h.body.promoted === false && h.body.reason === "confirm-required" && store.requireProject("p-work").initialSessionId === "sess-other",
    `${h.status} ${h.body.reason}`);

  // I · 投递失败如实回报（不冒充成功）
  host.sendPrompt = async () => ({ sent: false, reason: "session-cold" });
  const i = await post(`${P}/sessions/promote`, { confirm: true, sessionId: "sess-live" });
  check("I1 投递失败 ⇒ promoted 仍为 true，但 handover.delivered=false + 原因为 session-cold",
    i.body.promoted === true && i.body.handover?.delivered === false && i.body.handover?.reason === "session-cold",
    `promoted=${i.body.promoted} delivered=${i.body.handover?.delivered} reason=${i.body.handover?.reason}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  store.close?.();
  await rm(tmp, { recursive: true, force: true });
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed += 1;
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok ? "" : `  —— ${r.detail ?? ""}`}`);
}
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
