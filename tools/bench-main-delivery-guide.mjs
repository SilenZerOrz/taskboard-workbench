#!/usr/bin/env node
/**
 * 卡 `-310`（需求 `R202`）：**主会话下发失败时的「卡上留痕 + 指引按宿主能力分流」**。
 *
 * 真机事故（2026-11-25 · `/tmp/dsh-web.log:400`）：`/exec-cli` 经主会话下发回
 * `delivered:false / session-cold`，但卡面一条评论都没有，`nextAction` 还写死
 * 「先『打开执行会话』」——而该实例 `host.capabilities.uiWorkspace=false`，
 * 这个按钮在服务端这条路必然失败。本台守两件事：
 *   ① 失败**必须**在卡上留一条可核对的痕迹（原因码 / 会话 / 存活 / 可行动作 / direct 代价）；
 *   ② `nextAction` 按 `uiWorkspace` **两形态互斥**：可用 ⇒ 指「打开执行会话」；
 *      不可用 ⇒ 指「DSH 侧栏手动打开主会话 <sid>」，**且不得**再出现「打开执行会话」。
 *
 * 跑法：`node tools/bench-main-delivery-guide.mjs`
 * 反证：`TB_BENCH_DELIVERY_REVERSE=legacy node tools/bench-main-delivery-guide.mjs`
 *   —— 把 `HEAD:src/`（本轮改动**之前**的实现）抽到临时目录，本台改跑改前代码，
 *   要求 **≥3 条转红**（基线若已含本轮修复会显式告警，别误读成「反证没牙」）。
 *
 * 边界：临时内存库 + 假宿主通道（只记录/抛错，不真投），**不碰 `:3080`**、不写任何真实数据。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REVERSE = String(process.env.TB_BENCH_DELIVERY_REVERSE ?? "").trim();
const LEGACY = REVERSE === "legacy";
const COLD = "Agent preset binding requires a scoped context";

const TMP = [];
process.on("exit", () => { for (const d of TMP) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

async function srcDir() {
  if (!LEGACY) return path.join(ROOT, "src");
  const dir = mkdtempSync(path.join(os.tmpdir(), "tb-delivery-legacy-"));
  TMP.push(dir);
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD", "src"], { cwd: ROOT, encoding: "utf8" })
    .split("\n").filter(Boolean);
  for (const f of files) {
    const out = path.join(dir, f);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, execFileSync("git", ["show", `HEAD:${f}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }));
  }
  return path.join(dir, "src");
}

async function load(dir) {
  const store = await import(pathToFileURL(path.join(dir, "core/store.mjs")).href);
  const api = await import(pathToFileURL(path.join(dir, "server/api.mjs")).href);
  return { openStore: store.openStore, createApiRouter: api.createApiRouter };
}

/** 一次「冷会话 + 指定 uiWorkspace」的下发尝试，返回判据所需的一切读数。 */
async function run({ openStore, createApiRouter }, { uiWorkspace }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tb-delivery-case-"));
  TMP.push(dir);
  const ws = path.join(dir, "ws");
  mkdirSync(ws, { recursive: true });

  const store = openStore({ dbPath: ":memory:" });
  store.createProject({ id: "p1", name: "P1", workspacePath: ws });
  const item = store.createRequirementItem({ projectId: "p1", title: "R" });
  const task = store.createTask({ projectId: "p1", title: "T", status: "todo" });
  store.associateRequirementTask(item.id, task.id);
  store.saveProjectSettings("p1", { teamTemplate: { engine: "instruction", roles: [{ role: "engineer", count: 1, executor: "cli:claude" }], forbiddenExecutors: [] } });
  store.bindInitialSession("p1", "session-main-1");

  let probes = 0; // 「有没有真 spawn」的可判读数（失败路径必须一次都不探）
  store.hostSessionPort = {
    sendPrompt: async () => { const e = new Error(COLD); e.code = "session-cold"; throw e; },
    capabilities: () => ({ uiWorkspace, sessionController: true, prompt: true, create: true }),
    sessionState: async () => ({ exists: true, live: false }),
  };
  const before = store.listComments(task.identifier).length;
  const router = createApiRouter({ store, executorProbe: () => { probes += 1; return { installed: true, binPath: "/bin/true", searched: [] }; } });
  const r = await router.route({ method: "POST", pathname: `/api/tasks/${task.identifier}/exec-cli`, searchParams: new URLSearchParams(""), body: { async: true } });
  const comments = store.listComments(task.identifier);
  const audits = store.listGovernanceAudit({ action: "exec-cli-via-main" });
  const out = {
    status: r.status,
    payload: r.payload ?? {},
    before,
    after: comments.length,
    body: String(comments[comments.length - 1]?.body ?? ""),
    lastAudit: audits[audits.length - 1] ?? null,
    taskStatus: store.requireTaskRef(task.identifier).status,
    probes,
    nextAction: String(r.payload?.nextAction ?? ""),
  };
  store.close();
  return out;
}

const results = [];
const check = (id, ok, detail) => results.push({ id, ok: Boolean(ok), detail: String(detail ?? "") });

const dir = await srcDir();
const mods = await load(dir);
if (LEGACY) {
  const hasFix = execFileSync("git", ["show", "HEAD:src/core/session-dispatch.mjs"], { cwd: ROOT, encoding: "utf8" }).includes("buildDeliveryFailureGuide");
  if (hasFix) console.log("⚠【反证基线告警】HEAD:src 已含本轮修复（buildDeliveryFailureGuide）⇒ 反证读数不代表「改前行为」。");
}

// ── A 段：uiWorkspace 不可用（真机形态） ────────────────────────────────
const a = await run(mods, { uiWorkspace: false });
check("A1 回 delivered:false 且未认领", a.status === 200 && a.payload.delivered === false && a.taskStatus === "todo",
  `status=${a.status} delivered=${a.payload.delivered} task=${a.taskStatus}`);
check("A2 卡上新增且只新增 1 条评论", a.after === a.before + 1, `before=${a.before} after=${a.after}`);
check("A3 评论含原因码 + 会话 + 存活读数", /session-cold/.test(a.body) && /session-main-1/.test(a.body) && /live=false/.test(a.body),
  a.body.slice(0, 80));
check("A4 评论含可行动作（DSH 侧栏手动打开）+ direct 代价（不在任何会话里）",
  /DSH 侧栏手动打开/.test(a.body) && /不在任何会话里/.test(a.body), a.body.slice(0, 80));
check("A5 nextAction 指侧栏手动打开，且**不含**「打开执行会话」",
  /DSH 侧栏手动打开/.test(a.nextAction) && !/打开执行会话/.test(a.nextAction), a.nextAction.slice(0, 90));
check("A6 审计 allowed:false 且记下 nextActionMode=sidebar-manual",
  a.lastAudit && a.lastAudit.allowed === false && /nextActionMode=sidebar-manual/.test(String(a.lastAudit.detail)),
  a.lastAudit ? String(a.lastAudit.detail) : "no-audit");
check("A7 失败路径零 spawn", a.probes === 0, `executorProbe calls=${a.probes}`);

// ── B 段：uiWorkspace 可用（反向形态，防「一刀切改文案」） ──────────────
const b = await run(mods, { uiWorkspace: true });
check("B1 nextAction 指「打开执行会话」", /打开执行会话/.test(b.nextAction), b.nextAction.slice(0, 90));
check("B2 nextAction **不含**「DSH 侧栏手动打开」（两形态互斥）", !/DSH 侧栏手动打开/.test(b.nextAction), b.nextAction.slice(0, 90));
check("B3 可用形态同样留痕 1 条", b.after === b.before + 1, `before=${b.before} after=${b.after}`);

const pass = results.filter((r) => r.ok).length;
const total = results.length;
const reds = results.filter((r) => !r.ok);

for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.id}  ${r.ok ? "" : `— ${r.detail}`}`);
console.log(`\n${pass}/${total} PASS${LEGACY ? "（反证：跑 HEAD:src 改前实现）" : ""}`);

if (LEGACY) {
  console.log(`反证红点：${reds.length} 条（要求 ≥3）${reds.length ? " · " + reds.map((r) => r.id).join(" / ") : ""}`);
  process.exit(reds.length >= 3 ? 0 : 1);
}
process.exit(reds.length === 0 ? 0 : 1);
