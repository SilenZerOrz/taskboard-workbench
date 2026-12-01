/**
 * api.mjs —— 纯路由逻辑（不依赖 node:http）。独立服务与 DSH 宿主插件共用。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, realpathSync, statSync } from "node:fs";

import { PRIORITIES, STATUSES } from "../core/domain.mjs";
import { materializeProjectNorms, normsView } from "../core/norms.mjs";
import { docsView, materializeProjectDocs, readDocFile } from "../core/docs-assets.mjs";
import { clampElaborateLimit } from "../core/requirements.mjs";
import { EXIT, TbError, invalidField } from "../core/errors.mjs";
import { resolveContext } from "../core/binding.mjs";
import { scanProjectMaterials, buildMaterialIndex, collectExternalFiles } from "../core/intake.mjs";
import { scanAgentTeams, OFFICIAL_TEAM } from "../core/agent-teams.mjs";
import { BRIDGE_MODE, BRIDGE_POLICY, BRIDGE_POLICY_TITLE, buildCardTaskMap, mapCardToTeamTasks, readPluginTeams, slimPluginTeam } from "../core/team-bridge.mjs";
import { buildTeamDirective } from "../host/team-engine.mjs";
import { runExecutionLoop, activeEngine } from "../core/loop.mjs";
import { assertTeamTemplate, assertQualityGates, planTeamMembers } from "../core/team.mjs";
import { assessTaskRef, projectWatchdog } from "../core/watchdog.mjs";
import { ticketStage } from "../core/ticket-stage.mjs";
import { artifactRefKindProblems, EVIDENCE_REF_KINDS } from "../core/evidence.mjs";
import { isHumanReviewTask, planHumanReview } from "../core/human-review.mjs";
import { deriveNextStep } from "../core/next-step.mjs";
import { evaluateMainSessionHealth } from "../core/main-health.mjs";
/**
 * 能力缺失的统一措辞（真机 2026-10-29 · `:47830`「未能投递：host-unavailable · 检查宿主会话通道后重试」）。
 *
 * 旧文案把**能力缺失**说成了**临时故障** —— 人会一直重试一个永远不会成立的条件。
 * 真实情况：独立进程实例（`node src/server/server.mjs`，没有 DSH 宿主）的 `host.capabilities` 恒为 `null`，
 * 这类动作在该进程上**做不到**，正确出路是"换到 DSH 内的任务工作台"或"把 prompt 粘到会话里手工投递"。
 */
/** 随包机器规范目录（`package.json#files` 含 `spec/norms`）；项目副本在 `<工作区>/.taskboard/norms/`。 */
const PACKAGED_NORMS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../spec/norms");
/** 随包**人读**文档目录（`package.json#files` 含 `spec/docs`）；项目副本默认在 `<工作区>/.taskboard/docs/`。 */
const PACKAGED_DOCS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../spec/docs");

const HOST_UNAVAILABLE_NEXT = "该实例没有宿主会话通道（独立进程，/api/health 的 host.capabilities 为 null）：改到 DSH 内的任务工作台操作，或把返回的 prompt 直接粘到会话里手工投递";

import { buildDebugDispatchPrompt } from "../core/debug-dispatch.mjs";
import { buildMainSessionCliPrompt } from "../core/cli-dispatch.mjs";
// 卡 `-310`（R202）：投递失败时的「人话下一步 + 卡片留痕」——纯函数，能力位与 `/api/health` 同源。
import { buildDeliveryFailureGuide } from "../core/session-dispatch.mjs";
import { buildSplitAskPrompt } from "../core/split-ask.mjs";
import { buildReviewEvidence, detectUnrunnableVerify, formatVerifyComment, normalizeVerifyCommand, summarizeVerifyOutput, VERIFY_DEFAULT_COMMAND } from "../core/verify.mjs";
import { buildGapPrompt, buildKickoffTodos, collectGaps, evaluateKickoff } from "../core/kickoff.mjs";
import { deriveEmptyState } from "../core/empty-state.mjs";
// 卡 `-300`（需求 `R194` · FR-117 P0-①）：内网令牌 —— 签发/列表/撤销走 store，判活口径与只读进程同源。
import { countLiveTokens, issueToken, listTokens, revokeToken } from "../core/tokens.mjs";
// 2026-10-28 拍板 E1–E3 / D-M1–D-M5：项目推进清单（纯投影 + 幂等回写）与项目记忆（L2 条目 + L3 召回）。
import { buildAdvance, renderAdvanceBlock, applyDecision } from "../core/advance.mjs";
import { renderMemoryBlock } from "../core/memory.mjs";
// 卡 `-299`（R193 · FR-116 ②③④⑤⑥）：项目记忆的**文件真源**写入流（proposed → accepted、索引重建、引导语）。
// 注意与上面 `store.*MemoryEntry` 那套**库内轻量条目**区分：本轮做的是 `.taskboard/memory/*.md`，文件是真源。
import {
  MEMORY_SUBDIR, acceptMemoryEntry as acceptMemoryFileEntry, buildMemoryGuide, ensureProjectMemory,
  memoryRefsOf, normalizeMemorySubdir, proposeMemoryEntry as proposeMemoryFileEntry, refreshMemoryIndex, scanProjectMemory,
} from "../core/project-memory.mjs";
import { taskSessionTitle, projectMainSessionTitle } from "../core/session-naming.mjs";
// 卡 `-264`（R188）：派发目标解析 —— 「优先复用已绑定空闲会话，无则新建 + 首次授权」，纯逻辑 + 注入探活。
import { pickDispatchTarget, buildReuseDirective, buildAuthorizationDirective } from "../core/dispatch-target.mjs";
import { collectKickoffFacts, hasEngineerExecutor, hasReviewerRole } from "./kickoff.mjs";
import { runVerifyCommand, probeVerifyApplicability } from "./verify.mjs";
import { DIAGNOSTIC_KINDS, evaluateTaskDiagnostics, projectDiagnostics, summarizeDiagnostics, resolveSessionRef, humanReviewProbe, humanReviewAnsweredBy } from "../core/diagnostics.mjs";
import { summarizeNotifyDelivery } from "../core/notify.mjs";
import { resolveCliExecutor, executeTaskWithCli, buildTaskPrompt, cliArgsFor, claimForCliExecution, DEFAULT_TIMEOUT_MS } from "../core/executor.mjs";
// 卡 `-238`（R174）：执行者注册表 —— 按卡选「团队 / dsh / claude / codex / hermes」的唯一真源。
// 本文件只用它**解析与校验**，参数与「指令怎么给」都由注册表给，路由不另写第二份。
import { EXECUTOR_SPECS, EXECUTOR_KINDS, buildExecutorArgs, detectBinary, findExecutorSpec, isExecutorForbidden, listExecutors } from "../core/executors.mjs";
import { DEFAULT_FAILURE_LIMIT, displayRunSummary } from "../core/store.mjs";
// 卡 `-177`（2026-10-29 · 口径 X）：acceptance 缺省口径与 MCP **共用同一份**，不在本文件另写判断。
import { markAcceptance, acceptanceFlag } from "../core/acceptance.mjs";
// P5 档 C（卡 `-210`）：开局注入的唯一实现（内容仍由 `buildFlowBlock()` 生成，本文件不复制正文）。
import { FLOW_INJECT_MANUAL, FLOW_INJECT_ROLES, injectFlow, normalizeFlowInjectPolicy } from "../core/flow-inject.mjs";

export const API_SCHEMA_VERSION = 2;

/**
 * 修复动作后**重算诊断**（卡 `-248` · 需求 `R178` ⑤ ·「修复后自动 resolve」）。
 *
 * 诊断是「只增不减」的：规则只在**被评估**时才会重算，而评估只发生在读路径上
 * （`GET /execution` / `GET /diagnostics`）。于是修复动作（重派 / 回收认领 / 请求评审 /
 * 重置失败计数 / 改绑负责人）已经把成因消掉了，却没人重算 ⇒ 那条诊断一直挂着（`count` 还在涨），
 * 人看到的是「我明明修好了，它还在喊」。
 *
 * 这里在**动作落库后立刻重算一次** ⇒ 成因已消的诊断当场消解（FR-79 的「问题消失即自动消解」）。
 * 只重算**这一张卡**，不扫项目；写入走的是 `evaluateTaskDiagnostics`（诊断的唯一写入口）。
 */
function refreshDiagnosticsAfterFix(store, ref) {
  try { return evaluateTaskDiagnostics(store, ref); } catch { return null; }
}

/**
 * 卡 `-268`（需求 `R184`）· **尝试记录的展示口径**：`summary` 字段不再露记账文案。
 *
 * 写路径（`-259`）只管得住**新行**；库里躺着 **22 行**老口径的「按成功完成记账（失败计数清零）」
 * 与 **7 行**空摘要（真机读数 2026-11-13）⇒ 只修写路径，老卡打开仍是记账文案 —— 正是验收
 * 第 2 条要禁的那句。
 *
 * 这里在**读路径**统一兜一次（`displayRunSummary` 是唯一判据，与 `normalizeRunSummary` 同源）：
 *   · `summary`     = **给人看的**（空 / 纯记账文案 ⇒ 「执行方未回写摘要」；执行方真写了 ⇒ 原样）
 *   · `summaryRaw`  = **库里原文**（一字不改 —— 改历史 = 篡改过程证据）
 * 在途尝试（`status="running"`）的 `summary` 恒为 null ⇒ **不套回落文案**：把「还在跑」说成
 * 「没回写」是另一种撒谎。
 */
function withDisplaySummary(run) {
  if (!run) return null;
  const raw = run.summary ?? null;
  const summary = run.status === "running" ? raw : displayRunSummary(raw);
  return { ...run, summary, summaryRaw: raw };
}

export function httpStatusFor(error) {
  if (error.code === "STORE_UNAVAILABLE") return 503;
  // 卡 `-300`（R194 · FR-117 P0-①）：认证/授权三码必须**显式**映射 ⇒ 否则会静默落 400，
  // 人看到「参数错」却不知道是「令牌不对」。
  if (error.code === "UNAUTHORIZED") return 401;
  if (error.code === "FORBIDDEN" || error.code === "READ_ONLY_MODE") return 403;
  // 卡 `-303`（R194）：限流必须显式 429 —— 落到 400 会被客户端当「参数错」重试，越重试越堵。
  if (error.code === "RATE_LIMITED") return 429;
  if (error.code === "NOT_FOUND" || error.code.endsWith("_NOT_FOUND")) return 404;
  if (error.exitCode === EXIT.CONFLICT) return 409;
  return 400;
}

/**
 * 卡 `-300`（需求 `R194`）· **本机管理端点的「只对本机开放」判据**。
 *
 * 为什么要有这一层：内网令牌的**签发**与**撤销**是**本机特权**（设计稿 §3.5：
 * 「内网侧只有验签，没有签发」）⇒ 一旦把「签发」也暴露到内网，任何拿到 guest 令牌的人
 * 都能给自己再发一把令牌，权限体系当场作废。
 *
 * 口径（**fail-closed**）：
 *   · 环回地址（`127.0.0.0/8` / `::1`）⇒ 放行；
 *   · **其它任何地址** ⇒ 403；
 *   · **判不出来**（`remoteAddress` 缺失 / 不是 IP）⇒ 也 403 —— 宁可让人改用 CLI
 *     （`node tools/tb-readonly.mjs token create`），也不在「不知道对端是谁」时放行。
 */
export function isLoopbackRemote(remoteAddress) {
  const value = typeof remoteAddress === "string" ? remoteAddress.trim() : "";
  if (!value) return false;
  const bare = value.replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
  if (bare === "::1" || bare === "localhost") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(bare)) return true;
  return false;
}

/**
 * 卡 `-293`（需求 `R197`）· **只读**文件查看端点的体积上限。
 * 超过即**拒**（不截断）：截断的半截文件比「读不到」更容易误导人。
 */
export const MAX_INLINE_FILE_BYTES = 512 * 1024;

/** 二进制判定的取样字节数：只看**头部**这一段（整文件扫一遍不值得）。 */
const BINARY_SNIFF_BYTES = 8000;

/**
 * 卡 `-293`（需求 `R197`）· 把「项目工作区内的相对路径」解析成**可安全读取**的绝对路径。
 *
 * 三道闸，缺一不可（任一不过即抛**明确**错误码，绝不返回半截内容）：
 *   ① **词法闸**：路径里出现 `..` 段 ⇒ 直接拒（`FILE_PATH_TRAVERSAL`）。
 *      为什么不用「解析后还在不在里面」兜底：`../a/../b` 这种**解析后仍在区内**的路径，
 *      恰恰说明调用方在试探穿越 —— 意图本身就该拒，而不是让它「碰巧合法」。
 *   ② **realpath 闸**：解析后 `realpath` 必须落在 `realpath(workspacePath)` 之内
 *      ⇒ **符号链接逃逸**也挡住（工作区里指向 `/etc/passwd` 的软链，realpath 后落在外面 ⇒ 拒）。
 *      比较两侧都用 realpath：macOS 上 `/tmp` 本身就是软链（→ `/private/tmp`），只比一边会误判。
 *   ③ **形态闸**：不是普通文件 / 超过体积上限 / 判定为二进制 ⇒ 各自一个码。
 *
 * @param {{workspacePath: string|null, relPath: string, maxBytes?: number}} input
 * @returns {{path: string, requested: string, absPath: string, size: number, text: string, lines: number}}
 */
export function resolveWorkspaceFile({ workspacePath, relPath, maxBytes = MAX_INLINE_FILE_BYTES } = {}) {
  const requested = String(relPath ?? "").trim();
  if (!requested) throw new TbError("FILE_PATH_INVALID", "缺少 path 参数（要项目工作区内的文件路径）", { path: requested });
  const ws = String(workspacePath ?? "").trim();
  if (!ws) throw new TbError("PROJECT_WORKSPACE_MISSING", "本项目未登记工作区（workspacePath）⇒ 无法限定只读范围", { path: requested });
  // ① 词法闸：任何一段是 `..` 就拒（不解析、不碰盘）。
  const segments = requested.split(/[\\/]+/);
  if (segments.includes("..")) {
    throw new TbError("FILE_PATH_TRAVERSAL", `路径含 \`..\` 穿越段，已拒绝：${requested}`, { path: requested });
  }
  let wsReal = "";
  try { wsReal = realpathSync(ws); }
  catch (error) {
    throw new TbError("PROJECT_WORKSPACE_MISSING", `项目工作区不存在或不可读：${ws}（${error?.code ?? error?.message ?? "unknown"}）`, { workspacePath: ws });
  }
  // 绝对路径按**绝对**解释（仍要过下面这道 realpath 闸）；相对路径挂到工作区下。
  const candidate = path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(wsReal, requested);
  let abs = "";
  try { abs = realpathSync(candidate); }
  catch (error) {
    const code = error?.code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") throw new TbError("FILE_NOT_FOUND", `文件不存在：${requested}`, { path: requested });
    throw new TbError("FILE_PATH_INVALID", `路径无法解析：${requested}（${code || error?.message || "unknown"}）`, { path: requested });
  }
  // ② realpath 闸：`rel` 以 `..` 开头 = 在工作区之外；`rel === ""` = 就是工作区根（交给下面的「不是普通文件」判定）。
  const rel = path.relative(wsReal, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new TbError("FILE_OUTSIDE_WORKSPACE", `路径落在项目工作区之外，已拒绝：${requested}`, { path: requested, workspacePath: wsReal, resolved: abs });
  }
  // ③ 形态闸
  let st = null;
  try { st = statSync(abs); }
  catch (error) {
    throw new TbError("FILE_NOT_FOUND", `文件不存在：${requested}（${error?.code ?? error?.message ?? "unknown"}）`, { path: requested });
  }
  if (!st.isFile()) throw new TbError("FILE_NOT_A_FILE", `不是普通文件，不提供预览：${requested}`, { path: requested });
  if (st.size > maxBytes) {
    throw new TbError("FILE_TOO_LARGE", `文件超过只读查看上限（${st.size} B > ${maxBytes} B），已拒绝`, { path: requested, size: st.size, maxBytes });
  }
  const buf = readFileSync(abs);
  const head = buf.subarray(0, Math.min(buf.length, BINARY_SNIFF_BYTES));
  let hasNul = false;
  let ctrl = 0;
  for (const byte of head) {
    if (byte === 0) { hasNul = true; break; }
    if (byte < 9 || (byte > 13 && byte < 32)) ctrl += 1;
  }
  // 二进制判据：头部出现 NUL 字节，或控制字符占比过高（经典 `is-binary` 启发式）。
  if (hasNul || (head.length > 0 && ctrl / head.length > 0.1)) {
    throw new TbError("FILE_NOT_TEXT", `文件判定为二进制，不提供文本预览：${requested}`, { path: requested });
  }
  const text = buf.toString("utf8");
  return {
    path: rel || requested,
    requested,
    absPath: abs,
    size: st.size,
    text,
    lines: text.length === 0 ? 0 : text.split("\n").length,
  };
}

/**
 * 卡 `-293`（需求 `R197`）· **宿主「打开文件」尝试**（服务端一侧）。
 *
 * 能力在宿主插件进程里（`index.js` 的 `hostSessionPort.openFile`）；独立进程实例没有它 ⇒
 * 如实回 `host-file-open-unavailable`（**不臆造成功**），前端据此降级到抽屉内只读查看器。
 * 本函数**只读**：不建会话、不投递指令、不写库 —— 它只是「请宿主把文件显示出来」。
 */
async function tryHostOpenFile(store, absPath) {
  const port = store?.hostSessionPort ?? null;
  if (!port || typeof port.openFile !== "function") {
    return { attempted: true, opened: false, via: null, reason: "host-file-open-unavailable" };
  }
  try {
    const r = await port.openFile(absPath);
    return {
      attempted: true,
      opened: Boolean(r?.opened),
      via: r?.via ?? null,
      reason: r?.opened ? null : (r?.reason ?? "host-file-open-failed"),
      probed: r?.probed ?? null,
    };
  } catch (error) {
    return { attempted: true, opened: false, via: null, reason: error?.code ?? error?.message ?? "host-file-open-failed" };
  }
}

/**
 * 卡 `-299`（R193）· 项目记忆「文件真源」的配置解析与视图。
 *
 * 口径：
 *   · 目录**只允许工作区内相对路径**（`normalizeMemorySubdir`）；绝对路径 / `..` 一律拒；
 *   · 配置存在 `envConfig.memoryDir`（与 `envConfig.docsDir` 同族，**不动 schema**）；
 *   · 视图里 `dir` 是绝对路径（人要能直接去看），`subdir` 是相对路径（回传给写入端点用）。
 *   · 历史配置若已非法（手改库 / 老版本写坏）⇒ 回落到默认，并显式标 `overrideInvalid` ——
 *     **不静默用坏值**，也不让配置页一打开就 500。
 */
function memorySettingsOf(store, projectId) {
  const envConfig = store.getProjectSettings(projectId)?.envConfig ?? {};
  const raw = typeof envConfig.memoryDir === "string" ? envConfig.memoryDir.trim() : "";
  if (!raw) return { subdir: MEMORY_SUBDIR, isOverride: false, overrideInvalid: false, raw: null };
  const rel = normalizeMemorySubdir(raw);
  if (!rel) return { subdir: MEMORY_SUBDIR, isOverride: false, overrideInvalid: true, raw };
  return { subdir: rel, isOverride: true, overrideInvalid: false, raw };
}

function projectMemoryView({ store, project, subdir }) {
  const ws = project.workspacePath ?? null;
  const scan = scanProjectMemory({ workspacePath: ws, subdir });
  const refs = memoryRefsOf(scan, { subdir });
  const index = scan.files.find((f) => f.name === "README.md") ?? null;
  const rel = (normalizeMemorySubdir(subdir) ?? MEMORY_SUBDIR).split(path.sep).join("/");
  return {
    project: project.id,
    workspacePath: ws,
    subdir: rel,
    dir: scan.dir ?? null,
    exists: Boolean(scan.exists),
    files: scan.files,
    refs,
    index: index
      ? { updated: index.updated, digest: index.digest, digestShort: index.digestShort, digestMatches: index.digestMatches }
      : null,
    lastGeneratedAt: index?.updated ?? null,
    errors: scan.errors,
    extra: scan.extra,
  };
}

/**
 * @param executorProbe 执行者探测（默认 `detectBinary`）。**可注入**是为了让「未安装」这条分支
 *   能被测试真实走一遍 —— 否则本机四个 CLI 全装着，`EXECUTOR_NOT_INSTALLED` 永远测不到。
 *   与 `TB_CLI_EXECUTOR_BIN` 同属「测试/宿主替身」这一层，不改变生产默认行为。
 */
export function createApiRouter({ store, aiElaborator, events, executorProbe = detectBinary } = {}) {
  const emit = (type, payload) => { try { events?.publish?.(type, payload); } catch { /* ignore */ } };
  /**
   * 已有执行会话仍在执行（未返回结论）→ 不得再次下发。
   * 判定：任务已记录执行会话，且宿主 agents 注册表显示该会话 running / inbox 仍有待消费消息。
   */
  const inflightOf = (task) => {
    // FR-77：**认领锁 + 心跳优先**——锁未过期且心跳新鲜才算"在途"（会话状态仅作降级信号）。
    const claim = store.taskClaimState(task);
    if (claim.locked && !claim.expired && !claim.stale) return { ...claim, via: "claim" };
    const st = store.taskSessionState(task);
    if (!st?.sessionId) return null;
    if (st.running || (st.live && (st.pending ?? 0) > 0)) return { ...st, via: "session" };
    return null;
  };
  const inflightError = (task, st) =>
    new TbError(
      "EXECUTION_ALREADY_RUNNING",
      `当前已有在途执行（${st.via === "claim" ? `认领锁未过期、心跳 ${st.heartbeatAgeSeconds ?? "?"}s 前` : `会话仍在执行${st.pending ? `，待消费 ${st.pending} 条` : ""}`}）：已停止再次下发。可「打开执行会话」查看进展，或等其回写状态/认领回收后再派发。`,
      {
        identifier: task.identifier, via: st.via,
        sessionId: st.sessionId ?? null, lock: st.lock ?? null,
        heartbeatAgeSeconds: st.heartbeatAgeSeconds ?? null,
        status: st.status ?? null, pending: st.pending ?? 0,
      },
    );
  /** FR-78：熔断原因 → 给用户的说明。 */
  const circuitMessage = (reason, task) => {
    const limit = task.maxRetries ?? DEFAULT_FAILURE_LIMIT;
    if (reason === "quota-blocked") return `上次失败属配额/鉴权类（重试无益）：已停止自动重试。请先解决配额/鉴权，或人工「重置失败计数」后再派发。${task.lastFailureError ? `\n原因：${task.lastFailureError}` : ""}`;
    if (reason === "circuit-open") return `连续失败已达阈值（${task.consecutiveFailures ?? "?"}/${limit}）：已熔断并置「受阻」，不再自动重试。请人工判断后用「重置失败计数」或修改任务后再派发。${task.lastFailureError ? `\n最近原因：${task.lastFailureError}` : ""}`;
    return `窗口内该任务已成功完成且之后无人工重跑：为避免重复产出，已跳过自动派发。如需重跑请用「退回待办（重新派发）」。`;
  };
  /**
   * FR-84：会话存活判定（打开/接续前的统一探活）。
   * `exists` 三态：true 存在 / false 确认失效 / **null 未知**（判不准时不得谎报失效）。
   */
  async function sessionStateOf(sessionId) {
    const port = store.hostSessionPort;
    const live = (() => { try { return port?.sessionState?.(sessionId) ?? null; } catch { return null; } })();
    let exists = null;
    let source = "unavailable";
    if (typeof port?.sessionExists === "function") {
      try { const r = await port.sessionExists(sessionId); exists = r?.exists ?? null; source = r?.source ?? "sessionExists"; }
      catch (error) { exists = null; source = `error:${error?.code ?? error?.message ?? "unknown"}`; }
    } else if (live?.live) { exists = true; source = "agents"; }
    return {
      sessionId: sessionId ?? null, exists, source,
      live: Boolean(live?.live), running: Boolean(live?.running), status: live?.status ?? null, pending: live?.pending ?? 0,
    };
  }

  /**
   * FR-84 补口 · **接续会话的工作区归属**：会话创建时的 cwd → 归属项目。
   *
   * 为什么需要：`resolveSessionRef` 的三级回落只判「存在/存活」，**不判这个会话是不是本项目的**。
   * 真机事故（2026-10-19）：`taskboard-workbench` 的主会话指针被指到**另一个工作区**（项目-dsh-acp）的
   * 6.3 MB 会话上 → 看板每张卡「打开执行会话」都会打开**别人的、巨大的**会话，对话页长时间只显示输入框。
   *
   * 判定口径：`mismatch:true` = 会话 cwd 归属的项目 ≠ 当前项目（或不属于任何项目）；
   * **判不准**（宿主不给 cwd / 项目没有 workspacePath）一律 `mismatch:null` —— 不臆断、不误拦。
   */
  async function sessionOriginOf(sessionId, project = null) {
    const base = { sessionId: sessionId ?? null, cwd: null, projectId: null, projectName: null, mismatch: null, source: "unavailable" };
    if (!sessionId) return base;
    const port = store.hostSessionPort;
    if (!port || typeof port.sessionOrigin !== "function") return base;
    let info = null;
    try { info = await port.sessionOrigin(sessionId); }
    catch (error) { return { ...base, source: `error:${error?.code ?? error?.message ?? "unknown"}` }; }
    const cwd = info?.cwd ?? null;
    if (!cwd) return { ...base, source: info?.source ?? "unknown" };
    // 显式路径比对（**不用 `resolveProjectForCwd`**：它在无匹配时会回落"第一个项目"，会把"谁都不属于"误判成"属于本项目"）。
    const norm = (p) => String(p ?? "").replace(/\/+$/, "");
    const cwdNorm = norm(cwd);
    const under = (base) => {
      const b = norm(base);
      return Boolean(b) && (cwdNorm === b || cwdNorm.startsWith(`${b}/`));
    };
    const owner = store.listProjects().filter((p) => under(p.workspacePath)).sort((a, b) => norm(b.workspacePath).length - norm(a.workspacePath).length)[0] ?? null;
    const hasOwnPath = Boolean(norm(project?.workspacePath));
    const mismatch = hasOwnPath ? !under(project.workspacePath) : null;
    return { sessionId, cwd, projectId: owner?.id ?? null, projectName: owner?.name ?? null, mismatch, source: info?.source ?? "unknown" };
  }
  /**
   * FR-61 开局提示词（重建主会话后投递，确保新会话知道自己是项目主会话）。
   *
   * **格式口径（卡 `-145` · `docs/规范/01-协作规范.md` §一）**：本仓「派发指令」的第二个产出点，
   * 按 §一 模板给齐 **已获授权 / 硬边界 / 停下情形 / 回报格式**。它是**长期坐席**的主会话指令
   * （不像 `buildTaskPrompt` 一次一卡），故不写 Step 0/1/2 的逐卡判据，改为「每接到一张卡时」
   * 的判据与停下情形 —— 保持 §一 的字段齐备，同时不臆造一次性的分步流程。
   */
  /**
   * 卡 `-311`（需求 `R203`）· **接任说明**：升级盖绑后投给新主会话的唯一一段话。
   *
   * 为什么必须投：新会话只是「一条恰好在本工作区的普通会话」—— 不告诉它，它不知道自己已经接任，
   * 下一轮仍按普通会话行事（不读进度文档、不认领卡、不按主会话口径回报）。
   * 口径与 FR-61 开局提示词一致（项目 / 角色 / 必读 / 回报四要素），差别只在**多一段交接口径**。
   */
  function buildMainHandoverPrompt({ project, before = null, after = null, previousHealth = null, cwd = null, extra = null } = {}) {
    const name = project?.name ?? project?.id ?? "?";
    const id = project?.id ?? "?";
    const at = new Date().toISOString();
    const former = before ? String(before) : "（无：本项目此前没有主会话）";
    const why = previousHealth?.status
      ? `原主会话健康度 = ${previousHealth.status}（${previousHealth.label ?? ""}）`
      : "原主会话状态未知";
    return [
      `[任务工作台 · 主会话接任] 项目：${name}（${id}）`,
      "",
      `- 你已被**升级盖绑**为本项目的项目主会话（接续）：${after ?? "（本会话）"}`,
      `- 前任主会话：${former}（已退役，历史仍可查；**不要再向它下发**）`,
      `- 接任时间：${at}`,
      `- 接任缘由：${why}`,
      `- 工作区：${cwd ?? project?.workspacePath ?? "未设置"}`,
      "",
      "从这一轮开始：本项目的主会话下发、开局提示词、团队执行回写都指向**你**。",
      "开工前先读 `docs/进度/当前状态.md`（唯一进度快照）与 `docs/计划文档.md` §二C·P8.6，再回报：",
      "「当前阶段 / 已完成 / 下一步 / 验证方式」。",
      "红线：执行侧不得写 done（完成只能由人确认）；不 push / 不 bump / 不 tag，除非拿到明确授权。",
      ...(String(extra ?? "").trim() ? ["", "【人工补充·接任说明】", String(extra).trim()] : []),
    ].join("\n");
  }

  function buildOpeningPrompt(project) {
    return [
      `[任务工作台 · 项目主会话] 项目：${project?.name ?? project?.id ?? "?"}（${project?.id ?? "?"}）`,
      "你已成为该项目的**主会话**：工作台的任务派发、状态回流与通知唤醒都会投递到这里。",
      "请在该会话内加载「任务工作台」插件，并在需要时按团队契约创建/承接 agent team（详见随包文档 `spec/团队agent.md` 的『智能体操作规范（随包）』一节）。",
      "",
      "## 已获授权",
      "- 在本项目工作区内认领并执行派发到本会话的任务卡（`todo` 卡不得直接执行，须先经人授权开工）。",
      "- 在本项目工作区内运行只读检查与该卡相关的测试 / 构建命令。",
      "- 代拟派发给子 agent 的任务书时，按 `docs/规范/01-协作规范.md` §一 模板书写。",
      "",
      "## 硬边界",
      "- ❌ 执行侧不得置「完成(done)」—— 完成只能由人确认；你只提交「待验收」。",
      "- ❌ 不 commit / 不 push。",
      "- ❌ 不改范围外文件；不改历史决策文档；不删既有数据。",
      "- ❌ 不自行重载 / 重启 dsh 宿主进程，不动 `~/.dsh/profiles/**`（属须报批范围，见 AGENTS.md §3）。",
      "",
      "## 每接到一张卡时的判据",
      "- 先读该卡的描述、`acceptance`（完成验收标准）与复核动作、以及全部既有评论，再动手。",
      "- 判据 = 该卡 `acceptance` 逐条可核 + 复核动作退出码为 0。",
      "",
      "---",
      "",
      "## 回报格式（严格按这四节，缺节＝不合格）",
      "**判定**：完成 / 部分 / 停下（哪一步）",
      "**偏离说明**：指令假设 X、实测 Y、故改为 Z；**无偏离也显式写「无」**，不得省略本节。",
      "**边界自查**：逐条对齐上方「硬边界」的 ❌ 清单。",
      "**产物路径**：改动文件清单、测试输出、落盘报告或截图的路径。",
      "",
      "## 停下情形（严格，逐条编号；命中即停）",
      "1. 前置不满足（卡片未授权 / `acceptance` 为空且无从判定 / 基线非绿）→ 停下并回报「停下（Step 0）」。",
      "2. 门禁不过（复核动作退出码非 0）→ 停在失败步，贴出失败证据，不修饰。",
      "3. 不可逆动作前（commit / push / 重载宿主 / 插件增删）→ 一律停，等人授权；指令不含此授权。",
      "4. 偏离预期（实测与卡面不符）→ 停，并在「偏离说明」写清「指令假设 X、实测 Y、故改为 Z」。",
      "",
      "## 禁止",
      "- 不得以「报告说完成」当事实：交付前用实际命令自证（`git status`、测试输出）。",
      "- 不得臆断：实测不到的事实写「未取得 / 无法判定」，不编造。",
    ].join("\n");
  }
  // 卡 `-300`（R194）：`remoteAddress` —— **本机管理端点**（令牌签发/撤销）据此判「是不是本机」。
  // 独立服务与 DSH 宿主插件都从 `src/server/server.mjs` 的同一个 handler 进来 ⇒ 两边同源。
  async function route({ method, pathname, searchParams, body = {}, remoteAddress = null }) {
    // 卡 `-237`（需求 `R173`）：同一个库同一时刻只允许一个写者。
    // follower 一律只读 —— **所有非 GET 直接 409**，不做「部分放行」：
    // 放行一半比全拒更难解释，也更容易踩到对端正跑着的执行。
    // **现读**（fresh）而不是吃本地缓存：缓存最多滞后一个心跳周期，那 15s 就是真实双写窗口。
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS"
      && (typeof store.instanceRoleFresh === "function" ? store.instanceRoleFresh() : "writer") === "follower") {
      const leaseOwner = typeof store.instanceLeaseOwnerFresh === "function" ? store.instanceLeaseOwnerFresh() : null;
      throw new TbError(
        "FOLLOWER_READ_ONLY",
        `本实例是只读跟随者：另一个工作台实例正在写同一个库（${leaseOwner ? `${leaseOwner.host} · pid ${leaseOwner.pid}` : "对端实例"}）。请到那个窗口操作，或等它退出后本窗口会自动接管。`,
        { role: "follower", leaseOwner, dataDir: store.dataDir },
      );
    }
    if (pathname === "/api/health" && method === "GET") {
      // 宿主能力可见性（诊断）：投递指令 / 建会话 / 打开会话 各依赖的宿主服务是否已就绪。
      const has = (fn) => { try { return typeof fn === "function"; } catch { return false; } };
      const port = store.hostSessionPort;
      const host = {
        createSession: Boolean(port?.available),
        sendPrompt: has(port?.sendPrompt),
        openSession: has(port?.openSession),
        // 2026-10-29（二轮复核）：**按"真正依赖的能力"报**，不要拿 createSession 当万能代理 ——
        // FR-84 的「改绑已有会话 / 改指本任务」恰恰在**建会话不可用**时是保底出口（`sessionExists`/`listSessions`
        // 在、`createSession` 不在），拿 createSession 去置灰它们会把唯一的出路也焊死。
        listSessions: has(port?.listSessions),
        sessionExists: has(port?.sessionExists),
        sessionOrigin: has(port?.sessionOrigin),
        renameSession: has(port?.renameSession),
        sessionState: has(port?.sessionState),
        capabilities: (() => { try { return port?.capabilities?.() ?? null; } catch { return null; } })(),
      };
      return { status: 200, payload: { status: "ok", host, ...store.stats() } };
    }
    if (pathname === "/api/host/probe" && method === "GET") {
      // 只读探测：宿主「建会话」这条路此刻通不通。**不建会话、不写任何数据**。
      const port = store.hostSessionPort;
      let probe = null;
      try { probe = (await port?.probeHost?.()) ?? null; }
      catch (error) { probe = { verdict: "error:" + (error?.message ?? String(error)) }; }
      return { status: 200, payload: { schemaVersion: 2, probe } };
    }
    // ---------------- 卡 `-300`（需求 `R194` · FR-117 P0-①）：本机管理端点（令牌签发/列表/撤销） ----------------
    // 三条硬口径：
    //   ① **只对本机开放**（`remoteAddress` 必须是环回）⇒ 内网侧只有验签、没有签发（设计稿 §3.5）；
    //   ② **明文只出现一次**（签发那一次回包）⇒ 之后没有「查看令牌」接口，库里只有 sha256 + 前缀；
    //   ③ **写路径只经 store.mjs**（`src/core/tokens.mjs` 调 store 的令牌方法 + `recordAudit`）。
    if (pathname === "/api/admin/tokens" || pathname.startsWith("/api/admin/tokens/")) {
      if (!isLoopbackRemote(remoteAddress)) {
        throw new TbError(
          "FORBIDDEN",
          "令牌管理端点只对本机开放（只听环回）：请在本机访问，或用 `node tools/tb-readonly.mjs token create` 签发。",
          { endpoint: pathname, remoteAddress: remoteAddress ?? null },
        );
      }
      if (pathname === "/api/admin/tokens" && method === "GET") {
        return {
          status: 200,
          payload: {
            schemaVersion: API_SCHEMA_VERSION,
            tokens: listTokens(store, { includeRevoked: searchParams.get("includeRevoked") !== "0" }),
            liveCount: countLiveTokens(store),
          },
        };
      }
      if (pathname === "/api/admin/tokens" && method === "POST") {
        const issued = issueToken(store, {
          label: body.label,
          role: body.role,
          actor: body.actor,
          scopes: body.scopes,
          projectScope: body.projectScope,
          expiresAt: body.expiresAt,
          createdBy: body.createdBy ?? body.actor ?? null,
        });
        return { status: 201, payload: { schemaVersion: API_SCHEMA_VERSION, token: issued } };
      }
      const revokeMatch = /^\/api\/admin\/tokens\/([^/]+)\/revoke$/.exec(pathname);
      if (revokeMatch && method === "POST") {
        const revoked = revokeToken(store, decodeURIComponent(revokeMatch[1]), {
          by: body.by ?? body.createdBy ?? null,
          reason: body.reason ?? null,
        });
        return { status: 200, payload: { schemaVersion: API_SCHEMA_VERSION, token: revoked } };
      }
      throw new TbError("NOT_FOUND", `没有这个令牌管理端点：${method} ${pathname}`, { method, pathname });
    }
    if (pathname === "/api/meta" && method === "GET") {
      return {
        status: 200,
        payload: { statuses: STATUSES, priorities: PRIORITIES, dataDir: store.dataDir, dbPath: store.dbPath },
      };
    }
    if (pathname === "/api/executors" && method === "GET") {
      // 卡 `-238`（R174）：把「这张卡能交给谁跑」变成**可读数据**，前端照它渲染图标、按它的 id 派发。
      // 只读：不 spawn 干活（仅 `--version` 探测，失败即 null）、不写库、不碰宿主会话。
      // 项目维度的两处判据必须带 `projectId`：`forbiddenExecutors` 与 `executionTeam` 都是**项目设置**。
      const projectId = searchParams.get("projectId") ?? searchParams.get("project") ?? null;
      const settings = projectId ? store.getProjectSettings(projectId) : null;
      const port = store.hostSessionPort;
      // 与 `/api/health` 同口径（`createSession: Boolean(port?.available)`）：宿主会话通道成不成立看它。
      const hostSessionAvailable = Boolean(port && port.available);
      // `executionTeam` 为空 ⇒ 团队派发没有落点。没带 projectId 时**判不准** ⇒ 传 null（按可用处理，不冒充不可用）。
      const teamAvailable = projectId ? Boolean(settings?.teamTemplate?.executionTeam) : null;
      const executors = await listExecutors({
        settings,
        hostSessionAvailable,
        teamAvailable,
        detect: executorProbe,
        // 版本探测**默认关**：真机实测 `hermes --version` 不退出（>10s 才被杀），为它牺牲首屏
        // 不划算（这个字段只用于展示）。要就显式 `?version=1`，那是诊断/人查的动作，不是页面必经之路。
        withVersion: searchParams.get("version") === "1",
      });
      // `defaultId`＝「**不换执行者**时这张卡本来会走谁」：优先项目 `roles[].executor`（走既有
      // `resolveCliExecutor` 同一套解析，含 forbidden 过滤），解析不到就退宿主会话。
      // 为什么由服务端给：前端不该知道 `teamTemplate.roles[].executor` 这种配置细节，
      // 否则「默认选中项」会与真实派发口径各说一套。
      const configured = (() => {
        try { return resolveCliExecutor(settings, { role: "engineer" }); } catch { return null; }
      })();
      const configuredId = configured?.id ?? null;
      const defaultId = (configuredId && executors.some((item) => item.id === configuredId && item.usable))
        ? configuredId
        : (executors.some((item) => item.id === "host:dsh" && item.usable) ? "host:dsh" : executors.find((item) => item.usable)?.id ?? null);
      return {
        status: 200,
        payload: {
          schemaVersion: 2,
          projectId,
          executors,
          defaultId,
          hostSessionAvailable,
          hostCapabilities: (() => { try { return port?.capabilities?.() ?? null; } catch { return null; } })(),
        },
      };
    }
    if (pathname === "/api/context" && method === "GET") {
      // 工作区(cwd) → 项目 → 需求文档 的初始绑定；session= 时绑定/校验"主会话与关联"（FR-60/FR-62/FR-63）
      const cwd = searchParams.get("cwd") ?? undefined;
      const session = searchParams.get("session") ?? undefined;
      const projectParam = searchParams.get("project") ?? undefined;
      // FR-60/63：优先按"会话归属哪个项目"解析（主会话/已关联），避免只按 cwd 误落到别的项目
      const bySession = session ? store.findProjectBySession(session) : null;
      let ctx = projectParam
        ? { project: store.requireProject(projectParam), requirementDoc: store.ensureRequirementDoc(projectParam) }
        : bySession
        ? { project: bySession.project, requirementDoc: store.ensureRequirementDoc(bySession.project.id) }
        : resolveContext(store, cwd);
      // FR-62：全局入口（无会话、无工作区）默认进入"近期执行"项目
      if (!session && !cwd && !projectParam) {
        const dp = store.defaultProject();
        if (dp) ctx = { project: dp, requirementDoc: store.ensureRequirementDoc(dp.id) };
      }
      let sessionBound = null;
      let association = null;
      // 卡 `-263`（需求 `R187`）：绑定的**来源**与派生依据要说得出 —— 否则「执行会话」在配置页只显示一个
      // 英文 role，用户无法判断它是「批准过的」还是「按任务归属派生的」，更无法知道它什么时候会消失。
      let roleDerived = false;
      let executorTasks = [];
      if (ctx.project && session) {
        // 首个进入该项目的会话成为"主会话"（首次绑定不改写）
        if (!ctx.project.initialSessionId) ctx = { ...ctx, project: store.bindInitialSession(ctx.project.id, session) };
        const binding = store.sessionBinding(ctx.project.id, session);
        sessionBound = binding.bound;
        association = binding.role;
        roleDerived = binding.derived === true;
        executorTasks = Array.isArray(binding.tasks) ? binding.tasks : [];
      }
      const mainSessionId = ctx.project ? (store.requireProject(ctx.project.id).initialSessionId ?? null) : null;
      // FR-84 补口（2026-10-23）· **实例工作区预检**：一个 DSH 实例只有一个工作区（宿主不给切换服务，
      // `capabilities.uiWorkspace=false`），所以「在看板里切到别的项目」**不会**让宿主跟着换工作区。
      // 这里把「本会话落哪个工作区」如实交出来（只读探测），前端据此提前告知，不再让用户走
      // 「重建 → 还是说工作区不对」的弯路。
      const sessionOrigin = session ? await sessionOriginOf(session, ctx.project ?? null) : null;
      return { status: 200, payload: { cwd: cwd ?? null, session: session ?? null, project: ctx.project, requirementDoc: ctx.requirementDoc, sessionBound, mainSessionId, association, roleDerived, executorTasks, sessionOrigin } };
    }
    if (pathname === "/api/projects") {
      if (method === "GET") {
        const projects = store.listProjects();
        return { status: 200, payload: { projects, count: projects.length } };
      }
      if (method === "POST") {
        const project = store.createProject({ name: body.name, id: body.id, workspacePath: body.workspacePath ?? null });
        return { status: 201, payload: { project } };
      }
      throw new TbError("USAGE_ERROR", "/api/projects 仅支持 GET 或 POST");
    }
    // FR-03：删除项目（非空守卫）。`confirm` 可走 query（`?confirm=1`）或 body（`{confirm:true}`）。
    // 非空被拒 / 未确认被拒都抛 TbError（`PROJECT_NOT_EMPTY` / `PROJECT_DELETE_UNCONFIRMED`），
    // 由上层统一映射成 HTTP 状态码 + 明确提示，不静默成功。
    const projectDeleteRoute = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    if (projectDeleteRoute) {
      if (method !== "DELETE") throw new TbError("USAGE_ERROR", "/api/projects/:ref 仅支持 DELETE");
      const ref = decodeURIComponent(projectDeleteRoute[1]);
      const confirm = body.confirm === true || searchParams.get("confirm") === "1";
      const deleted = store.deleteProject(ref, { confirm, actor: body.actor ?? "human", reason: body.reason ?? null });
      return { status: 200, payload: { deleted } };
    }
    // 项目资料引入（FR-55）：把本地项目文件夹的 md/doc 资料引入工作台
    const projectIntakeRoute = /^\/api\/projects\/([^/]+)\/intake$/.exec(pathname);
    if (projectIntakeRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "intake 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectIntakeRoute[1]));
      const root = body.path ?? project.workspacePath;
      if (!root) throw new TbError("USAGE_ERROR", "未指定 path，且项目没有 workspacePath");
      const scan = await scanProjectMaterials(root, {
        maxFiles: body.maxFiles ?? 500, maxDepth: body.maxDepth ?? 8,
        exts: body.exts, include: body.include, exclude: body.exclude,
      });
      // 工作区外的显式文件（extraPaths）：按引用纳入，不拷贝
      const extra = await collectExternalFiles(body.extraPaths ?? []);
      const combined = extra.length ? { ...scan, files: [...scan.files, ...extra], count: scan.files.length + extra.length } : scan;
      const built = await buildMaterialIndex(combined, { maxBytesPerFile: body.maxBytesPerFile ?? 8000, includeContent: body.includeContent !== false });
      if (body.dryRun) {
        return { status: 200, payload: { project: project.id, root: combined.root, scanned: combined.count, truncated: combined.truncated, files: combined.files.map((f) => ({ relPath: f.relPath, bytes: f.bytes, readable: f.readable, external: !!f.external })), dryRun: true } };
      }
      // FR-57（2026-10-29 修订 · A 方案）：**引入只建资料索引，不产生需求条目**。
      // 条目只由三条正路产生：人工新建 / elaborate 候选确认 / MCP requirement_upsert。
      // 旧 `items` / `both` 一律**显式拒绝**（不静默降级成 doc-only）——「那条路根本不存在」要在契约层成立，
      // 而不是「前端不点它就没事」。未知 mode 同样收紧为用法错误（仓内无调用方传未知值，见
      // 进度/2026-10-29-intake口径A-FR条款修订草案.md §8.3）。
      const mode = body.mode ?? "doc";
      if (mode !== "doc") {
        if (mode === "items" || mode === "both") {
          throw new TbError("INTAKE_ITEMS_DISABLED",
            "资料引入只生成索引、不产生需求条目；条目请走人工新建 / elaborate 候选确认 / MCP requirement_upsert。历史 source=intake 条目仍可查询、筛选、关闭、删除。");
        }
        throw new TbError("USAGE_ERROR", `未知 mode：${mode}（intake 仅支持 "doc"）`);
      }
      const ensured = store.ensureRequirementDoc(project.id, { body: "" });
      const doc = store.updateRequirementDoc(ensured.id, { expectedVersion: ensured.version, body: built.index });
      return {
        status: 201,
        payload: {
          project: project.id, root: combined.root, scanned: combined.count, truncated: combined.truncated, mode,
          doc: { id: doc.id, version: doc.version, bytes: built.index.length },
        },
      };
    }
    // FR-92：**项目开局对齐**自检（标准步骤程序）—— 只读，绝不写任何数据。
    // 用户 2026-10-22 要求把《Vibe Coding 团队协作技巧》作为「项目开局对齐事项」引入，
    // 并「作为任务工作台标准步骤程序执行」：这里让工作台能自己回答"这个项目对齐了没有"。
    const projectKickoffRoute = /^\/api\/projects\/([^/]+)\/kickoff$/.exec(pathname);
    if (projectKickoffRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "/api/projects/:id/kickoff 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectKickoffRoute[1]));
      const settings = store.getProjectSettings(project.id);
      const facts = collectKickoffFacts(project.workspacePath ?? null);
      const report = evaluateKickoff({
        files: facts.files,
        settings,
        custom: { reviewerRole: hasReviewerRole(settings?.teamTemplate), engineerExecutor: hasEngineerExecutor(settings?.teamTemplate) },
      });
      return { status: 200, payload: { project: project.id, workspacePath: project.workspacePath ?? null, readable: facts.readable, ...report } };
    }
    // 卡 `-229`（需求 R170）：配置页「引入主对话」—— 把**当前实时缺口**投给项目主会话。
    // 与上方 GET /kickoff 严格分离：GET 只读（注释见上，绝不写任何数据）；本路由只做「现算缺口 + 投递 + 审计」，
    // 同样**不改任何完成度数据**。缺口由 collectGaps(evaluateKickoff(...)) 投影 ⇒ 完成度真源仍只有 evaluateKickoff。
    const projectKickoffAnnounceRoute = /^\/api\/projects\/([^/]+)\/kickoff\/announce$/.exec(pathname);
    if (projectKickoffAnnounceRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "kickoff/announce 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectKickoffAnnounceRoute[1]));
      // 每次现算（与 GET /kickoff 同一份自检数据源），保证「投出去的条目数 = 配置页未完成项数」。
      const settings = store.getProjectSettings(project.id);
      const facts = collectKickoffFacts(project.workspacePath ?? null);
      const report = evaluateKickoff({
        files: facts.files,
        settings,
        custom: { reviewerRole: hasReviewerRole(settings?.teamTemplate), engineerExecutor: hasEngineerExecutor(settings?.teamTemplate) },
      });
      const gaps = collectGaps(report);
      // 卡 `-230`：同一次聚合出**结构化 todolist**（一步一条、依赖顺序、每条带可执行判据）。
      const todos = buildKickoffTodos({ project, gaps });
      // 卡 `t20`（需求 `R170`）：缺口注入必须带「关联需求」—— 否则执行侧建的卡会被归因门拒（EXECUTION_NOT_ATTRIBUTED）。
      // 候选只取**本项目未关闭**的条目：已关闭的条目建出来的卡同样过不了归因门（等价于未归属）。
      const requirements = store
        .listRequirementItems({ projectId: project.id })
        .filter((it) => it.status !== "closed")
        .map((it) => ({ identifier: it.identifier, title: it.title }));
      // 显式指定的那条要**先校验再拼正文**：不存在的引用不得静默降级成「未指定」（那会建出一堆无归属的卡）。
      let requirement = null;
      const requirementRef = body.requirement == null ? "" : String(body.requirement).trim();
      if (requirementRef !== "") {
        // 卡 `-234`：本路由一定知道项目 ⇒ 简写 `R170` 按本项目解析。
        const item = store.requireRequirementItemRef(requirementRef, { projectId: project.id });   // 不存在 ⇒ REQUIREMENT_NOT_FOUND
        if (item.projectId !== project.id) {
          throw new TbError("REQUIREMENT_NOT_FOUND", `需求条目不属于本项目：${requirementRef}`, { ref: requirementRef, projectId: project.id });
        }
        requirement = { identifier: item.identifier, title: item.title };
      }
      const prompt = buildGapPrompt({ project, gaps, todos, requirement, requirements });
      const summary = { step: gaps.step, done: gaps.done, total: gaps.total, count: gaps.items.length, todos: todos.length };
      const sid = body.sessionId ? String(body.sessionId) : (project.initialSessionId ?? null);
      if (!sid) throw new TbError("NO_MAIN_SESSION", "该项目还没有主会话：先在开局流程绑主会话，或用 body.sessionId 指定", { projectId: project.id, gaps: summary, todos, prompt, requirement, requirements });
      const hostPort = store.hostSessionPort;
      if (!hostPort || typeof hostPort.sendPrompt !== "function") {
        // 与本文件 split-ask 同口径：投不进去也要给人能做的事 —— 正文原样回带（前端据此降级，不得谎称已投递）。
        // 新增 host-unavailable 投递点须同步校准 `tests/host-gate.test.mjs` 的计数（守卫按该字面量出现次数钉住）。
        return { status: 200, payload: { project: project.id, sessionId: sid, delivered: false, reason: "host-unavailable", hostCapabilities: null, nextAction: HOST_UNAVAILABLE_NEXT, gaps: summary, todos, prompt, requirement, requirements, block: prompt } };
      }
      let sent = null;
      try { sent = await hostPort.sendPrompt(sid, prompt); } catch (e) { sent = { sent: false, reason: e?.message ?? "error" }; }
      const delivered = Boolean(sent?.sent ?? sent?.delivered);
      try {
        store.recordAudit({ actor: body.actor ?? "board", action: "kickoff-announce", target: project.id, allowed: delivered, reason: delivered ? "delivered" : (sent?.reason ?? "delivery-failed"), detail: `session=${sid} gaps=${gaps.items.length} checks=${gaps.done}/${gaps.total} steps=${gaps.step}` });
      } catch { /* 审计失败不阻断投递结论（投递已生效时谎报失败会诱发重复注入） */ }
      return { status: 200, payload: { project: project.id, sessionId: sid, delivered, reason: delivered ? null : (sent?.reason ?? "delivery-failed"), gaps: summary, todos, prompt, requirement, requirements, block: prompt } };
    }
    // 项目设置（FR-56）：项目环境约束 + agent 执行团队模板
    const projectSettingsRoute = /^\/api\/projects\/([^/]+)\/settings$/.exec(pathname);
    if (projectSettingsRoute) {
      const project = store.requireProject(decodeURIComponent(projectSettingsRoute[1]));
      if (method === "GET") return { status: 200, payload: store.getProjectSettings(project.id) };
      if (method === "PUT" || method === "POST") {
        // FR-50 残留：保存前过**模板质量门**（与建队同口径，均在**写库之前**，被拒则设置保持原样）。
        //   · 已配置 roles ⇒ 走与 `POST /api/teams` 完全同一道门 `assertTeamTemplate({ roles, qualityGates })`；
        //   · 未传 / 空 roles ⇒ **保持既有含义**（允许只改 engine / executionTeam / envConfig 等），
        //     此时仍校验质量门（未配置放行；已配置但越界 ⇒ INVALID_TEAM_TEMPLATE / quality-gate-unknown）。
        if (body.teamTemplate !== undefined && body.teamTemplate !== null) {
          const tpl = body.teamTemplate;
          const roles = Array.isArray(tpl?.roles) ? tpl.roles : [];
          if (roles.length) assertTeamTemplate({ roles, qualityGates: tpl?.qualityGates });
          else assertQualityGates({ qualityGates: tpl?.qualityGates });
        }
        // P5 档 C（卡 `-210`）：`flowInjectPolicy` 是**切换注入行为**的配置 ⇒ 写前校验（非法值不落库）。
        // 未传 = 保持不变（老前端 / 只改 envConfig 的调用方零影响）。
        let flowInjectPolicy;
        if (body.flowInjectPolicy !== undefined) flowInjectPolicy = normalizeFlowInjectPolicy(body.flowInjectPolicy, { strict: true });
        const saved = store.saveProjectSettings(project.id, { envConfig: body.envConfig, teamTemplate: body.teamTemplate, loop: body.loop, flowInjectPolicy });
        return { status: 200, payload: saved };
      }
      throw new TbError("USAGE_ERROR", "settings 仅支持 GET 或 PUT");
    }
    // 开局注入（P5 档 C · 卡 `-210`）：档 C 的**人工出口**（`tb-flow inject --session`）+ 审计查询。
    // 内容与自动注入**共用** `src/core/flow-inject.mjs`（同一个 `buildFlowBlock()`）—— 本文件不复制正文。
    const projectFlowRoute = /^\/api\/projects\/([^/]+)\/flow\/(inject|injections)$/.exec(pathname);
    if (projectFlowRoute) {
      const project = store.requireProject(decodeURIComponent(projectFlowRoute[1]));
      const action = projectFlowRoute[2];
      const configuredPolicy = store.getProjectSettings(project.id).flowInjectPolicy ?? "off";
      if (action === "injections") {
        if (method !== "GET") throw new TbError("USAGE_ERROR", "flow/injections 仅支持 GET");
        const rows = store.listFlowInjections({ projectId: project.id, sessionId: searchParams.get("sessionId") ?? undefined });
        return { status: 200, payload: { projectId: project.id, policy: configuredPolicy, injections: rows } };
      }
      if (method !== "POST") throw new TbError("USAGE_ERROR", "flow/inject 仅支持 POST");
      const sessionId = String(body.sessionId ?? "").trim();
      if (!sessionId) throw new TbError("USAGE_ERROR", "缺 sessionId：要投进哪个会话（tb-flow inject --session <id>）");
      // 角色：显式优先；不传就按「是不是项目主会话」推（推错只会少注，不会把完整版塞进执行会话）。
      const role = body.role === undefined || body.role === null || String(body.role).trim() === ""
        ? (sessionId === project.initialSessionId ? "main" : "exec")
        : String(body.role).trim();
      if (!FLOW_INJECT_ROLES.includes(role)) {
        throw new TbError("USAGE_ERROR", `role 只能是 ${FLOW_INJECT_ROLES.join(" / ")}`, { role });
      }
      const port = store.hostSessionPort;
      // 人工一次性投递：审计记 `manual`（显式绕过 `off`，但**子 agent 仍不注入** —— 硬规则不因人工放开）。
      const result = await injectFlow({
        store,
        deliver: (sid, text) => (port && typeof port.sendPrompt === "function"
          ? port.sendPrompt(sid, text)
          : Promise.resolve({ sent: false, reason: "host-unavailable" })),
        projectId: project.id,
        sessionId,
        role,
        policy: FLOW_INJECT_MANUAL,
        source: body.source ?? "api",
      });
      if (!result.injected) {
        return { status: 200, payload: {
          delivered: false, sessionId, role, policy: result.policy, reason: result.reason,
          nextAction: result.reason === "host-unavailable" ? HOST_UNAVAILABLE_NEXT : null,
          // 投不进去也要给出人能做的事：正文原样回带，手工粘贴即可（与本文件 split-ask 同口径）。
          prompt: result.text ?? null, digest: result.digest ?? null, chars: result.chars ?? 0,
        } };
      }
      try {
        store.recordAudit({
          actor: "board", action: "flow-inject", target: project.id, allowed: true, reason: role,
          detail: JSON.stringify({ sessionId, policy: result.policy, version: result.version, digest: result.digest, chars: result.chars, source: result.source }),
        });
      } catch { /* 审计失败不影响投递结论（投递已生效，谎报失败会诱发重复注入） */ }
      return { status: 200, payload: {
        delivered: true, sessionId, role, policy: result.policy, version: result.version,
        contractVersion: result.contractVersion, digest: result.digest, chars: result.chars,
        injection: {
          id: result.injectionId, projectId: project.id, sessionId, policy: result.policy,
          contractVersion: result.contractVersion, digest: result.digest, injectedAt: result.injectedAt,
        },
        auditRecorded: result.auditRecorded, source: result.source,
      } };
    }
    // 项目级机器规范（卡 `-216` / 需求 `R160`）：看板到底读的是哪份、要不要生成 / 恢复副本。
    const projectNormsRoute = /^\/api\/projects\/([^/]+)\/norms$/.exec(pathname);
    if (projectNormsRoute) {
      const project = store.requireProject(decodeURIComponent(projectNormsRoute[1]));
      const workspacePath = project.workspacePath ?? null;
      if (method === "GET") {
        return { status: 200, payload: normsView({ packagedDir: PACKAGED_NORMS_DIR, workspacePath }) };
      }
      if (method === "POST") {
        const action = String(body.action ?? "materialize");
        if (action !== "materialize" && action !== "reset") throw new TbError("USAGE_ERROR", "action 只支持 materialize / reset");
        const out = materializeProjectNorms({ packagedDir: PACKAGED_NORMS_DIR, workspacePath, overwrite: action === "reset" });
        try {
          store.recordAudit({
            actor: body.actor ?? "human", action: `norms-${action}`, target: project.id, allowed: true,
            reason: out.dir, detail: JSON.stringify({ written: out.written, kept: out.kept }),
          });
        } catch { /* 审计失败不影响复制结果 */ }
        return { status: 200, payload: { ...out, view: normsView({ packagedDir: PACKAGED_NORMS_DIR, workspacePath }) } };
      }
      throw new TbError("USAGE_ERROR", "norms 仅支持 GET 或 POST（POST body.action = materialize | reset）");
    }
    // 项目级**人读**文档位置（卡 `-220` / 需求 `R161`）：包内默认 / 项目存放 / 生效来源 —— 可查、可看、可改。
    // 与 `norms` 分开：这里改文档**不影响契约**（契约只吃 `spec/norms/`），所以别做成同一张卡。
    const projectDocsRoute = /^\/api\/projects\/([^/]+)\/docs$/.exec(pathname);
    if (projectDocsRoute) {
      const project = store.requireProject(decodeURIComponent(projectDocsRoute[1]));
      const workspacePath = project.workspacePath ?? null;
      const overrideDir = store.getProjectSettings(project.id)?.envConfig?.docsDir ?? null;
      const view = () => docsView({ packagedDir: PACKAGED_DOCS_DIR, workspacePath, overrideDir });
      if (method === "GET") {
        const file = searchParams.get("file");
        // ?file= 只读「看一眼」：路径按**生效目录**解析（有副本读副本，没有读包内）。
        if (file) {
          const cur = view();
          return { status: 200, payload: { ...readDocFile(cur.effective.dir, file), source: cur.effective.source, dir: cur.effective.dir } };
        }
        return { status: 200, payload: view() };
      }
      if (method === "POST") {
        const action = String(body.action ?? "materialize");
        if (action !== "materialize" && action !== "reset") throw new TbError("USAGE_ERROR", "action 只支持 materialize / reset");
        const out = materializeProjectDocs({ packagedDir: PACKAGED_DOCS_DIR, workspacePath, overrideDir, overwrite: action === "reset" });
        try {
          store.recordAudit({
            actor: body.actor ?? "human", action: `docs-${action}`, target: project.id, allowed: true,
            reason: out.dir, detail: JSON.stringify({ written: out.written, kept: out.kept }),
          });
        } catch { /* 审计失败不影响复制结果 */ }
        return { status: 200, payload: { ...out, view: view() } };
      }
      if (method === "PUT") {
        // 改存放位置：空 / null ⇒ 恢复默认（删 docsDir 键，不留空串歧义）。
        const next = body.dir;
        if (next !== undefined && next !== null && typeof next !== "string") throw new TbError("USAGE_ERROR", "dir 必须是字符串或 null");
        const current = store.getProjectSettings(project.id).envConfig ?? {};
        const envConfig = { ...current };
        if (next === undefined || next === null || String(next).trim() === "") delete envConfig.docsDir;
        else envConfig.docsDir = String(next).trim();
        // 写前先解析一遍：相对路径无工作区时会抛 WORKSPACE_MISSING —— 在写库**之前**拦，避免存进一个用不了的配置。
        const after = docsView({ packagedDir: PACKAGED_DOCS_DIR, workspacePath, overrideDir: envConfig.docsDir ?? null });
        store.saveProjectSettings(project.id, { envConfig });
        try {
          store.recordAudit({
            actor: body.actor ?? "human", action: "docs-set-dir", target: project.id, allowed: true,
            reason: after.project.dir, detail: JSON.stringify({ override: envConfig.docsDir ?? null, isDefault: !envConfig.docsDir }),
          });
        } catch { /* 审计失败不影响保存 */ }
        return { status: 200, payload: docsView({ packagedDir: PACKAGED_DOCS_DIR, workspacePath, overrideDir: envConfig.docsDir ?? null }) };
      }
      throw new TbError("USAGE_ERROR", "docs 仅支持 GET / POST(materialize|reset) / PUT(dir)");
    }
    // 卡 `-293`（需求 `R197`）· **只读**查看项目工作区里的一个文件（执行记录里的「可检验引用」点开即读）。
    //
    // 只读边界（三条，硬约束）：
    //   · **端点只读**：只 GET；不写库、不写审计、不改文件、不建会话；
    //   · **不做任意路径读取**：路径必须落在该项目 `workspacePath` 内（`..` 穿越 / 绝对路径越界 /
    //     符号链接逃逸各自一个错误码，见 `resolveWorkspaceFile` 的三道闸）；
    //   · **不落盘**：超上限与二进制一律**拒**（不截断 —— 半截文件比读不到更容易误导人）。
    //
    // `?open=1` 是**可选**的宿主「打开文件」尝试（让 DSH 自己开文件/编辑器）；
    // 探不到能力就如实回 `opened:false` + 原因，前端据此降级到抽屉内只读查看器（不臆造成功）。
    const projectFileRoute = /^\/api\/projects\/([^/]+)\/file$/.exec(pathname);
    if (projectFileRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "file 仅支持 GET（只读端点）");
      const project = store.requireProject(decodeURIComponent(projectFileRoute[1]));
      const opened = resolveWorkspaceFile({
        workspacePath: project.workspacePath ?? null,
        relPath: searchParams.get("path") ?? "",
      });
      const hostOpen = searchParams.get("open") === "1"
        ? await tryHostOpenFile(store, opened.absPath)
        : { attempted: false, opened: false, via: null, reason: "not-requested" };
      return { status: 200, payload: { ...opened, hostOpen } };
    }
    // 会话 ↔ 项目关联（FR-63）：列出 / 申请 / 批准
    const projectAgentTeamsRoute = /^\/api\/projects\/([^/]+)\/agent-teams$/.exec(pathname);
    if (projectAgentTeamsRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "agent-teams 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectAgentTeamsRoute[1]));
      // 只列"本项目主会话自身"的团队：官方（队长=主会话）+ 第三方（captainSessionId == 主会话）
      const thirdParty = await scanAgentTeams(project.workspacePath, { mainSessionId: project.initialSessionId ?? null });
      return { status: 200, payload: { mainSessionId: project.initialSessionId ?? null, teams: [OFFICIAL_TEAM, ...thirdParty], count: 1 + thirdParty.length } };
    }
    // 团队任务 ↔ 看板卡映射（卡 `-247` · 需求 `R178` ④）：**只读同步器**。
    // 插件侧 `.agent-teams/<team>/team.json` 的任务只有自己的 t-id、没有卡号字段 ⇒ 映射由
    // 「项目自有卡号在团队任务文本里全词命中」推导，附命中字段与片段。
    // **不写 team_tasks、不改 .agent-teams/**（写进去会踩 `team_tasks_active_lock` 把看板卡锁死）。
    const projectTeamBridgeRoute = /^\/api\/projects\/([^/]+)\/team-bridge$/.exec(pathname);
    if (projectTeamBridgeRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "team-bridge 仅支持 GET（只读同步器）");
      const project = store.requireProject(decodeURIComponent(projectTeamBridgeRoute[1]));
      const teams = await readPluginTeams(project.workspacePath ?? null);
      const cards = store.listTasks({ projectId: project.id }).map((task) => ({
        id: task.id,
        identifier: task.identifier,
        title: task.title,
        status: task.status,
      }));
      const { rows, unmapped, stats } = buildCardTaskMap({ cards, teams });
      return {
        status: 200,
        payload: {
          mode: BRIDGE_MODE,
          policy: BRIDGE_POLICY,
          policyTitle: BRIDGE_POLICY_TITLE,
          projectId: project.id,
          workspacePath: project.workspacePath ?? null,
          mainSessionId: project.initialSessionId ?? null,
          teams: teams.map(slimPluginTeam),
          mappings: rows,
          unmapped,
          stats,
        },
      };
    }
    const projectSessionsRoute = /^\/api\/projects\/([^/]+)\/sessions$/.exec(pathname);
    if (projectSessionsRoute) {
      const project = store.requireProject(decodeURIComponent(projectSessionsRoute[1]));
      if (method !== "GET") throw new TbError("USAGE_ERROR", "sessions 仅支持 GET");
      // FR-84：每条绑定附**存活徽标**，并单列主会话（失效时前端可一键重建）。
      const rows = store.listProjectSessions(project.id);
      const sessions = [];
      for (const row of rows) sessions.push({ ...row, liveness: await sessionStateOf(row.sessionId) });
      const mainSessionId = project.initialSessionId ?? null;
      const main = mainSessionId ? { sessionId: mainSessionId, role: "main", liveness: await sessionStateOf(mainSessionId) } : null;
      // 卡 `-263`（需求 `R187`）· **执行会话**：按 `tasks.session_id` 聚合的「正在干本项目卡」的会话。
      // 这是**只读派生**行（与上面 `sessions` 的批准记录不同源），所以：
      //   · 已经在主会话/批准列表里的，不再重复列（同一会话一行，避免「一处两条」）；
      //   · 不给「解除」入口 —— 它的生命周期由任务状态决定（done/canceled 自动收回）；
      //   · 明写 `derived:true`，前端据此标注来源，不要让人误以为是「批准过」。
      const covered = new Set([mainSessionId, ...rows.map((r) => r.sessionId)].filter(Boolean));
      const executors = [];
      for (const ex of store.listExecutorSessions(project.id)) {
        if (covered.has(ex.sessionId)) continue;
        executors.push({ ...ex, derived: true, liveness: await sessionStateOf(ex.sessionId) });
      }
      return { status: 200, payload: { sessions, main, executors, staleMain: Boolean(main && main.liveness.exists === false) } };
    }
    // 卡 `-264`（需求 `R188`）· **派发目标预览**（只读，不建会话、不投递）。
    // 用途：抽屉「下一步」区在点「启动执行」之前就告诉人「这条会交给谁」——
    //   reuse  ⇒ 复用它（已绑定本项目的空闲会话）
    //   create-and-authorize ⇒ 没有可用绑定会话，点了会新建一条并**首次授权**
    // 判据与 `/execute` 共用 `pickDispatchTarget`（**不写第二份**，避免「预览说 A、执行做 B」）。
    const projectDispatchTargetRoute = /^\/api\/projects\/([^/]+)\/dispatch-target$/.exec(pathname);
    if (projectDispatchTargetRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "dispatch-target 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectDispatchTargetRoute[1]));
      const port = store.hostSessionPort;
      if (!port?.available) {
        return {
          status: 200,
          payload: {
            projectId: project.id, decision: "degraded", target: null, candidates: [],
            reason: "host-session-unavailable", hostAvailable: false,
          },
        };
      }
      const picked = await pickDispatchTarget(store, project.id, { sessionStateOf, sessionOriginOf });
      return { status: 200, payload: { projectId: project.id, ...picked, hostAvailable: true } };
    }
    // 卡 `-311`（需求 `R203`）· **主会话健康度**（只读）：把已探到的读数翻译成一条可判定结论。
    // 只读三件事：sessionStateOf / sessionOriginOf / listGovernanceAudit（历史接任记录）。
    // **不建会话、不投递、不写库** —— 它只把「为什么坏」和「下一步点哪里」摆到人面前。
    const mainSessionHealthRoute = /^\/api\/projects\/([^/]+)\/main-session\/health$/.exec(pathname);
    if (mainSessionHealthRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "main-session/health 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(mainSessionHealthRoute[1]));
      const mainSessionId = project.initialSessionId ?? null;
      const liveness = mainSessionId ? await sessionStateOf(mainSessionId) : null;
      const origin = mainSessionId ? await sessionOriginOf(mainSessionId, project) : null;
      const health = evaluateMainSessionHealth({ mainSessionId, liveness, origin, workspacePath: project.workspacePath ?? null });
      // 历史：治理审计里最近的「升级盖绑」记录（只读），供面板显示「前任主会话」。
      let history = [];
      try {
        history = store.listGovernanceAudit({ action: "promote-main-session" })
          .filter((a) => a.target === project.id)
          .slice(-5)
          .reverse()
          .map((a) => {
            let d = null;
            try { d = a.detail ? JSON.parse(a.detail) : null; } catch { d = null; }
            return { at: a.at ?? null, from: d?.before ?? null, to: d?.after ?? null, actor: a.actor ?? null, reason: a.reason ?? null };
          });
      } catch { history = []; }
      return { status: 200, payload: { projectId: project.id, mainSessionId, workspacePath: project.workspacePath ?? null, health, origin, history } };
    }
    // FR-84 补口（2026-10-22）· **本工作区已有会话**候选列表。
    // 用途：宿主**建会话**能力不可用时（实例未加载宿主 shim → `create()` 抛
    // "Agent preset binding requires a scoped context"），「重建并绑定项目主会话」这条路会**彻底走不通**，
    // 而**改绑一个本工作区已有会话**完全不需要建会话 —— 这是接续流程的保底出口。
    const projectSessionCandidatesRoute = /^\/api\/projects\/([^/]+)\/sessions\/candidates$/.exec(pathname);
    if (projectSessionCandidatesRoute) {
      const project = store.requireProject(decodeURIComponent(projectSessionCandidatesRoute[1]));
      if (method !== "GET") throw new TbError("USAGE_ERROR", "candidates 仅支持 GET");
      const want = project.workspacePath ?? null;
      const port = store.hostSessionPort;
      const base = { projectId: project.id, workspacePath: want, current: project.initialSessionId ?? null, candidates: [] };
      if (!port || typeof port.listSessions !== "function") {
        return { status: 200, payload: { ...base, source: "unavailable", total: 0, reason: "host-cannot-list-sessions" } };
      }
      let res = null;
      try { res = await port.listSessions({ cwd: want ?? undefined }); }
      catch (error) { return { status: 200, payload: { ...base, source: "error", total: 0, reason: error?.code ?? String(error?.message ?? error) } }; }
      const all = Array.isArray(res?.sessions) ? res.sessions : [];
      const candidates = [];
      for (const row of all.slice(0, 50)) {
        candidates.push({
          sessionId: row.sessionId,
          title: row.title ?? null,
          updatedAt: row.updatedAt ?? null,
          cwd: row.cwd ?? null,
          isCurrent: row.sessionId === (project.initialSessionId ?? null),
          liveness: await sessionStateOf(row.sessionId),
        });
      }
      return { status: 200, payload: { ...base, source: res?.source ?? "unknown", reason: res?.reason ?? null, total: all.length, candidates } };
    }
    // 卡 `-311`（需求 `R203`）· **升级盖绑**：把一条普通会话接为项目主会话，并接续原主会话。
    //
    // 与既有 sessions/rebind?sessionId= 的区别（不重复实现，只补三件事）：
    //   ① 记进 project_sessions（approved）—— 否则新主会话在配置页里「身份不明」；
    //   ② 投递一段接任说明（原主会话 / 接任时间 / 缘由），让新会话知道自己是接续来的；
    //   ③ 审计 promote-main-session（before / after / 交接结果），投递失败**只回报不抛**。
    const projectPromoteRoute = /^\/api\/projects\/([^/]+)\/sessions\/promote$/.exec(pathname);
    if (projectPromoteRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "promote 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectPromoteRoute[1]));
      const confirmed = body.confirm === true || searchParams.get("confirm") === "1";
      if (!confirmed) return { status: 200, payload: { promoted: false, reason: "confirm-required", projectId: project.id, current: project.initialSessionId ?? null } };
      const target = String(body.sessionId ?? searchParams.get("session") ?? "").trim();
      if (!target) throw new TbError("USAGE_ERROR", "必须提供 sessionId");
      const before = project.initialSessionId ?? null;
      if (before && before === target) throw new TbError("MAIN_SESSION_UNCHANGED", `该会话已经是本项目主会话：${target}`);
      const port = store.hostSessionPort;
      if (!port || typeof port.sessionExists !== "function") throw new TbError("HOST_UNAVAILABLE", "宿主不支持校验会话：无法升级盖绑");
      const existsRes = await port.sessionExists(target);
      if (existsRes?.exists === false) throw new TbError("SESSION_NOT_FOUND", "该会话在本机不存在：不能升级为主会话", { sessionId: target });
      let origin = null;
      if (typeof port.sessionOrigin === "function") { try { origin = await port.sessionOrigin(target); } catch { origin = null; } }
      const want = project.workspacePath ?? null;
      const got = origin?.cwd ?? null;
      const mismatch = Boolean(want && got && got !== want);
      if (mismatch && body.force !== true) {
        throw new TbError("SESSION_OTHER_WORKSPACE", `该会话属于另一个工作区：${got}（本项目工作区 ${want}）→ 默认拒绝；确要升级请显式 force`, { sessionId: target, cwd: got, workspacePath: want });
      }
      const previousHealth = before
        ? evaluateMainSessionHealth({ mainSessionId: before, liveness: await sessionStateOf(before), origin: await sessionOriginOf(before, project), workspacePath: want })
        : null;
      const approved = store.approveSessionAssociation(project.id, target);
      const rb = store.rebindInitialSession(project.id, target);
      let handover = { delivered: false, reason: "not-requested" };
      if (body.handover !== false) {
        const text = buildMainHandoverPrompt({ project: rb.project, before, after: rb.after, previousHealth, cwd: got, extra: body.handoverText });
        if (typeof port.sendPrompt === "function") {
          try { const r = await port.sendPrompt(rb.after, text); handover = { delivered: Boolean(r?.sent), reason: r?.sent ? null : (r?.reason ?? "send-failed") }; }
          catch (error) { handover = { delivered: false, reason: error?.code ?? String(error?.message ?? error) }; }
        } else { handover = { delivered: false, reason: "host-cannot-send-prompt" }; }
      }
      const auditId = store.recordAudit({
        actor: body.actor ?? "board", action: "promote-main-session", target: project.id, allowed: true,
        reason: mismatch ? "force-other-workspace" : "promote",
        detail: JSON.stringify({ before, after: rb.after, former: before, previousStatus: previousHealth?.status ?? null, cwd: got, mismatch, approved: approved.status, handoverDelivered: handover.delivered, handoverReason: handover.reason }),
      });
      emit("project.updated", { projectId: project.id, initialSessionId: rb.after });
      return { status: 200, payload: { promoted: true, projectId: project.id, before, after: rb.after, former: before, previousStatus: previousHealth?.status ?? null, approved: approved.status, handover, auditId } };
    }
    // FR-84：重建并重绑项目主会话（需 confirm；成功后投递 FR-61 开局提示词并写审计）。
    const projectRebindRoute = /^\/api\/projects\/([^/]+)\/sessions\/rebind$/.exec(pathname);
    if (projectRebindRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "rebind 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectRebindRoute[1]));
      const confirmed = body.confirm === true || searchParams.get("confirm") === "1";
      if (!confirmed) return { status: 200, payload: { rebound: false, reason: "confirm-required", projectId: project.id, current: project.initialSessionId ?? null } };
      const port = store.hostSessionPort;
      // FR-84 补口（2026-10-22）· **改绑已有会话**（`sessionId` 显式给出时走这条，**不新建会话**）：
      // 真机现场：`:3080` 实例未加载宿主 shim 时 `createSession()` 必抛错 ⇒「重建并绑定项目主会话」点不通，
      // 而项目主会话指针又指着**另一个工作区**的旧会话 ⇒ 用户「从任务台回不到项目主会话」。
      // 改绑路径的前提校验一条都不能省：**必须先探活**（不存在不让绑），**必须校验工作区归属**
      //（指向别的工作区的会话正是本补口要修的病根，默认拒绝，`force:true` 才放行）。
      const explicitSessionId = body.sessionId ?? searchParams.get("session") ?? null;
      if (explicitSessionId) {
        if (!port || typeof port.sessionExists !== "function") throw new TbError("HOST_UNAVAILABLE", "宿主不支持校验会话：无法改绑主会话");
        const existsRes = await port.sessionExists(explicitSessionId);
        if (existsRes?.exists === false) {
          throw new TbError("SESSION_NOT_FOUND", "该会话在本机不存在：不能绑定为项目主会话", { sessionId: explicitSessionId });
        }
        let origin = null;
        if (typeof port.sessionOrigin === "function") { try { origin = await port.sessionOrigin(explicitSessionId); } catch { origin = null; } }
        const want = project.workspacePath ?? null;
        const got = origin?.cwd ?? null;
        const mismatch = Boolean(want && got && got !== want);
        if (mismatch && body.force !== true) {
          throw new TbError("SESSION_OTHER_WORKSPACE", `该会话属于另一个工作区：${got}（本项目工作区 ${want}）→ 默认拒绝改绑；确要改绑请显式 force`, { sessionId: explicitSessionId, cwd: got, workspacePath: want });
        }
        // 2026-10-23 用户命名约束（口径 2 后半）：**重绑**的主会话名后跟备注「重绑」。
        // 只改该会话标题（用户可见），不动它的历史；拿不到确认就如实回报，不谎报。
        // FR-95 补口（2026-10-26）：把**算出来的名字**一并回包（`sessionName`），前端才能如实显示
        // 「已命名《…》」或「⚠ 会话名未生效（原因）」—— 此前 API 回了 titleApplied，但**没有任何界面展示它**，
        // 改名失败时用户看不到半点提示（「如实回报」断在最后一跳）。
        const boundSessionName = projectMainSessionTitle(project.name, { note: "重绑" });
        let titleApplied2 = null; let titleReason2 = null;
        if (typeof port.renameSession === "function") {
          try {
            const named = await port.renameSession(explicitSessionId, boundSessionName);
            titleApplied2 = Boolean(named?.renamed);
            titleReason2 = named?.renamed ? null : (named?.reason ?? "rename-failed");
          } catch (error) { titleApplied2 = false; titleReason2 = error?.code ?? String(error?.message ?? error); }
        }
        const rbExisting = store.rebindInitialSession(project.id, explicitSessionId);
        let openingDelivered2 = false; let deliveryReason2 = null;
        // 该会话通常**已有历史** ⇒ 默认不投递开局提示词（避免往用户的历史会话里塞指令）；要投递须显式 deliverOpening:true。
        if (body.deliverOpening === true && typeof port.sendPrompt === "function") {
          try { const r = await port.sendPrompt(explicitSessionId, buildOpeningPrompt(rbExisting.project)); openingDelivered2 = Boolean(r?.sent); deliveryReason2 = r?.reason ?? null; }
          catch (error) { deliveryReason2 = error?.code ?? String(error?.message ?? error); }
        }
        const auditId2 = store.recordAudit({ actor: "board", action: "rebind-initial-session", target: project.id, allowed: true, reason: "bind-existing", detail: JSON.stringify({ before: rbExisting.before, after: rbExisting.after, mode: "bind-existing", cwd: got, mismatch, openingDelivered: openingDelivered2, deliveryReason: deliveryReason2, titleApplied: titleApplied2, titleReason: titleReason2 }) });
        emit("project.updated", { projectId: project.id, initialSessionId: rbExisting.after });
        return { status: 200, payload: { rebound: true, mode: "bind-existing", projectId: project.id, before: rbExisting.before, after: rbExisting.after, cwd: got, mismatch, openingDelivered: openingDelivered2, deliveryReason: deliveryReason2, titleApplied: titleApplied2, titleReason: titleReason2, sessionName: boundSessionName, auditId: auditId2 } };
      }
      if (!port || typeof port.createSession !== "function") throw new TbError("HOST_UNAVAILABLE", "宿主不支持建会话：无法重建主会话");
      // FR-84 修复（2026-10-19）：把**项目自己的工作区**传给宿主，否则新会话落在 dsh 进程目录上，
      // 「重建并绑定」之后**仍会被归属门拦下**（项目 workspacePath ≠ 进程 cwd 时必现，见轮次记录 §十）。
      // 2026-10-23 用户命名约束（口径 2）：项目主会话统一「【项目】+ 项目名称」；
      // 本次是**重建**（此前已有指针）⇒ 名称后跟备注「重建」（口径 2 后半）。
      // FR-95 补口（2026-10-26）：名字算一次、回包带上（`sessionName`），见下方同名注释。
      const mainSessionName = projectMainSessionTitle(project.name, { note: project.initialSessionId ? "重建" : null });
      const created = await port.createSession({
        cwd: project.workspacePath ?? undefined,
        title: mainSessionName,
        // P5 档 C（卡 `-210`）：声明角色 —— 只有 `main` 才吃「完整版装载块」。
        role: "main",
        projectId: project.id,
      });
      const sessionId = created?.sessionId ?? null;
      if (!sessionId) throw new TbError("SESSION_CREATE_FAILED", "宿主未能创建会话", { reason: created?.reason ?? null, detail: created?.detail ?? null });
      // 卡 `-306`（R183）：**落指针前再验一次**。真机事故：宿主建会话失败后回落成裸会话 `session-1`，
      // 这里照旧写了指针 ⇒ 看板报「重建成功」、实际指着一个打不开的会话。插件侧已改成失败返回 null，
      // 但这一层是**写用户数据前的最后一道**，不能只依赖上游自觉。
      if (typeof port.sessionExists === "function") {
        let verify = null;
        try { verify = await port.sessionExists(sessionId); } catch { verify = null; }
        if (verify?.exists === false) {
          throw new TbError(
            "SESSION_CREATE_UNVERIFIED",
            `新建会话 ${sessionId} 在本机不存在（宿主可能回落成了裸会话）→ **主会话指针未被改写**`,
            { sessionId, reason: created?.reason ?? null, detail: created?.detail ?? null },
          );
        }
      }
      // FR-84 补口（2026-10-23）· **建完必须验工作区**：宿主若忽略 `cwd`（或本 DSH 实例的工作区与项目不一致），
      // 新会话会落在**进程目录**上 —— 此时若照旧写回指针，用户会得到「重建了还是说工作区不对」的**静默错绑**。
      // 现在改成**如实失败**：报出两个路径、不改写主会话指针（新会话留在磁盘上，不删除、不引用）。
      const createdOrigin = await sessionOriginOf(sessionId, project);
      if (createdOrigin.mismatch === true) {
        throw new TbError(
          "SESSION_WORKSPACE_MISMATCH",
          `新建的会话落在 ${createdOrigin.cwd}，而本项目工作区是 ${project.workspacePath} → 宿主未按工作区建会话（当前 DSH 实例的工作区与该项目不一致）。**主会话指针未被改写**。请改用「改绑到本工作区已有会话」；或在 ${project.workspacePath} 下另起一个 DSH 实例再来接续。`,
          { sessionId, cwd: createdOrigin.cwd, workspacePath: project.workspacePath, projectId: project.id },
        );
      }
      const rb = store.rebindInitialSession(project.id, sessionId);
      let openingDelivered = false; let deliveryReason = null;
      if (typeof port.sendPrompt === "function") {
        try { const r = await port.sendPrompt(sessionId, buildOpeningPrompt(rb.project)); openingDelivered = Boolean(r?.sent); deliveryReason = r?.reason ?? null; }
        catch (error) { deliveryReason = error?.code ?? String(error?.message ?? error); }
      }
      const auditId = store.recordAudit({ actor: "board", action: "rebind-initial-session", target: project.id, allowed: true, reason: "rebind", detail: JSON.stringify({ before: rb.before, after: rb.after, openingDelivered, deliveryReason, titleApplied: created?.titleApplied ?? null, titleReason: created?.titleReason ?? null }) });
      emit("project.updated", { projectId: project.id, initialSessionId: rb.after });
      return { status: 200, payload: { rebound: true, mode: "create", projectId: project.id, before: rb.before, after: rb.after, openingDelivered, deliveryReason, titleApplied: created?.titleApplied ?? null, titleReason: created?.titleReason ?? null, sessionName: mainSessionName, auditId } };
    }
    // FR-84 补口（2026-10-23）· **任务级接续会话改指**。
    // 病根：任务级 `session_id` 指向别的工作区（实测 `cwd="/"`）时，抽屉会一直报归属门，
    // 而既有动作只有「重建并绑定项目主会话」——它只改**项目**指针，**改不动任务级引用** ⇒ 修不好。
    // 本端点把这张任务的接续会话改指到**项目主会话**（或显式给出的会话），并且**先验工作区**：
    // 目标会话归属不对就如实拒绝（不制造第二个错绑）。只改任务引用，不碰状态/认领锁。
    const taskSessionRebindRoute = /^\/api\/tasks\/([^/]+)\/session\/rebind$/.exec(pathname);
    if (taskSessionRebindRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "session/rebind 仅支持 POST");
      const task = store.requireTaskRef(decodeURIComponent(taskSessionRebindRoute[1]));
      const confirmed = body.confirm === true || searchParams.get("confirm") === "1";
      if (!confirmed) return { status: 200, payload: { rebound: false, reason: "confirm-required", identifier: task.identifier, current: task.sessionId ?? null } };
      const project = store.getProject(task.projectId) ?? null;
      const target = body.sessionId ?? searchParams.get("session") ?? project?.initialSessionId ?? null;
      if (!target) {
        throw new TbError("NO_PROJECT_MAIN_SESSION", "该项目还没有主会话可改指：请先「重建并绑定项目主会话」", { identifier: task.identifier, projectId: task.projectId });
      }
      const port = store.hostSessionPort;
      if (port && typeof port.sessionExists === "function") {
        const existsRes = await port.sessionExists(target);
        if (existsRes?.exists === false) throw new TbError("SESSION_NOT_FOUND", "目标会话在本机不存在：不能改指", { sessionId: target });
      }
      const origin = await sessionOriginOf(target, project);
      if (origin.mismatch === true) {
        throw new TbError(
          "SESSION_OTHER_WORKSPACE",
          `目标会话属于另一个工作区：${origin.cwd}（本项目工作区 ${project?.workspacePath ?? "未知"}）→ 拒绝改指；请先「重建并绑定项目主会话」，或选一个本项目工作区内的会话`,
          { sessionId: target, cwd: origin.cwd, workspacePath: project?.workspacePath ?? null },
        );
      }
      const rb = store.rebindTaskSession(task.identifier, target);
      const auditId = store.recordAudit({
        actor: body.actor ?? "board", action: "rebind-task-session", target: rb.task.identifier, allowed: true,
        reason: "project-main", detail: JSON.stringify({ before: rb.before, after: rb.after, cwd: origin.cwd, changed: rb.changed }),
      });
      store.recordTaskEvent(rb.task.id, { type: "session_rebound", actor: body.actor ?? "board", detail: `${rb.before ?? "（空）"} → ${rb.after}` });
      emit("task.updated", { identifier: rb.task.identifier, sessionId: rb.after });
      return { status: 200, payload: { rebound: true, identifier: rb.task.identifier, before: rb.before, after: rb.after, changed: rb.changed, origin, auditId } };
    }
        const projectSessionActionRoute = /^\/api\/projects\/([^/]+)\/sessions\/(request|approve)$/.exec(pathname);
    if (projectSessionActionRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "sessions 动作仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectSessionActionRoute[1]));
      const sessionId = body.sessionId ?? searchParams.get("session");
      const result = projectSessionActionRoute[2] === "request"
        ? store.requestSessionAssociation(project.id, sessionId)
        : store.approveSessionAssociation(project.id, sessionId);
      return { status: 200, payload: result };
    }
    if (pathname === "/api/tasks") {
      if (method === "GET") {
        const tasks = store.listTasks({
          projectId: searchParams.get("project") ?? undefined,
          status: searchParams.get("status") ?? undefined,
          priority: searchParams.get("priority") ?? undefined,
          owner: searchParams.get("owner") ?? undefined,
          labels: searchParams.get("label") ?? undefined,
          // FR-26：会话归属维度（全部 / linked 已关联 / unlinked 未关联），与上面各维度取交集
          sessionScope: searchParams.get("sessionScope") ?? undefined,
          // FR-14：关键词搜索（编号 / 标题 / 描述 / 标签），与上面各维度取交集。
          // `q` 为空串 ⇒ undefined ⇒ 不搜索（清空关键词即恢复全量）；缺失同理。
          q: searchParams.get("q") || undefined,
          // FR-15：默认档＝「默认顺序」（人工拖拽 / 创建顺序），`sort=priority` 才是优先级档。
          // 此前这里缺省写死 `priority`，导致**看板永远按优先级排**、FR-11 的列内手工顺序再持久化也看不见
          // （前端从不带 `sort`）—— 两档口径与 FR-15 条款相反。缺省改回默认档，与 `cli/tb.mjs` 的
          // `options.sort ?? "created"` 同口径；显式 `sort=priority` 的调用方行为一字不变。
          sort: searchParams.get("sort") ?? "created",
        });
        // FR-75/76：按需附带"执行看护"状态（停滞 / 待决策），供看板卡片标记使用。
        if (searchParams.get("withWatchdog") === "1") {
          // FR-79：卡片只带诊断**摘要**（{count, kinds, highestSeverity}），完整列表走 /diagnostics。
          const decorated = tasks.map((t) => {
            const patch = {};
            if (t.status === "in_progress") {
              patch.watchdog = assessTaskRef(store, t.identifier);
              // 卡 `-294`（需求 `R198`）：卡片要能一眼分清「真在跑」与「**在途但无心跳**」。
              // 只给一个布尔（`unwatched`）不够 —— 人要判的是「多久没心跳」，所以整份事实一起给。
              patch.inflight = store.inflightState(t);
            }
            if (t.status === "in_progress" || t.status === "blocked" || t.status === "in_review" || t.triageAt) {
              patch.diagnostics = evaluateTaskDiagnostics(store, t).summary;
            }
            return Object.keys(patch).length ? { ...t, ...patch } : t;
          });
          return { status: 200, payload: { tasks: decorated, count: decorated.length } };
        }
        return { status: 200, payload: { tasks, count: tasks.length } };
      }
      if (method === "POST") {
        const task = store.createTask({
          projectId: body.projectId,
          title: body.title,
          description: body.description,
          // FR-94：添加任务时即记录「完成验收标准 + 复核动作」（真机反馈：便于快速复核）
          acceptance: body.acceptance,
          verifyCommand: body.verifyCommand,
          status: body.status,
          priority: body.priority,
          labels: body.labels ?? [],
          owner: body.owner,
          // P0：归因在**建卡事务内**完成。旧口径是「先建卡、再 POST /attribution」两步 ——
          // 中间任何失败都留一张无归因卡（2026-10-28 修 69 张，其中 56 张来源已不可考）。
          requirementId: body.requirementId ?? body.requirement,
          unattributedReason: body.unattributedReason,
          // P1.5：契约校验在**内核**（store）里做，门面只负责把调用方的契约原样带下去。
          contract: body.contract,
        });
        // 未归因时必须**可见**：返回体带 `attribution.warning`（CLI 侧走 stderr，Web 侧画黄条）。
        // 不写成错误是因为严格拒绝要等 P3（见 store.mjs 的 strictAttribution 注释）。
        const attribution = task.requirementId
          ? { attributed: true, requirementId: task.requirementId, warning: null }
          : {
              attributed: false,
              requirementId: null,
              warning:
                "该任务未归属需求条目：启动执行/派发团队会被归因门拒绝（EXECUTION_NOT_ATTRIBUTED）。补归因：POST /api/tasks/<ref>/attribution，或建卡时带 requirement；确实不需要归属请带 unattributedReason。",
            };
        return { status: 201, payload: { task, attribution } };
      }
      throw new TbError("USAGE_ERROR", "/api/tasks 仅支持 GET 或 POST");
    }

    // 会话存活（FR-84）：打开会话/接续前的探活；`exists:null` = 判不准（不得当作失效）。
    const sessionStateRoute = /^\/api\/sessions\/([^/]+)\/state$/.exec(pathname);
    if (sessionStateRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "sessions state 仅支持 GET");
      return { status: 200, payload: await sessionStateOf(decodeURIComponent(sessionStateRoute[1])) };
    }

    const taskRoute = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (taskRoute) {
      let ref;
      try {
        ref = decodeURIComponent(taskRoute[1]);
      } catch {
        throw new TbError("INVALID_ID", "任务引用包含非法编码");
      }
      if (method === "GET") {
        const task = store.requireTaskRef(ref);
        // FR-90：详情里直接带上「评审证据包」（自动复核结论 + 最近一条进展评论），
        // 评审人打开抽屉即可看到机器结论，而不是只看到两个按钮。
        const comments = store.listComments(task.id);
        // FR-108（卡 `-198` → 卡 `-199`）：详情带**阶段推导单一口径**（`ticketStage`，0-A1 的纯函数）。
        // 只读附加字段：不改任何既有字段语义，也不写库。
        //   · `decision` 先给 null —— `decision_log` 表属 0-C（FR-109），建表后在这里读行传进来即可；
        //   · `diagnostics` **真实求值但零写**（卡 `-199`）：抽屉的「下一步 / 看护 / 诊断」三块现在只消费
        //     这一份 `ticketStage`，不再各自去打 `/next-step` 与 `/execution`（那里一次请求算一次、还会落库）。
        //     所以这里必须把诊断算出来，否则诊断块会因为"没人再算"而永远空着。
        //     `persist:false` 保住本端点的既有不变量「详情 GET 不得有写副作用」；计数字段从**已落库行**补回
        //     （否则界面上永远显示"第 1 次"，把复发次数这条信息抹掉）。
        const evidence = typeof store.latestTaskEvidence === "function" ? store.latestTaskEvidence(task.identifier) : null;
        let sessionState = null;
        try { sessionState = store.taskSessionState(task); } catch { sessionState = null; }
        let currentRun = null;
        try { currentRun = typeof store.getCurrentRun === "function" ? store.getCurrentRun(task) : null; } catch { currentRun = null; }
        let diagnostics = [];
        try {
          const preview = evaluateTaskDiagnostics(store, task, { persist: false });
          const persisted = new Map(
            (typeof store.listTaskDiagnostics === "function" ? store.listTaskDiagnostics(task) : []).map((d) => [String(d.kind ?? ""), d]),
          );
          diagnostics = (preview.diagnostics ?? []).map((d) => {
            const prev = persisted.get(String(d.kind ?? ""));
            if (!prev) return d;
            const count = Number(prev.count ?? 0);
            return {
              ...d,
              // 计数只认已落库行：它才是"这条诊断第几次出现"的事实来源；预览恒为 1。
              count: count > 0 ? count : d.count,
              firstSeenAt: prev.firstSeenAt ?? null,
              lastSeenAt: prev.lastSeenAt ?? d.lastSeenAt,
            };
          });
        } catch { diagnostics = []; }
        // 卡 `-258`（需求 `R184`）· 抽屉「执行记录」聚合段的**唯一数据源**。
        // 真机（2026-11-12 · 卡 `-248`）：结构化四节证据 `task_evidence` 早已写进库（verdict/deviation/
        // boundary/artifacts 齐全），但它在服务端**只被 `evaluateTaskDiagnostics` 读去判「有没有产物」**，
        // 从来没有回传给前端 —— 于是人打开一张「待验收」的卡，看不到任何执行记录，只能去翻评论。
        // 这里把「最近一次结构化证据 + 最近一次尝试」只读回传；**零写副作用**（本端点的不变量）。
        // 读不到就如实给 null / 0，不臆造（前端据此渲染显式空态）。
        let executionRun = currentRun;
        let runsCount = 0;
        try {
          const allRuns = typeof store.listTaskRuns === "function" ? store.listTaskRuns(task.identifier) : [];
          runsCount = Array.isArray(allRuns) ? allRuns.length : 0;
          if (!executionRun && runsCount > 0) executionRun = allRuns[runsCount - 1];
        } catch { /* 读失败按「无尝试」处理，不伪造 */ }
        // 卡 `-268`（需求 `R184`）：摘要按**展示口径**回传（不再露记账文案），原文另存 `summaryRaw`。
        const executionRecord = { evidence, run: withDisplaySummary(executionRun), runsCount };
        const stage = ticketStage(task, { evidence, decision: null, comments, sessionState, currentRun, diagnostics });
        // 卡 `-294`（需求 `R198`）：详情把**在途事实**一并回传 —— 抽屉要说清「有没有人在跑」，
        // 光有「进行中」这个状态是不够的（进程死了状态也不会变）。
        const inflight = store.inflightState(task);
        return { status: 200, payload: { task, comments, reviewEvidence: buildReviewEvidence({ comments }), ticketStage: stage, executionRecord, inflight } };
      }
      if (method === "PATCH") {
        const task = store.updateTask(ref, {
          expectedVersion: body.version ?? body.expectedVersion,
          contract: body.contract,
          title: body.title,
          description: body.description,
          acceptance: body.acceptance,
          verifyCommand: body.verifyCommand,
          status: body.status,
          priority: body.priority,
          labels: body.labels,
          owner: body.owner,
          // FR-11：拖拽落点。三形态：`{before: <编号>}` 锚点（前端用，筛选下唯一正确）、整数下标、`null` = 列尾。
          // **走同一条 PATCH**：评审门 / 授权门 / 归因门 / 人工校验门 / 治理门都在 store.updateTask 里，
          // 拖拽因此与「上一列 / 下一列」按钮**完全同门**，不存在任何旁路。
          // 与筛选共存口径：`boardPosition` 只定**持久顺序**，不因筛选改变；筛选只影响此刻可见集，
          // 前端把落点按"可见邻居"折成锚点提交 ⇒ 隐藏卡在整列里的相对位置不受影响（详见 store.resolveBoardOrder）。
          boardPosition: body.boardPosition,
          // FR-83 补口（卡 `-162`）：**显式跳过评审**的逃生口。只有前端在人确认「将跳过评审」时才带 true；
          // 漏带/带字符串一律按"没批准"处理（store 侧严格 `=== true`）⇒ 拖拽/脚本的静默收口必然被拒。
          skipReview: body.skipReview,
        });
        refreshDiagnosticsAfterFix(store, task.identifier); // 卡 `-248`：改绑负责人 / 改状态后重算
        return { status: 200, payload: { task } };
      }
      if (method === "DELETE") {
        const versionParam = searchParams.get("version");
        const expectedVersion = versionParam !== null ? Number(versionParam) : body.version ?? body.expectedVersion;
        const deleted = store.deleteTask(ref, { expectedVersion });
        return { status: 200, payload: { deleted } };
      }
      throw new TbError("USAGE_ERROR", `任务路由不支持 ${method}`);
    }


    // ---- FR-106（0-B-b · 卡 -239）· 交付证据写入口（HTTP 侧）----
    // 与 MCP `card_evidence_submit` **同源**：同一个 store 方法、同一道四字段硬门、同一套错误码。
    // 本层只多做一件规则层不做的事：**入口层 kind 白名单**（非 {commit,file} 显式拒，而不是静默丢）。
    const taskEvidenceRoute = /^\/api\/tasks\/([^/]+)\/evidence$/.exec(pathname);
    if (taskEvidenceRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "交付证据入口仅支持 POST");
      const ref = decodeURIComponent(taskEvidenceRoute[1]);
      const submittedRefs = body.artifact_refs ?? body.artifactRefs;
      const badKinds = artifactRefKindProblems(submittedRefs);
      if (badKinds.length) {
        throw new TbError(
          "INVALID_ARTIFACT_REF",
          `artifact_refs 只接受 ${EVIDENCE_REF_KINDS.join(" / ")}（非法项：第 ${badKinds.map((b) => b.index + 1).join("、")} 项）`,
          { problems: badKinds },
        );
      }
      const evidence = store.addTaskEvidence(ref, {
        verdict: body.verdict,
        deviation: body.deviation,
        boundary: body.boundary,
        artifacts: body.artifacts,
        artifactRefs: submittedRefs,
        actor: body.actor ?? "agent",
      });
      const task = store.requireTaskRef(ref);
      const stage = ticketStage(task, { evidence, comments: store.listComments(task.id) });
      try {
        store.recordAudit({ actor: String(body.actor ?? "agent"), action: "evidence-submit", target: task.identifier, allowed: true, reason: evidence.deduped ? "deduped" : "created", detail: `http · kind=${evidence.refsState} · hash=${evidence.evidenceHash ?? "null"}` });
      } catch { /* 审计失败不影响业务写入 */ }
      return { status: 201, payload: { evidence, ticketStage: stage } };
    }

    // ---- 需求文档（FR-34） ----
    if (pathname === "/api/requirements/docs") {
      if (method === "GET") {
        const docs = store.listRequirementDocs({ projectId: searchParams.get("project") ?? undefined });
        return { status: 200, payload: { docs, count: docs.length } };
      }
      if (method === "POST") {
        const existed = store.getRequirementDoc(body.projectId) ?? null;
        const doc = existed ?? store.ensureRequirementDoc(body.projectId, { body: body.body ?? "" });
        // FR-91 修复（真机已发生的数据损坏）：对**已存在**的文档，只有显式传**非空** body 才覆盖。
        // 此前 UI 的「新建文档」会带 `body: ""`，而 `body.body !== undefined` ⇒ 走 update ⇒ **把已有正文清空**
        // （本项目需求文档正是这样被清成 0 字节、版本却涨到 v7 的）。幂等即可，不拿空串当"编辑"。
        const shouldWrite = typeof body.body === "string" && body.body !== "" && body.body !== doc.body;
        const updated = shouldWrite ? store.updateRequirementDoc(doc.id, { expectedVersion: doc.version, body: body.body }) : doc;
        return { status: 201, payload: { doc: updated, existed: Boolean(existed), wrote: shouldWrite } };
      }
      throw new TbError("USAGE_ERROR", "/api/requirements/docs 仅支持 GET 或 POST");
    }
    const reqDocRoute = /^\/api\/requirements\/docs\/([^/]+)$/.exec(pathname);
    if (reqDocRoute) {
      const ref = decodeURIComponent(reqDocRoute[1]);
      if (method === "GET") {
        const doc = store.getRequirementDocById(ref) ?? store.getRequirementDoc(ref);
        if (!doc) throw new TbError("REQUIREMENT_DOC_NOT_FOUND", `需求文档不存在：${ref}`, { ref });
        return { status: 200, payload: { doc, items: store.listRequirementItems({ docId: doc.id }) } };
      }
      if (method === "PATCH") {
        const doc = store.updateRequirementDoc(ref, { expectedVersion: body.version ?? body.expectedVersion, body: body.body });
        return { status: 200, payload: { doc } };
      }
      throw new TbError("USAGE_ERROR", `需求文档路由不支持 ${method}`);
    }
    const reqElaborateRoute = /^\/api\/requirements\/docs\/([^/]+)\/elaborate$/.exec(pathname);
    if (reqElaborateRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "elaborate 仅支持 POST");
      const ref = decodeURIComponent(reqElaborateRoute[1]);
      const doc = store.getRequirementDocById(ref) ?? store.getRequirementDoc(ref);
      if (!doc) throw new TbError("REQUIREMENT_DOC_NOT_FOUND", `需求文档不存在：${ref}`, { ref });
      // ── 条目化契约（卡 `-169` P4② · 2026-10-29 口径变更） ───────────────────────
      // 旧口径（已废）：`auto` 在 AI 不可用时**静默跑规则并落库**，只加一个 `degraded:true` 标注。
      //   真机后果：一份「资料索引」文档一次落 100 条 pending 候选，其中 0 条真需求。
      // 新口径：
      //   · `mode:"auto"` ≈ **只用 AI**；AI 不可用/失败 ⇒ **拒绝**（`AI_UNAVAILABLE`，**零落库**）；
      //   · 要规则降级必须**显式** `fallback:"rule"`（旧行为整体退到这条分支，语义不变）；
      //   · `mode:"rule"` 支持 `dryRun:true` ⇒ 只回预览、零落库（规则模式不再「一点就写」）；
      //   · `limit` 从 body 透传，默认 20、硬顶 200（旧默认 100 且 body 不生效）。
      const mode = body.mode ?? "auto";
      if (mode !== "auto" && mode !== "ai" && mode !== "rule") {
        throw new TbError("USAGE_ERROR", `elaborate mode 必须是 auto/ai/rule，收到：${mode}`);
      }
      const fallback = body.fallback;
      if (fallback !== undefined && fallback !== "rule") {
        throw new TbError("USAGE_ERROR", `elaborate fallback 只能是 rule（显式规则降级），收到：${fallback}`);
      }
      const dryRun = body.dryRun === true;
      if (dryRun && mode !== "rule") {
        throw new TbError("USAGE_ERROR", `dryRun 仅适用于 mode:"rule"（AI 产出量由模型决定，没有"预演"意义），收到 mode:${mode}`);
      }
      const limit = clampElaborateLimit(body.limit);
      const runRule = () => ({ ...store.elaborateRequirementDoc(doc.id, { limit, dryRun }), mode: "rule" });
      const runAi = async () => {
        if (typeof aiElaborator !== "function") {
          throw new TbError("AI_UNAVAILABLE", `AI 条目化不可用（当前环境未提供 LLM 直连）：改传 mode:"rule" 或 {mode:"auto",fallback:"rule"} 走规则拆解；规则模式 limit 默认 20 条`);
        }
        let candidates;
        try {
          candidates = await aiElaborator(doc);
        } catch (error) {
          // AI 自己的失败也统一成可判定的错误码，不再被"降级"吞掉（除非人显式要 fallback）
          if (error instanceof TbError) throw error;
          // 上游已带机器可读 code（如 `AI_OUTPUT_INVALID`）时**保留它** —— 排障要能区分
          // 「没有 AI」与「AI 回了没法解析的东西」；压成同一个码等于丢掉线索。
          const code = typeof error?.code === "string" && error.code ? error.code : "AI_UNAVAILABLE";
          throw new TbError(code, `AI 条目化失败：${error?.message ?? error}（本次未落库）`);
        }
        return { ...store.addRequirementCandidates(doc.id, candidates, { source: "elaborated-ai" }), mode: "ai" };
      };
      if (mode === "rule") return { status: dryRun ? 200 : 201, payload: runRule() };
      if (mode === "ai") return { status: 201, payload: await runAi() };
      // mode === "auto"
      if (fallback !== "rule") return { status: 201, payload: await runAi() };
      // 显式 fallback:"rule" ⇒ 保留旧行为：先试 AI，失败则规则降级并标注 degraded
      if (typeof aiElaborator === "function") {
        try { return { status: 201, payload: await runAi() }; }
        catch (error) {
          return { status: 201, payload: { ...runRule(), degraded: true, aiError: error?.code ?? String(error?.message ?? error) } };
        }
      }
      return { status: 201, payload: { ...runRule(), degraded: true, aiError: "AI_UNAVAILABLE" } };
    }

    // ---- 需求条目（FR-35） ----
    if (pathname === "/api/requirements/items") {
      if (method === "GET") {
        const items = store.listRequirementItems({
          projectId: searchParams.get("project") ?? undefined,
          docId: searchParams.get("doc") ?? undefined,
          status: searchParams.get("status") ?? undefined,
        });
        return { status: 200, payload: { items, count: items.length } };
      }
      if (method === "POST") {
        const item = store.createRequirementItem({
          projectId: body.projectId, title: body.title, description: body.description,
          acceptance: body.acceptance, priority: body.priority, docId: body.docId,
          contract: body.contract,
        });
        // 卡 `-177`（口径 X）：人工建条目缺省验收 ⇒ **显式缺口**（回包 `acceptanceSet:false` + `governance_audit`）。
        // 此前只回 `{ item }`，「没给验收」与「给了空串」在调用方眼里都是 201 成功 —— 与 MCP 侧同一个沉默。
        const acc = markAcceptance(store, {
          identifier: item.identifier, acceptance: item.acceptance,
          actor: body.actor ?? "human", entry: "http:POST /api/requirements/items",
        });
        return { status: 201, payload: { item, acceptanceSet: acc.acceptanceSet } };
      }
      throw new TbError("USAGE_ERROR", "/api/requirements/items 仅支持 GET 或 POST");
    }
    const reqItemRoute = /^\/api\/requirements\/items\/([^/]+)$/.exec(pathname);
    if (reqItemRoute) {
      const ref = decodeURIComponent(reqItemRoute[1]);
      if (method === "GET") {
        // FR-91：详情必须带上**关联任务的完成情况**（真机反馈「展示关联需求的任务完成列表情况，以供
        // 自动/人工评审需求是否完成」）。`completion` 只读、不改状态；终态仍由人点。
        const item = store.requireRequirementItemRef(ref);
        return { status: 200, payload: { item, completion: store.requirementCompletion(item.id) } };
      }
      if (method === "PATCH") {
        const item = store.updateRequirementItem(ref, {
          status: body.status, title: body.title, description: body.description,
          acceptance: body.acceptance, priority: body.priority, docId: body.docId,
          contract: body.contract,
        });
        // 卡 `-177`：与 MCP 同一边界 —— `acceptanceSet` 永远反映写入后状态；
        // **只有本次 body 真带 `acceptance` 才落审计**（否则 99/129 空验收条目每改一次标题就添一行审计）。
        // 需求终态（done/closed）落审计：谁在什么时候把哪条需求收口的（自动只给建议，终态由人定）。
        if (body.status === "done" || body.status === "closed" || item.status === "done" || item.status === "closed") {
          try { store.recordAudit({ actor: body.actor ?? "human", action: "requirement-status", target: item.identifier, allowed: true, reason: String(body.status ?? item.status), detail: body.reason ?? null }); } catch { /* ignore */ }
        }
        const acc = body.acceptance !== undefined
          ? markAcceptance(store, {
            identifier: item.identifier, acceptance: item.acceptance,
            actor: body.actor ?? "human", entry: "http:PATCH /api/requirements/items/:ref",
            detail: { changed: Object.keys(body).filter((k) => k !== "actor") },
          })
          : acceptanceFlag(item.acceptance);
        return { status: 200, payload: { item, acceptanceSet: acc.acceptanceSet } };
      }
      if (method === "DELETE") {
        return { status: 200, payload: store.deleteRequirementItem(ref) };
      }
      throw new TbError("USAGE_ERROR", `需求条目路由不支持 ${method}`);
    }
    const reqFeasibilityRoute = /^\/api\/requirements\/items\/([^/]+)\/feasibility$/.exec(pathname);
    if (reqFeasibilityRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "feasibility 仅支持 POST");
      const ref = decodeURIComponent(reqFeasibilityRoute[1]);
      const item = store.setRequirementFeasibility(ref, { verdict: body.verdict, reason: body.reason, by: body.by, override: body.override });
      return { status: 200, payload: { item } };
    }
    const reqSplitRoute = /^\/api\/requirements\/items\/([^/]+)\/split$/.exec(pathname);
    if (reqSplitRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "split 仅支持 POST");
      const ref = decodeURIComponent(reqSplitRoute[1]);
      // B-3：可行性门——不可行条目不得分拆
      const item = store.requireRequirementItemRef(ref);
      if (item.feasibility === "infeasible") throw new TbError("FEASIBILITY_INFEASIBLE", "条目标记为不可行，不得分拆技术任务", { ref });
      const result = store.splitRequirement(ref, { tasks: body.tasks });
      return { status: 201, payload: result };
    }
    // 2026-10-28 真机批注：「生成看板任务（分拆）」此前**只有人工 textarea**，没有"自动生成"也没有修订回路。
    // 人拍口径 = **方案 C：走项目主会话** —— 不新增第二条 LLM 通道，把「先出草稿」交给项目主会话里的 agent
    // （它本就有仓库上下文与 `taskboard_*` 工具）。本端点**只投递一条指令**：
    // **不建卡、不改条目状态、不写评论**，唯一落盘是治理审计（`requirement-split-ask`）。
    // 因此它可以安全地反复点（"按意见重生成"＝再投一次，带上上一版草稿与意见）。
    const reqSplitAskRoute = /^\/api\/requirements\/items\/([^/]+)\/split-ask$/.exec(pathname);
    if (reqSplitAskRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "split-ask 仅支持 POST");
      const item = store.requireRequirementItemRef(decodeURIComponent(reqSplitAskRoute[1]));
      // 与 split 同门：不可行条目连草稿都不出（避免"先拆一堆再告诉你不可行"）。
      if (item.feasibility === "infeasible") throw new TbError("FEASIBILITY_INFEASIBLE", "条目标记为不可行，不得分拆技术任务", { ref: item.identifier });
      const project = store.requireProject(item.projectId);
      // 会话解析**复用** diagnostics 的三级回落（任务级 → 项目主会话 → 已绑定会话），
      // 条目没有任务级会话，故传 sessionId:null 走后两级。
      const resolved = resolveSessionRef(store, { projectId: item.projectId, sessionId: null });
      const sid = resolved.sessionId ?? null;
      if (!sid) {
        return { status: 200, payload: { delivered: false, sessionId: null, source: null, reason: "no-session", nextAction: "先在项目里重建并绑定主会话" } };
      }
      const liveness = await sessionStateOf(sid);
      if (liveness.exists === false) {
        return { status: 200, payload: { delivered: false, sessionId: sid, source: resolved.source, reason: "session-gone", stale: true, liveness, nextAction: "重建并绑定项目主会话" } };
      }
      const prompt = buildSplitAskPrompt({
        item, project,
        feedback: body?.feedback ?? null,
        previous: Array.isArray(body?.previous) ? body.previous : null,
        maxTasks: body?.maxTasks,
      });
      // 能力判定放在**构建之后**：`host-unavailable` 不是"这个请求有问题"，而是"这个实例没有宿主"——
      // 此时把 prompt 一并回带，人至少能自己粘到会话里（真机 2026-10-29：`:47830` 独立进程上
      // 只会得到一句「未能投递：host-unavailable · 检查宿主会话通道后重试」，而重试永远不会成立）。
      const port = store.hostSessionPort;
      if (!port || typeof port.sendPrompt !== "function") {
        return { status: 200, payload: { delivered: false, sessionId: sid, source: resolved.source, reason: "host-unavailable", hostCapabilities: null, nextAction: HOST_UNAVAILABLE_NEXT, prompt } };
      }
      let result = null;
      try { result = await port.sendPrompt(sid, prompt); }
      catch (error) {
        const reason = error?.code ?? String(error?.message ?? error);
        try { store.recordAudit({ actor: "board", action: "requirement-split-ask", target: item.identifier, allowed: false, reason, detail: `投递失败 session=${sid}` }); } catch { /* ignore */ }
        return { status: 200, payload: { delivered: false, sessionId: sid, source: resolved.source, reason, nextAction: "查看主会话状态后重试" } };
      }
      const delivered = Boolean(result?.sent ?? result?.delivered ?? false);
      const reason2 = result?.reason ?? null;
      try {
        store.recordAudit({ actor: "board", action: "requirement-split-ask", target: item.identifier, allowed: true, reason: reason2 ?? "delivered", detail: `session=${sid} source=${resolved.source ?? "null"} feedback=${body?.feedback ? "yes" : "no"} previous=${Array.isArray(body?.previous) ? body.previous.length : 0}` });
      } catch { /* ignore */ }
      return { status: 200, payload: { delivered, sessionId: sid, source: resolved.source, reason: reason2, stale: false, liveness, prompt } };
    }

    const reqGraphRoute = /^\/api\/requirements\/items\/([^/]+)\/graph$/.exec(pathname);
    if (reqGraphRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "graph 仅支持 GET");
      return { status: 200, payload: store.requirementTaskGraph(decodeURIComponent(reqGraphRoute[1])) };
    }
    // FR-91：只读的「需求完成度」端点（关联任务清单 + 汇总结论），供自动/人工评审复用。
    const reqCompletionRoute = /^\/api\/requirements\/items\/([^/]+)\/completion$/.exec(pathname);
    if (reqCompletionRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "completion 仅支持 GET");
      return { status: 200, payload: store.requirementCompletion(decodeURIComponent(reqCompletionRoute[1])) };
    }

    // ---- 条目化候选（FR-36） ----
    if (pathname === "/api/requirements/candidates") {
      if (method === "DELETE") {
        const ids = Array.isArray(body.ids) ? body.ids : null;
        const removed = store.deleteRequirementCandidates({ ids, docId: body.docId ?? searchParams.get("doc") ?? undefined, status: body.status ?? searchParams.get("status") ?? undefined });
        return { status: 200, payload: removed };
      }
      if (method !== "GET") throw new TbError("USAGE_ERROR", "candidates 仅支持 GET 或 DELETE");
      const candidates = store.listRequirementCandidates({ docId: searchParams.get("doc") ?? undefined, status: searchParams.get("status") ?? undefined });
      return { status: 200, payload: { candidates, count: candidates.length } };
    }
    if (pathname === "/api/requirements/candidates/confirm") {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "confirm 仅支持 POST");
      return { status: 201, payload: store.confirmRequirementCandidates(body.ids) };
    }
    if (pathname === "/api/requirements/candidates/reject") {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "reject 仅支持 POST");
      return { status: 200, payload: store.rejectRequirementCandidates(body.ids) };
    }

    // ---- 任务依赖（FR-39） ----
    // ---- 执行（FR-40 启动 / FR-41 跟踪与失败） ----
    /* FR-40 补口（2026-10-19 真机）：**归因的写入口**。
       归因门（store.assertAttributed）只拦「启动执行 / 派发团队」，不该拦「把任务归回需求条目」本身 ——
       但此前全链路**没有任何**归因写入口：真机上点「启动执行」只得到「请先关联需求条目（归因门）」，
       而任务编辑对话框没有需求条目字段、也没有对应端点，用户无处可点（真机报障）。
       这里补一个最小写入口：把一条已存在的任务关联到需求条目；跨项目由 store 层拒绝。 */
    const taskAttributionRoute = /^\/api\/tasks\/([^/]+)\/attribution$/.exec(pathname);
    if (taskAttributionRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "attribution 仅支持 POST");
      const ref = decodeURIComponent(taskAttributionRoute[1]);
      const requirement = body.requirement ?? body.requirementId ?? null;
      if (!requirement) throw new TbError("USAGE_ERROR", "attribution 需要 requirement（需求条目 identifier 或 id）");
      const task = store.associateRequirementTask(requirement, ref);
      emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
      return { status: 200, payload: { task, requirement: requirement } };
    }
    const taskExecRoute = /^\/api\/tasks\/([^/]+)\/execute$/.exec(pathname);
    if (taskExecRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "execute 仅支持 POST");
      const ref = decodeURIComponent(taskExecRoute[1]);
      // 防重复下发：已有执行会话仍在执行且未返回结论 → 409 + 明确提醒（不新建/不覆盖）。
      const execTask = store.requireTaskRef(ref);
      const execInflight = inflightOf(execTask);
      if (execInflight) throw inflightError(execTask, execInflight);
      // FR-78：失败熔断 / 配额鉴权 / 近期成功窗口 → 不自动重试（人工可先「重置失败计数」）
      const execGuard = store.dispatchGuard(execTask);
      if (execGuard) {
        throw new TbError("EXECUTION_CIRCUIT_OPEN", circuitMessage(execGuard, execTask), {
          identifier: execTask.identifier, reason: execGuard,
          failures: execTask.consecutiveFailures, limit: execTask.maxRetries ?? DEFAULT_FAILURE_LIMIT,
          lastFailureError: execTask.lastFailureError ?? null,
        });
      }
      const port = store.hostSessionPort;
      let sessionId = body.sessionId ?? null;
      let presetApplied = null;
      let titleApplied = null;
      let titleReason = null;
      let sessionName = null;
      let reason = null;
      // 真机 2026-10-22（续四十一）：**先过门，再建会话**。
      // 原先顺序是「建会话 + 打开会话（切主视图）→ 再在 startTaskExecution 里判门」，
      // 于是被归因门 / 授权门 / 人工校验门拒绝的点击**照样留下副作用**（多一个空会话 + 视图被切走）。
      // 门序列的唯一来源仍是 store.assertExecutable（startTaskExecution 会再复检一次）。
      store.assertExecutable(ref);
      // 卡 `-264`（需求 `R188`）：**先解析派发目标**，再决定「复用已绑定空闲会话」还是「新建 + 首次授权」。
      // 旧行为是「没给 sessionId 就一律新建」—— 每张卡一条孤立会话，项目里空闲的主会话/已批准会话完全没被利用。
      let dispatch = null;          // { decision, target, reason, candidates }
      let authorization = null;     // 新建路径的授权留痕（回包给人看，也方便审计对齐）
      // 卡 `-272`（需求 `R188` 验收③）：**新建路径的任务书是否真的送达**（preset 可能被宿主静默吞掉）。
      // null（不适用：复用路径 / 降级）· { delivered, via, reason } —— 界面的「已下发」必须以它为准。
      let bookDelivery = null;
      if (!sessionId && port?.available) {
        try {
          dispatch = await pickDispatchTarget(store, execTask.projectId, { sessionStateOf, sessionOriginOf });
        } catch (error) {
          // 解析失败不阻断：如实记一句，走「新建 + 授权」这条保底路（至少不会派给一个不知道状态的会话）。
          dispatch = { decision: "create-and-authorize", target: null, candidates: [], reason: `resolve-error:${error?.code ?? error?.message ?? error}` };
        }
      }
      // ① 复用路径：只在**判得出空闲**时才走（判不准/跨工作区/在跑 都不选）。
      if (!sessionId && dispatch?.target?.sessionId) {
        const target = dispatch.target;
        let sent = null;
        let sendReason = null;
        try { sent = await port.sendPrompt(target.sessionId, buildReuseDirective({ task: execTask, project: store.getProject(execTask.projectId), target })); }
        catch (error) { sendReason = error?.code ?? String(error?.message ?? error); }
        if (Boolean(sent?.sent ?? sent?.delivered ?? false)) {
          sessionId = target.sessionId;
          reason = null;
          // 与新建路径同一 UX：把执行会话切到前台（用户刚点了「启动执行」，本来就该看到它在跑）。
          try { await port.openSession(sessionId); } catch { /* 打开失败不影响派发 */ }
        } else {
          // 投递失败 ⇒ **回落新建**（不谎报「已派给空闲会话」），原因如实带回去。
          reason = `reuse-send-failed:${sendReason ?? sent?.reason ?? "not-delivered"}`;
        }
      }
      // ② 新建路径（没有可用候选 / 复用投递失败）：建会话 → **当场授权**（首次授权）→ 任务书带授权段。
      if (!sessionId && port?.available) {
        try {
          const project = store.getProject(execTask.projectId);
          const preset = buildAuthorizationDirective({ task: execTask, project });
          // 2026-10-23 用户命名约束（口径 1）：任务会话统一「【任务】+ 任务标题 + 时间」。
          // 同时补 `cwd`（本仓旧缺漏）：不传 cwd 时宿主把会话落在**进程目录**（真机取证到 `cwd="/"`），
          // 正是「接续会话跨工作区错乱」的一个来源。
          // FR-95 补口（2026-10-26）：名字算一次、回包带上，前端据此如实显示命名结果。
          sessionName = taskSessionTitle(execTask.title);
          const created = await port.createSession({
            preset,
            // 保持与 FR-95-15 守卫同一形状（`cwd: store.getProject(...)?.workspacePath ?? undefined`）：
            // 这是「建会话必须带上项目工作区」的**行内可核对**证据，不要为了少一次读库把它改成变量。
            cwd: store.getProject(execTask.projectId)?.workspacePath ?? undefined,
            title: sessionName,
            // P5 档 C（卡 `-210`）：执行会话 ⇒ 只吃「摘要版」（`main-only` 下**不注入**）。
            role: "exec",
            projectId: execTask.projectId,
          });
          if (created?.sessionId) {
            sessionId = created.sessionId;
            presetApplied = Boolean(created.presetApplied);
            titleApplied = created.titleApplied ?? null;
            titleReason = created.titleReason ?? null;
            // 卡 `-272`（需求 `R188` 验收③）· **任务书必须真的送到**，不能「建了会话就算下发完成」。
            //
            // 实测缺口（旧口径必现）：宿主 `createSession({preset})` 在 scope 解析不到时（`index.js`
            // `loadScopeFactory()` 失败 ⇒ preset binding 被拒）**会静静吞掉 preset**，只回
            // `presetApplied:false` —— 会话建出来了、授权行也写了、回包还是 `create-and-authorize`，
            // 而**授权指令与任务书一个字都没投进那条会话**，前端照样报「无需再申请关联」。
            // 这正是 `R188` ③「投递给该会话的任务书里含【授权】/ 不得再申请 / 回写四节」没有兑现。
            //
            // 处置：preset 未送达 ⇒ **用 sendPrompt 补投一次同一份任务书**（不是重复投递：preset
            // 那条路本来就失败了）；补投仍失败 ⇒ **如实记账**（审计 + 卡上评论 = 人看得见的地方），
            // 回包 `launch.authorization.delivered=false` + 原因，界面据此不得谎称「已下发」。
            let bookDelivered = Boolean(created.presetApplied);
            let bookVia = bookDelivered ? "preset" : null;
            let bookReason = bookDelivered ? null : "preset-not-applied";
            if (!bookDelivered && typeof port.sendPrompt === "function") {
              let resent = null;
              try { resent = await port.sendPrompt(sessionId, preset); }
              catch (error) { bookReason = error?.code ?? String(error?.message ?? error); }
              if (Boolean(resent?.sent ?? resent?.delivered ?? false)) {
                bookDelivered = true;
                bookVia = "send-prompt-fallback";
                bookReason = null;
              } else if (resent) {
                bookReason = resent?.reason ?? bookReason ?? "not-delivered";
              }
            }
            bookDelivery = { delivered: bookDelivered, via: bookVia, reason: bookReason };
            if (!bookDelivered) {
              // 两条路（preset / 直投）都失败 ⇒ 人必须能看见「这张卡派下去了，但会话没收到任务书」。
              try { store.recordAudit({ actor: "board", action: "authorize-exec-deliver", target: execTask.identifier, allowed: false, reason: String(bookReason ?? "not-delivered"), detail: JSON.stringify({ sessionId, projectId: execTask.projectId, via: bookVia }) }); } catch { /* ignore */ }
              try { store.addComment(execTask.id, { body: `⚠ 执行会话已建并授权，但**任务书未送达**（${bookReason ?? "原因未知"}）—— 这条会话不知道自己要做什么。\n- 会话：${sessionId}\n- 已尝试：createSession 的 preset（未生效）+ sendPrompt 补投（未送达）\n- 处置：点「打开执行会话」把本卡任务书手工贴过去，或解决宿主 preset 投递能力（dsh-scope 未解析）后重派` }); } catch { /* ignore */ }
            }
            // **新建即授权**：人点「启动执行」就是授权本身（需求 `R188` 的「或」分支）。
            // 不写这一行，就会退回 `-263` 之前的孤立会话：`project_sessions` 无行，只能靠派生兜底。
            const auth = store.approveSessionAssociation(execTask.projectId, sessionId);
            authorization = {
              mode: "execute-click", projectId: execTask.projectId, sessionId, status: auth.status,
              // 卡 `-272`：授权「已生效」与「任务书已送达」是两件事 —— 前者写库必然成功，后者靠宿主。
              // 回包把两者分开给，界面才不会拿「授权成功」冒充「任务书已送达」。
              delivered: bookDelivery?.delivered ?? null,
              deliveryVia: bookDelivery?.via ?? null,
              deliveryReason: bookDelivery?.reason ?? null,
            };
            try {
              store.recordAudit({ actor: "board", action: "authorize-exec-session", target: execTask.identifier, allowed: true, reason: "execute-click", detail: JSON.stringify({ sessionId, projectId: execTask.projectId, pickReason: dispatch?.reason ?? null }) });
            } catch { /* ignore */ }
            try { store.recordTaskEvent(execTask.id, { type: "session_authorized", actor: "board", detail: `新建执行会话 ${sessionId} 并首次授权绑定项目 ${execTask.projectId}（execute-click）` }); } catch { /* ignore */ }
            await port.openSession(sessionId);
          } else {
            reason = "session-create-failed";
          }
        } catch (error) {
          reason = error?.code ?? String(error?.message ?? error);
        }
      } else if (!sessionId) {
        reason = "host-session-unavailable";
      }
      const result = store.startTaskExecution(ref, { sessionId });
      result.launch.presetApplied = presetApplied;
      // 卡 `-272`（需求 `R188` 验收③）：`presetApplied` 是**宿主自述**（preset 有没有生效），
      // `bookDelivery` 是**任务书到底有没有送达**（preset 被吞 ⇒ 走 `sendPrompt` 补投，补投也失败 ⇒ false）。
      // 两者分开给：界面判定「已下发」只能看后者，不能拿前者冒充。
      result.launch.bookDelivery = bookDelivery;
      result.launch.titleApplied = titleApplied;
      if (titleApplied === false) result.launch.titleReason = titleReason;
      result.launch.sessionName = sessionName;
      // 卡 `-264`：派发决策要可判读 —— 「复用了谁 / 为什么没复用 / 是不是刚授权的」都能从回包读出来。
      result.launch.mode = sessionId ? (dispatch?.target?.sessionId === sessionId ? "reuse-bound" : (authorization ? "create-and-authorize" : "session")) : "degraded";
      // 需求 `R188` 验收①点名的字段：`reusedFrom` 说明「这次复用的是哪一类绑定会话」
      // （`main` 主会话 / `approved` 已批准关联 / `executor` 派生执行会话）。
      // 非复用路径一律给 `null`（**键恒在**）：调用方不必区分「没这个字段」与「不是复用」。
      result.launch.reusedFrom = result.launch.mode === "reuse-bound" ? (dispatch?.target?.kind ?? null) : null;
      result.launch.dispatch = dispatch ? { decision: dispatch.decision, reason: dispatch.reason, target: dispatch.target, candidates: dispatch.candidates } : null;
      if (authorization) result.launch.authorization = authorization;
      if (!sessionId) result.launch.reason = reason ?? "host-session-unavailable";
      else if (reason) result.launch.fallbackReason = reason;
      emit("task.updated", { taskId: result.task.id, identifier: result.task.identifier, status: result.task.status });
      return { status: 200, payload: result };
    }
    const taskExecGetRoute = /^\/api\/tasks\/([^/]+)\/execution$/.exec(pathname);
    if (taskExecGetRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "execution 仅支持 GET");
      const ref = decodeURIComponent(taskExecGetRoute[1]);
      // FR-75/76：附带执行看护评估（停滞 / 待决策 / 执行中）+ 可跟进的"下一步建议"。
      // FR-77：附带认领/心跳状态（在途判定的一等公民）。
      // FR-79：附带完整诊断列表（详情抽屉一次请求取回）。
      const diag = evaluateTaskDiagnostics(store, ref);
      // FR-82：附带尝试记录（按尝试看每次的结论与证据）
      // FR-84：附带**会话引用解析结果**（三级回落 + 存活三态），前端据此渲染接续徽标、
      //        并把「打开执行会话」换成「重建并绑定项目主会话」（无引用时）。
      const proj = store.getProject(diag.task.projectId) ?? null;
      const sref = resolveSessionRef(store, diag.task);
      const sessionRef = {
        ...sref,
        liveness: sref.sessionId ? await sessionStateOf(sref.sessionId) : null,
        origin: sref.sessionId ? await sessionOriginOf(sref.sessionId, proj) : null,
      };
      // FR-84 补口（2026-10-23）：任务级引用**落在别的工作区**时，单说「请用重建并绑定项目主会话」是**无效指引**
      // ——重建只改项目主会话指针，动不到 `tasks.session_id`。故这里把「项目主会话此刻可不可用、工作区对不对」
      // 一并算好交给前端，让抽屉能给出**真正生效**的那一个动作。
      if (sessionRef.origin?.mismatch === true) {
        const mainId = proj?.initialSessionId ?? null;
        sessionRef.projectMain = mainId
          ? { sessionId: mainId, liveness: await sessionStateOf(mainId), origin: await sessionOriginOf(mainId, proj) }
          : null;
      }
      // 卡 `-264`（需求 `R188`）· **派发目标预览**：抽屉点「启动执行」前先告诉人「会交给谁」。
      // 只在「还能派」的状态下算（in_review/done/canceled 不派发），且每候选要探活 ⇒ 不做无用功。
      let dispatchTarget = null;
      if (["todo", "blocked", "in_progress"].includes(diag.task.status) && store.hostSessionPort?.available) {
        try { dispatchTarget = await pickDispatchTarget(store, diag.task.projectId, { sessionStateOf, sessionOriginOf }); }
        catch (error) { dispatchTarget = { decision: "create-and-authorize", target: null, candidates: [], reason: `resolve-error:${error?.code ?? error?.message ?? error}` }; }
      }
      return { status: 200, payload: { ...store.getTaskExecution(ref), claim: store.taskClaimState(ref), inflight: store.inflightState(ref), watchdog: assessTaskRef(store, ref), diagnostics: diag.diagnostics, diagnosticSummary: diag.summary, runs: store.listTaskRuns(ref).map(withDisplaySummary), sessionRef, dispatchTarget } };
    }
    // FR-82：尝试记录（每次认领执行一条：状态/结果/摘要/错误/起止/心跳/运行时上限）
    const taskRunsRoute = /^\/api\/tasks\/([^/]+)\/runs$/.exec(pathname);
    if (taskRunsRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "runs 仅支持 GET");
      const task = store.requireTaskRef(decodeURIComponent(taskRunsRoute[1]));
      const runs = store.listTaskRuns(task);
      return { status: 200, payload: { identifier: task.identifier, count: runs.length, currentRun: withDisplaySummary(store.getCurrentRun(task)), runs: runs.map(withDisplaySummary) } };
    }
    // FR-82：任务事件流（追加式；`since` = 已见游标，返回增量）
    const taskEventsRoute = /^\/api\/tasks\/([^/]+)\/events$/.exec(pathname);
    if (taskEventsRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "events 仅支持 GET");
      const task = store.requireTaskRef(decodeURIComponent(taskEventsRoute[1]));
      const since = Number(searchParams.get("since") ?? 0) || 0;
      const limit = Number(searchParams.get("limit") ?? 200) || 200;
      const order = searchParams.get("order") ?? "desc";
      const events = store.listTaskEvents(task, { since, limit, order });
      return { status: 200, payload: { identifier: task.identifier, since, count: events.length, cursor: events.reduce((acc, e) => Math.max(acc, e.cursor), since), events } };
    }
    // FR-79：单任务诊断（完整列表 + 摘要 + 自动消解记录）
    const taskDiagnosticsRoute = /^\/api\/tasks\/([^/]+)\/diagnostics$/.exec(pathname);
    if (taskDiagnosticsRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "diagnostics 仅支持 GET");
      const ref = decodeURIComponent(taskDiagnosticsRoute[1]);
      const task = store.requireTaskRef(ref);
      const r = evaluateTaskDiagnostics(store, task);
      const history = searchParams.get("history") === "1" ? store.listTaskDiagnostics(task, { includeResolved: true }) : undefined;
      return {
        status: 200,
        payload: {
          identifier: task.identifier, title: task.title, status: task.status,
          count: r.diagnostics.length, summary: r.summary, diagnostics: r.diagnostics,
          resolved: r.resolved, ...(history ? { history } : {}),
        },
      };
    }
    // FR-79 / FR-76：人工忽略一条诊断（写忽略留痕 → 规则侧停止产出，直到出现更新的进展）
    const taskDiagnosticDismissRoute = /^\/api\/tasks\/([^/]+)\/diagnostics\/dismiss$/.exec(pathname);
    if (taskDiagnosticDismissRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "diagnostics/dismiss 仅支持 POST");
      const ref = decodeURIComponent(taskDiagnosticDismissRoute[1]);
      const kind = String(body.kind ?? "").trim();
      if (!kind) throw invalidField("kind", "需要提供 kind（诊断类型）");
      if (!DIAGNOSTIC_KINDS.includes(kind)) throw invalidField("kind", `kind 必须是 ${DIAGNOSTIC_KINDS.join(" / ")} 之一`);
      const r = store.dismissTaskDiagnostic(ref, kind, { actor: body.actor ?? "human", note: body.note ?? null });
      const task = store.getTaskById(store.requireTaskRef(ref).id);
      emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
      const after = evaluateTaskDiagnostics(store, task);
      return { status: 200, payload: { ...r, summary: summarizeDiagnostics(after.diagnostics), diagnostics: after.diagnostics } };
    }
    // FR-80：人工兜底队列（同因重复阻断已升级的任务）
    const projectTriageRoute = /^\/api\/projects\/([^/]+)\/triage$/.exec(pathname);
    if (projectTriageRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "triage 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectTriageRoute[1]));
      const tasks = store.listTasks({ projectId: project.id }).filter((t) => t.triageAt || (t.labels || []).includes("triage"));
      return {
        status: 200,
        payload: {
          project: project.id, count: tasks.length,
          tasks: tasks.map((t) => ({ identifier: t.identifier, title: t.title, status: t.status, blockKind: t.blockKind, blockRecurrences: t.blockRecurrences, triageAt: t.triageAt })),
        },
      };
    }
    // FR-78：人工重置失败计数（清熔断）
    const taskResetFailuresRoute = /^\/api\/tasks\/([^/]+)\/reset-failures$/.exec(pathname);
    if (taskResetFailuresRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "reset-failures 仅支持 POST");
      const task = store.resetTaskFailures(decodeURIComponent(taskResetFailuresRoute[1]));
      refreshDiagnosticsAfterFix(store, task.identifier); // 卡 `-248`：重置失败计数后重算（`repeated_failure` 消解）
      emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
      return { status: 200, payload: { task, guard: store.dispatchGuard(task) } };
    }
    // FR-77：执行侧心跳（认领续命）
    const taskHeartbeatRoute = /^\/api\/tasks\/([^/]+)\/heartbeat$/.exec(pathname);
    if (taskHeartbeatRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "heartbeat 仅支持 POST");
      const ref = decodeURIComponent(taskHeartbeatRoute[1]);
      const r = store.heartbeatTask(ref, { lock: body.lock ?? null, note: body.note ?? null });
      return { status: r.ok ? 200 : 409, payload: { ...r, claim: store.taskClaimState(ref) } };
    }
    // FR-77：回收失效认领（认领过期 / 心跳陈旧）
    const taskReclaimRoute = /^\/api\/tasks\/([^/]+)\/reclaim$/.exec(pathname);
    if (taskReclaimRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "reclaim 仅支持 POST");
      const ref = decodeURIComponent(taskReclaimRoute[1]);
      // 卡 `-294`（需求 `R198`）：**两条回收路径**，缺一不可。
      //   ① 有认领锁 → 既有 `reclaimStaleClaim`（认领过期 **且** 心跳陈旧才回收，最保守）。
      //   ② **没有认领锁**（`exec-cli` 在已在 `in_progress` 的卡上派单时不建锁的那条路）→
      //      既有路径**根本扫不到**（它只扫 `claim_lock is not null`）⇒ 这里补「无心跳在途自愈」那条。
      //      此前这条路上诊断给的「回收失效认领」按钮恒 409 ⇒ 人点不动 = 没有处置入口。
      let r = store.reclaimStaleClaim(ref);
      if (!r.reclaimed && r.reason === "not-claimed") r = store.reclaimUnwatchedInflight(ref);
      if (r.reclaimed) {
        refreshDiagnosticsAfterFix(store, ref); // 卡 `-248`：回收认领后重算（`unclaimed` 消解）
        const t = store.getTaskById(store.requireTaskRef(ref).id);
        emit("task.updated", { taskId: t.id, identifier: t.identifier, status: t.status });
      }
      return { status: r.reclaimed ? 200 : 409, payload: r };
    }
    // FR-76：把执行反馈里的"下一步建议"跟进掉（派生为子任务 / 忽略）。
    const taskFollowupRoute = /^\/api\/tasks\/([^/]+)\/followup$/.exec(pathname);
    if (taskFollowupRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "followup 仅支持 POST");
      const ref = decodeURIComponent(taskFollowupRoute[1]);
      const action = String(body.action ?? "derive");
      if (action === "derive") {
        const title = String(body.title ?? "").trim();
        if (!title) throw invalidField("title", "派生为子任务需要提供 title（建议内容）");
        const child = store.deriveSubtask(ref, { title: title.slice(0, 200), actor: body.actor ?? "human" });
        emit("task.updated", { taskId: child.id, identifier: child.identifier, status: child.status });
        return { status: 201, payload: { derived: true, child } };
      }
      if (action === "dismiss") {
        const task = store.requireTaskRef(ref);
        const note = String(body.title ?? "").trim();
        store.addComment(task.id, { body: `已忽略「下一步建议」${note ? `：${note}` : ""}（人工决策：不派生任务）` });
        emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
        return { status: 200, payload: { dismissed: true, identifier: task.identifier } };
      }
      throw invalidField("action", `action 只支持 derive / dismiss（收到 ${action}）`);
    }
    // CLI 执行器（FR-85 前置）：**由看板侧真的调 `cli:*` CLI 干活**（本仓库约定 engineer → cli:claude）。
    // 默认同步等待（人工触发时要拿到证据）；`?async=1` 后台跑；`dryRun` 只回执行计划不真跑。
    const taskExecCliRoute = /^\/api\/tasks\/([^/]+)\/exec-cli$/.exec(pathname);
    if (taskExecCliRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "exec-cli 仅支持 POST");
      const task = store.requireTaskRef(decodeURIComponent(taskExecCliRoute[1]));
      // FR-85b：人工校验任务是升级门，不得交给 CLI 执行器跑掉
      if (isHumanReviewTask(task)) {
        throw new TbError("HUMAN_REVIEW_NOT_EXECUTABLE", `任务 ${task.identifier} 是人工校验任务：不得交给 CLI 执行器，请用人工结论入口处置`, { identifier: task.identifier });
      }
      const project = store.getProject(task.projectId);
      const settings = store.getProjectSettings(task.projectId);
      const role = String(body.role ?? "engineer");
      // 卡 `-238`（R174）：**按卡选执行者**（可选）。不传 = 逐字节走原口径（项目 `roles[].executor` 决定），
      // 传了 = 只对这一张卡生效，且**不绕过任何既有门**（人工校验 / 归因 / 授权 / 评审一个不落，见下）。
      const requestedExecutor = body.executor ?? searchParams.get("executor") ?? null;
      let chosenSpec = null;
      let executor = null;
      let binPath = null;
      if (requestedExecutor !== null && String(requestedExecutor).trim() !== "") {
        chosenSpec = findExecutorSpec(requestedExecutor);
        const known = EXECUTOR_SPECS.map((spec) => spec.id).join(" / ");
        if (!chosenSpec) {
          throw new TbError("EXECUTOR_UNKNOWN", `未知执行者「${String(requestedExecutor)}」：可用 ${known}`, { requested: String(requestedExecutor), known: EXECUTOR_SPECS.map((spec) => spec.id) });
        }
        // 三条「选不了」**分开报**：人要据此决定去装 CLI、去改项目设置、还是换入口。
        if (chosenSpec.kind !== EXECUTOR_KINDS.CLI) {
          throw new TbError("EXECUTOR_NOT_CLI", `执行者 ${chosenSpec.id}（kind=${chosenSpec.kind}）不是 CLI 通道：${chosenSpec.kind === EXECUTOR_KINDS.TEAM ? "团队派发请用 POST /api/teams" : "宿主会话请用 POST /api/tasks/:ref/execute"}`, { executor: chosenSpec.id, kind: chosenSpec.kind });
        }
        if (isExecutorForbidden(chosenSpec, settings)) {
          throw new TbError("EXECUTOR_FORBIDDEN", `执行者 ${chosenSpec.id} 在项目 forbiddenExecutors 中：项目禁用的执行者不得按卡选择（改项目设置后才可选）`, { executor: chosenSpec.id });
        }
        const probe = executorProbe(chosenSpec.command);
        if (!probe.installed) {
          throw new TbError("EXECUTOR_NOT_INSTALLED", `执行者 ${chosenSpec.id} 未安装：已查 PATH · ~/.npm-global/bin · ~/.local/bin · /opt/homebrew/bin，未找到 ${chosenSpec.command}`, { executor: chosenSpec.id, command: chosenSpec.command, searched: probe.searched });
        }
        binPath = probe.binPath;
        executor = { id: chosenSpec.id, cli: chosenSpec.command, binPath, role };
      } else {
        executor = resolveCliExecutor(settings, { role });
      }
      if (!executor) throw new TbError("NO_CLI_EXECUTOR", `项目 ${task.projectId} 没有可用的 CLI 执行器（teamTemplate.roles[].executor 需为 cli:*，且不在 forbiddenExecutors 中）`);
      const cwd = project?.workspacePath ?? null;
      const prompt = buildTaskPrompt(task, { project, requirementId: task.requirementId ?? null, verifyCommand: settings?.teamTemplate?.engineer?.verifyCommand ?? null });
      // 参数：显式选了执行者 ⇒ 由注册表给（claude 仍复用 `cliArgsFor`，含 engineer.args 覆盖语义）；
      // 否则原样 `cliArgsFor`（老路径的 plan 一字不差）。
      const plan = {
        executor: executor.id, cli: binPath ?? executor.cli, role: executor.role ?? role, cwd,
        args: chosenSpec ? (buildExecutorArgs(chosenSpec, { cwd, settings, prompt }) ?? cliArgsFor({ executorId: executor.id, cwd, settings })) : cliArgsFor({ executorId: executor.id, cwd, settings }),
        promptVia: chosenSpec?.promptVia ?? "stdin",
        prompt,
      };
      // 卡 `-257`：预览也要**如实说清这条命令会怎么下发** —— 人看完预览才知道是「交主会话」还是「服务端直跑」。
      const wantMain = body.direct !== true && searchParams.get("direct") !== "1";
      if (body.dryRun === true || searchParams.get("dryRun") === "1") {
        const dryRef = wantMain ? resolveSessionRef(store, task) : { sessionId: null, source: null };
        const drySid = dryRef.sessionId ?? null;
        return { status: 200, payload: {
          ran: false, dryRun: true, plan,
          via: wantMain ? "main-session" : "direct",
          mainSession: wantMain ? {
            sessionId: drySid, source: dryRef.source ?? null,
            deliverable: Boolean(drySid) && typeof store.hostSessionPort?.sendPrompt === "function",
          } : null,
          promptToMainSession: wantMain && drySid ? buildMainSessionCliPrompt({ task, project, executor, plan }) : null,
        } };
      }
      const timeoutMs = Number(body.timeoutMs ?? 0) > 0 ? Number(body.timeoutMs) : DEFAULT_TIMEOUT_MS;
      // FR-40 归因门（2026-10-22 · CLI 链路验证台 `tools/bench-cli-chain.mjs` 抓到）：
      // `/exec-cli` 是**第三条真的会干活的执行入口**（另两条＝`/execute` 与 `POST /api/teams` 派发），
      // 此前只判人工校验门 ⇒ 未归因的卡照样被 CLI **真跑**（真 spawn 子进程 + 状态流转到「待验收」），
      // 而归因门只在 `claimForCliExecution` 里被 try/catch 吞成 `outcome.note`（不抛、不阻断）
      // ⇒ 同一类缺口「门判定必须**先于**副作用」在这条路上失效。
      // 口径：只加**归因门**，**不加**完整 `assertExecutable` —— CLI 执行器有意支持非 `todo` 状态
      // （`claimForCliExecution` 的 `direct-handoff`：人工显式点击即授权，backlog/in_review/done 都要如实进
      // 「进行中」），套 `assertExecutable` 会把这条设计挡掉。
      // `dryRun` 保持宽松：只回执行计划、无副作用，预览不该被归因门挡住。
      store.assertAttributed(task.identifier);
      // ── 卡 `-257`（需求 `R183`）：CLI 执行器**默认经项目主会话下发并跟踪** ────────────────────
      // 用户拍板的口径：除「DSH 宿主会话」直接执行外，其他非绑定会话的 agent 执行者一律交
      // **项目主会话**下发并跟踪，卡片的执行反馈也由主会话回写。
      //
      // 为什么（真机 `-246` 的硬证）：服务端直跑 `claude -p` 时，进程与任何会话都无关 ——
      // 人点「打开执行会话」只看得到项目主会话、里面一条记录都没有，`task_runs` 也只有
      // `actor=cli-executor` / `session_id=null`，磁盘上更没有输出。执行过程不可观察。
      //
      // 保留 `direct:true`（或 `?direct=1`）＝服务端直跑：隔离验证台、无宿主实例、自动化脚本要走这条路，
      // 但它们**必须显式声明**，不再是被默认落到的静默旁路。
      //
      // 门序红线：本分支在 `assertAttributed` **之后** —— 未归因的卡连"投递"都不该发生。
      let fallbackNote = null; // 回落直跑时的如实标注（null ⇒ 不适用）
      const viaMain = wantMain; // 同一个判据（dryRun 已在上面早返回，不会走到这里）
      if (viaMain) {
        const resolved = resolveSessionRef(store, task);
        const mainSid = resolved.sessionId ?? null;
        const mainSource = resolved.source ?? null;
        const port = store.hostSessionPort;
        const canDispatch = Boolean(mainSid) && Boolean(port) && typeof port.sendPrompt === "function";
        if (canDispatch) {
          const cliPrompt = buildMainSessionCliPrompt({ task, project, executor, plan });
          let sent = null;
          let reason = null;
          try { sent = await port.sendPrompt(mainSid, cliPrompt); }
          catch (error) { reason = error?.code ?? String(error?.message ?? error); }
          const delivered = Boolean(sent?.sent ?? sent?.delivered ?? false);
          if (!delivered) {
            // **投递失败不回落直跑**：回落会让"记录在哪里"悄悄变掉，正是本轮要消除的不可观察性。
            // 如实回 200 + delivered:false + 原因，由人决定（重试 / 重建主会话 / 显式直跑）。
            const why = reason ?? sent?.reason ?? "not-delivered";
            // 卡 `-310`（R202）：失败必须**在卡上留痕**（不能只活在这一轮 HTTP 响应里），
            // 且 `nextAction` 必须按宿主真实能力分流 —— `uiWorkspace=false` 时「打开执行会话」
            // 在服务端这条路上必然失败，指过去等于给人一个死按钮。
            let caps = null;
            try { caps = typeof port?.capabilities === "function" ? port.capabilities() : null; } catch { caps = null; }
            let liveness = null;
            try { if (mainSid && typeof port?.sessionState === "function") liveness = await port.sessionState(mainSid); } catch { liveness = null; }
            const guide = buildDeliveryFailureGuide({ reason: why, sessionId: mainSid, source: mainSource, capabilities: caps, liveness });
            try { store.addComment(task.identifier, { body: guide.commentBody }); } catch { /* 留痕失败不能反噬主响应（审计仍会记） */ }
            try { store.recordAudit({ actor: "board", action: "exec-cli-via-main", target: task.identifier, allowed: false, reason: why, detail: `session=${mainSid} source=${mainSource ?? "null"} executor=${executor.id} nextActionMode=${guide.mode}` }); } catch { /* ignore */ }
            emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
            return { status: 200, payload: {
              ran: false, via: "main-session", delivered: false,
              sessionId: mainSid, source: mainSource, executor: executor.id, reason: why,
              nextAction: guide.nextAction, nextActionMode: guide.mode,
              hostCapabilities: caps, sessionLiveness: liveness,
              prompt: cliPrompt,
            } };
          }
          // ① 绑定会话：任务级引用 → 项目主会话（「打开执行会话」自此直达记录所在的那条会话）
          const bound = store.rebindTaskSession(task.identifier, mainSid);
          // ② 认领 + 进「进行中」+ 开尝试记录（会话标识一并落库，尝试记录也能反查到会话）
          const claim = claimForCliExecution(store, task.identifier, { actor: "cli-executor", sessionId: mainSid });
          const after = store.requireTaskRef(task.identifier);
          store.addComment(task.identifier, { body: [
            `已交项目主会话下发执行（CLI 执行器 ${executor.id}）`,
            `- 会话：${mainSid}（来源 ${mainSource ?? "未知"}）—— 执行记录就在这条会话里，点「打开执行会话」直达`,
            `- 工作目录：${plan.cwd ?? "（未设置）"}`,
            `- 命令：${plan.cli ?? ""} ${(plan.args ?? []).join(" ")}`.trim(),
            `- 回写要求：主会话跑完写四节证据 → 提交「待验收」（或写失败原因）；完成仍由人确认`,
          ].join("\n") });
          try { store.recordAudit({ actor: "board", action: "exec-cli-via-main", target: task.identifier, allowed: true, reason: sent?.reason ?? "delivered", detail: `session=${mainSid} source=${mainSource ?? "null"} executor=${executor.id} sessionBound=${bound.changed}` }); } catch { /* ignore */ }
          emit("task.updated", { taskId: after.id, identifier: after.identifier, status: after.status });
          return { status: 202, payload: {
            ran: true, async: true, via: "main-session", delivered: true,
            sessionId: mainSid, source: mainSource, executor: executor.id,
            plan, prompt: cliPrompt, claim, status: after.status,
          } };
        }
        // 无主会话 / 无宿主通道 ⇒ 回落直跑，但**必须在卡片上留痕**：
        // 「这次执行不在任何会话里」是可观察性事实，不能只存在于这一次的 HTTP 响应里。
        const fallbackReason = mainSid ? "host-unavailable" : "no-main-session";
        fallbackNote = { via: "direct", delivered: false, fallbackReason, mainSession: { sessionId: mainSid, source: mainSource } };
        store.addComment(task.identifier, { body: `⚠ 未走项目主会话：${fallbackReason === "no-main-session" ? "任务与项目都没有可用会话引用" : "当前实例没有宿主会话通道"} ⇒ 本次由服务端**直跑** CLI。\n- 执行记录**不在任何会话里**（进程独立，退出后只剩本卡评论与尝试记录）\n- 要让它可观察：先「重建并绑定项目主会话」，再重新下发` });
        try { store.recordAudit({ actor: "board", action: "exec-cli-via-main", target: task.identifier, allowed: true, reason: `fallback-direct:${fallbackReason}`, detail: `session=${mainSid ?? "null"} executor=${executor.id}` }); } catch { /* ignore */ }
      } else {
        // 显式 `direct:true` ⇒ 回包里也写明通道，否则「这次到底是哪条路」只能靠调用方记着自己传了什么。
        fallbackNote = { via: "direct", delivered: false, explicitDirect: true };
      }
      // 真实落盘：先认领并转「进行中」——否则看板只看到 todo / 原状态，且与执行循环之间没有互斥。
      // 口径见 `claimForCliExecution`：todo 走授权门；其它状态（人工显式点击即授权）也**必须如实
      // 进入「进行中」**，否则整个执行期看板显示错误的列（2026-10-18 实测 -73 停在「待办池」14 分钟）。
      const claim = claimForCliExecution(store, task.identifier, { actor: "cli-executor" });
      emit("task.updated", { taskId: task.id, identifier: task.identifier, status: store.requireTaskRef(task.identifier).status });
      const fire = () => executeTaskWithCli({
        store, task, project, settings, role, timeoutMs,
        resolvedExecutor: executor,
        argsOverride: chosenSpec ? plan.args : null,
        promptVia: plan.promptVia,
      }).catch((error) => ({ ran: false, reason: String(error?.message ?? error) }));
      if (body.async === true || searchParams.get("async") === "1") {
        fire();
        emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
        return { status: 202, payload: { ran: true, async: true, executor: executor.id, plan, claim, ...(fallbackNote ?? {}) } };
      }
      const r = await fire();
      emit("task.updated", { taskId: task.id, identifier: task.identifier, status: store.requireTaskRef(task.identifier).status });
      return {
        status: 200,
        payload: {
          ran: Boolean(r.ran), executor: r.executor?.id ?? executor.id, reason: r.reason ?? null,
          ok: r.result?.ok ?? false, exitCode: r.result?.exitCode ?? null, timedOut: r.result?.timedOut ?? false,
          durationMs: r.result?.durationMs ?? 0, cwd: r.result?.cwd ?? null, files: r.result?.diff?.files ?? [],
          stdout: r.result?.stdout ?? "", stderr: r.result?.stderr ?? "", comment: r.comment ?? null,
          claim,
          ...(fallbackNote ?? {}),
          status: store.requireTaskRef(task.identifier).status,
        },
      };
    }
    // 打开任务执行会话（人工介入调试/继续）——FR-84：**三级回落 + 打开前探活**。
    // 回落链：任务自身会话 → 项目主会话 → 项目已关联会话（排除 rejected，取最新）。
    // 探活口径：`exists === false`（确认失效）直接失败并标记 stale，**不再尝试打开**；
    //          `exists === null`（判不准）**照旧尝试**，不得当作失效。
    const taskOpenSessionRoute = /^\/api\/tasks\/([^/]+)\/open-session$/.exec(pathname);
    if (taskOpenSessionRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "open-session 仅支持 POST");
      const task = store.requireTaskRef(decodeURIComponent(taskOpenSessionRoute[1]));
      const project = store.getProject(task.projectId) ?? null;
      // FR-97：三级回落（任务会话 → 项目主会话 → 项目已关联会话，排除 rejected）此前**内联**在此，
      // 与 `resolveSessionRef` 同逻辑却各写一份 —— 改口径必然漏改一处。改为**复用共享函数**，
      // `dispatch-main-session` 等新动作因此自动与本路由同口径（不另写第二份解析）。
      const resolved = resolveSessionRef(store, task);
      const sid = resolved.sessionId ?? null;
      const source = resolved.source ?? null;
      if (!sid) return { status: 200, payload: { opened: false, sessionId: null, source: null, reason: "no-session", stale: false } };
      const liveness = await sessionStateOf(sid);
      if (liveness.exists === false) {
        return { status: 200, payload: { opened: false, sessionId: sid, source, reason: "session-gone", stale: true, liveness } };
      }
      // FR-84 补口：**先判归属再打开** —— 该会话属于别的工作区时默认**不静默打开**（打开的是别人的会话）。
      const origin = await sessionOriginOf(sid, project);
      if (origin.mismatch === true && body?.force !== true) {
        return { status: 200, payload: { opened: false, sessionId: sid, source, reason: "session-other-workspace", stale: false, liveness, origin } };
      }
      const port = store.hostSessionPort;
      if (!port || typeof port.openSession !== "function") return { status: 200, payload: { opened: false, sessionId: sid, source, reason: "host-unavailable", hostCapabilities: null, nextAction: HOST_UNAVAILABLE_NEXT, stale: false, liveness, origin } };
      try { const r = await port.openSession(sid); return { status: 200, payload: { opened: Boolean(r?.opened), sessionId: sid, source, reason: r?.reason ?? null, stale: false, liveness, origin } }; }
      catch (error) { return { status: 200, payload: { opened: false, sessionId: sid, source, reason: error?.code ?? String(error?.message ?? error), stale: false, liveness, origin } }; }
    }

    // ── FR-97 · 出口一：交项目主会话执行（调试修复）────────────────────────────────
    // 为「看板内无法规范流转执行」的卡提供一个**能真的往前推**的动作：把带边界红线的调试修复指令
    // 投递给项目主会话。刻意与 `/open-session` 同口径（同一条 resolveSessionRef + 同一套探活），
    // 不另写第二份解析 —— 见上面 open-session 路由里的抽取说明。
    const taskDispatchMainRoute = /^\/api\/tasks\/([^/]+)\/dispatch-main-session$/.exec(pathname);
    if (taskDispatchMainRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "dispatch-main-session 仅支持 POST");
      const task = store.requireTaskRef(decodeURIComponent(taskDispatchMainRoute[1]));
      // 人工校验任务是升级门：结论只能人给，不交给主会话"顺手修掉"。
      if (isHumanReviewTask(task)) {
        throw new TbError("HUMAN_REVIEW_NOT_EXECUTABLE", `任务 ${task.identifier} 是人工校验任务：不得派发执行，请用人工结论入口处置`, { identifier: task.identifier });
      }
      const project = store.getProject(task.projectId) ?? null;
      const resolved = resolveSessionRef(store, task);
      const sid = resolved.sessionId ?? null;
      const source = resolved.source ?? null;
      // 三级都解析不到 → 明确告诉人去重建主会话，**不抛 500、不静默、不写空会话标识**。
      if (!sid) {
        return { status: 200, payload: { delivered: false, sessionId: null, source: null, reason: "no-session", nextAction: "重建并绑定项目主会话" } };
      }
      // 探活口径与 open-session 一致：**只有 exists===false 才算失效**（null ＝ 查不到，不当失效）。
      const liveness = await sessionStateOf(sid);
      if (liveness.exists === false) {
        return { status: 200, payload: { delivered: false, sessionId: sid, source, reason: "session-gone", nextAction: "重建并绑定项目主会话", stale: true, liveness } };
      }
      const prompt = buildDebugDispatchPrompt({
        task,
        project,
        note: body?.note ?? null,
        nextStep: body?.nextStep ?? null,
      });
      const port = store.hostSessionPort;
      if (!port || typeof port.sendPrompt !== "function") {
        return { status: 200, payload: { delivered: false, sessionId: sid, source, reason: "host-unavailable", hostCapabilities: null, nextAction: HOST_UNAVAILABLE_NEXT, prompt } };
      }
      let result = null;
      try { result = await port.sendPrompt(sid, prompt); }
      catch (error) {
        const reason = error?.code ?? String(error?.message ?? error);
        try { store.recordAudit({ actor: "board", action: "debug-dispatch-main-session", target: task.identifier, allowed: true, reason, detail: `投递失败：${reason}` }); } catch { /* ignore */ }
        return { status: 200, payload: { delivered: false, sessionId: sid, source, reason, nextAction: "查看主会话状态后重试" } };
      }
      const delivered = Boolean(result?.sent ?? result?.delivered ?? false);
      const reason2 = result?.reason ?? null;
      // 投递成功 ⇒ 卡进「进行中」（执行侧可写 in_progress，红线只禁 done）。
      // 用 `updateTask`（带 expectedVersion 的乐观锁）而不是直接改库：并发下不覆盖他人的改动。
      let updated = store.requireTaskRef(task.identifier);
      if (delivered) {
        updated = store.updateTask(task.identifier, { expectedVersion: updated.version, status: "in_progress", actor: "agent" });
        store.claimTask(task.identifier, { sessionId: sid, sourceStatus: updated.status });
        store.addComment(task.identifier, { body: `已交项目主会话执行（调试修复）\n- 会话：${sid}（来源 ${source ?? "未知"}）\n- 投递：${delivered ? "成功" : "失败"}${reason2 ? `（${reason2}）` : ""}\n- 指令摘要：调试修复 ${task.identifier}「${task.title}」——修复看板卡无法规范流转的问题；边界红线与回报格式见指令正文。` });
        try { store.recordAudit({ actor: "board", action: "debug-dispatch-main-session", target: task.identifier, allowed: true, reason: reason2 ?? "delivered", detail: `session=${sid} source=${source ?? "null"}` }); } catch { /* ignore */ }
        emit("task.updated", { taskId: updated.id, identifier: updated.identifier, status: updated.status });
      }
      return { status: 200, payload: { delivered, sessionId: sid, source, reason: reason2, stale: false, liveness, prompt } };
    }

    // ── FR-97 · 出口二：转为执行调试 ───────────────────────────────────────────────
    // 给人接手的**显式标记**：加 `执行调试` 标签（幂等去重）并回「待办」，便于集中筛出来处理。
    // 不加表、不加列 —— 用 labels / 评论 / 事件承载（本卡口径）。
    const taskToDebugRoute = /^\/api\/tasks\/([^/]+)\/to-debug$/.exec(pathname);
    if (taskToDebugRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "to-debug 仅支持 POST");
      const ref = decodeURIComponent(taskToDebugRoute[1]);
      const task = store.requireTaskRef(ref);
      if (isHumanReviewTask(task)) {
        throw new TbError("HUMAN_REVIEW_NOT_EXECUTABLE", `任务 ${task.identifier} 是人工校验任务：结论请走人工结论入口`, { identifier: task.identifier });
      }
      // 归因门在先：未归因的卡转调试也走不通，先说清。
      store.assertAttributed(task.identifier);
      const DEBUG_LABEL = "执行调试";
      const labels = Array.isArray(task.labels) ? [...task.labels] : [];
      const already = labels.some((l) => String(l ?? "").trim() === DEBUG_LABEL);
      if (!already) labels.push(DEBUG_LABEL);
      // 幂等：已在调试标签则不重复追加；状态一律回 todo（未授权不开工 ⇒ 不直接 in_progress）。
      const updated = store.updateTask(task.identifier, { expectedVersion: task.version, labels, status: "todo", actor: "agent" });
      store.addComment(task.identifier, { body: already
        ? `已标记为「${DEBUG_LABEL}」（此前已标记，未重复追加）并回「待办」——由人接手处理。`
        : `已转为「${DEBUG_LABEL}」并回「待办」——该卡的下一步需要宿主/终端环境介入，由人接手处理。` });
      try { store.recordAudit({ actor: "board", action: "to-debug", target: task.identifier, allowed: true, reason: "host-action-needed", detail: `label=${DEBUG_LABEL} status=todo` }); } catch { /* ignore */ }
      emit("task.updated", { taskId: updated.id, identifier: updated.identifier, status: updated.status });
      return { status: 200, payload: { task: updated, labeled: true, idempotent: already } };
    }
    // 任务 ↔ 执行会话 / 归属团队（FR-42/43 关联呈现）：任务详情右侧的"归属团队"面板数据源。
    const taskTeamRoute = /^\/api\/tasks\/([^/]+)\/team$/.exec(pathname);
    if (taskTeamRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "task team 仅支持 GET");
      const ref = decodeURIComponent(taskTeamRoute[1]);
      const task = store.requireTaskRef(ref);
      // FR-67：与派发同口径 —— 活跃执行者团队优先，回落项目引擎配置。
      const engine = activeEngine(store, task.projectId);
      // FR-50：回显的质量门链与**派发时同口径**（配置顺序 / 未配置回落默认）——避免"派发指令"与"详情回显"两套口径。
      const qualityGates = store.getProjectSettings(task.projectId)?.teamTemplate?.qualityGates ?? null;
      const teams = store.listTeamRuns({ targetTask: ref }).map((run) => {
        const members = store.listTeamMembers(run.id);
        const tasks = store.listTeamTasks(run.id).map((tt) => ({ ...tt, attempts: store.listTeamAttempts(tt.id) }));
        const directive = buildTeamDirective({ teamId: run.id, targetTask: task.identifier, targetRequirement: task.requirementId, members: members.map((m) => m.role), tasks: [{ task: task.identifier, subject: task.title }], qualityGates }, engine);
        return { run, members, tasks, directive };
      }).filter((e) => e.members.length > 0 || e.tasks.length > 0); // 跳过空 run，避免详情显示"空团队"掩盖真实反馈
      // 卡 `-247`（需求 `R178` ④）：**团队侧反查** —— 这张卡在承载环境 agent-team 插件那边是哪个 t-id。
      // 只读同步：读工作区 `.agent-teams/<team>/team.json`，不写 team_tasks、不改插件产物。
      // 命中不到 ⇒ 如实给「看板只展示、不参与团队状态」的明文声明（不臆断"没有团队在跑"）。
      let bridge = null;
      try {
        const project = store.requireProject(task.projectId);
        const pluginTeams = await readPluginTeams(project.workspacePath ?? null);
        const bridgeRows = mapCardToTeamTasks(task.identifier, pluginTeams);
        bridge = {
          mode: BRIDGE_MODE,
          policy: BRIDGE_POLICY,
          policyTitle: BRIDGE_POLICY_TITLE,
          workspacePath: project.workspacePath ?? null,
          pluginTeamCount: pluginTeams.length,
          mapped: bridgeRows.length > 0,
          rows: bridgeRows,
        };
      } catch {
        bridge = { mode: BRIDGE_MODE, policy: BRIDGE_POLICY, policyTitle: BRIDGE_POLICY_TITLE, workspacePath: null, pluginTeamCount: 0, mapped: false, rows: [] };
      }
      return {
        status: 200,
        payload: {
          task: { id: task.id, identifier: task.identifier, title: task.title, status: task.status, sessionId: task.sessionId ?? null },
          engine, teams, count: teams.length, lock: store.getTaskLock(ref), bridge,
        },
      };
    }
    const taskExecActionRoute = /^\/api\/tasks\/([^/]+)\/execution\/(fail|review|retry|release)$/.exec(pathname);
    if (taskExecActionRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "execution 动作仅支持 POST");
      const ref = decodeURIComponent(taskExecActionRoute[1]);
      const action = taskExecActionRoute[2];
      const task = action === "fail" ? store.recordTaskExecutionFailure(ref, { evidence: body.evidence, kind: body.kind })
        : action === "review" ? store.submitTaskForReview(ref, { comment: body.comment, summary: body.summary })
        : action === "retry" ? store.retryTaskExecution(ref)
        : store.releaseTaskAssignment(ref);
      refreshDiagnosticsAfterFix(store, task.identifier); // 卡 `-248`：修复动作后重算 ⇒ 该消的诊断当场消解
      emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
      return { status: 200, payload: { task } };
    }
    // FR-83：评审流程（请求评审 / 请求返工 / 评审通过）——评审是一等流程，不是单向"提交待验收"
    const taskReviewRoute = /^\/api\/tasks\/([^/]+)\/review$/.exec(pathname);
    if (taskReviewRoute) {
      const ref = decodeURIComponent(taskReviewRoute[1]);
      if (method === "GET") {
        const task = store.requireTaskRef(ref);
        const { detectReviewDeadlock } = await import("../core/review.mjs");
        return {
          status: 200,
          payload: {
            identifier: task.identifier, status: task.status, reviewState: task.reviewState ?? null,
            reviewer: task.reviewer ?? null, round: task.reviewRound ?? 0,
            requestedAt: task.reviewRequestedAt ?? null, sourceStatus: task.reviewSourceStatus ?? null,
            dependsOn: task.reviewDependsOn ?? null, deadlock: detectReviewDeadlock(store, task),
          },
        };
      }
      if (method !== "POST") throw new TbError("USAGE_ERROR", "review 仅支持 GET / POST");
      const action = String(body.action ?? "request");
      const result = action === "request" ? store.requestReview(ref, { reviewer: body.reviewer ?? null, dependsOn: body.dependsOn ?? null, comment: body.comment ?? "", summary: body.summary ?? null, actor: body.actor ?? "human" })
        : action === "changes" ? store.requestChanges(ref, { comment: body.comment ?? "", actor: body.actor ?? "reviewer" })
        : action === "approve" ? store.approveReview(ref, { comment: body.comment ?? "", actor: body.actor ?? "reviewer" })
        : null;
      if (!result) throw invalidField("action", "action 只支持 request / changes / approve");
      refreshDiagnosticsAfterFix(store, result.task.identifier); // 卡 `-248`：指派评审者后重算（`review_deadlock` 消解）
      emit("task.updated", { taskId: result.task.id, identifier: result.task.identifier, status: result.task.status });
      return { status: 200, payload: result };
    }
    // ---- 人工校验任务（FR-85b · 人在环升级门） ----
    const projectHumanReviewsRoute = /^\/api\/projects\/([^/]+)\/human-reviews$/.exec(pathname);
    if (projectHumanReviewsRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "human-reviews 仅支持 GET");
      const projectId = decodeURIComponent(projectHumanReviewsRoute[1]);
      const state = searchParams.get("state") ?? null;
      const items = store.listHumanReviews({ projectId, state });
      const pending = store.humanReviewPending(projectId);
      return {
        status: 200,
        payload: {
          projectId, state, items, count: items.length, pendingCount: pending.length,
          pending: pending.map((t) => ({ identifier: t.identifier, title: t.title, category: t.humanReviewCategory ?? null, createdAt: t.createdAt ?? null })),
        },
      };
    }
    const taskHumanReviewConcludeRoute = /^\/api\/tasks\/([^/]+)\/human-review\/conclude$/.exec(pathname);
    if (taskHumanReviewConcludeRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "human-review/conclude 仅支持 POST");
      const ref = decodeURIComponent(taskHumanReviewConcludeRoute[1]);
      const result = store.concludeHumanReview(ref, { conclusion: body.conclusion, comment: body.comment ?? "", actor: body.actor ?? "human" });
      emit("task.updated", { taskId: result.task.id, identifier: result.task.identifier, status: result.task.status });
      return { status: 200, payload: result };
    }
    // 派发人工校验任务（FR-85b：四类情形升级为"人在环门"）。
    // 判定与草案**全部由服务端按可核验痕迹算**（不接受客户端塞分类）；判不准即拒绝（HUMAN_REVIEW_NOT_CONFIDENT）。
    const taskHumanReviewRoute = /^\/api\/tasks\/([^/]+)\/human-review$/.exec(pathname);
    if (taskHumanReviewRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "human-review 仅支持 POST");
      const ref = decodeURIComponent(taskHumanReviewRoute[1]);
      const task = store.requireTaskRef(ref);
      if (isHumanReviewTask(task)) throw new TbError("HUMAN_REVIEW_NOT_KIND", `任务 ${task.identifier} 已是人工校验任务：结论请走 conclude 入口`, { identifier: task.identifier });
      const probe = humanReviewProbe(store, task);
      const classification = probe.classification;
      if (!classification?.confident || !classification.category) {
        throw new TbError("HUMAN_REVIEW_NOT_CONFIDENT", `证据不足，不升级：${classification?.confidenceReason ?? "判不准就不升级"}`, { identifier: task.identifier, missing: classification?.missing ?? [] });
      }
      // FR-85 已结论水位线（2026-10-19 真机补）：同类已给出结论、且本次判定由**更早的**申报驱动 ⇒ 不得再造同类卡。
      // 否则「派发人工校验任务」这个按钮对一条常驻申报评论可以无限造卡（诊断会每轮重新产出该门）。
      const answered = humanReviewAnsweredBy(classification, probe.declarations, store.listHumanReviews({ projectId: task.projectId, state: "concluded" }));
      if (answered) {
        throw new TbError("HUMAN_REVIEW_ALREADY_EXISTS", `项目 ${task.projectId} 的同类人工校验任务 ${answered.identifier} 已给出结论（${answered.humanReviewConclusion}）：如需重新升级，请先补一条**更新的**申报评论`, { identifier: answered.identifier, category: classification.category });
      }
      let plan;
      try { plan = planHumanReview(probe.input); } catch (error) { throw new TbError("HUMAN_REVIEW_DRAFT_INVALID", String(error?.message ?? error), { identifier: task.identifier }); }
      const actor = body.actor ?? "human";
      const humanTask = store.createHumanReviewTask({
        projectId: task.projectId, draft: plan.draft, actor,
        requirementId: task.requirementId ?? null, relatedTask: task.identifier,
        priority: body.priority ?? "high",
      });
      // **停手等人**：原任务移出可开工池，一直停在「受阻」，直到人工结论把它放行（conclude → continue）。
      // 用 holdForHumanReview 而**不是** blockTask：后者的复发/类型会覆盖掉"升级门赖以成立的证据"。
      let blocked = null;
      try {
        blocked = store.holdForHumanReview(task.identifier, {
          reason: `FR-85 人在环升级门：已派发人工校验任务 ${humanTask.identifier}（类别=${classification.category}），结论给出前不自动推进`,
          actor, reviewTask: humanTask.identifier,
        });
      } catch { /* 原任务已是终态等 → 不阻断建卡 */ }
      emit("task.updated", { taskId: humanTask.id, identifier: humanTask.identifier, status: humanTask.status, humanReview: true });
      if (blocked) emit("task.updated", { taskId: blocked.id, identifier: blocked.identifier, status: blocked.status });
      return { status: 201, payload: { task: humanTask, classification, evidence: probe.evidence, original: blocked } };
    }
    const taskDepsRoute = /^\/api\/tasks\/([^/]+)\/dependencies$/.exec(pathname);
    if (taskDepsRoute) {
      const ref = decodeURIComponent(taskDepsRoute[1]);
      if (method === "GET") return { status: 200, payload: store.listTaskDependencies(ref) };
      if (method === "POST") return { status: 201, payload: store.addTaskDependency({ blocker: body.blocker, blocked: ref, reason: body.reason }) };
      if (method === "DELETE") {
        const blocker = searchParams.get("blocker") ?? body.blocker;
        return { status: 200, payload: store.removeTaskDependency({ blocker, blocked: ref }) };
      }
      throw new TbError("USAGE_ERROR", `依赖路由不支持 ${method}`);
    }
    const taskReadyRoute = /^\/api\/tasks\/([^/]+)\/ready$/.exec(pathname);
    if (taskReadyRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "ready 仅支持 GET");
      return { status: 200, payload: store.isTaskReady(decodeURIComponent(taskReadyRoute[1])) };
    }
    // 抽屉「下一步」引导（真机反馈 2026-10-22：抽屉只有按功能分类的按钮，没有任何一处回答
    // "我现在该干嘛"；人工校验门挡住的卡只有一行文字、连跳过去下结论的入口都没有）。
    // 推导口径唯一来源＝src/core/next-step.mjs（纯函数 + 单测覆盖）；本端点只做**只读**装配：
    // 查依赖表找出「待结论的人工校验前置」，并取看护读数，交给纯函数决定引导。
    const taskNextStepRoute = /^\/api\/tasks\/([^/]+)\/next-step$/.exec(pathname);
    if (taskNextStepRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "next-step 仅支持 GET");
      const task = store.requireTaskRef(decodeURIComponent(taskNextStepRoute[1]));
      const deps = store.listTaskDependencies(task.identifier);
      let humanReviewBlocker = null;
      for (const blocker of (deps?.blockers ?? [])) {
        const candidate = store.getTaskRef(blocker.identifier);
        if (!candidate) continue;
        if (!isHumanReviewTask(candidate)) continue;
        if (String(candidate.humanReviewState ?? "pending") === "concluded") continue;
        humanReviewBlocker = {
          identifier: candidate.identifier,
          title: candidate.title ?? null,
          category: candidate.humanReviewCategory ?? null,
        };
        break;
      }
      let stalled = false;
      try { stalled = assessTaskRef(store, task.identifier)?.state === "stalled"; } catch { stalled = false; }
      return { status: 200, payload: { task: task.identifier, humanReviewBlocker, nextStep: deriveNextStep(task, { humanReviewBlocker, stalled }) } };
    }
    // FR-93（缺陷 F-05）：看板空态引导口径。推导唯一来源＝src/core/empty-state.mjs（纯函数 + 单测）。
    // 本端点**只读**：查当前项目口径下的任务列表（含折叠卡），交给纯函数判断"为什么不显示"。
    // 前端是零依赖原生脚本（无法 import ESM），故按 next-step 的既有做法用只读端点传口径。
    const boardEmptyStateRoute = /^\/api\/projects\/([^/]+)\/empty-state$/.exec(pathname);
    if (boardEmptyStateRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "empty-state 仅支持 GET");
      const projectId = decodeURIComponent(boardEmptyStateRoute[1]);
      // 项目必须真实存在：否则「项目不存在」会被误报成「本项目暂无任务」（空态口径最忌讳的事就是臆断）
      store.requireProject(projectId);
      // 2026-10-22（续二十四）修复：取数口径必须与前端一致 —— 前端拿列数据走 `/api/tasks` 且**带筛选参数**，
      // 这里原先只用 `{ projectId }` 取全量，导致「筛选把卡全挡掉」时可见集仍非空 ⇒ 返回 `empty:false`
      // ⇒ 前端 `state.emptyState.empty` 为 false、**整块空态引导不渲染**（七列只剩「暂无任务」），
      // 正是 FR-93 要修的 F-05 场景（前端降级反而算对了 ⇒ 端点一上线行为比降级更差）。
      const emptyStatePriority = (searchParams.get("priority") ?? "").trim();
      const emptyStateLabel = (searchParams.get("label") ?? "").trim();
      // FR-26：会话归属维度也参与取数口径（缺失/空串＝「全部」，不当作筛选条件）
      const emptyStateSessionScope = (searchParams.get("sessionScope") ?? "").trim();
      // FR-14：搜索关键词同样参与取数口径（否则"搜索无命中"会被误判成"本项目暂无任务"）
      const emptyStateKeyword = (searchParams.get("q") ?? "").trim();
      const tasks = store.listTasks({
        projectId,
        priority: emptyStatePriority === "" ? undefined : emptyStatePriority,
        labels: emptyStateLabel === "" ? undefined : emptyStateLabel,
        sessionScope: emptyStateSessionScope === "" ? undefined : emptyStateSessionScope,
        q: emptyStateKeyword === "" ? undefined : emptyStateKeyword,
      }).map((task) => ({
        identifier: task.identifier,
        status: task.status,
        labels: task.labels ?? [],
      }));
      // 可见口径＝前端 FR-88 的折叠过滤；showArchived 由查询参数带入（默认 false = 默认视图）。
      const showArchived = searchParams.get("showArchived") === "1";
      const visible = showArchived ? tasks : tasks.filter((task) => !task.labels.includes("archived"));
      const emptyState = deriveEmptyState({
        allTasks: tasks,
        visibleTasks: visible,
        filters: { priority: emptyStatePriority, label: emptyStateLabel, sessionScope: emptyStateSessionScope, keyword: emptyStateKeyword },
        showArchived,
      });
      return { status: 200, payload: { project: projectId, emptyState } };
    }
    // 任务评论/反馈（执行证据、进展）
    const taskCommentsRoute = /^\/api\/tasks\/([^/]+)\/comments$/.exec(pathname);
    if (taskCommentsRoute) {
      const ref = decodeURIComponent(taskCommentsRoute[1]);
      if (method === "GET") { const task = store.requireTaskRef(ref); return { status: 200, payload: { comments: store.listComments(task.id) } }; }
      if (method === "POST") { const task = store.requireTaskRef(ref); const c = store.addComment(task.id, { body: body.body ?? body.comment ?? "", contract: body.contract }); emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status }); return { status: 201, payload: { comment: c } }; }
      throw new TbError("USAGE_ERROR", "comments 仅支持 GET 或 POST");
    }
    // FR-17：编辑一条评论（PATCH）。口径见 store.updateComment —— 乐观锁（冲突 → VERSION_CONFLICT/409）
    // + **编辑前原正文留痕**（comment_revisions，可回看）+ 机器证据评论只读（不得成为改写评审证据的旁路）。
    const taskCommentRoute = /^\/api\/tasks\/([^/]+)\/comments\/([^/]+)$/.exec(pathname);
    if (taskCommentRoute) {
      const ref = decodeURIComponent(taskCommentRoute[1]);
      const commentId = decodeURIComponent(taskCommentRoute[2]);
      const task = store.requireTaskRef(ref);
      if (method === "GET") {
        const comment = store.getComment(commentId);
        if (!comment || comment.taskId !== task.id) throw new TbError("COMMENT_NOT_FOUND", `评论不存在：${commentId}`, { commentId });
        return { status: 200, payload: { comment, revisions: store.listCommentRevisions(commentId) } };
      }
      if (method === "PATCH") {
        // 归属先校验：别让"编辑别的卡下的评论"绕开本任务路径（也不产生任何留痕副作用）。
        const existing = store.getComment(commentId);
        if (!existing || existing.taskId !== task.id) throw new TbError("COMMENT_NOT_FOUND", `评论不存在于任务 ${task.identifier}：${commentId}`, { commentId, identifier: task.identifier });
        const result = store.updateComment(commentId, {
          expectedVersion: body.version ?? body.expectedVersion,
          body: body.body ?? body.comment,
          actor: body.actor ?? "human",
        });
        if (result.changed) emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
        return { status: 200, payload: { comment: result.comment, changed: result.changed, revision: result.revision ?? null } };
      }
      throw new TbError("USAGE_ERROR", "单条评论仅支持 GET 或 PATCH");
    }
    // 复杂任务自动拆解为关联子任务（FR-69）
    const taskDecomposeRoute = /^\/api\/tasks\/([^/]+)\/decompose$/.exec(pathname);
    if (taskDecomposeRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "decompose 仅支持 POST");
      const parent = store.requireTaskRef(decodeURIComponent(taskDecomposeRoute[1]));
      let specs = Array.isArray(body.tasks) && body.tasks.length ? body.tasks : null;
      if (!specs) {
        const lines = String(parent.description ?? "").split("\n").map((l) => l.trim().replace(/^[-*]\s+|^\d+[).、]\s+/, "").trim()).filter((l) => l && l.length <= 100);
        specs = lines.length >= 2 ? lines.map((title) => ({ title })) : [{ title: `${parent.title} — 实现` }, { title: `${parent.title} — 验证` }];
      }
      const children = [];
      for (const s of specs) {
        const child = store.createTask({ projectId: parent.projectId, title: s.title, description: s.description ?? "", status: "backlog", owner: s.owner ?? null, labels: s.labels ?? [], parentId: parent.id });
        if (parent.requirementId) { try { store.associateRequirementTask(parent.requirementId, child.id); } catch { /* ignore */ } }
        children.push({ identifier: child.identifier, title: child.title });
      }
      emit("task.updated", { taskId: parent.id, identifier: parent.identifier, status: parent.status });
      return { status: 201, payload: { parent: parent.identifier, children } };
    }
    // FR-90：评审前的「自动复核」—— 跑一遍项目配置的验证命令，把**机器结论**落成证据评论。
    // 真机反馈（2026-10-22）：「判断为无法人工校验的任务，理应有自动复核或者已自动跑过测试的返回结论
    // 以供人员评审任务通过使用」。红线：**只旁路产证据，绝不改状态**（评审通过 / 完成仍只能由人点）。
    const autoReviewRoute = /^\/api\/tasks\/([^/]+)\/auto-review$/.exec(pathname);
    if (autoReviewRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "auto-review 仅支持 POST");
      const task = store.requireTaskRef(decodeURIComponent(autoReviewRoute[1]));
      if (task.status === "done" || task.status === "canceled") {
        throw new TbError("USAGE_ERROR", `已收口的卡（${task.status}）不需要复核：要复核请先重新打开这张卡`);
      }
      if (isHumanReviewTask(task)) {
        throw new TbError("USAGE_ERROR", "人工校验卡不走自动复核：它的出口是人工结论（FR-85 人在环升级门）");
      }
      const project = store.getProject(task.projectId);
      const cwd = project?.workspacePath ?? null;
      if (!cwd) {
        throw new TbError("PROJECT_WORKSPACE_MISSING", "本项目未配置工作区目录（workspacePath）——自动复核需要知道在哪个目录跑命令");
      }
      const settings = store.getProjectSettings(task.projectId);
      // FR-94：复核动作的回落链 —— 本次显式指定 → **本卡复核动作** → 项目设置 → 内置默认。
      const configured = body.command ?? task.verifyCommand ?? settings?.envConfig?.verifyCommand ?? null;
      const command = normalizeVerifyCommand(configured ?? VERIFY_DEFAULT_COMMAND);
      const acceptance = String(task.acceptance ?? "");
      // 真机报障（2026-10-28 · hydro-two-ticket 的 T7-B）：**没人配过命令**时回落到内置 `npm test`，
      // 而该工作区是 Java 工程 ⇒ `ENOENT package.json` ⇒ 退出码 254 ⇒ 结论「失败」。
      // 这是「命令不适用」，不是「测试失败」：不跑这条注定报错的命令，落一个**第三态**（不适用）+
      // 一条明路（去填本卡复核动作）。人配过的命令（`configured` 非空）一律照跑，不替他判断。
      // 卡 `-249`（R179）：**先判「这条命令能不能跑」再跑**。占位符没有替换时（`... <diff文件>`），
      // shell 会把它解析成重定向 ⇒ 语法错误 ⇒ 退出码 2，结论被写成「失败（退出码 2）」——
      // 把「配置写成了模板」谎报成「复核没过」。与 FR-94 同构：判「不适用」，不跑。
      const unrunnable = detectUnrunnableVerify(command);
      const probe = configured ? { applicable: true, reason: null } : await probeVerifyApplicability({ command, cwd });
      const skipReason = unrunnable ? unrunnable.reason : (probe.applicable ? null : probe.reason);
      const result = skipReason
        ? {
            exitCode: null, timedOut: false, durationMs: 0,
            tail: `未执行：${skipReason}。\n${
              unrunnable
                ? `请把占位符换成**真实文件路径**后重跑。注意：自动复核的工作目录 = 本项目的 workspacePath（${cwd}），相对路径要相对它写。`
                : "请在任务「编辑 → 复核动作」（或项目设置 envConfig.verifyCommand）里填本项目的复核命令后重跑，例如 Java 工程填 `mvn -q test`。"
            }`,
          }
        : await runVerifyCommand({ command, cwd });
      // FR-90 强化（真机反馈 2026-10-22：「执行结果只返回一个结果，应该在自动复核证据内自动填入
      // 复核总结证据及结论」）：除机器头外，再把**总结 / 失败点**一并落成证据，并回传前端供自动填入。
      // 「不适用」不给测试计数（没跑），也不编造总结：只把原因原样写成一句结论。
      const summary = skipReason
        ? { summary: `未执行命令（${skipReason}）：这不是测试失败，请先配置本项目的复核命令`, failures: [], counts: { tests: null, passed: null, failed: null, durationMs: null } }
        : summarizeVerifyOutput(result);
      const comment = store.addComment(task.id, { body: formatVerifyComment({ command, ...result, ...summary, acceptance, skipReason }) });
      emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
      const verdict = result.timedOut ? "超时未完成" : (skipReason ? `不适用（${skipReason}）` : (result.exitCode === 0 ? "通过" : `失败（退出码 ${result.exitCode}）`));
      return { status: 201, payload: { command, cwd, ...result, applicable: !skipReason, skipReason, verdict, summary: summary.summary, failures: summary.failures, counts: summary.counts, commentId: comment.id } };
    }
    // ---- 团队执行记录（FR-42）/ 治理（FR-43） ----
    if (pathname === "/api/teams") {
      if (method === "GET") {
        const teams = store.listTeamRuns({
          targetTask: searchParams.get("task") ?? undefined,
          status: searchParams.get("status") ?? undefined,
        }).map((run) => ({
          ...run,
          members: store.listTeamMembers(run.id),
          tasks: store.listTeamTasks(run.id),
        }));
        return { status: 200, payload: { teams, count: teams.length } };
      }
      if (method !== "POST") throw new TbError("USAGE_ERROR", "/api/teams 仅支持 POST");
      // 派发级归因门（复用 assertAttributed）：目标须归属需求条目
      const target = body.targetTask ? store.assertAttributed(body.targetTask) : null;
      if (body.targetRequirement) store.requireRequirementItemRef(body.targetRequirement);
      // 防重复下发：目标/成员任务中任一已有执行会话仍在执行且未返回结论 → 停发并提醒。
      const guardRefs = [target?.identifier ?? body.targetTask, ...(body.tasks ?? []).map((it) => (typeof it === "string" ? it : (it.task ?? it.ref)))].filter(Boolean);
      for (const ref of guardRefs) {
        const t = store.requireTaskRef(ref);
        const st = inflightOf(t);
        if (st) throw inflightError(t, st);
        const guard = store.dispatchGuard(t); // FR-78
        if (guard) throw new TbError("EXECUTION_CIRCUIT_OPEN", circuitMessage(guard, t), { identifier: t.identifier, reason: guard, failures: t.consecutiveFailures });
        // 真机 2026-10-22（续四十一）：**认领门也要在建 run 之前判**。
        // 原先只在下面的 acquireTeamTask 里判 backlog ⇒ 被拒的派发仍留下空团队 run（孤儿记录）。
        store.assertTeamClaimable(ref);
      }
      // FR-50 验收第三条：**团队模板校验门**——模板非法（角色缺失 / 数量为 0 / 角色名不在契约集合内）⇒ 拒绝。
      // 必须在 `createTeamRun` **之前**（否则又留下孤儿 run）。校验的"有效模板"＝本次建队实际用于装配成员的来源：
      //   body.members 非空 → 以它为准（UI 派发走这条）；否则取项目设置里的 teamTemplate.roles。
      // 目标未归因沿用上面的归因门（`assertAttributed`），此处不重复。
      let teamQualityGates = null;
      // FR-50 验收第一条：**装配计划**在建 run 之前就用同一份「已校验模板」算好
      // （角色 / 数量 / 模型 / 执行器），避免"门校验一份、装配另一份"的口径分裂。
      let memberPlan = [];
      {
        const pid = target?.projectId
          ?? (body.targetTask ? store.requireTaskRef(body.targetTask).projectId : null)
          ?? (body.targetRequirement ? store.requireRequirementItemRef(body.targetRequirement).projectId : null);
        const tpl = pid ? store.getProjectSettings(pid).teamTemplate : null;
        const effectiveRoles = (body.members ?? []).length ? body.members : (tpl?.roles ?? []);
        assertTeamTemplate({ roles: effectiveRoles, qualityGates: tpl?.qualityGates });
        memberPlan = planTeamMembers(effectiveRoles);
        // FR-50：把**已校验**的原始配置带下去渲染派发指令（顺序 = 配置声明顺序；未配置回落默认链并注明来源）。
        teamQualityGates = tpl?.qualityGates ?? null;
      }
      const run = store.createTeamRun({ targetTask: target?.id ?? null, targetRequirement: body.targetRequirement ?? null });
      // 按装配计划落成员：`count>1` ⇒ 同角色多名；`model` / `executor` 逐字带下去（FR-50 验收第一条）。
      try {
        for (const member of memberPlan) {
          store.addTeamMember({ teamId: run.id, role: member.role, model: member.model, executor: member.executor });
        }
      } catch { /* ignore */ }
      // 任务级执行锁（复用 acquireTeamTask）：同一任务同时只 1 个活跃执行单元
      const locks = [];
      for (const item of body.tasks ?? []) {
        const taskRef = typeof item === "string" ? item : (item.task ?? item.ref);
        locks.push(store.acquireTeamTask({ teamId: run.id, task: taskRef, member: (typeof item === "object" && item.member) || null, kind: (typeof item === "object" && item.kind) || "work" }));
      }
      // 双引擎"下发对接"：按项目配置的引擎分派；默认沿用端口模式
      const port = store.teamEnginePort;
      let engine = port?.mode ?? "instruction";
      try {
        const pid2 = target?.projectId ?? (body.targetTask ? store.requireTaskRef(body.targetTask).projectId : null);
        if (pid2) engine = activeEngine(store, pid2); // FR-67：活跃执行者团队优先
      } catch { /* ignore */ }
      let draft = null;
      let mode = "local-only";
      let sessionId = null;
      let presetApplied = null;
      if (engine === "nanmicoder" && port?.createDraft) {
        try {
          const result = await port.createDraft({
            teamId: run.id,
            targetTask: target?.identifier ?? body.targetTask ?? null,
            targetRequirement: body.targetRequirement ?? null,
            members: body.members ?? [],
            tasks: body.tasks ?? [],
            name: body.name,
            description: body.description,
            // FR-50：端口路径（nanmicoder / 其退路）同样带**已校验**门链，避免该路径派发指令丢门。
            qualityGates: teamQualityGates,
          });
          draft = result?.draft ?? null;
          mode = result?.mode ?? port.mode ?? "instruction";
          sessionId = result?.sessionId ?? null;
          presetApplied = result?.presetApplied ?? null;
        } catch (error) {
          mode = `error:${error?.code ?? error?.message ?? String(error)}`;
        }
      } else {
        // official / instruction：产出面向引擎的派发指令（由 DSH 队长/会话承接）
        draft = { directive: buildTeamDirective({ teamId: run.id, targetTask: target?.identifier ?? body.targetTask ?? null, targetRequirement: body.targetRequirement ?? null, members: body.members ?? [], tasks: body.tasks ?? [], qualityGates: teamQualityGates }, engine) };
        mode = engine;
        // 任务下发：把派发指令投递到项目主会话（否则任务只会"派发成功"但无人执行）
        try {
          const pid3 = target?.projectId ?? (body.targetTask ? store.requireTaskRef(body.targetTask).projectId : null);
          const bound = pid3 ? store.getProject(pid3)?.initialSessionId ?? null : null;
          if (bound && typeof store.hostSessionPort?.sendPrompt === "function") {
            const sent = await store.hostSessionPort.sendPrompt(bound, draft.directive);
            sessionId = sent?.sent ? bound : null;
            presetApplied = Boolean(sent?.sent);
            draft.delivered = Boolean(sent?.sent);
            draft.deliveryReason = sent?.sent ? null : (sent?.reason ?? "unknown");
          } else {
            draft.delivered = false;
            draft.deliveryReason = bound ? "prompt-unavailable" : "no-bound-session";
          }
        } catch (error) {
          draft.delivered = false;
          draft.deliveryReason = error?.message ?? String(error);
        }
      }
      emit("team.updated", { teamId: run.id, status: run.status });
      return { status: 201, payload: { team: store.getTeamRun(run.id), mode, draft, sessionId, presetApplied, locks } };
    }
    // 执行循环（FR-68）：把"人工设为待执行(todo)且已归因"的任务，自动派发给活跃执行者团队
    const projectLoopRoute = /^\/api\/projects\/([^/]+)\/execution-loop$/.exec(pathname);
    if (projectLoopRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "execution-loop 仅支持 POST");
      const limit = Number.isFinite(body.limit) ? body.limit : 20;
      const result = await runExecutionLoop({ store, events, projectId: decodeURIComponent(projectLoopRoute[1]), limit });
      return { status: 200, payload: result };
    }
    // 执行看护（FR-75/76）：列出需要人介入的任务（停滞 / 待决策）
    const projectWatchdogRoute = /^\/api\/projects\/([^/]+)\/watchdog$/.exec(pathname);
    if (projectWatchdogRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "watchdog 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectWatchdogRoute[1]));
      const rows = projectWatchdog(store, project.id);
      return {
        status: 200,
        payload: {
          project: project.id, count: rows.length,
          stalled: rows.filter((r) => r.state === "stalled").length,
          awaitingDecision: rows.filter((r) => r.state === "awaiting-decision").length,
          tasks: rows,
        },
      };
    }
    // FR-79：项目级诊断（进行中 / 受阻 / 待验收三类任务的可操作诊断 + 严重度汇总）
    const projectDiagnosticsRoute = /^\/api\/projects\/([^/]+)\/diagnostics$/.exec(pathname);
    if (projectDiagnosticsRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "diagnostics 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectDiagnosticsRoute[1]));
      const { rows, summary } = projectDiagnostics(store, project.id);
      return { status: 200, payload: { project: project.id, count: rows.length, summary, diagnostics: rows } };
    }
    // FR-83：评审队列（待验收任务 + 评审态 + 评审死锁判定）
    const projectReviewsRoute = /^\/api\/projects\/([^/]+)\/reviews$/.exec(pathname);
    if (projectReviewsRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "reviews 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectReviewsRoute[1]));
      const state = searchParams.get("state");
      const rows = store.listReviews(project.id, { state });
      return {
        status: 200,
        payload: {
          project: project.id, count: rows.length,
          pending: rows.filter((r) => (r.reviewState ?? "pending") === "pending").length,
          changesRequested: store.listTasks({ projectId: project.id }).filter((t) => t.reviewState === "changes_requested" && t.status !== "done").length,
          approved: rows.filter((r) => r.reviewState === "approved").length,
          deadlocked: rows.filter((r) => r.deadlock?.deadlocked).length,
          tasks: rows.map((t) => ({
            identifier: t.identifier, title: t.title, status: t.status, reviewState: t.reviewState ?? null,
            reviewer: t.reviewer ?? null, round: t.reviewRound ?? 0, requestedAt: t.reviewRequestedAt ?? null,
            deadlock: t.deadlock ?? null,
          })),
        },
      };
    }
    // ---------------- 契约快照（P1 · 方案 §6.4 / §8） ----------------
    // 只读投影：`contractVersion = f(需求文档 digest, spec/norms digest×版本, 门配置)`。
    // GET 不写库（重算即可）；POST …/recheck 才落基线 —— 这样「看一眼契约」永远无副作用。
    const projectContractRoute = /^\/api\/projects\/([^/]+)\/contract(?:\/(recheck))?$/.exec(pathname);
    if (projectContractRoute) {
      const projectId = decodeURIComponent(projectContractRoute[1]);
      const isRecheck = Boolean(projectContractRoute[2]);
      if (isRecheck && method !== "POST") throw new TbError("USAGE_ERROR", "contract/recheck 仅支持 POST");
      if (!isRecheck && method !== "GET") throw new TbError("USAGE_ERROR", "contract 仅支持 GET（重算基线用 POST …/contract/recheck）");
      const result = isRecheck
        ? store.refreshProjectContract(projectId, { reason: body.reason ?? null })
        : store.contractSnapshot(projectId);
      return { status: 200, payload: result };
    }
    // ---------------- 项目推进清单（2026-10-28 · 拍板 E1/E3） ----------------
    // E1：**纯投影**，不落表；同状态重复请求字节级一致（不含 now/minutes）。
    const projectAdvanceRoute = /^\/api\/projects\/([^/]+)\/advance$/.exec(pathname);
    if (projectAdvanceRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "推进清单仅支持 GET（要投给主会话用 POST …/advance/announce）");
      const project = store.requireProject(decodeURIComponent(projectAdvanceRoute[1]));
      const list = buildAdvance(store, project.id);
      const payload = { ...list };
      // P-B：`?format=block` 直接给可投递的指令装载块（含【项目记忆】段）
      if (String(searchParams.get("format") ?? "") === "block") {
        const recall = store.recallMemory({ projectId: project.id });
        payload.block = [renderAdvanceBlock(list), renderMemoryBlock(recall, { projectName: project.name })].join("\n\n");
        payload.memory = { count: recall.count, ids: recall.entries.map((e) => e.id) };
      }
      return { status: 200, payload };
    }
    // P-B：把清单 + 项目记忆拼成**一段**装载块投给主会话（复用既有 sendPrompt，不新增投递通道）
    const projectAdvanceAnnounceRoute = /^\/api\/projects\/([^/]+)\/advance\/announce$/.exec(pathname);
    if (projectAdvanceAnnounceRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "advance/announce 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectAdvanceAnnounceRoute[1]));
      const sid = body.sessionId ? String(body.sessionId) : (project.initialSessionId ?? null);
      if (!sid) throw new TbError("NO_MAIN_SESSION", "该项目还没有主会话：先在开局流程绑主会话，或用 body.sessionId 指定", { projectId: project.id });
      const hostPort = store.hostSessionPort;
      if (!hostPort || typeof hostPort.sendPrompt !== "function") throw new TbError("HOST_UNAVAILABLE", "宿主会话通道不可用，无法投递装载块", { projectId: project.id });
      const list = buildAdvance(store, project.id);
      const recall = store.recallMemory({ projectId: project.id });
      const blockText = [renderAdvanceBlock(list), renderMemoryBlock(recall, { projectName: project.name })].join("\n\n");
      let sent = null;
      try { sent = await hostPort.sendPrompt(sid, blockText); } catch (e) { sent = { sent: false, reason: e?.message ?? "error" }; }
      store.recordMemoryRecalls({ sessionId: sid, entries: recall.entries, reason: "advance-announce" });
      try {
        store.recordAudit({ actor: body.actor ?? "board", action: "advance-announce", target: project.id, allowed: Boolean(sent?.sent), reason: sent?.reason ?? "delivered", detail: `session=${sid} items=${list.count} memory=${recall.count}` });
      } catch { /* 审计失败不阻断投递结果如实回包 */ }
      return { status: 200, payload: { project: project.id, sessionId: sid, delivered: Boolean(sent?.sent), reason: sent?.reason ?? null, items: list.count, memory: recall.count, block: blockText } };
    }
    // P-C：决定回写（**幂等**：同 decisionId 第二次只返回首次结果；accept/complete 仅人）
    const projectDecideRoute = /^\/api\/projects\/([^/]+)\/advance\/([^/]+)\/decide$/.exec(pathname);
    if (projectDecideRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "decide 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectDecideRoute[1]));
      const decisionId = decodeURIComponent(projectDecideRoute[2]);
      const result = applyDecision(store, project.id, decisionId, { choice: body.choice, note: body.note ?? null, actor: body.actor ?? "human" });
      try {
        store.recordAudit({ actor: body.actor ?? "human", action: "advance-decide", target: decisionId, allowed: true, reason: result.replay ? "replay" : String(result.choice ?? ""), detail: `kind=${result.kind ?? result.applied?.kind ?? "?"} task=${result.taskRef ?? result.applied?.taskRef ?? "?"}` });
      } catch { /* 同上 */ }
      return { status: 200, payload: result };
    }
    // ---------------- 项目记忆（2026-10-28 · 拍板 D-M1/D-M2/D-M5） ----------------
    const projectMemoryRoute = /^\/api\/projects\/([^/]+)\/memory$/.exec(pathname);
    if (projectMemoryRoute) {
      const project = store.requireProject(decodeURIComponent(projectMemoryRoute[1]));
      if (method === "GET") {
        const entries = store.listMemoryEntries({
          projectId: project.id,
          scope: searchParams.get("scope") ?? null,
          kind: searchParams.get("kind") ?? null,
          includeProposed: String(searchParams.get("includeProposed") ?? "") === "1",
        });
        const recall = store.recallMemory({ projectId: project.id });
        return { status: 200, payload: { project: project.id, count: entries.length, entries, recall: { count: recall.count, ids: recall.entries.map((e) => e.id), chars: recall.chars } } };
      }
      if (method === "POST") {
        // D-M2：写入即 **proposed**，人 accept 后才会被召回
        const { entry, created } = store.upsertMemoryEntry({
          ...body,
          projectId: body?.projectId ?? project.id,
          createdBy: body?.createdBy ?? "agent:board",
        });
        try { store.recordAudit({ actor: body?.createdBy ?? "agent:board", action: "memory-upsert", target: project.id, allowed: true, reason: created ? "created" : "updated", detail: `${entry.id} ${entry.scope}/${entry.kind} ${entry.provenance}` }); } catch { /* ignore */ }
        return { status: created ? 201 : 200, payload: { entry, created, note: entry.confidence === "proposed" ? "已写入待确认（proposed）：人 accept 后才会被召回" : null } };
      }
      if (method === "PUT") {
        // 卡 `-299`：改**文件真源**的记忆目录（`envConfig.memoryDir`）。空 / null ⇒ 恢复默认。
        // 先校验再写库：一个「存进去但用不了」的路径比不存更糟（同 `/docs` PUT 的口径）。
        const next = body.dir;
        if (next !== undefined && next !== null && typeof next !== "string") throw new TbError("USAGE_ERROR", "dir 必须是字符串或 null");
        const current = store.getProjectSettings(project.id).envConfig ?? {};
        const envConfig = { ...current };
        const raw = String(next ?? "").trim();
        if (!raw) delete envConfig.memoryDir;
        else {
          const rel = normalizeMemorySubdir(raw);
          if (!rel) throw new TbError("MEMORY_SUBDIR_INVALID", "记忆目录只允许工作区内的相对路径（不许绝对路径 / 含 .. ）", { dir: raw });
          envConfig.memoryDir = rel.split(path.sep).join("/");
        }
        store.saveProjectSettings(project.id, { envConfig });
        const view = projectMemoryView({ store, project, subdir: envConfig.memoryDir ?? null });
        try {
          store.recordAudit({
            actor: body.actor ?? "human", action: "memory-set-dir", target: project.id, allowed: true,
            reason: view.subdir, detail: JSON.stringify({ override: envConfig.memoryDir ?? null, isDefault: !envConfig.memoryDir }),
          });
        } catch { /* 审计失败不影响保存 */ }
        return { status: 200, payload: view };
      }
      throw new TbError("USAGE_ERROR", "memory 仅支持 GET（列表+召回预览）/ POST（propose 一条）/ PUT（改文件记忆目录 dir）");
    }
    // ---------------- 项目记忆 · **文件真源**（卡 `-299` / 需求 `R193` / FR-116 ②③④⑤⑥） ----------------
    // 与上面「库内轻量条目」是两套东西：
    //   · 上面 `/memory`：库里 `memory_entries` 表，供 `recallMemory` 拼装载块；
    //   · 这里 `/memory/files` 等：`<工作区>/.taskboard/memory/*.md`，**文件是真源、库里不存正文**。
    // 写入规则（硬）：agent 只能提 `proposed`（证据必填）；已 `accepted` 的条目不得覆盖（409 + 当前 digest）。
    const memoryGuard = (project, subdir) => {
      if (!project.workspacePath) throw new TbError("PROJECT_WORKSPACE_MISSING", "该项目未配置工作区目录：项目记忆落在工作区的 `.taskboard/memory/`，先补 workspacePath");
      if (!normalizeMemorySubdir(subdir)) throw new TbError("MEMORY_SUBDIR_INVALID", "记忆目录只允许工作区内的相对路径", { subdir });
    };
    const throwMemoryResult = (r, fallback = "项目记忆操作失败") => {
      throw new TbError(r.code ?? "DATA_ERROR", r.message ?? fallback, r);
    };
    const projectMemoryFilesRoute = /^\/api\/projects\/([^/]+)\/memory\/files$/.exec(pathname);
    if (projectMemoryFilesRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "memory/files 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectMemoryFilesRoute[1]));
      const cfg = memorySettingsOf(store, project.id);
      memoryGuard(project, cfg.subdir);
      const view = projectMemoryView({ store, project, subdir: cfg.subdir });
      return { status: 200, payload: { ...view, isOverride: cfg.isOverride, overrideInvalid: cfg.overrideInvalid, guide: buildMemoryGuide({ projectId: project.id, refs: view.refs, subdir: cfg.subdir }) } };
    }
    const projectMemoryInitRoute = /^\/api\/projects\/([^/]+)\/memory\/init$/.exec(pathname);
    if (projectMemoryInitRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "memory/init 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectMemoryInitRoute[1]));
      const cfg = memorySettingsOf(store, project.id);
      memoryGuard(project, cfg.subdir);
      const ensured = ensureProjectMemory({ workspacePath: project.workspacePath, subdir: cfg.subdir, date: body.date, provenance: "human" });
      const refreshed = refreshMemoryIndex({ workspacePath: project.workspacePath, subdir: cfg.subdir, date: body.date });
      try {
        store.recordAudit({ actor: body.actor ?? "human", action: "memory-init", target: project.id, allowed: true, reason: ensured.dir, detail: JSON.stringify({ created: ensured.created, kept: ensured.existing, indexChanged: refreshed.changed }) });
      } catch { /* 审计失败不影响结果 */ }
      return { status: 200, payload: { ...projectMemoryView({ store, project, subdir: cfg.subdir }), created: ensured.created, existing: ensured.existing, indexChanged: refreshed.changed } };
    }
    const projectMemoryProposeRoute = /^\/api\/projects\/([^/]+)\/memory\/entries\/propose$/.exec(pathname);
    if (projectMemoryProposeRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "memory/entries/propose 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectMemoryProposeRoute[1]));
      const cfg = memorySettingsOf(store, project.id);
      memoryGuard(project, cfg.subdir);
      const r = proposeMemoryFileEntry({
        workspacePath: project.workspacePath, subdir: cfg.subdir,
        file: body.file, key: body.key, title: body.title, text: body.text ?? body.body,
        by: body.by ?? body.actor ?? "agent:board", evidence: body.evidence, date: body.date,
      });
      if (!r.ok) throwMemoryResult(r, "提议写入失败");
      refreshMemoryIndex({ workspacePath: project.workspacePath, subdir: cfg.subdir, date: body.date });
      try {
        store.recordAudit({ actor: r.by, action: "memory-file-propose", target: project.id, allowed: true, reason: `${r.file}#${r.key}`, detail: JSON.stringify({ digest: r.digest, evidence: (body.evidence ?? []).length }) });
      } catch { /* 同上 */ }
      return { status: 201, payload: { ...r, view: projectMemoryView({ store, project, subdir: cfg.subdir }) } };
    }
    const projectMemoryEntryAcceptRoute = /^\/api\/projects\/([^/]+)\/memory\/entries\/accept$/.exec(pathname);
    if (projectMemoryEntryAcceptRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "memory/entries/accept 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectMemoryEntryAcceptRoute[1]));
      const cfg = memorySettingsOf(store, project.id);
      memoryGuard(project, cfg.subdir);
      const r = acceptMemoryFileEntry({
        workspacePath: project.workspacePath, subdir: cfg.subdir,
        file: body.file, key: body.key, by: body.by ?? body.actor ?? "human", date: body.date,
      });
      if (!r.ok) throwMemoryResult(r, "确认失败");
      refreshMemoryIndex({ workspacePath: project.workspacePath, subdir: cfg.subdir, date: body.date });
      try {
        store.recordAudit({ actor: r.by ?? "human", action: "memory-file-accept", target: project.id, allowed: true, reason: `${r.file}#${r.key}`, detail: JSON.stringify({ changed: Boolean(r.changed), digest: r.digest }) });
      } catch { /* 同上 */ }
      return { status: 200, payload: { ...r, view: projectMemoryView({ store, project, subdir: cfg.subdir }) } };
    }
    const projectMemoryRefreshRoute = /^\/api\/projects\/([^/]+)\/memory\/refresh-index$/.exec(pathname);
    if (projectMemoryRefreshRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "memory/refresh-index 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectMemoryRefreshRoute[1]));
      const cfg = memorySettingsOf(store, project.id);
      memoryGuard(project, cfg.subdir);
      const r = refreshMemoryIndex({ workspacePath: project.workspacePath, subdir: cfg.subdir, date: body.date });
      if (r.reason === "MEMORY_DIR_MISSING") throw new TbError("MEMORY_DIR_MISSING", "记忆目录还没建：先 POST /memory/init 生成六份文件，再重建索引", { dir: r.scan?.dir ?? null });
      try {
        store.recordAudit({ actor: body.actor ?? "human", action: "memory-index-refresh", target: project.id, allowed: true, reason: r.changed ? "changed" : "unchanged", detail: JSON.stringify({ digest: r.digest }) });
      } catch { /* 同上 */ }
      return { status: 200, payload: { changed: r.changed, digest: r.digest, view: projectMemoryView({ store, project, subdir: cfg.subdir }) } };
    }
    // 注意顺序：`/memory/:id/accept` 的正则 `([^/]+)/accept` 会把 `/memory/entries/accept` 也匹配上
    // （把 `entries` 当成库内条目 id）。所以它必须排在文件条目的 `entries/*` 路由**之后**。
    const projectMemoryAcceptRoute = /^\/api\/projects\/([^/]+)\/memory\/([^/]+)\/accept$/.exec(pathname);
    if (projectMemoryAcceptRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "memory accept 仅支持 POST");
      store.requireProject(decodeURIComponent(projectMemoryAcceptRoute[1]));
      const result = store.acceptMemoryEntry(decodeURIComponent(projectMemoryAcceptRoute[2]), { actor: body?.actor ?? "human" });
      return { status: 200, payload: result };
    }
    const projectMemoryGuideRoute = /^\/api\/projects\/([^/]+)\/memory\/guide$/.exec(pathname);
    if (projectMemoryGuideRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "memory/guide 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectMemoryGuideRoute[1]));
      const cfg = memorySettingsOf(store, project.id);
      memoryGuard(project, cfg.subdir);
      const view = projectMemoryView({ store, project, subdir: cfg.subdir });
      return { status: 200, payload: { project: project.id, subdir: view.subdir, refs: view.refs, guide: buildMemoryGuide({ projectId: project.id, refs: view.refs, subdir: cfg.subdir }) } };
    }
    // FR-82：项目事件流（跨任务按全库游标；FR-81 的订阅推送数据源）
    const projectEventsRoute = /^\/api\/projects\/([^/]+)\/events$/.exec(pathname);
    if (projectEventsRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "events 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectEventsRoute[1]));
      const since = Number(searchParams.get("since") ?? 0) || 0;
      const limit = Number(searchParams.get("limit") ?? 200) || 200;
      const events = store.listProjectEvents(project.id, { since, limit, order: searchParams.get("order") ?? "desc" });
      return { status: 200, payload: { project: project.id, since, count: events.length, cursor: events.reduce((acc, e) => Math.max(acc, e.cursor), since), events } };
    }
    // ---------------- FR-81 通知订阅与唤醒 ----------------
    // 推送一轮：把订阅游标之后的**终态事件**投递给目标会话（失败保留游标，下轮自动重试）
    const projectNotifyFlushRoute = /^\/api\/projects\/([^/]+)\/notify\/flush$/.exec(pathname);
    if (projectNotifyFlushRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "notify/flush 仅支持 POST");
      const project = store.requireProject(decodeURIComponent(projectNotifyFlushRoute[1]));
      const subId = body.subId ? String(body.subId) : null;
      const r = await store.flushNotifySubscriptions({ projectId: project.id, subId });
      for (const item of r.results) {
        if (item.delivered) emit("notify.delivered", { projectId: project.id, subscriptionId: item.id, sessionId: item.sessionId, mode: item.mode, kinds: item.kinds, count: item.count });
        else if (item.error) emit("notify.failed", { projectId: project.id, subscriptionId: item.id, sessionId: item.sessionId, error: item.error });
      }
      return { status: 200, payload: { project: project.id, count: r.count, summary: summarizeNotifyDelivery(r.results), results: r.results } };
    }
    // 预览：某游标之后"待推送的终态事件"（不推进游标、不落库）
    const projectNotifyEventsRoute = /^\/api\/projects\/([^/]+)\/notify\/events$/.exec(pathname);
    if (projectNotifyEventsRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "notify/events 仅支持 GET");
      const project = store.requireProject(decodeURIComponent(projectNotifyEventsRoute[1]));
      const since = Number(searchParams.get("since") ?? 0) || 0;
      const limit = Number(searchParams.get("limit") ?? 200) || 200;
      const taskRef = searchParams.get("task");
      return { status: 200, payload: store.notifyPreviewEvents({ projectId: project.id, taskRef, since, limit }) };
    }
    // 订阅列表（带每条订阅"待推送"摘要）/ 新建订阅
    const projectNotifyRoute = /^\/api\/projects\/([^/]+)\/notify$/.exec(pathname);
    if (projectNotifyRoute) {
      const project = store.requireProject(decodeURIComponent(projectNotifyRoute[1]));
      if (method === "GET") {
        const includeInactive = searchParams.get("activeOnly") === "0";
        const subs = store.listNotifySubscriptions({ projectId: project.id, activeOnly: !includeInactive });
        const subscriptions = subs.map((sub) => {
          const pending = store.notifySubPending(sub.id);
          return { ...sub, pending: { count: pending.count, cursor: pending.cursor, kinds: pending.kinds, since: pending.since } };
        });
        const summary = subscriptions.reduce((acc, s) => ({
          total: acc.total + 1,
          active: acc.active + (s.active ? 1 : 0),
          pending: acc.pending + s.pending.count,
          failing: acc.failing + (s.lastError ? 1 : 0),
        }), { total: 0, active: 0, pending: 0, failing: 0 });
        return { status: 200, payload: { project: project.id, count: subscriptions.length, summary, subscriptions } };
      }
      if (method === "POST") {
        const subscription = store.createNotifySubscription({
          projectId: project.id,
          taskRef: body.taskRef ?? null,
          sessionId: body.sessionId,
          mode: body.mode ?? "notify+wake",
          since: body.since ?? null,
        });
        emit("notify.subscribed", { projectId: project.id, subscriptionId: subscription.id, mode: subscription.mode, scope: subscription.scope });
        return { status: 201, payload: { subscription } };
      }
      throw new TbError("USAGE_ERROR", "notify 仅支持 GET / POST");
    }
    // 单条订阅：改（模式/会话/启停/游标）或删（默认软停用，?purge=1 才真删）
    const notifySubRoute = /^\/api\/notify\/([^/]+)$/.exec(pathname);
    if (notifySubRoute) {
      const id = decodeURIComponent(notifySubRoute[1]);
      if (method === "GET") {
        const sub = store.requireNotifySubscription(id);
        const pending = store.notifySubPending(id);
        return { status: 200, payload: { subscription: { ...sub, pending: { count: pending.count, cursor: pending.cursor, kinds: pending.kinds, since: pending.since } } } };
      }
      if (method === "PATCH") {
        const subscription = store.updateNotifySubscription(id, { mode: body.mode, active: body.active, sessionId: body.sessionId, since: body.since });
        emit("notify.updated", { subscriptionId: subscription.id, mode: subscription.mode, active: subscription.active });
        return { status: 200, payload: { subscription } };
      }
      if (method === "DELETE") {
        const r = store.deleteNotifySubscription(id, { purge: searchParams.get("purge") === "1" });
        emit("notify.updated", { subscriptionId: r.subscription.id, active: r.subscription.active });
        return { status: 200, payload: r };
      }
      throw new TbError("USAGE_ERROR", "notify/:id 仅支持 GET / PATCH / DELETE");
    }
    const teamRoute = /^\/api\/teams\/([^/]+)$/.exec(pathname);
    if (teamRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "团队路由仅支持 GET");
      const id = decodeURIComponent(teamRoute[1]);
      const run = store.getTeamRun(id);
      if (!run) throw new TbError("TEAM_NOT_FOUND", `团队不存在：${id}`, { teamId: id });
      return { status: 200, payload: { team: run, members: store.listTeamMembers(id), tasks: store.listTeamTasks(id) } };
    }
    const teamMemberRoute = /^\/api\/teams\/([^/]+)\/members$/.exec(pathname);
    if (teamMemberRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "members 仅支持 POST");
      return { status: 201, payload: { member: store.addTeamMember({ teamId: decodeURIComponent(teamMemberRoute[1]), role: body.role, model: body.model, executor: body.executor }) } };
    }
    const teamTaskRoute = /^\/api\/teams\/([^/]+)\/tasks$/.exec(pathname);
    if (teamTaskRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "team tasks 仅支持 POST");
      const tt = store.acquireTeamTask({ teamId: decodeURIComponent(teamTaskRoute[1]), task: body.task, member: body.member, kind: body.kind });
      emit("task.updated", { taskId: tt.taskId, status: "in_progress" });
      return { status: 201, payload: { teamTask: tt } };
    }
    const teamOutcomeRoute = /^\/api\/teams\/([^/]+)\/tasks\/([^/]+)\/outcome$/.exec(pathname);
    if (teamOutcomeRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "outcome 仅支持 POST");
      const task = store.applyTeamTaskOutcome(decodeURIComponent(teamOutcomeRoute[2]), { outcome: body.outcome, reviewPassed: body.reviewPassed, evidence: body.evidence });
      emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
      return { status: 200, payload: { task } };
    }
    const teamProgressRoute = /^\/api\/teams\/([^/]+)\/progress$/.exec(pathname);
    if (teamProgressRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "progress 仅支持 POST");
      const r = store.applyTeamRunProgress(decodeURIComponent(teamProgressRoute[1]), body.outcomes ?? []);
      emit("team.updated", { teamId: r.teamId, status: r.status });
      return { status: 200, payload: r };
    }
    const teamFinishRoute = /^\/api\/teams\/([^/]+)\/finish$/.exec(pathname);
    if (teamFinishRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "finish 仅支持 POST");
      const status = store.finishTeamRun(decodeURIComponent(teamFinishRoute[1]));
      emit("team.updated", { teamId: decodeURIComponent(teamFinishRoute[1]), status });
      return { status: 200, payload: { status } };
    }
    const taskLockRoute = /^\/api\/tasks\/([^/]+)\/lock$/.exec(pathname);
    if (taskLockRoute) {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "lock 仅支持 GET");
      return { status: 200, payload: { lock: store.getTaskLock(decodeURIComponent(taskLockRoute[1])) } };
    }
    const taskTeamStatusRoute = /^\/api\/tasks\/([^/]+)\/team-status$/.exec(pathname);
    if (taskTeamStatusRoute) {
      if (method !== "POST") throw new TbError("USAGE_ERROR", "team-status 仅支持 POST");
      const task = store.teamSetTaskStatus(decodeURIComponent(taskTeamStatusRoute[1]), { status: body.status, actor: body.actor ?? "team" });
      emit("task.updated", { taskId: task.id, identifier: task.identifier, status: task.status });
      return { status: 200, payload: { task } };
    }
    if (pathname === "/api/governance/audit") {
      if (method !== "GET") throw new TbError("USAGE_ERROR", "audit 仅支持 GET");
      const audit = store.listGovernanceAudit({ action: searchParams.get("action") ?? undefined });
      return { status: 200, payload: { audit, count: audit.length } };
    }
    throw new TbError("NOT_FOUND", `未知接口：${pathname}`);
  }

  return { route };
}
