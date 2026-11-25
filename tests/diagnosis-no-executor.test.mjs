/**
 * 卡 `-308`（需求 `R202`）：**「人工授权开工但从来没有执行者」必须与「派了单、会话掉线」分开**。
 *
 * 真机形状（2026-11-24）：人手点「授权开工」把卡推到 `in_progress`，但没有派单 ——
 *   看护：无会话 ⇒ `session-offline` ⇒ 诊断「疑似停滞：执行会话未在线」（读起来像"会话掉了"）；
 *   回收器：`hasRun=false` ⇒ `no-run` 不回收（"没在跑，但我不动"）。
 * 两边各说一半 ⇒ 人不知道该怎么处置，卡永久停在「进行中」。
 *
 * 本组测试钉三件事：
 *   A 三形态读数互不相同：**从未有过执行者** / **有过尝试但心跳陈旧** / **心跳有效在途**；
 *   B 「从未有过执行者」给出准确原因（`no-executor`，不是 `session-offline`）与 ≥1 条可执行动作；
 *   C 反向对照：把新判据摘掉（等价旧口径）⇒ A 段立刻退化成同一个 `session-offline` ⇒ 判据转红。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { assessTask } from "../src/core/watchdog.mjs";
import { DIAGNOSTIC_RULES } from "../src/core/diagnostics.mjs";

const NOW = Date.parse("2026-11-25T04:00:00.000Z");
const STALL_MS = 10 * 60 * 1000;
const baseTask = {
  id: "t-1", identifier: "demo-1", projectId: "demo", status: "in_progress",
  updatedAt: "2026-11-25T02:00:00.000Z", sessionId: null,
};
const cold = { sessionId: null, exists: true, live: false, running: false };
const staleRun = { attempt: 1, status: "running", startedAt: "2026-11-25T02:00:00.000Z", lastHeartbeatAt: "2026-11-25T02:05:00.000Z", heartbeats: 3 };
const freshRun = { attempt: 1, status: "running", startedAt: "2026-11-25T03:55:00.000Z", lastHeartbeatAt: "2026-11-25T03:59:00.000Z", heartbeats: 9 };

/** 三形态（同一张卡、同一时刻，只改「有没有执行者证据」）。 */
const shapes = () => ({
  never: assessTask({ task: baseTask, comments: [], sessionState: cold, currentRun: null, now: NOW, thresholdMs: STALL_MS }),
  stale: assessTask({ task: baseTask, comments: [], sessionState: cold, currentRun: staleRun, now: NOW, thresholdMs: STALL_MS }),
  live: assessTask({ task: baseTask, comments: [], sessionState: cold, currentRun: freshRun, now: NOW, thresholdMs: STALL_MS }),
});

const evaluateRule = (kind, overrides = {}) => {
  const rule = DIAGNOSTIC_RULES.find((r) => r.kind === kind);
  assert.ok(rule, `找不到诊断规则 ${kind}`);
  const ctx = {
    task: baseTask,
    thresholds: { stallMs: STALL_MS, recurrenceLimit: 3, blockMs: STALL_MS },
    dismissed: new Set(),
    artifacts: { delivered: false },
    claim: { locked: false, expired: false, heartbeatAgeSeconds: null },
    sessionState: cold,
    currentRun: null,
    sessionRef: { sessionId: null, source: null, projectId: "demo" },
    now: NOW,
    watchdog: null,
    inflight: null,
    ...overrides,
  };
  return rule.evaluate(ctx);
};

test("A · 三形态读数互不相同（state / reason 至少各有一项不同）", () => {
  const s = shapes();
  assert.equal(s.live.state, "running", "心跳有效 ⇒ 必须判「在跑」，不能被说成停滞");
  assert.equal(s.never.state, "stalled");
  assert.equal(s.stale.state, "stalled");
  assert.notEqual(s.never.reason, s.stale.reason, "「从未有过执行者」与「有尝试但心跳陈旧」必须不同因");
  assert.equal(s.never.reason, "no-executor");
  assert.equal(s.stale.reason, "session-offline");
});

test("B · 「从未有过执行者」的诊断给出准确原因 + ≥1 条可执行动作", () => {
  const s = shapes();
  const d = evaluateRule("stalled", { watchdog: s.never });
  assert.ok(d, "必须产出诊断（不能静默）");
  assert.ok(!/执行会话未在线/.test(d.detail), "不得再说成「执行会话未在线」");
  assert.match(d.detail, /从来没有执行者/);
  assert.ok(Array.isArray(d.actions) && d.actions.length >= 1);
  assert.ok(d.actions.some((a) => a.path && /\/execution\/retry$/.test(a.path)), "必须给出可执行的重派动作（含真实 path）");
  assert.equal(d.actions.find((a) => a.kind === "primary")?.id, "retry");

  // unclaimed 规则同一张卡：原因也不能是「未被执行者认领」这种含糊话
  const u = evaluateRule("unclaimed", { inflight: { hasRun: false, attempt: null, heartbeatAgeSeconds: null } });
  assert.ok(u);
  assert.match(u.detail, /从未派过单/);
  assert.ok(u.actions.some((a) => a.path && /\/reclaim$/.test(a.path)), "必须给出可执行的回收动作");
});

test("C · 反向对照：摘掉新判据 ⇒ 退化成旧口径（同一因），判据转红", () => {
  // 旧口径：reason 只看 live ⇒ 无会话一律 session-offline
  const legacyReason = (s) => (s.live ? "session-idle" : "session-offline");
  const s = shapes();
  assert.equal(legacyReason(s.never), legacyReason(s.stale), "旧口径下两形态同因 —— 这正是 -308 要修的缺陷");
  assert.notEqual(legacyReason(s.never), s.never.reason, "新口径必须能把这两形态分开（否则等于没修）");
});
