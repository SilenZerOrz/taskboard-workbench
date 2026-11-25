/**
 * 卡 `-309`（需求 `R201`）：**会话可达性三件**。
 *
 * 真机 2026-11-25（dsh 0.2.2-rc.5 · pid 7512）暴露的是同一条链上的三个谎：
 *   ① 配置页把 `exists=true && live=false` 渲染成绿灯「在线」—— 本项目 6 条绑定会话 live 0/6，
 *      界面 6 个「在线」，人照着点，撞上 `session-cold`；
 *   ② 配置页点「打开会话」回 `sessions.retain: unknown session <id>` —— 该会话宿主磁盘上有（exists:true），
 *      但**浏览器端会话目录**（`manager.resolveTarget`：只认「已实例化 ∪ 当前目录」）里没有 ⇒ 直接报错，
 *      没人想过「先刷目录再试一次」；
 *   ③ 推进页投递失败只丢一个 `session-cold` 码，没有把人捞出来的动作。
 *
 * 这组测试守四件事（源码门，不跑浏览器）：
 *   A 存活徽标：`exists===true` 不得再直接给「在线」；未装载必须是独立一态且有解释；
 *   B 打开会话：命中 unknown session ⇒ `sessions.refresh()` 之后**再试一次**，且失败回 `hint:"sidebar"`；
 *   C 推进页：三个失败码各有指引；`session-cold` 走「打开 → 轮询 live → 才重投」；
 *   D 反向对照：上述扫描器对**合成样本**必须转红 —— 否则「没命中」可能只是正则写错了（恒假扫描器）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");

/**
 * A 段的判据：`exists === true` 直接落到「在线」的写法。
 * 旧源码形态：`const text = lv.exists === true\n ? `在线${...}``（换行 + 缩进都要吃得住）。
 * 新源码形态：`if (lv.exists !== true) return ...` / `if (lv.live) return pill(`在线…`
 */
const UNGUARDED_ONLINE = /exists\s*===\s*true\s*[\r\n]*\s*\?\s*`在线/;

/** 存活徽标必带的独立一态文案（「存在 · 未装载」），缺它说明又退回两态了。 */
const NOT_LOADED_STATE = "存在 · 未装载";

/** 在线态必须由 `live` 把关（不是由 `exists` 把关）。 */
const LIVE_GUARDED_ONLINE = /if\s*\(\s*lv\.live\s*\)\s*return\s*pill\(\s*`在线/;

/**
 * ② 的核心动作：命中 unknown session ⇒ 刷新目录 ⇒ **再调一次** open。
 * 只断言「字符串都在」是不够的 —— 顺序反了就是「先重试再刷新」，等于什么都没修。
 * 所以用位置判据：`sessions.refresh()` 必须**早于**第二次 `hostOpenSession(id)`。
 */
function checkRetryShape(text) {
  const start = text.indexOf("hostOpenSessionWithRetry = async");
  if (start < 0) return { ok: false, why: "缺少 hostOpenSessionWithRetry 实现" };
  const tail = text.slice(start);
  const guard = tail.search(/\/unknown session\/i/);
  const refresh = tail.indexOf("sessions.refresh()");
  const second = tail.indexOf("const second = hostOpenSession(id)");
  const sidebar = tail.indexOf('hint: "sidebar"');
  const noLie = tail.indexOf('return { ok: false, reason: second?.reason ?? reason, hint: "sidebar", refreshed: true }');
  if (guard < 0) return { ok: false, why: "没有按 unknown session 分流（会把「目录不认」和「宿主拒绝」混成一个错）" };
  if (refresh < 0) return { ok: false, why: "没有调用 sessions.refresh() —— 重试只会拿到同一个错" };
  if (second < 0) return { ok: false, why: "刷新之后没有重试一次" };
  if (!(refresh < second)) return { ok: false, why: "顺序反了：必须「先刷新目录」再「重试」" };
  if (sidebar < 0) return { ok: false, why: "失败时没有回 hint:\"sidebar\" 指路" };
  if (noLie < 0) return { ok: false, why: "二次失败没如实回 ok:false（有谎称成功的风险）" };
  return { ok: true };
}

test("A · 配置页：exists=true 不得直接给「在线」，未装载是独立一态", () => {
  const app = read("web/app.js");
  assert.equal(UNGUARDED_ONLINE.test(app), false, "web/app.js 仍有 `exists === true ? `在线`` 的写法 —— 会把冷会话说成在线");
  assert.match(app, LIVE_GUARDED_ONLINE, "「在线」必须由 lv.live 把关");
  assert.ok(app.includes(NOT_LOADED_STATE), `缺少独立一态「${NOT_LOADED_STATE}」`);
  assert.match(app, /pill\(\s*"存在 · 未装载"\s*,\s*"warn"/, "未装载应是 warn 档（不是 ok 绿），否则一眼看过去还是「能用」");
  // 状态语义不能只写在代码里：脚注要能解释「存在 · 未装载」到底是什么意思
  assert.match(app, /存在 · 未装载」= 文件在磁盘上、本实例没装载它/);
});

test("B · 打开会话：命中 unknown session ⇒ 刷目录后再试一次，失败如实指路", () => {
  const client = read("lib/client.js");
  const shape = checkRetryShape(client);
  assert.equal(shape.ok, true, shape.why);
  // 出口必须真的接上看板（否则 lib 里写了也没人调）
  assert.match(client, /openSessionRetry:\s*\(id\)\s*=>/, "lib/client.js 没把 openSessionRetry 注入给面板");
  const app = read("web/app.js");
  assert.match(app, /typeof options\.openSessionRetry === "function"/, "web/app.js 没接 openSessionRetry");
  assert.match(app, /const opener = openHostSessionRetry \?\? openHostSession/, "打开会话应优先走带刷新的出口");
  // 失败文案要给人下一步，而不是只丢一个 error code
  assert.match(app, /hint === "sidebar" \|\| \/unknown session\/i\.test/, "失败文案没区分「目录不认」并指路 DSH 左侧列表");
});

test("C · 推进页：三码各有指引；session-cold 走「打开 → 等 live → 才重投」", () => {
  const app = read("web/app.js");
  for (const code of ["session-cold", "session-not-found", "prompt-unavailable"]) {
    assert.ok(app.includes(`"${code}":`), `ADVANCE_FAIL_GUIDE 缺 ${code} —— 这个码没有下一步`);
  }
  const start = app.indexOf("const warmMainThenRetry");
  assert.ok(start > 0, "缺少 warmMainThenRetry");
  const tail = app.slice(start);
  const opened = tail.indexOf("await openSessionJump(sid)");
  const poll = tail.indexOf("/api/sessions/${encodeURIComponent(sid)}/state");
  const live = tail.indexOf("if (st?.live)");
  const again = tail.indexOf("await announceAdvance();");
  assert.ok(opened > 0, "没有先打开主会话");
  assert.ok(poll > 0, "没有轮询 /api/sessions/:id/state —— 只能干等或瞎重投");
  assert.ok(live > 0, "没有 live 判据");
  assert.ok(again > live, "重投必须在 live=true 之后（否则只是把 session-cold 再打一次）");
  assert.match(app, /const opened = await openSessionJump\(sid\);\s*\n\s*if \(!opened\)/, "打开失败必须直接停手并指路");
  // 按钮真的接上了这条自救路径
  assert.match(app, /out\.r\?\.reason === "session-cold" && out\.r\?\.sessionId\) await warmMainThenRetry\(out\.r\.sessionId\)/);
});

test("D · 反向对照：四个判据对合成样本必须转红（防恒假扫描器）", () => {
  // A：旧写法必须被抓到
  assert.equal(UNGUARDED_ONLINE.test("const text = lv.exists === true\n            ? `在线${x}`\n            : \"已失效\";"), true, "旧写法没被抓到 ⇒ A 段是假绿");
  assert.equal(UNGUARDED_ONLINE.test("if (lv.live) return pill(`在线`, \"ok\");\nif (lv.exists !== true) return pill(\"存在性未知\");"), false);
  assert.equal(LIVE_GUARDED_ONLINE.test("const text = lv.exists === true ? `在线` : `x`"), false);
  assert.equal(LIVE_GUARDED_ONLINE.test("if (lv.live) return pill(`在线${a}`, \"ok\");"), true);

  // B：三种坏形状各转红一次
  assert.equal(checkRetryShape("const hostOpenSessionWithRetry = async (id) => {}").ok, false, "空实现必须转红");
  assert.equal(checkRetryShape(`
    hostOpenSessionWithRetry = async (id) => {
      const first = hostOpenSession(id);
      if (!/unknown session/i.test(String(first?.reason ?? ""))) return first;
      const second = hostOpenSession(id);
      await Promise.resolve(sessions.refresh());
      return { ok: false, reason: second?.reason ?? reason, hint: "sidebar", refreshed: true };
    };`).ok, false, "先重试再刷新必须转红（等于没修）");
  assert.equal(checkRetryShape(`
    hostOpenSessionWithRetry = async (id) => {
      const first = hostOpenSession(id);
      if (!/unknown session/i.test(String(first?.reason ?? ""))) return first;
      if (typeof sessions?.refresh !== "function") return { ...first, hint: "sidebar" };
      await Promise.resolve(sessions.refresh());
      const second = hostOpenSession(id);
      if (second?.ok) return { ...second, via: "x+catalog-refresh" };
      return { ok: false, reason: second?.reason ?? reason, hint: "sidebar", refreshed: true };
    };`).ok, true, "正例必须通过（否则是恒假判据）");

  // C：把「重投」写在 live 判据之前必须抓不到顺序
  const bad = "const warmMainThenRetry = async (sid) => { await openSessionJump(sid); await announceAdvance(); if (st?.live) {} };";
  assert.ok(bad.indexOf("await announceAdvance();") < bad.indexOf("if (st?.live)"), "反证样本本身应构造为「先重投后判活」");
});
