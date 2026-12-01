import assert from "node:assert/strict";
import test from "node:test";

import { evaluateMainSessionHealth, MAIN_HEALTH_ACTIONS } from "../src/core/main-health.mjs";

const evalH = (o) => evaluateMainSessionHealth({ workspacePath: "/repo/work", ...o });

test("unbound：没有主会话指针", () => {
  const r = evalH({ mainSessionId: null });
  assert.equal(r.status, "unbound");
  assert.equal(r.severity, "danger");
  assert.equal(r.runnable, false);
  assert.ok(r.actions.includes(MAIN_HEALTH_ACTIONS.PROMOTE));
  assert.match(r.reasons[0], /no-main-session/);
});

test("missing：宿主明确说不存在（优先级高于工作区不符）", () => {
  const r = evalH({ mainSessionId: "s1", liveness: { exists: false }, origin: { mismatch: true, cwd: "/other" } });
  assert.equal(r.status, "missing");
  assert.equal(r.runnable, false);
  assert.ok(r.actions.includes(MAIN_HEALTH_ACTIONS.PROMOTE));
});

test("foreign-workspace：工作区不符，即使在线也不算健康", () => {
  const r = evalH({ mainSessionId: "s1", liveness: { exists: true, live: true }, origin: { mismatch: true, cwd: "/other" } });
  assert.equal(r.status, "foreign-workspace");
  assert.equal(r.runnable, false);
  assert.match(r.reasons.join(""), /\/other/);
});

test("cold：存在但未装载 —— 必须判 cold，不得判 healthy", () => {
  const r = evalH({ mainSessionId: "s1", liveness: { exists: true, live: false }, origin: { mismatch: false, cwd: "/repo/work" } });
  assert.equal(r.status, "cold");
  assert.equal(r.severity, "warn");
  assert.equal(r.runnable, false);
  assert.deepEqual(r.actions.slice(0, 2), [MAIN_HEALTH_ACTIONS.OPEN, MAIN_HEALTH_ACTIONS.PROMOTE]);
  assert.match(r.reasons.join(""), /session-cold/);
});

test("healthy：在线（空转 / 运行中两档）且可下发", () => {
  const idle = evalH({ mainSessionId: "s1", liveness: { exists: true, live: true, running: false }, origin: { mismatch: false } });
  assert.equal(idle.status, "healthy");
  assert.equal(idle.severity, "ok");
  assert.equal(idle.runnable, true);
  assert.match(idle.reasons[0], /空闲/);
  const busy = evalH({ mainSessionId: "s1", liveness: { exists: true, live: true, running: true } });
  assert.equal(busy.status, "healthy");
  assert.match(busy.reasons[0], /运行中/);
});

test("unknown：判不准不得两边倒（既不健康也不失效）", () => {
  const noReading = evalH({ mainSessionId: "s1", liveness: null });
  assert.equal(noReading.status, "unknown");
  assert.equal(noReading.severity, "warn");
  assert.equal(noReading.readings.exists, null);
  const nullExists = evalH({ mainSessionId: "s1", liveness: { exists: null, live: false } });
  assert.equal(nullExists.status, "unknown");
  assert.equal(nullExists.runnable, false);
});

test("readings 原样透出（面板要给人看读数，不是只看结论）", () => {
  const r = evalH({ mainSessionId: "s1", liveness: { exists: true, live: false, status: "idle", pending: 2 }, origin: { cwd: "/repo/work", mismatch: false } });
  assert.deepEqual(r.readings, {
    sessionId: "s1", exists: true, live: false, running: false, status: "idle", pending: 2,
    cwd: "/repo/work", workspacePath: "/repo/work",
  });
});
