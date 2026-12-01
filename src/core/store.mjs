/**
 * store.mjs —— 存储与用例层（零依赖，node:sqlite）。
 * 单文件库 <dataDir>/taskboard.sqlite；幂等建库；编号事务内递增；乐观版本；
 * owner 为 tasks 正式列（t24）——老库的 `owner:<role>` 标签在打开时一次性迁移（幂等）。
 * 注意：tasks_owner_idx 只在迁移函数里创建（老库建表语句是 no-op，提前建索引会因缺列失败）。
 */
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { resolveDataDir, resolveDbPath } from "./config.mjs";
import {
  DEFAULT_PRIORITY, DEFAULT_STATUS, GOVERNANCE_DEFAULTS,
  assertActor, assertNoCycle, assertParentLink, assertPriority, assertProjectId,
  assertStatus, assertTitle, checkGovernance, compareByPriority, formatIdentifier,
  normalizeDescription, normalizeLabels, parseIdentifier, slugify,
} from "./domain.mjs";
import { normalizeOwner, splitOwnerLabels } from "./owner.mjs";
import { TbError, invalidField } from "./errors.mjs";
import { computeContract, diffContract, evaluateSubmittedContract, loadNorms } from "./contract.mjs";
import { resolveNorms } from "./norms.mjs";
import { UNTAKEN_COMMENT_MARKER, detectUntakenDelivery } from "./delivery.mjs";
import { VERIFY_MAX_COMMAND, parseVerifyComment } from "./verify.mjs";
import {
  assertFeasibilityVerdict, assertRequirementSource, assertSplitTasks,
  elaborateDocument, formatRequirementIdentifier, normalizeTitle, parseRequirementIdentifier,
  titleKey, assertRequirementStatus, normalizeCandidates, summarizeRequirementCompletion,
  clampElaborateLimit, ELABORATE_PREVIEW_SIZE, DEFAULT_ELABORATE_LIMIT, MAX_ELABORATE_LIMIT,
  deriveDetailState, buildSplitTaskDescription, buildSplitTaskAcceptance,
} from "./requirements.mjs";
import { TEAM_STATUS_COLUMN_LABELS, TEAM_WRITABLE_STATUSES, teamStatusEnumForColumn } from "./team.mjs";
import { evidenceProblems, makeResolver, normalizeArtifactRefs, verifyArtifactRefs } from "./evidence.mjs";
import { REVIEW_SOURCE_STATUSES, REVIEW_IDLE_MS, detectReviewDeadlock, reviewReturnStatus } from "./review.mjs";
import { NOTIFY_DELIVERY_MODES, buildNotifyMessage, normalizeDeliveryMode, selectNotifyEvents } from "./notify.mjs";
import { HUMAN_REVIEW_LABEL, assertConclusion, categoryLabel, conclusionOutcome, isHumanReviewTask, validateHumanReviewDraft } from "./human-review.mjs";
// 项目记忆（2026-10-28 拍板 D-M1）：L2 记忆条目，与内核表同库；**不是第二真源**（必带 provenance）。
import { createMemoryApi } from "./memory.mjs";
import { createLeaseApi } from "./instance-lease.mjs";

// 16：+ `access_tokens`（FR-117 内网令牌载体：可撤销 / 可过期 / 带 scope 与项目绑定）。
//     为什么不复用 `agents.token_hash`：那张表是**占位**（无撤销/过期/scope/项目绑定），
//     拿它当载体 ⇒ 撤不掉、限不了范围、过期不了，与 FR-117「可撤销」直接冲突（设计稿 `-289` §3.2）。
export const SCHEMA_VERSION = 16;

/**
 * 「执行会话」判据（卡 `-263` · 需求 `R187`）：任务处于这些状态时，持有它的会话算「正在干 / 刚干完待验收」。
 *
 * 为什么单列一份：`tasks.session_id` 是执行归属的**唯一事实源**（认领 / 启动执行 / 改指都写它），
 * 而 `project_sessions` 只承载「人工或主会话批准的项目关联」—— 两者是不同的东西，此前被混为一谈，
 * 于是「认领了卡片、却打不开工作台」。终态（done / canceled）**不在其中**：任务收口后绑定自动收回。
 */
export const EXECUTOR_LIVE_STATUSES = Object.freeze(["todo", "in_progress", "in_review", "blocked"]); // 15：agents / agent_sessions + task_evidence.evidence_hash + WAL（0-B-b · 卡 -239）；14：项目设置 flow_inject_policy（P5 档 C · 卡 -210）；13：交付物证据 task_evidence + 授权快照 task_mandates（0-B · 卡 -197）；12：契约快照
// 条目化数量口径（卡 `-169` P4②）：定义在 requirements.mjs（纯模块），此处转发以便调用方就近取用。
export { clampElaborateLimit, DEFAULT_ELABORATE_LIMIT, MAX_ELABORATE_LIMIT, ELABORATE_PREVIEW_SIZE };


// ---- 任务级验收标准与复核动作（FR-94） ---------------------------------------
/**
 * 真机反馈（2026-10-22，用户在概览页标注）：「**为方便任务执行情况确认，应该在概览内任务添加时
 * 即记录完成验收及复核动作标准，以便快速复核**」。
 *
 * 缺口：此前只有**需求条目**带 `acceptance`，任务级没有 —— 卡做到「待验收」时，评审人手里
 * 只有 FR-90 的机器结论，**没有"这张卡当初说好按什么判定"** ⇒ 验收只能凭感觉。
 * 处置：任务也带两个字段，且**添加任务时就能写**。
 */
/** 验收标准上限（Markdown 原文保留；只是防把日志整段塞进来）。 */
export const ACCEPTANCE_MAX = 4000;

/** 验收标准归一：非字符串/未传 → `""`（未记录）；只截断，不改写、不臆断措辞。 */
export function normalizeAcceptance(value) {
  if (value === undefined || value === null) return "";
  return String(value).slice(0, ACCEPTANCE_MAX);
}

/**
 * 任务级「复核动作」（命令）归一：空串/未传 → `null` ＝**回落**（任务级 → 项目 `envConfig.verifyCommand`
 * → 内置默认），只有显式写了命令才覆盖。长度上限与 FR-90 的 `normalizeVerifyCommand` **同口径**
 * （常量从 `verify.mjs` 取，避免两份）；超限**抛错不截断**（截断会把命令切成语法错误 ⇒ 自动复核 exit 2）。
 */
export function normalizeTaskVerifyCommand(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (s === "") return null;
  if (s.length > VERIFY_MAX_COMMAND) {
    throw new TbError("USAGE_ERROR", `复核命令过长（${s.length} 字符 > 上限 ${VERIFY_MAX_COMMAND}）：请压短后再提交（旧行为是静默截断，截断后命令会变成语法错误）`, { length: s.length, max: VERIFY_MAX_COMMAND });
  }
  return s;
}

// ---- 尝试记录与事件流（FR-82） ------------------------------------------------
/** 单次尝试的默认运行时上限（毫秒）；超过即视为"超时"（看护/诊断据此给结论）。 */
export const DEFAULT_RUN_MAX_MS = 30 * 60 * 1000;
/** 尝试的终态取值（照抄 hermes `_end_run` 的 outcome 口径）。 */
export const RUN_OUTCOMES = Object.freeze(["success", "blocked", "failed", "crash", "timeout", "reclaimed", "cancelled", "released", "ended"]);

// ---- 评审流程（FR-83） ------------------------------------------------------
/** 置"受阻"的路由方式：`wait`=等父任务（回可开工，FR-80 默认）；`hold`=保持受阻直到外部解除（评审门红线③）。 */
export const BLOCK_ROUTES = Object.freeze(["wait", "hold"]);

/**
 * 纯函数：一次尝试是否**超过运行时上限**（FR-82 的 `max_ms`）。
 * 未结束的尝试按 `now` 计；已结束的按 `ended_at` 计 —— 用于把"跑太久"判成 `timeout` 而非"停滞"。
 */
export function runExceededMax(run, { now = Date.now(), maxMs = null } = {}) {
  if (!run || !run.startedAt) return false;
  const limit = Number(maxMs ?? run.maxMs ?? DEFAULT_RUN_MAX_MS);
  if (!Number.isFinite(limit) || limit <= 0) return false;
  const end = run.endedAt ? new Date(run.endedAt).getTime() : now;
  return end - new Date(run.startedAt).getTime() > limit;
}

// ---- 执行认领（FR-77）：带过期的认领锁 + 心跳 ------------------------------------
/** 认领默认存活时长；到期未续即视为"在途失效"。 */
export const DEFAULT_CLAIM_TTL_MS = 30 * 60 * 1000;
/** 心跳新鲜度阈值：超过即认为执行侧已停止推进（**缺心跳本身不计为失败**）。 */
export const DEFAULT_HEARTBEAT_GAP_MS = 10 * 60 * 1000;
/** 卡 `-303`：幂等键窗口（设计稿 §五·2 的 24h）。 */
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * 卡 `-303`（需求 `R194` · FR-117 P1-②）：**认领失效的四种成因**（设计稿 §六·2）。
 *
 * 旧口径把「未持锁 / 已到期 / 被别人换锁」压成一个字符串 `not-claimed-or-expired`，
 * 原持有者无法分辨自己是**到期**还是**被抢**。这里给出唯一判据（纯函数，可单测）：
 *
 * | 返回 | 含义 | 判据 |
 * | --- | --- | --- |
 * | `null` | 锁仍属于我（或无法判定但未过期） | `claim_lock` 为空 且 调用方没给 lock |
 * | `not-held` | 本机从未持锁 / 锁为空 / 是别人一把**已过期**的锁 | — |
 * | `expired` | 锁还是我的，但 `claim_expires` 已过 | `lock` 相符 且 到期 |
 * | `stolen` | 锁被别人换掉了（且对方的租约仍在期内） | `lock` 不符 且 对方未到期 |
 */
export function claimLostReason(task, { lock = null, now = Date.now() } = {}) {
  if (!task) return "not-held";
  const held = task.claimLock ?? null;
  const expiresRaw = task.claimExpires ?? null;
  const expires = expiresRaw ? Date.parse(expiresRaw) : null;
  const expired = expires !== null && Number.isFinite(expires) && expires <= now;
  if (!held) return "not-held";
  if (lock && String(held) !== String(lock)) return expired ? "not-held" : "stolen";
  if (lock && String(held) === String(lock)) return expired ? "expired" : null;
  return expired ? "expired" : null;
}

/** 409 的「差异字段」过渡实现（无 schema）：比较**我读到的**与**当前最新**两行，回答「我读之后谁改了什么」。 */
export function taskFieldDiff(before, after) {
  if (!before || !after) return [];
  const fields = ["title", "description", "acceptance", "verifyCommand", "status", "priority", "owner", "reviewState", "parentId"];
  const out = [];
  for (const field of fields) {
    const a = before[field] ?? null;
    const b = after[field] ?? null;
    if (String(a ?? "") !== String(b ?? "")) out.push(field);
  }
  return out;
}
// ---- 失败会计与熔断（FR-78） ------------------------------------------------
/** 连续非成功次数的默认阈值；达到即自动置"受阻"并停止自动重试。 */
export const DEFAULT_FAILURE_LIMIT = 2;

/**
 * 卡 `-259`（需求 `R184`）：**尝试记录的摘要是「执行方回了什么」，不是记账文案**。
 *
 * 旧口径（`markTaskSucceeded` 里硬编码）把「按成功完成记账（失败计数清零）」写进 `run.summary`，
 * 于是卡片「尝试记录」永远读不出跑了什么 —— 真机 `-248`：一条 22 分 51 秒的成功尝试，摘要就这一句。
 * 现在统一走这里：压成单行、限 500 字符（与 `endTaskRun` 的截断口径一致）；**空就如实写「执行方未回写摘要」**，
 * 绝不用记账文案冒充执行内容。
 */
export const RUN_SUMMARY_FALLBACK = "执行方未回写摘要";
export function normalizeRunSummary(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (flat === "") return RUN_SUMMARY_FALLBACK;
  return flat.length > 500 ? `${flat.slice(0, 499)}…` : flat;
}

/**
 * 卡 `-268`（需求 `R184`）：**读路径也要兜一次记账文案** —— 写路径（`-259`）只管得住新行。
 *
 * 真实库里仍有 **22 行** `run.summary` 是老口径写死的「按成功完成记账（失败计数清零）」、
 * **7 行**是空摘要（真机读数 · 2026-11-13 · `.data/taskboard.sqlite`）。这两类在**展示层**
 * 都不能露出去：前者是机器的账务说明、不是执行方结论；后者是「没写」而不是「写了句空话」。
 * 两者对人的唯一正确说法都是「执行方未回写摘要」——**不得拿记账文案冒充执行内容**。
 *
 * 落点说明：**只改展示口径，不改库里的历史原文**（改历史 = 篡改过程证据）⇒
 * 展示值走 `displayRunSummary`，原文另存 `summaryRaw`。
 */
export const BOOKKEEPING_RUN_SUMMARY_RE = /按成功完成记账|失败计数清零/;
/**
 * 展示口径的摘要：**执行方真的回写了内容 ⇒ 原样显示；没回写（空）或只写了纯记账文案 ⇒ 回落到
 * 「执行方未回写摘要」**。与 `normalizeRunSummary` 的差别只在于「记账文案」这一档（写路径不该产生，
 * 读路径必须兜住历史行）。
 */
export function displayRunSummary(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (flat === "") return RUN_SUMMARY_FALLBACK;
  if (BOOKKEEPING_RUN_SUMMARY_RE.test(flat)) return RUN_SUMMARY_FALLBACK;
  return flat.length > 500 ? `${flat.slice(0, 499)}…` : flat;
}

/** 近期成功窗口：窗口内成功过的任务不得被再次自动派发（除非人工显式重跑）。 */
export const DEFAULT_SUCCESS_WINDOW_MS = 60 * 60 * 1000;
/**
 * 配额 / 鉴权类错误：**立即阻塞、不重试**（重试不会让配额回来）。
 * 正则照搬 hermes `_RESPAWN_BLOCKER_RE`（kanban_db_dispatch.py:43）。
 */
export const QUOTA_AUTH_ERROR_RE = /\b(quota|rate[\s_-]?limit|429|403|auth\w*|unauthorized|forbidden|billing|subscription|access[\s_]denied|permission[\s_]denied|invalid[\s_]api[\s_]key)\b/i;
// ---- 阻断原因分类与复发升级（FR-80） ----------------------------------------
/** 阻断类型（照搬 hermes `VALID_BLOCK_KINDS`，kanban_db.py:93）。 */
export const BLOCK_KINDS = Object.freeze(["dependency", "needs_input", "capability", "transient"]);
/** 同因重复阻断的升级阈值（照搬 hermes `BLOCK_RECURRENCE_LIMIT = 2`）。 */
export const BLOCK_RECURRENCE_LIMIT = 2;
/** 升级到"人工兜底队列"时打的标签。 */
export const TRIAGE_LABEL = "triage";

const SCHEMA_SQL = `
create table if not exists projects (
  id text primary key, name text not null, workspace_path text,
  initial_session_id text,
  next_seq integer not null default 1, next_req_seq integer not null default 1,
  created_at text not null, updated_at text not null
);
create table if not exists tasks (
  id text primary key, identifier text not null unique,
  project_id text not null references projects(id) on delete cascade,
  title text not null, description text not null default '',
  -- 任务级验收标准与复核动作（FR-94）：添加任务时即记录，供评审/复核时快速判定
  acceptance text not null default '', verify_command text,
  status text not null, priority text not null default 'none',
  labels text not null default '[]', owner text,
  parent_id text references tasks(id) on delete set null,
  requirement_id text,
  session_id text,
  -- FR-11：列内手工顺序（拖拽落点）。为空 = 从未手工排过 ⇒ 排在已排过的卡之后，同为空者按 created_at。
  board_position integer,
  -- 执行认领（FR-77）：claim_lock 为空即"未被认领"；到期或心跳陈旧即可回收。
  claim_lock text, claim_expires text, claim_owner text, claim_source text, last_heartbeat_at text,
  -- 失败会计与熔断（FR-78）：连续非成功计数（仅成功完成时清零）+ 最近失败原因 + 最近成功/重新入队时间
  consecutive_failures integer not null default 0, last_failure_error text,
  last_success_at text, requeued_at text, max_retries integer,
  -- 阻断原因分类与复发升级（FR-80）
  block_kind text, block_recurrences integer not null default 0, triage_at text,
  -- 受阻起始时间（FR-79 "卡在受阻"诊断判据；离开受阻即清空）
  blocked_at text,
  -- 当前进行中的尝试（FR-82）：认领即开一条 run，结束时清空
  current_run_id text,
  -- 评审流程（FR-83）：评审者 / 评审态 / 返工轮次 / 请求时间 / 来源列（返工退回哪一列）/ 评审依赖
  reviewer text, review_state text, review_round integer not null default 0,
  review_requested_at text, review_source_status text, review_depends_on text,
  -- 人工校验任务（FR-85b）：判定类别 / 状态（pending|concluded）/ 结论 / 结论时间与操作者
  human_review_category text, human_review_state text, human_review_conclusion text,
  human_review_concluded_at text, human_review_concluded_by text,
  version integer not null default 1, created_at text not null, updated_at text not null
);
create index if not exists tasks_project_status_idx on tasks(project_id, status);
create index if not exists tasks_parent_idx on tasks(parent_id);
create table if not exists comments (
  id text primary key, task_id text not null references tasks(id) on delete cascade,
  body text not null default '', version integer not null default 1,
  -- FR-17：编辑留痕（最后一次编辑的时间/操作者；完整历史在 comment_revisions）
  edited_at text, edited_by text,
  created_at text not null, updated_at text not null
);
create index if not exists comments_task_idx on comments(task_id, created_at);
-- FR-17：评论编辑留痕（**保留原文本**，二选一里的强口径）。每次编辑先把**编辑前**的正文原样存一行，
-- 因此「原内容不被静默覆盖」是**可回看**的事实，而不是一句"已编辑 N 次"的声明。
create table if not exists comment_revisions (
  id text primary key, comment_id text not null references comments(id) on delete cascade,
  rev integer not null, body text not null, edited_at text not null, edited_by text,
  unique (comment_id, rev)
);
create index if not exists comment_revisions_comment_idx on comment_revisions(comment_id, rev);
create table if not exists requirement_docs (
  id text primary key, project_id text not null references projects(id) on delete cascade,
  body text not null default '', version integer not null default 1,
  created_at text not null, updated_at text not null
);
create unique index if not exists requirement_docs_project_idx on requirement_docs(project_id);
create table if not exists requirement_items (
  id text primary key, identifier text not null unique,
  project_id text not null references projects(id) on delete cascade,
  doc_id text references requirement_docs(id) on delete set null,
  title text not null, description text not null default '', acceptance text not null default '',
  priority text not null default 'none', status text not null default 'open',
  source text not null default 'manual', norm_title text,
  feasibility text, feasibility_reason text, feasibility_by text, feasibility_override text,
  created_at text not null, updated_at text not null
);
create index if not exists requirement_items_project_idx on requirement_items(project_id, status);
create index if not exists requirement_items_doc_idx on requirement_items(doc_id);
create table if not exists requirement_candidates (
  id text primary key, doc_id text not null references requirement_docs(id) on delete cascade,
  project_id text not null, title text not null, description text not null default '',
  acceptance text not null default '', priority text not null default 'none',
  norm_title text, source text not null default 'elaborated-rule',
  status text not null default 'pending', created_at text not null
);
create index if not exists requirement_candidates_doc_idx on requirement_candidates(doc_id, status);
create table if not exists task_dependencies (
  project_id text not null,
  blocker_id text not null references tasks(id) on delete cascade,
  blocked_id text not null references tasks(id) on delete cascade,
  reason text,
  created_at text not null,
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index if not exists task_dependencies_blocked_idx on task_dependencies(blocked_id);
create index if not exists task_dependencies_blocker_idx on task_dependencies(blocker_id);
create table if not exists team_runs (
  id text primary key,
  target_task_id text references tasks(id) on delete set null,
  target_requirement_id text references requirement_items(id) on delete set null,
  status text not null default 'staged',
  created_at text not null, updated_at text not null
);
create table if not exists team_members (
  id text primary key, team_id text not null references team_runs(id) on delete cascade,
  role text not null, model text, executor text, status text not null default 'ready', created_at text not null
);
create table if not exists team_tasks (
  id text primary key, team_id text not null references team_runs(id) on delete cascade,
  task_id text not null references tasks(id) on delete cascade,
  member_id text, kind text not null default 'work', status text not null default 'open',
  attempt integer, created_at text not null, updated_at text not null
);
create unique index if not exists team_tasks_active_lock on team_tasks(task_id) where status in ('open','running');
create table if not exists team_attempts (
  id text primary key, team_task_id text not null references team_tasks(id) on delete cascade,
  attempt_id text, result text, created_at text not null
);
create table if not exists governance_audit (
  id text primary key, at text not null, actor text, action text not null,
  target text, allowed integer not null, reason text, detail text
);
create table if not exists project_settings (
  project_id text primary key references projects(id) on delete cascade,
  env_config text not null default '{}',
  team_template text not null default '{}',
  loop_config text not null default '{}',
  -- P5 档 C（卡 -210 · 需求 R128）：开局注入策略 off（默认）/ main-only / main+exec / all。
  -- 读点在 index.js 的 createSession() 出口与 src/core/flow-inject.mjs；默认 off ⇒ 零行为变化。
  flow_inject_policy text not null default 'off',
  updated_at text not null
);
create table if not exists project_sessions (
  project_id text not null references projects(id) on delete cascade,
  session_id text not null,
  status text not null default 'pending',
  created_at text not null,
  updated_at text not null,
  primary key (project_id, session_id)
);
-- 可操作诊断（FR-79）：一条任务同一类型只留一行；问题消失即 resolved_at（自动消解）。
create table if not exists task_diagnostics (
  id text primary key, task_id text not null references tasks(id) on delete cascade,
  kind text not null, severity text not null default 'medium', title text not null,
  detail text not null default '', suggested text, actions text not null default '[]',
  count integer not null default 1, first_seen_at text not null, last_seen_at text not null,
  resolved_at text, dismissed_at text, version integer not null default 1
);
create unique index if not exists task_diagnostics_task_kind_idx on task_diagnostics(task_id, kind);
create index if not exists task_diagnostics_active_idx on task_diagnostics(task_id, resolved_at);
-- 尝试记录（FR-82）：**每次认领执行**=一条 run；结束即闭合（outcome/摘要/错误/起止/心跳/运行时上限）。
create table if not exists task_runs (
  id text primary key, task_id text not null references tasks(id) on delete cascade,
  attempt integer not null, status text not null default 'running',
  outcome text, summary text, error text,
  claim_lock text, session_id text, actor text,
  started_at text not null, ended_at text, duration_ms integer,
  heartbeats integer not null default 1, last_heartbeat_at text, max_ms integer,
  created_at text not null, updated_at text not null
);
create unique index if not exists task_runs_task_attempt_idx on task_runs(task_id, attempt);
-- 交付物证据（FR-106 / 0-B）：**结构化**落库，同一任务「最新一条」为有效证据；历史不回填。
-- 为什么不是一段自由文本评论：评论表没有 author 字段（805 条作者不可机读），且"四节齐不齐"
-- 无法被机器判定 —— 于是评审、Router、度量都只能靠人读。
create table if not exists task_evidence (
  id text primary key, task_id text not null references tasks(id) on delete cascade,
  verdict text not null, deviation text not null default '', boundary text not null default '',
  artifacts text not null default '[]', artifact_refs text not null default '[]',
  refs_state text not null default 'unchecked',
  -- 0-B-b（FR-106 第 5 条）：同一份证据重复提交按指纹幂等（返回首次结果、不增行）
  evidence_hash text,
  actor text not null, task_version integer not null, created_at text not null
);
create index if not exists task_evidence_task_idx on task_evidence(task_id, created_at);
-- 授权快照（FR-107 / 0-B）：**append-only**，只有 insert；范围变大 = 新行（不 update 旧行）。
-- 起因：2026-10-28 一次补 69 张无归因卡，其中 56 张**真实来源已不可考** —— 因为"当初凭什么做"没有载体。
create table if not exists task_mandates (
  id text primary key, task_id text not null references tasks(id) on delete cascade,
  requirement_ref text, contract_version text, norms_digest text,
  scope text not null default '', claim_owner text, claim_source text, created_at text not null
);
-- agent 身份（FR-108 / 0-B-b）：**进程级本地身份**，不是鉴权体系。
-- token_hash 只建表留接口 —— stdio MCP 没有鉴权通道，令牌要等 S3 才有载体；
-- 所以**任何地方都不得以「有这张表」为由宣称鉴权已生效**。
create table if not exists agents (
  id text primary key,
  kind text not null default 'agent' check (kind in ('human','agent')),
  display_name text not null default '',
  token_hash text,
  permission_profile text,
  created_at text not null
);
-- 内网访问令牌（FR-117 / 设计稿 -289 §3.2 · schema 16）：**只存摘要，不存明文**。
-- 与 agents.token_hash 的区别：本表带**撤销 / 过期 / scope / 项目绑定**，是可撤销的访问载体。
-- 判活口径（每次请求现查，不缓存）：revoked_at is null and (expires_at is null or expires_at > now)。
create table if not exists access_tokens (
  id            text primary key,
  label         text not null,
  role          text not null check (role in ('human','agent','guest')),
  actor         text not null,
  token_hash    text not null,
  token_prefix  text not null,
  scopes        text not null default '["read:guest"]',
  project_scope text,
  created_at    text not null,
  created_by    text,
  expires_at    text,
  revoked_at    text,
  revoked_by    text,
  revoke_reason text,
  last_used_at  text
);
create index if not exists access_tokens_hash_idx on access_tokens(token_hash);
create index if not exists access_tokens_live_idx on access_tokens(revoked_at, expires_at);
-- 身份 ≠ 会话：会话绑定只是 agent 的**可选**属性（未绑定会话的本地 agent 同样有身份）。
create table if not exists agent_sessions (
  agent_id text not null references agents(id) on delete cascade,
  session_id text,
  bound_at text not null,
  primary key (agent_id, session_id)
);
create index if not exists task_mandates_task_idx on task_mandates(task_id, created_at);

create index if not exists task_runs_task_idx on task_runs(task_id, started_at);
-- 任务事件流（FR-82）：**追加式**，任务内 seq 单调 + 全库 cursor 单调（FR-81 的推送游标）。
create table if not exists task_events (
  id text primary key, task_id text not null references tasks(id) on delete cascade,
  cursor integer not null, seq integer not null, type text not null,
  from_value text, to_value text, actor text, detail text, at text not null
);
create unique index if not exists task_events_cursor_idx on task_events(cursor);
create unique index if not exists task_events_task_seq_idx on task_events(task_id, seq);
create index if not exists task_events_task_at_idx on task_events(task_id, at);
-- 全库单调游标（独立计数表：任务被删也**不回收**已发号，保证 FR-81 的"只推未推过的"）
create table if not exists event_cursor (id integer primary key check (id = 1), value integer not null default 0);
insert into event_cursor (id, value) values (1, 0) on conflict(id) do nothing;
-- 通知订阅（FR-81）：订阅"任务终态"，带**事件游标**只推未推过的；三种交付模式 notify / notify+wake / wake。
-- task_id 为空 = **项目级**订阅（该项目所有任务的终态）；否则只订阅该任务。
create table if not exists notify_subs (
  id text primary key, project_id text not null references projects(id) on delete cascade,
  task_id text references tasks(id) on delete cascade, session_id text not null,
  mode text not null default 'notify+wake', active integer not null default 1,
  last_cursor integer not null default 0,
  delivered_count integer not null default 0, failed_count integer not null default 0,
  last_delivery_at text, last_error text, last_kinds text not null default '[]',
  created_at text not null, updated_at text not null
);
create unique index if not exists notify_subs_uniq_idx on notify_subs(project_id, ifnull(task_id, ''), session_id, mode);
create index if not exists notify_subs_project_idx on notify_subs(project_id, active);
-- 项目记忆（2026-10-28 · D-M1/D-M2/D-M5）：结论条目 + 挂载关系 + 召回审计。
-- 铁律：**不是第二真源** —— 每条必带 provenance 指回 task_events/文档/会话；唯一索引去重。
create table if not exists memory_entries (
  id text primary key,
  scope text not null,                -- project | agent | org
  project_id text, agent_id text,
  kind text not null,                 -- convention | decision | pitfall | fact | procedure
  title text not null, body text not null, tags text not null default '[]',
  provenance text not null,           -- event:<cursor> | doc:<path>#<anchor> | session:<id> | run:<id>
  confidence text not null default 'proposed',   -- proposed | accepted
  visibility text not null default 'shared',     -- private | shared | org
  verified_at text, ttl_days integer,            -- kind=fact 必填 verified_at；过期即不召回
  supersedes text,                               -- 被本条目取代的旧条目（**不删只取代**）
  created_by text not null, created_at text not null, updated_at text not null
);
create unique index if not exists memory_dedupe_idx on memory_entries(scope, kind, title, provenance);
create index if not exists memory_scope_idx on memory_entries(scope, project_id, confidence);
create table if not exists memory_links (
  entry_id text not null, entity_type text not null, entity_id text not null,
  primary key (entry_id, entity_type, entity_id)
);
create table if not exists memory_recalls (
  id integer primary key autoincrement,
  session_id text, entry_id text not null, reason text, injected_chars integer, created_at text not null
);
-- 契约快照（P1 · 方案 §8 数据模型）：每个项目一行「上次算出来的契约」。
-- 作用：① 让 CONTRACT_STALE 能报出「哪份文件变了」；② 让漂移盘点有基线。
-- 注意：**只是缓存，不是真源** —— 真源永远是 requirement_docs + spec/norms/*.md，删表只丢基线。
create table if not exists project_contract (
  project_id text primary key references projects(id) on delete cascade,
  contract_version text not null,
  doc_digest text not null,
  doc_version integer,
  norms_json text not null default '[]',
  gates_json text not null default '{}',
  computed_at text not null,
  updated_at text not null
);
-- 装载块注入审计（P1 建表 · D3 档 C 推迟，这里只留审计位，默认策略 off 不写）
create table if not exists flow_injections (
  id integer primary key autoincrement,
  project_id text,
  session_id text,
  policy text not null,
  contract_version text not null,
  digest text,
  injected_at text not null
);
create index if not exists flow_injections_project_idx on flow_injections(project_id, injected_at);
`;

const nowIso = () => new Date().toISOString();

/** 包根（`src/core/` 往上两级）——机器规范默认从 `<包根>/spec/norms` 读，随包分发。 */
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * FR-80：阻断路由（纯函数）。对齐 hermes `_route_block`（kanban_db.py:2955）。
 * - `dependency`：**不进人工受阻队列**，回到"可开工(todo)"等父任务（事件 `dependency_wait`）
 * - 其它三类：进入 `blocked`；**同因再次阻断**时复发计数 +1；达阈值 → 转"人工兜底"（事件 `block-loop-detected`）
 * 复发计数**只在成功完成时清零**（不在解除受阻时清零——那正是让循环无限跑下去的失忆）。
 */
export function routeBlock({ kind = null, reason = null, prevKind = null, prevRecurrences = 0 } = {}) {
  const payload = { reason, kind: kind ?? null };
  if (kind === "dependency") {
    return { status: "todo", eventKind: "dependency_wait", recurrences: 0, triage: false, payload };
  }
  const recurrences = prevKind === kind ? Number(prevRecurrences ?? 0) + 1 : 1;
  const triage = recurrences >= BLOCK_RECURRENCE_LIMIT;
  return {
    status: "blocked",
    eventKind: triage ? "block-loop-detected" : "blocked",
    recurrences,
    triage,
    payload: { ...payload, recurrences, ...(triage ? { limit: BLOCK_RECURRENCE_LIMIT } : {}) },
  };
}

/**
 * FR-14：任务关键词匹配（大小写不敏感，子串命中）。
 *
 * 覆盖四类字段（验收要点逐项可测）：
 *   · `identifier` —— 任务编号（如 `p1-3`；「编号片段」也能命中）
 *   · `title`      —— 标题
 *   · `description`—— 描述
 *   · `labels`     —— 标签（任一项命中即可）
 *
 * @param {{identifier?: string, title?: string, description?: string, labels?: string[]}} task
 * @param {string} keyword 已 trim + 小写化的关键词（调用方保证非空）
 * @returns {boolean}
 */
function taskMatchesKeyword(task, keyword) {
  const haystacks = [
    task?.identifier,
    task?.title,
    task?.description,
    ...(Array.isArray(task?.labels) ? task.labels : []),
  ];
  return haystacks.some((value) => typeof value === "string" && value.toLowerCase().includes(keyword));
}

const rowToProject = (row) => (row ? {
  id: row.id, name: row.name, workspacePath: row.workspace_path, initialSessionId: row.initial_session_id ?? null,
  nextSequence: row.next_seq,
  createdAt: row.created_at, updatedAt: row.updated_at,
} : null);

function rowToTask(row) {
  if (!row) return null;
  let labels = [];
  try {
    labels = JSON.parse(row.labels);
  } catch {
    labels = [];
  }
  return {
    id: row.id, identifier: row.identifier, projectId: row.project_id, title: row.title,
    description: row.description, status: row.status, priority: row.priority,
    acceptance: row.acceptance ?? "", verifyCommand: row.verify_command ?? null,
    labels: Array.isArray(labels) ? labels : [], owner: row.owner ?? null,
    requirementId: row.requirement_id ?? null,
    sessionId: row.session_id ?? null,
    // FR-11：列内手工顺序（null = 从未手工排过）。前端据此算拖拽落点，后端据此排序。
    boardPosition: row.board_position === null || row.board_position === undefined ? null : Number(row.board_position),
    claimLock: row.claim_lock ?? null,
    claimExpires: row.claim_expires ?? null,
    claimOwner: row.claim_owner ?? null,
    claimSource: row.claim_source ?? null,
    lastHeartbeatAt: row.last_heartbeat_at ?? null,
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    lastFailureError: row.last_failure_error ?? null,
    lastSuccessAt: row.last_success_at ?? null,
    requeuedAt: row.requeued_at ?? null,
    maxRetries: row.max_retries ?? null,
    blockKind: row.block_kind ?? null,
    blockRecurrences: Number(row.block_recurrences ?? 0),
    triageAt: row.triage_at ?? null,
    blockedAt: row.blocked_at ?? null,
    currentRunId: row.current_run_id ?? null,
    reviewer: row.reviewer ?? null,
    reviewState: row.review_state ?? null,
    reviewRound: Number(row.review_round ?? 0),
    reviewRequestedAt: row.review_requested_at ?? null,
    reviewSourceStatus: row.review_source_status ?? null,
    reviewDependsOn: row.review_depends_on ?? null,
    humanReviewCategory: row.human_review_category ?? null,
    humanReviewState: row.human_review_state ?? null,
    humanReviewConclusion: row.human_review_conclusion ?? null,
    humanReviewConcludedAt: row.human_review_concluded_at ?? null,
    humanReviewConcludedBy: row.human_review_concluded_by ?? null,
    parentId: row.parent_id, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

const rowToRun = (row) => (row ? {
  id: row.id, taskId: row.task_id, attempt: Number(row.attempt ?? 1), status: row.status,
  outcome: row.outcome ?? null, summary: row.summary ?? null, error: row.error ?? null,
  claimLock: row.claim_lock ?? null, sessionId: row.session_id ?? null, actor: row.actor ?? null,
  startedAt: row.started_at, endedAt: row.ended_at ?? null,
  durationMs: row.duration_ms ?? (row.ended_at ? Math.max(0, new Date(row.ended_at).getTime() - new Date(row.started_at).getTime()) : null),
  heartbeats: Number(row.heartbeats ?? 1), lastHeartbeatAt: row.last_heartbeat_at ?? null,
  maxMs: row.max_ms ?? null,
} : null);

const rowToTaskEvent = (row) => (row ? {
  id: row.id, taskId: row.task_id, cursor: Number(row.cursor), seq: Number(row.seq), type: row.type,
  from: row.from_value ?? null, to: row.to_value ?? null, actor: row.actor ?? null,
  detail: row.detail ?? null, at: row.at,
} : null);

/** FR-81：订阅行 → 领域对象（`scope` 由 task_id 是否为空推导，UI 直接可用）。 */
const rowToNotifySub = (row) => (row ? {
  id: row.id, projectId: row.project_id, taskId: row.task_id ?? null,
  scope: row.task_id ? "task" : "project", sessionId: row.session_id,
  mode: row.mode, active: Boolean(row.active), lastCursor: Number(row.last_cursor ?? 0),
  deliveredCount: Number(row.delivered_count ?? 0), failedCount: Number(row.failed_count ?? 0),
  lastDeliveryAt: row.last_delivery_at ?? null, lastError: row.last_error ?? null,
  lastKinds: (() => { try { const a = JSON.parse(row.last_kinds ?? "[]"); return Array.isArray(a) ? a : []; } catch { return []; } })(),
  createdAt: row.created_at, updatedAt: row.updated_at,
} : null);

const rowToDiagnostic = (row) => (row ? {
  id: row.id, taskId: row.task_id, kind: row.kind, severity: row.severity ?? "medium",
  title: row.title, detail: row.detail ?? "", suggested: row.suggested ?? null,
  actions: (() => { try { const a = JSON.parse(row.actions ?? "[]"); return Array.isArray(a) ? a : []; } catch { return []; } })(),
  count: Number(row.count ?? 1), firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at,
  resolvedAt: row.resolved_at ?? null, dismissedAt: row.dismissed_at ?? null, version: row.version,
} : null);

/**
 * FR-17：评论行 → 对外对象。
 * 编辑留痕口径（见 §评论编辑）：`edited` = 是否被编辑过；`editCount` = 编辑次数（= 历史版本数）；
 * `editedAt` / `editedBy` = **最后一次**编辑的时间与操作者。`revisions` 只在详情路径按需附带。
 */
const rowToComment = (row) => (row ? {
  id: row.id, taskId: row.task_id, body: row.body, version: row.version,
  createdAt: row.created_at, updatedAt: row.updated_at,
  edited: Boolean(row.edited_at),
  editCount: Number(row.edit_count ?? 0),
  editedAt: row.edited_at ?? null,
  editedBy: row.edited_by ?? null,
} : null);

/** 评论编辑留痕行 → 对外对象（历史正文，按 rev 升序回放）。 */
const rowToCommentRevision = (row) => (row ? {
  id: row.id, commentId: row.comment_id, rev: row.rev, body: row.body,
  editedAt: row.edited_at, editedBy: row.edited_by ?? null,
} : null);

/** 评论查询统一出口：把留痕条数（= 编辑次数）一并取出，避免各处重复子查询。 */
const COMMENT_SELECT = `select c.*, (select count(*) from comment_revisions r where r.comment_id = c.id) as edit_count from comments c`;

// ---- 评论编辑（FR-17） --------------------------------------------------------
/**
 * FR-85 升级门的「显式申报」标记。
 * 权威定义在 `diagnostics.mjs` 的 `HUMAN_REVIEW_DECLARATION_MARKER`；此处**字面量重写**是
 * 为了避开循环依赖（`diagnostics.mjs` 反向 import 本模块）。改动该标记时必须同步两处。
 */
const HUMAN_REVIEW_DECLARATION_MARKER = "【人工校验申报】";

/**
 * 评论可否编辑（纯函数，抛 `TbError`）。
 *
 * **红线（FR-17 验收要点③ + 评审证据旁路）**：编辑不得成为**改写评审证据**的旁路。
 * 判定与处置（选定「禁止编辑」而非「仅追加更正」，理由见下）：
 * 1. **机器证据评论只读** —— 正文能被 `parseVerifyComment()` 解析出来的（`【自动复核】命令=…；退出码=…`，
 *    FR-90 自动复核落盘的证据）一律拒绝编辑。这些正是一条条**带结论的评审凭据**，
 *    允许改写就等于允许把"失败（退出码 1）"改成"通过"，评审人再也无法信任证据。
 * 2. **不得伪造证据** —— 普通评论也不许被编辑**成**证据形态（同上，反方向的旁路）。
 * 3. **人工校验申报只读** —— `【人工校验申报】` 是 FR-85 升级门的**判定输入**（`declarationEvidence()`
 *    读**当前**正文，且"申报优先"直接决定判定类别）。允许事后编辑就等于允许改变门的结论，
 *    而这正是评审依据之一 ⇒ 同理只读。需要改口径请**另发一条**申报评论（追加更正）。
 * 4. 人写的进展/反馈评论**仍可编辑**：留痕口径是「**保留原文本**」（`comment_revisions` 逐版存原正文），
 *    所以即便评审已引用过某条进展评论，其**当时原文随时可回看**，证据链不断。
 *    需要更正已引用评论时，正解同样是**另发一条评论**（追加更正）—— `POST /comments` 始终可用。
 */
export function assertCommentEditable(originalBody, nextBody, commentId = null) {
  if (parseVerifyComment(originalBody)) {
    throw new TbError("COMMENT_NOT_EDITABLE", "该评论是机器复核产出的评审证据（【自动复核】…），只读不可编辑；需要更正请另发一条评论追加说明", { commentId, reason: "review-evidence-readonly" });
  }
  if (parseVerifyComment(nextBody)) {
    throw new TbError("COMMENT_NOT_EDITABLE", "评论不得被编辑成【自动复核】证据形态（那等于伪造评审证据）；证据只能由自动复核产出", { commentId, reason: "cannot-forge-evidence" });
  }
  if (String(originalBody ?? "").includes(HUMAN_REVIEW_DECLARATION_MARKER)) {
    throw new TbError("COMMENT_NOT_EDITABLE", "该评论是人工校验「显式申报」（【人工校验申报】…），是升级门的判定依据，只读不可编辑；需要更正口径请另发一条申报评论", { commentId, reason: "declaration-readonly" });
  }
  return true;
}

const rowToRequirementDoc = (row) => (row ? {
  id: row.id, projectId: row.project_id, body: row.body, version: row.version,
  createdAt: row.created_at, updatedAt: row.updated_at,
} : null);

/** JSON 数组列的健壮解析：解析不出 / 不是数组 ⇒ 空数组（不抛，读取路径不该被脏数据打断）。 */
const parseJsonArray = (raw) => {
  try { const value = JSON.parse(raw ?? "[]"); return Array.isArray(value) ? value : []; } catch { return []; }
};

/**
 * `access_tokens` 一行 → 内部形状（卡 `-300` · 需求 `R194`）。
 * 注意：`tokenHash` 在**内部形状**里是有的（校验要用），但**对外视图**（`tokens.mjs` 的 `publicToken`）
 * 把它剔掉 ⇒ 列表接口与回包都看不到哈希。
 */
const rowToAccessToken = (row) => (row ? {
  id: row.id,
  label: row.label,
  role: row.role,
  actor: row.actor,
  tokenHash: row.token_hash,
  tokenPrefix: row.token_prefix,
  scopes: parseJsonArray(row.scopes),
  projectScope: row.project_scope ?? null,
  createdAt: row.created_at,
  createdBy: row.created_by ?? null,
  expiresAt: row.expires_at ?? null,
  revokedAt: row.revoked_at ?? null,
  revokedBy: row.revoked_by ?? null,
  revokeReason: row.revoke_reason ?? null,
  lastUsedAt: row.last_used_at ?? null,
} : null);

const rowToRequirementItem = (row) => (row ? {
  id: row.id, identifier: row.identifier, projectId: row.project_id, docId: row.doc_id,
  title: row.title, description: row.description, acceptance: row.acceptance,
  priority: row.priority, status: row.status, source: row.source, normTitle: row.norm_title,
  // `R159`（D-1=`c` / D-3=派生）：完整性形态是**算出来的**，不是存的 —— 列表/详情/完成度三处同源。
  detailState: deriveDetailState(row.description),
  feasibility: row.feasibility ?? null, feasibilityReason: row.feasibility_reason ?? null,
  feasibilityBy: row.feasibility_by ?? null, feasibilityOverride: row.feasibility_override ?? null,
  createdAt: row.created_at, updatedAt: row.updated_at,
} : null);

const rowToRequirementCandidate = (row) => (row ? {
  id: row.id, docId: row.doc_id, projectId: row.project_id, title: row.title,
  description: row.description, acceptance: row.acceptance, priority: row.priority,
  normTitle: row.norm_title, source: row.source ?? "elaborated-rule", status: row.status, createdAt: row.created_at,
} : null);

/** 生成并插入一条需求条目（调用方负责事务；返回新编号）。 */
function insertRequirementItem(db, { id, projectId, docId, title, description, acceptance, priority, status, source, ts }) {
  const project = db.prepare("select * from projects where id = ?").get(projectId);
  const seq = project.next_req_seq ?? 1;
  const identifier = formatRequirementIdentifier(projectId, seq);
  db.prepare("update projects set next_req_seq = ?, updated_at = ? where id = ?").run(seq + 1, ts, projectId);
  db.prepare(
    `insert into requirement_items (id, identifier, project_id, doc_id, title, description, acceptance, priority, status, source, norm_title, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, identifier, projectId, docId, title, description, acceptance, priority, status, source, titleKey(title), ts, ts);
  return identifier;
}

// ---------------- 卡 `-234`（需求 `R171`）：需求条目「简写」与「报错要能照抄」 ----------------
/**
 * 简写形态：`R170`（只有序号，不带项目前缀）。
 *
 * 为什么简写**必须带 projectId 才解析**：identifier 是 `<项目id>-R<序号>`，同一个序号在**多个项目**里都可能
 * 存在；没有项目范围就只能猜，而猜必然选错（卡里明令禁止把简写做成跨项目模糊匹配）。
 * 没有项目范围时不是「猜一个」，而是报错并把各项目的候选列出来（列候选 ≠ 解析）。
 */
const REQUIREMENT_SHORT_REF = /^R([1-9]\d*)$/;
/** 报错体里给几条例目示例：够照抄，又不把错误体撑大。 */
const REQUIREMENT_REF_EXAMPLES = 5;

/** 取若干条「可照抄」的 identifier（给了项目就只取该项目的 —— 跨项目示例会把人带偏）。 */
function requirementRefExamples(db, projectId) {
  const rows = projectId
    ? db.prepare("select identifier from requirement_items where project_id = ? order by created_at, rowid limit ?").all(projectId, REQUIREMENT_REF_EXAMPLES)
    : db.prepare("select identifier from requirement_items order by created_at, rowid limit ?").all(REQUIREMENT_REF_EXAMPLES);
  return rows.map((row) => row.identifier);
}

/**
 * `REQUIREMENT_NOT_FOUND` 的**唯一**构造点（错误码一字不改：下游按 `code` 分支）。
 *
 * 两条硬口径（卡 `-234`）：
 *   ① **不得谎报**：`R170` 这条不存在 ≠ 需求不存在；「写法没被认出来」更不等于「数据没有」。
 *   ② **报错就是文档**：`details` 里必须带可直接照抄的完整标识（`hint` + `examples`），
 *      调用方不必再去翻文档就知道该写什么。
 */
function buildRequirementNotFoundError(db, ref, options = {}) {
  const raw = typeof ref === "string" ? ref.trim() : String(ref ?? "");
  const projectId = typeof options?.projectId === "string" ? options.projectId.trim() : "";
  const examples = requirementRefExamples(db, projectId);
  const exampleText = examples.length ? examples.join(" / ") : "（库里暂无条目）";
  // 没给项目时示例只能跨项目取 —— 必须标明「不限项目」，否则等于暗示这条在本项目里可用。
  const exampleLabel = projectId === "" ? "库里现有条目（不限项目）" : "本项目可用条目";
  const short = REQUIREMENT_SHORT_REF.exec(raw);
  if (short) {
    const sequence = Number(short[1]);
    const resolvedIdentifier = projectId === "" ? null : formatRequirementIdentifier(projectId, sequence);
    if (resolvedIdentifier) {
      // 已按项目解析成完整标识，仍然查不到 ⇒ 是「条目不存在」，不是「写法不对」。
      return new TbError("REQUIREMENT_NOT_FOUND", `需求条目不存在：${raw}（简写已按项目 ${projectId} 解析为 ${resolvedIdentifier}，该项目内没有这条）`, {
        ref: raw,
        refKind: "short",
        projectId,
        resolvedIdentifier,
        hint: `\`${raw}\` 这种简写只在「给定项目」内解析：本次按 \`${projectId}\` 解析成 \`${resolvedIdentifier}\`，照样查不到 ⇒ 是**条目不存在**，不是写法没被认出来。可照抄的${exampleLabel}：${exampleText}。`,
        examples,
      });
    }
    // 没有项目范围：**不猜**。把各项目里同序号的全标识列成候选，让人自己挑一条。
    const candidates = db
      .prepare("select identifier from requirement_items where identifier like ? order by created_at, rowid limit ?")
      .all(`%-R${sequence}`, REQUIREMENT_REF_EXAMPLES)
      .map((row) => row.identifier);
    const suggest = candidates[0] ?? examples[0] ?? `<项目id>-R${sequence}`;
    return new TbError("REQUIREMENT_NOT_FOUND", `需求条目引用无法解析：${raw} —— 简写缺少项目范围（同一序号在多个项目里都可能存在，未做跨项目猜测）；请写完整标识，如 ${suggest}`, {
      ref: raw,
      refKind: "short",
      projectId: null,
      resolvedIdentifier: null,
      candidates,
      hint: `简写 \`${raw}\` 必须带项目才能解析。两条路：① 写完整标识（形如 \`<项目id>-R${sequence}\`）${candidates.length ? `，库里现有：${candidates.join(" / ")}` : ""}；② 走带项目的入口（如 \`POST /api/tasks\` 给 projectId，简写即按该项目解析）。`,
      examples,
    });
  }
  // 非简写：id / 完整标识 / 其它形态 —— 统一补上「能照抄的写法」，message 保持原文（真·不存在）。
  const kind = parseRequirementIdentifier(raw) ? "identifier" : "other";
  return new TbError("REQUIREMENT_NOT_FOUND", `需求条目不存在：${raw}`, {
    ref: raw,
    refKind: kind,
    ...(projectId === "" ? {} : { projectId }),
    hint: kind === "identifier"
      ? `\`${raw}\` 是完整标识形态（\`<项目id>-R<序号>\`），本次就是按完整标识查的 ⇒ 该条目确实不存在。可照抄的${exampleLabel}：${exampleText}。`
      : `\`${raw}\` 既不是条目 id、也不是 \`<项目id>-R<序号>\` 形态；可用写法：完整标识（如 \`${examples[0] ?? "<项目id>-R<序号>"}\`）或简写 \`R<序号>\`（需带项目）。`,
    examples,
  });
}

function isConstraintError(error, needle) {
  const message = String(error?.message ?? "");
  return message.includes("UNIQUE constraint failed") && message.includes(needle);
}

/** 一次性迁移（幂等）：1) 老库补 owner 列；2) `owner:<role>` 标签搬进 owner 并从 labels 移除。 */
function rowToTaskEvidence(row) {
  return {
    id: row.id, taskId: row.task_id,
    verdict: row.verdict, deviation: row.deviation, boundary: row.boundary,
    artifacts: safeJsonArray(row.artifacts), artifactRefs: safeJsonArray(row.artifact_refs),
    refsState: row.refs_state, evidenceHash: row.evidence_hash ?? null,
    actor: row.actor, taskVersion: row.task_version, createdAt: row.created_at,
  };
}
function rowToAgent(row) {
  return {
    id: row.id, kind: row.kind, displayName: row.display_name,
    // 注意：**不回传 token_hash 原文之外的任何东西** —— 这里只如实标注"有没有登记过"，
    // 不把哈希值抛给调用方（哈希本身也不该在 UI/日志里流转）。
    hasTokenHash: Boolean(row.token_hash),
    permissionProfile: row.permission_profile ?? null, createdAt: row.created_at,
  };
}
function safeJsonArray(raw) {
  try { const v = JSON.parse(raw ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
/**
 * 证据指纹（FR-106 第 5 条 / 0-B-b）：同一次回填重复调用不该长第二行。
 *
 * 为什么用 sha256 而不是拿内容建唯一索引：内容列是 JSON 文本，顺序一变就不等；
 * 指纹先归一（固定字段序 + 归一后的 refs），同一份证据无论怎么传都得到同一个值。
 * 与 `src/mcp/tools.mjs` 的 `evidenceHash` **不是一回事**：那个给评论去重、只覆盖 `evidence[]`。
 */
function evidenceFingerprint({ verdict, deviation, boundary, artifacts, refs }) {
  const material = JSON.stringify({
    verdict, deviation, boundary,
    artifacts: [...artifacts],
    refs: (refs ?? []).map((r) => [r.kind, r.ref, r.note ?? ""]),
  });
  return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

export function migrateOwnerField(db) {
  const columns = db.prepare("pragma table_info(tasks)").all().map((row) => row.name);
  let addedColumn = false;
  if (!columns.includes("owner")) {
    db.exec("alter table tasks add column owner text");
    addedColumn = true;
  }
  db.exec("create index if not exists tasks_owner_idx on tasks(owner)");

  const rows = db.prepare("select id, owner, labels from tasks").all();
  const update = db.prepare("update tasks set owner = ?, labels = ? where id = ?");
  let migratedTasks = 0;
  let strippedLabels = 0;
  db.exec("begin immediate");
  try {
    for (const row of rows) {
      let labels = [];
      try {
        labels = JSON.parse(row.labels);
      } catch {
        labels = [];
      }
      if (!Array.isArray(labels)) labels = [];
      const split = splitOwnerLabels(labels);
      const currentOwner = typeof row.owner === "string" && row.owner.trim() !== "" ? row.owner : null;
      const nextOwner = currentOwner ?? (split.owner || null);
      const labelsChanged = split.labels.length !== labels.length;
      if (!labelsChanged && nextOwner === currentOwner) continue;
      update.run(nextOwner, JSON.stringify(split.labels), row.id);
      migratedTasks += 1;
      if (labelsChanged) strippedLabels += 1;
    }
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
  return { addedOwnerColumn: addedColumn, migratedTasks, strippedLabels };
}

/**
 * 迁移（幂等）：老库的 `team_members` 表补 `executor` 列（FR-50 验收第一条：成员要带「执行器」）。
 * 与 `migrateOwnerField` 同模式：`pragma table_info` 探列名，缺列才 `alter table add column`。
 * 老行补列后为 `null`（＝"未配置执行器"，与新建库的默认语义一致）。
 */
export function migrateTeamMembers(db) {
  const columns = db.prepare("pragma table_info(team_members)").all().map((row) => row.name);
  if (columns.length && !columns.includes("executor")) {
    db.exec("alter table team_members add column executor text");
    return { addedTeamMemberExecutorColumn: true };
  }
  return { addedTeamMemberExecutorColumn: false };
}

/**
 * 迁移（幂等，0-B-b）：老库的 `task_evidence` 补 `evidence_hash` 列 + 指纹索引。
 *
 * 为什么必须用迁移而不是只改建表语句：`create table if not exists` 对已存在的表是 no-op，
 * 老库（schema 14）不会自动长出新列 —— 那样「幂等提交」在存量库上会直接报 no column。
 */
export function migrateTaskEvidenceHash(db) {
  const columns = db.prepare("pragma table_info(task_evidence)").all().map((row) => row.name);
  if (columns.length === 0) return { addedEvidenceHashColumn: false };
  if (!columns.includes("evidence_hash")) {
    db.exec("alter table task_evidence add column evidence_hash text");
    db.exec("create index if not exists task_evidence_hash_idx on task_evidence(task_id, evidence_hash)");
    return { addedEvidenceHashColumn: true };
  }
  db.exec("create index if not exists task_evidence_hash_idx on task_evidence(task_id, evidence_hash)");
  return { addedEvidenceHashColumn: false };
}

/** 迁移（幂等）：老库的 projects 表补 `next_req_seq` 列（需求条目编号序列）。 */
export function migrateRequirementSeq(db) {
  const projectColumns = db.prepare("pragma table_info(projects)").all().map((row) => row.name);
  const taskColumns = db.prepare("pragma table_info(tasks)").all().map((row) => row.name);
  const candidateColumns = db.prepare("pragma table_info(requirement_candidates)").all().map((row) => row.name);
  const result = { addedReqSeqColumn: false, addedTaskRequirementColumn: false, addedCandidateSourceColumn: false, addedTaskSessionColumn: false, addedProjectSessionColumn: false, addedClaimColumn: false, addedFailureColumn: false, addedBlockColumn: false, addedRunColumn: false, addedReviewColumn: false, addedCommentEditColumn: false, addedBoardPositionColumn: false, addedFlowInjectPolicyColumn: false };
  if (!projectColumns.includes("next_req_seq")) {
    db.exec("alter table projects add column next_req_seq integer not null default 1");
    result.addedReqSeqColumn = true;
  }
  if (!projectColumns.includes("initial_session_id")) {
    db.exec("alter table projects add column initial_session_id text");
    result.addedProjectSessionColumn = true;
  }
  const psColumns = db.prepare("pragma table_info(project_settings)").all().map((row) => row.name);
  if (psColumns.length && !psColumns.includes("loop_config")) {
    db.exec("alter table project_settings add column loop_config text not null default '{}'");
    result.addedLoopColumn = true;
  }
  // P5 档 C（卡 `-210`）：老库补 `flow_inject_policy`。默认 `off` ⇒ **迁移本身不改变任何行为**。
  if (psColumns.length && !psColumns.includes("flow_inject_policy")) {
    db.exec("alter table project_settings add column flow_inject_policy text not null default 'off'");
    result.addedFlowInjectPolicyColumn = true;
  }
  const depColumns = db.prepare("pragma table_info(task_dependencies)").all().map((row) => row.name);
  if (depColumns.length && !depColumns.includes("reason")) {
    db.exec("alter table task_dependencies add column reason text");
    result.addedDepReasonColumn = true;
  }
  if (!taskColumns.includes("requirement_id")) {
    db.exec("alter table tasks add column requirement_id text");
    result.addedTaskRequirementColumn = true;
  }
  if (!candidateColumns.includes("source")) {
    db.exec("alter table requirement_candidates add column source text not null default 'elaborated-rule'");
    result.addedCandidateSourceColumn = true;
  }
  if (!taskColumns.includes("session_id")) {
    db.exec("alter table tasks add column session_id text");
    result.addedTaskSessionColumn = true;
  }
  // FR-94：任务级验收标准 + 复核动作（老库补列，幂等）
  if (!taskColumns.includes("acceptance")) {
    db.exec("alter table tasks add column acceptance text not null default ''");
    result.addedTaskAcceptanceColumn = true;
  }
  if (!taskColumns.includes("verify_command")) {
    db.exec("alter table tasks add column verify_command text");
    result.addedTaskVerifyCommandColumn = true;
  }
  // FR-77：执行认领锁 + 心跳（老库补列，幂等）
  const claimColumns = { claim_lock: "text", claim_expires: "text", claim_owner: "text", claim_source: "text", last_heartbeat_at: "text" };
  for (const [col, type] of Object.entries(claimColumns)) {
    if (!taskColumns.includes(col)) {
      db.exec(`alter table tasks add column ${col} ${type}`);
      result.addedClaimColumn = true;
    }
  }
  // FR-78：失败会计与熔断（老库补列，幂等）
  const failureColumns = {
    consecutive_failures: "integer not null default 0", last_failure_error: "text",
    last_success_at: "text", requeued_at: "text", max_retries: "integer",
  };
  for (const [col, type] of Object.entries(failureColumns)) {
    if (!taskColumns.includes(col)) {
      db.exec(`alter table tasks add column ${col} ${type}`);
      result.addedFailureColumn = true;
    }
  }
  // FR-80：阻断原因分类 + 复发计数 + 人工兜底标记（老库补列，幂等）
  // FR-79 追加 blocked_at（受阻起始时间，"卡在受阻"诊断判据）。
  const blockColumns = { block_kind: "text", block_recurrences: "integer not null default 0", triage_at: "text", blocked_at: "text" };
  for (const [col, type] of Object.entries(blockColumns)) {
    if (!taskColumns.includes(col)) {
      db.exec(`alter table tasks add column ${col} ${type}`);
      result.addedBlockColumn = true;
    }
  }
  // FR-82：当前尝试指针（老库补列，幂等）
  if (!taskColumns.includes("current_run_id")) {
    db.exec("alter table tasks add column current_run_id text");
    result.addedRunColumn = true;
  }
  // FR-83：评审流程列（老库补列，幂等）
  const reviewColumns = {
    reviewer: "text", review_state: "text", review_round: "integer not null default 0",
    review_requested_at: "text", review_source_status: "text", review_depends_on: "text",
  };
  for (const [col, type] of Object.entries(reviewColumns)) {
    if (!taskColumns.includes(col)) {
      db.exec(`alter table tasks add column ${col} ${type}`);
      result.addedReviewColumn = true;
    }
  }
  // FR-85b：人工校验任务列（老库补列，幂等）
  const humanReviewColumns = {
    human_review_category: "text", human_review_state: "text", human_review_conclusion: "text",
    human_review_concluded_at: "text", human_review_concluded_by: "text",
  };
  for (const [col, type] of Object.entries(humanReviewColumns)) {
    if (!taskColumns.includes(col)) {
      db.exec(`alter table tasks add column ${col} ${type}`);
      result.addedHumanReviewColumn = true;
    }
  }
  // FR-17：评论编辑留痕列（老库补列，幂等）。`comment_revisions` 表由 SCHEMA_SQL 的
  // `create table if not exists` 直接补齐老库（无需 alter），这里只补 comments 上的两个冗余列。
  const commentColumns = db.prepare("pragma table_info(comments)").all().map((row) => row.name);
  // FR-11：列内手工顺序（老库补列，幂等）。索引**必须在这里建**：老库的建表语句是 no-op，
  // 若把 `create index ... board_position` 写进 SCHEMA_SQL，老库（还没有该列时）会因缺列直接失败
  // —— 与顶部 `tasks_owner_idx` 的注释同一个坑。先补列、再建索引，两种库都覆盖。
  if (!taskColumns.includes("board_position")) {
    db.exec("alter table tasks add column board_position integer");
    result.addedBoardPositionColumn = true;
  }
  db.exec("create index if not exists tasks_board_order_idx on tasks(project_id, status, board_position)");
  for (const [col, type] of Object.entries({ edited_at: "text", edited_by: "text" })) {
    if (!commentColumns.includes(col)) {
      db.exec(`alter table comments add column ${col} ${type}`);
      result.addedCommentEditColumn = true;
    }
  }
  return result;
}

/**
 * FR-11：**列内手工顺序**的落点计算与写回（拖拽落点 → 持久化的 `board_position`）。
 *
 * 口径（写在函数里，避免各处各猜）：
 *  1. `board_position` 是**列内**的顺序键（列 = 同 project + 同 status），跨列无意义。`resolveBoardOrder`
 *     每次显式落点都会把**目标列**整列重编号成稠密 `0..n-1`；但**被移走的卡不会触发源列重编号**，
 *     故源列可能留下空洞（如 `[1,2]`）—— 这只影响**数值**，**不影响相对顺序**（排序键只看大小），
 *     且下一次对该列的显式落点会把空洞抹平。任何调用方**不得**假设 `board_position` 恒为稠密序列。
 *  2. 列的**展示顺序** = `(board_position is null), board_position, created_at, rowid` —— 与 `listTasks`
 *     的 ORDER BY 逐字一致；本函数按下标插入后**整列重编号**，保证"下次读出来的顺序"就是人看到的顺序。
 *  3. 从未手工排过的卡（`board_position` 为空）在重编号时被赋上具体位置 —— 顺序**不变**（它们本就按
 *     created_at 排在已有位置之后），但从此成为"显式顺序"，后续新建的卡会追加在它们之后（可预期）。
 *  4. 写回**不动兄弟卡的 `version` / `updated_at`**：手工顺序是看板版式，兄弟卡内容一个字没变 ——
 *     跟着涨版本会让别人的编辑无端撞 `VERSION_CONFLICT`（那是假冲突）。被移动的卡自己由 `updateTask`
 *     主语句负责涨版本。这也是本函数**不写事件流**的原因：版式调整不该进任务生命周期事件。
 *
 * @param {*} db        已打开的库
 * @param {{taskId: string, projectId: string, status: string, desiredIndex: number|{before: string|null}|null}} input
 *        `desiredIndex` 三种形态（前端用第一种，测试 / CLI 用第二种）：
 *        · `{ before: <编号|id> }` —— **锚点式落点**：插到「该卡之前」（`before: null` = 列尾）。
 *          这是**筛选生效时唯一正确的口径**：前端只看得到可见卡，锚点按可见邻居给，
 *          服务端在**整列**里解析它的真实下标 ⇒ 隐藏卡不会让落点漂移。
 *        · `整数 n` —— 整列的 0-based 下标（含被移动卡自己之前的兄弟序列）；超出上界**夹取**到列尾
 *          （渲染与落点之间列内容被别人改了是真实竞态，夹取是唯一不臆断的处置）。
 *        · `null` —— 追加到列尾。
 * @returns {{ordered: string[], position: number}} 重编号后的整列 id 序列 + 移动卡的新位置
 */
function resolveBoardOrder(db, { taskId, projectId, status, desiredIndex = null }) {
  // 目标列里**除被移动卡之外**的卡，按当前展示顺序取出
  const siblings = db.prepare(
    `select id from tasks where project_id = ? and status = ? and id != ?
     order by (board_position is null), board_position, created_at, rowid`,
  ).all(projectId, status, taskId).map((row) => row.id);
  let index;
  if (desiredIndex === null || desiredIndex === undefined) index = siblings.length; // 落列尾
  else if (typeof desiredIndex === "object" && !Array.isArray(desiredIndex)) {
    const before = desiredIndex.before ?? null;
    if (before === null || before === "") index = siblings.length;
    else {
      const anchor = db.prepare("select id, project_id, status from tasks where id = ? or identifier = ?").get(String(before), String(before));
      if (!anchor) throw new TbError("TASK_NOT_FOUND", `落点锚点任务不存在：${before}`, { ref: before });
      if (anchor.project_id !== projectId || anchor.status !== status) {
        throw invalidField("boardPosition.before", `落点锚点必须与被打分卡同项目、同列（锚点 ${before} 在 ${anchor.project_id}/${anchor.status}），收到跨列/跨项目锚点`);
      }
      const at = siblings.indexOf(anchor.id);
      if (at < 0) throw invalidField("boardPosition.before", `落点锚点 ${before} 不在目标列里（可能刚被移动/删除）`);
      index = at;
    }
  } else {
    if (!Number.isInteger(desiredIndex) || desiredIndex < 0) {
      throw invalidField("boardPosition", `boardPosition 必须是 ≥0 的整数（列的 0-based 下标）、{before} 锚点或 null，收到：${JSON.stringify(desiredIndex)}`);
    }
    index = Math.min(desiredIndex, siblings.length);
  }
  return { ordered: siblings.slice(0, index).concat([taskId], siblings.slice(index)), position: index };
}

/** 把 `resolveBoardOrder` 的结果写库（整列重编号）。**只写 `board_position`**，不动兄弟卡的版本/时间。 */
function applyBoardOrder(db, ordered) {
  const write = db.prepare("update tasks set board_position = ? where id = ?");
  ordered.forEach((id, i) => write.run(i, id));
}

/**
 * 归一「不归因理由」（P0 / D1 的逃生口）。
 * 缺口径：给了就必须**非空**（空字符串等于没给），上限 500 字防灌水；没给返回 `null`。
 */
function normalizeUnattributedReason(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === "") {
    throw new TbError("USAGE_ERROR", "unattributedReason 不能是空字符串：要么不传，要么给一句真实理由（会落审计）");
  }
  if (text.length > 500) throw new TbError("USAGE_ERROR", "unattributedReason 过长（上限 500 字）");
  return text;
}

/**
 * 卡 `-253`（需求 `R181`）：**撤单后的下游放行**。
 *
 * 撤单 = 前置「终结」（口径见 `isTaskReady`）：下游不再需要等它，因此把**因依赖而受阻**的直接下游
 * 放回「可开工」（`blocked → todo`）。三条边界（都是刻意收窄的）：
 *   ① 只动 `status = "blocked"` 的卡：`todo` / `backlog` 本来就没被挡（`isTaskReady` 自会变真），
 *      `in_progress` / `in_review` / `done` / `canceled` 不是在等前置 ⇒ 一律不碰；
 *   ② 只放行**因依赖而停**的卡（`block_kind` 为 `dependency` 或未分类）：`capability` / `needs_input` /
 *      `transient` 是「这张卡自己现在做不了」，撤掉前置并不会让它做得了 ⇒ 保持受阻，别把真阻塞洗成可开工；
 *   ③ 只放**一跳**：放行后的卡不会被继续当成「已终结」去放它的下游（`isTaskReady` 不认 `todo`），
 *      所以链式 `A→B→C` 里 A 撤单只放 B，C 仍等 B。
 *
 * 每次放行**必留痕**：事件 `dependency_released`（`from=blocked` / `to=todo`）+ 一条评论（写明「前置已撤单」）
 * + 审计行 —— 否则「它怎么突然能开工了」事后无从追起。
 *
 * 刻意**不**接在 `done` 上：`done → 下游放行` 属「自动推进」，口径由 `-158`/`-162` 裁定为不自动做
 * （评审门要人点），本卡禁止项也写明「不改 done 的评审门」。
 *
 * @returns {string[]} 被放行的下游任务编号
 */
function releaseDownstreamOnCancel(db, store, blocker, { actor = "human", at = nowIso() } = {}) {
  if (!blocker?.id) return [];
  // 非依赖类受阻不放行（见上 ②）。`null` 视为未分类，按依赖阻塞处理（人手动拖进「受阻」的常见形态）。
  const NON_DEPENDENCY_BLOCKS = new Set(["capability", "needs_input", "transient"]);
  const rows = db.prepare("select d.blocked_id as id from task_dependencies d where d.blocker_id = ? order by d.created_at").all(blocker.id);
  const released = [];
  for (const row of rows) {
    const downstream = store.getTaskById(row.id);
    if (!downstream || downstream.status !== "blocked") continue;
    if (NON_DEPENDENCY_BLOCKS.has(downstream.blockKind)) continue;
    // 其余前置仍未终结 ⇒ 继续受阻（判定只走 `isTaskReady`，不另立一套）
    if (!store.isTaskReady(downstream.id).ready) continue;
    db.prepare(
      `update tasks set status = 'todo', blocked_at = null, board_position = null,
            claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null,
            version = version + 1, updated_at = ?
        where id = ?`,
    ).run(at, downstream.id);
    store.recordTaskEvent(downstream.id, {
      type: "dependency_released",
      from: "blocked",
      to: "todo",
      actor,
      detail: `前置 ${blocker.identifier} 已撤单 → 解除依赖阻塞，放回「可开工」（撤单=前置终结，不等于已交付）`,
    });
    try {
      store.addComment(downstream.id, {
        body: `前置 **${blocker.identifier}**${blocker.title ? `（${blocker.title}）` : ""} 已撤单，不再要求其交付 → 本任务解除依赖阻塞，放回「可开工」。\n口径：撤单是「前置终结」，**不等于前置已完成**（它没有交付物）；本任务自身仍未开工。`,
      });
    } catch { /* 评论失败不影响放行 */ }
    try {
      store.recordAudit({ actor, action: "dependency-released", target: downstream.identifier, allowed: true, reason: "blocker-canceled", detail: `blocker=${blocker.identifier}` });
    } catch { /* ignore */ }
    released.push(downstream.identifier);
  }
  return released;
}

export function openStore(options = {}) {
  const dataDir = resolveDataDir({ dataDir: options.dataDir, env: options.env });
  const dbPath = options.dbPath ?? resolveDbPath(dataDir);
  const policy = { ...GOVERNANCE_DEFAULTS, ...(options.policy ?? {}) };
  // P0 归因门（D1 拍板「硬门 + 逃生口」）的**上线闸门**：默认 warn（建卡成功但返回可见警告 +
  // 落 `attribution_missing` 事件），设 `TB_STRICT_ATTRIBUTION=1` 时才拒绝（`REQUIREMENT_REQUIRED`）。
  // 为什么不一上来就拒：现有 Web 新建对话框 / seed / 部分团队路径还没有条目字段，直接拒会把
  // 797 条既有用例与真机交互一起打红；按 §17.5「先 warn 后 reject」两步走，P3 随 MCP 一起翻默认。
  const strictAttribution =
    String((options.env ?? process.env)?.TB_STRICT_ATTRIBUTION ?? "") === "1";
  // D2 契约门（2026-11-04 人拍 **R-A**）：默认 `reject` —— **只拒「带了但过期」**。
  // `skipped`（调用方根本没带 contract，如 Web / CLI）**照旧放行** ⇒ 主力入口零影响。
  // 回滚开关：`TB_CONTRACT_MODE=warn`（一行降级，等价 2026-10-29 起的旧行为）。
  const contractMode =
    String((options.env ?? process.env)?.TB_CONTRACT_MODE ?? "reject").trim().toLowerCase() === "warn" ? "warn" : "reject";
  // P1 契约快照：机器规范默认随包读 `spec/norms/*.md`；测试可传 `normsDir` / 直接传 `norms` / 传解析器。
  // 卡 `-216`（R160）：项目若有 `<工作区>/.taskboard/norms/`，**优先用副本**，缺项逐份回落包内。
  const packagedNormsDir = options.normsDir ?? path.join(PKG_ROOT, "spec", "norms");
  const injectedNorms = Array.isArray(options.norms) ? options.norms : null;
  const resolveNormsForProject = (projectId) => {
    if (injectedNorms) return { source: "injected", dir: packagedNormsDir, norms: injectedNorms, fallbackIds: [] };
    if (typeof options.normsResolver === "function") {
      const out = options.normsResolver(projectId);
      return Array.isArray(out) ? { source: "injected", dir: packagedNormsDir, norms: out, fallbackIds: [] } : out;
    }
    if (options.normsDir) return { source: "packaged", dir: packagedNormsDir, norms: loadNorms(packagedNormsDir), fallbackIds: [] };
    const project = store.getProject(projectId);
    return resolveNorms({ packagedDir: packagedNormsDir, workspacePath: project?.workspacePath ?? null });
  };

  let db;
  let migration;
  try {
    if (dbPath !== ":memory:") mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec("pragma foreign_keys = on");
    db.exec("pragma busy_timeout = 5000");
    // 0-B-b · F6：`WAL` —— 读写不互相阻塞（Web 读看板时 MCP/CLI 仍可写）。
    // **连带义务**：备份不能只拷 `.sqlite`（已提交但未 checkpoint 的页在 `-wal` 里），
    // 必须走 `.backup` / `VACUUM INTO`；`tools/baseline-metrics.mjs` 已用 `backup()`，
    // `tools/audit-intake.mjs` 与 `tools/seed-docs.mjs` 本轮一并改掉 `copyFileSync`。
    // `:memory:` 不支持 WAL（也无意义），显式跳过。
    if (dbPath !== ":memory:") db.exec("pragma journal_mode = wal");
    db.exec(SCHEMA_SQL);
    migration = { ...migrateOwnerField(db), ...migrateRequirementSeq(db), ...migrateTeamMembers(db), ...migrateTaskEvidenceHash(db) };
  } catch (error) {
    const wrapped = new TbError(
      "STORE_UNAVAILABLE",
      `无法打开或初始化数据存储：${error instanceof Error ? error.message : String(error)}`,
      { dbPath },
    );
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    throw wrapped;
  }

  // ---- P1.5 · D2 `warn` 档：写路径上的契约校验（内核层，不阻断）---------------------
  // 为什么放内核：MCP / HTTP / CLI / Web / dsh-tool 五个入口都落到这里；放在门面层就会
  // 「六个入口两种语义」（方案 §17.3 D2 拍板 B）。warn 档只记审计，观察一周后再切 reject。
  const CONTRACT_CHECK_TTL_MS = 20000; // 每次写都读五份规范 + 需求文档太重，短 TTL 缓存足够
  const contractCheckCache = { at: 0, byProject: new Map() };
  function currentContractCached(projectId) {
    const now = Date.now();
    if (now - contractCheckCache.at > CONTRACT_CHECK_TTL_MS) { contractCheckCache.at = now; contractCheckCache.byProject.clear(); }
    if (!contractCheckCache.byProject.has(projectId)) {
      try { contractCheckCache.byProject.set(projectId, store.contractSnapshot(projectId).snapshot); }
      catch { contractCheckCache.byProject.set(projectId, null); }
    }
    return contractCheckCache.byProject.get(projectId);
  }
  /**
   * 契约门（**门在写入之前**，这是切 reject 的硬前提）。
   *
   * 只有**调用方显式带 `contract`** 才校验（老客户端 / Web / CLI 不带 ⇒ `skipped`，零打扰）。
   * 带了但与当前不符 ⇒ `warn` verdict：
   *   · `contractMode === "warn"`（回滚档）⇒ 只落 `contract-warn` 审计，照常写入；
   *   · `contractMode === "reject"`（**默认**，2026-11-04 人拍 R-A）⇒ 落 `contract-reject` 审计并抛
   *     `CONTRACT_STALE`。**必须在任何写库动作之前调用**，否则会「先写成功再回 409」。
   *
   * 为什么默认就拒：MCP 写工具**总是**带契约，所以被拒的正是「拿旧模板干活的 agent」；
   * 而 `contract-warn` 生产审计自 2026-10-29 起一直是 **0 行** ⇒ 无存量会被打断。
   */
  function assertContractUsable(projectId, submitted, target) {
    const current = currentContractCached(projectId);
    const verdict = evaluateSubmittedContract(current, submitted);
    if (verdict.verdict !== "warn") return verdict;
    const detail = JSON.stringify({ problems: verdict.problems, current_version: current?.contractVersion ?? null, mode: contractMode });
    try {
      store.recordAudit({
        actor: String(submitted?.actor ?? "unknown"),
        action: "contract-warn",
        target: String(target ?? projectId),
        allowed: contractMode !== "reject",
        reason: "stale",
        detail,
      });
    } catch { /* 审计写失败也不能影响业务写入 */ }
    if (contractMode !== "reject") return verdict;
    try {
      store.recordAudit({
        actor: String(submitted?.actor ?? "unknown"),
        action: "contract-reject",
        target: String(target ?? projectId),
        allowed: false,
        reason: "stale",
        detail,
      });
    } catch { /* 同上 */ }
    throw new TbError(
      "CONTRACT_STALE",
      `你带的契约已过期（${verdict.problems.map((p) => (p.norm ? `${p.kind}:${p.norm}` : p.kind)).join(", ")}）；先取最新契约再重试；确需按旧契约写入请设 TB_CONTRACT_MODE=warn`,
      { problems: verdict.problems, currentVersion: current?.contractVersion ?? null },
    );
  }

    /**
     * FR-107 内部助手：**冻结一条授权快照**（append-only；失败不阻断主流程）。
     *
     * 三条路径都要冻结，因为本项目口径里「认领」有三种入口，缺一条就等于 100% 结构化率是假的：
     *   · `claimTask`（执行器拿锁）—— scope=claim
     *   · `updateTask → in_progress`（看板拖拽 / HTTP PATCH）—— scope=board
     *   · `teamSetTaskStatus → in_progress`（执行侧 / 团队通道 / MCP）—— scope=team
     * 范围变大 = 新行（不 update 旧行），所以重复进入 in_progress 会产生多行，这是刻意的。
     */
  const freezeMandate = (taskId, { scope = "claim", claimOwner = null, claimSource = null } = {}) => {
      try {
        const t = store.getTaskById(taskId);
        if (!t) return null;
        let requirementRef = null;
        try {
          requirementRef = t.requirementId ? (store.getRequirementItemById(t.requirementId)?.identifier ?? null) : null;
        } catch { requirementRef = null; }
        return store.recordTaskMandate(t.identifier, { requirementRef, scope, claimOwner, claimSource });
      } catch { return null; }
    }

  /**
   * 卡 `-269`（需求 `R185`）：**进「待验收」= 本次执行结束 ⇒ 在途尝试当场闭合**。
   *
   * `-260` 只把这一跳做在看板 PATCH（`updateTask`）上，但「提交待验收」还有两条正式入口没走到它：
   *   · `teamSetTaskStatus`（MCP `taskboard_update_status` / `POST /tasks/:ref/team-status` / 团队通道）
   * 它们**直接写 `tasks.status` 列**、不经过 `updateTask` ⇒ 卡片已「待验收」而 `task_runs` 仍是 `running`，
   * 真机 `-248` 那 3 分 55 秒「待验收 vs 进行中」并存，在这条路上**依然存在**（本卡实测复现）。
   *
   * 摘要口径沿用 `-259`：最近一条结构化证据的 verdict；没有就由 `normalizeRunSummary` 如实写
   * 「执行方未回写摘要」——不拿记账文案冒充执行内容。**无在途尝试是正常情况**
   * （`endTaskRun` 返回 `ended:false`，不抛），因此这里也吞掉异常，绝不反噬状态迁移本身。
   */
  const closeInflightRunOnReview = (identifier, { actor = "system", at = null } = {}) => {
    try {
      let runSummary = null;
      try { runSummary = store.latestTaskEvidence(identifier)?.verdict ?? null; } catch { runSummary = null; }
      return store.endTaskRun(identifier, { outcome: "success", summary: normalizeRunSummary(runSummary), actor, now: at });
    } catch { return { ended: false, reason: "no-running-run" }; }
  };

  const store = {
    schemaVersion: SCHEMA_VERSION,
    dataDir,
    dbPath,
    policy,
    migration,

    close() {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    },

    createProject(input = {}) {
      const name = assertTitle(input.name, "name");
      const id = assertProjectId(input.id ?? slugify(name), "id");
      const workspacePath = input.workspacePath == null ? null : String(input.workspacePath);
      const timestamp = nowIso();
      try {
        db.prepare(
          `insert into projects (id, name, workspace_path, next_seq, created_at, updated_at) values (?, ?, ?, 1, ?, ?)`,
        ).run(id, name, workspacePath, timestamp, timestamp);
      } catch (error) {
        if (isConstraintError(error, "projects.id")) throw new TbError("PROJECT_EXISTS", `项目已存在：${id}`, { id });
        throw error;
      }
      return rowToProject(db.prepare("select * from projects where id = ?").get(id));
    },

    listProjects() {
      return db.prepare("select * from projects order by created_at, rowid").all().map(rowToProject);
    },

    getProject(id) {
      if (typeof id !== "string" || id === "") return null;
      return rowToProject(db.prepare("select * from projects where id = ?").get(id));
    },

    requireProject(id) {
      const project = store.getProject(id);
      if (!project) throw new TbError("PROJECT_NOT_FOUND", `项目不存在：${id}`, { id });
      return project;
    },

    /**
     * P1 · 契约快照（**纯读**，不写库）。
     *
     * `contractVersion = f(需求文档 digest, 机器规范 digest×版本, 门配置)`；
     * 同时把「与上次落库的基线相比哪份文件变了」一起返回 —— 这正是 `CONTRACT_STALE`
     * 必须能报出 `changed[]` 的来源（D5 硬要求：只报「过期」不报「哪份变了」＝让人猜）。
     */
    contractSnapshot(projectId) {
      const project = store.requireProject(projectId);
      const doc = store.getRequirementDoc(projectId);
      const resolved = resolveNormsForProject(projectId);
      const norms = resolved.norms;
      const gates = {
        attribution: strictAttribution ? "reject" : "warn",
        authorization: "hard",
        review: "hard",
        humanReview: "hard",
      };
      const snapshot = computeContract({ requirementsText: doc?.body ?? "", norms, gates, docVersion: doc?.version ?? null });
      const stored = store.getProjectContract(projectId);
      const changed = stored
        ? diffContract({ contractVersion: stored.contractVersion, docDigest: stored.docDigest, norms: stored.norms, gates: stored.gates }, snapshot)
        : null;
      return {
        project: { id: project.id, name: project.name },
        normsDir: resolved.dir ?? packagedNormsDir,
        normsSource: resolved.source ?? "packaged",
        normsFallbackIds: resolved.fallbackIds ?? [],
        snapshot,
        baseline: stored,
        changed,
        stale: Boolean(changed?.versionChanged),
      };
    },

    /** P1 · 重算并落基线（`project_contract` 唯一写入点）。只存缓存，不影响业务状态。 */
    refreshProjectContract(projectId, { reason = null } = {}) {
      const result = store.contractSnapshot(projectId);
      const ts = nowIso();
      const { snapshot } = result;
      db.prepare(
        `insert into project_contract (project_id, contract_version, doc_digest, doc_version, norms_json, gates_json, computed_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(project_id) do update set
           contract_version = excluded.contract_version, doc_digest = excluded.doc_digest,
           doc_version = excluded.doc_version, norms_json = excluded.norms_json,
           gates_json = excluded.gates_json, computed_at = excluded.computed_at, updated_at = excluded.updated_at`,
      ).run(projectId, snapshot.contractVersion, snapshot.docDigest, snapshot.docVersion ?? null,
        JSON.stringify(snapshot.norms), JSON.stringify(snapshot.gates), ts, ts);
      return { ...result, baseline: store.getProjectContract(projectId), reason };
    },

    getProjectContract(projectId) {
      const row = db.prepare("select * from project_contract where project_id = ?").get(projectId);
      if (!row) return null;
      const parse = (text, fallback) => {
        try { return JSON.parse(text ?? ""); } catch { return fallback; }
      };
      return {
        projectId: row.project_id,
        contractVersion: row.contract_version,
        docDigest: row.doc_digest,
        docVersion: row.doc_version ?? null,
        norms: parse(row.norms_json, []),
        gates: parse(row.gates_json, {}),
        computedAt: row.computed_at,
        updatedAt: row.updated_at,
      };
    },

    /** P1 · 装载块注入审计（D3 档 C 推迟：默认策略 off，这张表只是「将来要能追」的位子）。 */
    recordFlowInjection({ projectId = null, sessionId = null, policy = "off", contractVersion, digest = null } = {}) {
      if (!contractVersion) throw invalidField("contractVersion", "recordFlowInjection 必须带 contractVersion");
      const ts = nowIso();
      const info = db.prepare(
        "insert into flow_injections (project_id, session_id, policy, contract_version, digest, injected_at) values (?, ?, ?, ?, ?, ?)",
      ).run(projectId, sessionId, String(policy), String(contractVersion), digest, ts);
      return { id: Number(info.lastInsertRowid), projectId, sessionId, policy: String(policy), contractVersion, digest, injectedAt: ts };
    },

    listFlowInjections(filter = {}) {
      const clauses = [];
      const args = [];
      if (filter.projectId) { clauses.push("project_id = ?"); args.push(filter.projectId); }
      if (filter.sessionId) { clauses.push("session_id = ?"); args.push(filter.sessionId); }
      const where = clauses.length ? ` where ${clauses.join(" and ")}` : "";
      return db.prepare(`select * from flow_injections${where} order by id`).all(...args).map((row) => ({
        id: row.id, projectId: row.project_id, sessionId: row.session_id, policy: row.policy,
        contractVersion: row.contract_version, digest: row.digest, injectedAt: row.injected_at,
      }));
    },

    /**
     * FR-03：删除项目 —— **非空守卫**（验收要点：删除非空项目被拒绝且有明确提示）。
     *
     * 三条纪律：
     * 1. **必须显式确认**：`confirm !== true` ⇒ 拒绝（`PROJECT_DELETE_UNCONFIRMED`），防误触。
     * 2. **非空即拒**：项目下仍有**任务 / 需求条目 / 需求文档正文 / 项目会话关联**时一律拒绝，
     *    并把**剩余数量**放进错误的 `details.remaining`，让上层能给出具体的人话提示。
     * 3. **绝不级联删除**：本方法只在"确认为空"时删 `projects` 一行；任何情况下都不删任务、需求、
     *    评论、事件等用户数据（守卫就是为此存在的——宁可拒绝，不可误删）。
     */
    deleteProject(projectId, { confirm, actor = "human", reason = null } = {}) {
      const project = store.requireProject(projectId);
      if (confirm !== true) {
        store.recordAudit({ actor, action: "delete-project", target: project.id, allowed: false, reason: "confirm-required", detail: null });
        throw new TbError("PROJECT_DELETE_UNCONFIRMED", `删除项目必须先显式确认（confirm: true）：${project.id}`, { id: project.id });
      }
      // 非空判定：按"用户可感知的占用物"逐类计数（任务 / 需求条目 / 需求文档正文 / 项目会话关联）。
      const tasks = db.prepare("select count(*) as n from tasks where project_id = ?").get(project.id).n;
      const requirementItems = db.prepare("select count(*) as n from requirement_items where project_id = ?").get(project.id).n;
      const doc = db.prepare("select id, body from requirement_docs where project_id = ?").get(project.id) ?? null;
      const docBody = doc && String(doc.body ?? "").trim() !== "" ? 1 : 0;
      const sessions = db.prepare("select count(*) as n from project_sessions where project_id = ?").get(project.id).n;
      const remaining = { tasks, requirementItems, requirementDocs: docBody, sessions };
      const total = tasks + requirementItems + docBody + sessions;
      if (total > 0) {
        store.recordAudit({ actor, action: "delete-project", target: project.id, allowed: false, reason: "project-not-empty", detail: JSON.stringify(remaining) });
        throw new TbError(
          "PROJECT_NOT_EMPTY",
          `项目「${project.name}」仍非空，已拒绝删除：任务 ${tasks} 个、需求条目 ${requirementItems} 条、需求文档正文 ${docBody} 份、项目会话关联 ${sessions} 条。请先清空后再删（本操作不会级联删除任何数据）。`,
          { id: project.id, remaining, total },
        );
      }
      db.prepare("delete from projects where id = ?").run(project.id);
      store.recordAudit({ actor, action: "delete-project", target: project.id, allowed: true, reason: reason ?? "empty-project", detail: JSON.stringify(remaining) });
      return { id: project.id, name: project.name, deleted: true };
    },

    /** FR-60：把项目绑定到它的"初始会话"（首次绑定后不再改写）。 */
    bindInitialSession(projectId, sessionId) {
      const project = store.requireProject(projectId);
      if (!sessionId) return project;
      if (!project.initialSessionId) {
        db.prepare("update projects set initial_session_id = ?, updated_at = ? where id = ?").run(String(sessionId), nowIso(), project.id);
      }
      return store.requireProject(project.id);
    },
    /** 默认（近期执行）项目：最近有任务活动的项目；无任务时回退到最近创建的项目。 */
    /**
     * FR-84：把项目主会话**替换**为给定会话——与 `bindInitialSession` 的"首次绑定不改写"相对，
     * 供"主会话已失效 → 重建/重绑"使用。返回 `{ project, before, after, changed }` 便于审计与回滚。
     */
    rebindInitialSession(projectId, sessionId) {
      const project = store.requireProject(projectId);
      if (!sessionId) throw invalidField("sessionId", "必须提供会话标识");
      const before = project.initialSessionId ?? null;
      const after = String(sessionId);
      if (before !== after) {
        db.prepare("update projects set initial_session_id = ?, updated_at = ? where id = ?").run(after, nowIso(), project.id);
      }
      return { project: store.requireProject(project.id), before, after, changed: before !== after };
    },
    /**
     * FR-84 补口（2026-10-23）：把**某张任务的接续会话**改指到给定会话。
     *
     * 真机病根：任务级 `session_id` 是**派发/启动执行时写入的引用**。一旦它指向一个
     * **别的或未归属工作区**的会话（实测 `obsidian-dsh-acp-15` → `cwd="/"`），任务详情里的
     * 工作区归属门就会一直报警；而「重建并绑定项目主会话」只改**项目主会话指针**，
     * **动不到任务级引用** ⇒ 用户按提示重建完，同一张卡仍然报同一句话（提示指了一条对该卡无效的路）。
     *
     * 本方法**只改** `tasks.session_id`：不碰状态、不碰认领锁（任务可能正被认领，
     * 改指针 ≠ 重开执行）。返回 `{ task, before, after, changed }` 供审计与回滚。
     */
    rebindTaskSession(ref, sessionId) {
      const task = store.requireTaskRef(ref);
      if (!sessionId) throw invalidField("sessionId", "必须提供会话标识");
      const before = task.sessionId ?? null;
      const after = String(sessionId);
      if (before !== after) {
        db.prepare("update tasks set session_id = ?, version = version + 1, updated_at = ? where id = ?").run(after, nowIso(), task.id);
      }
      return { task: store.requireTaskRef(ref), before, after, changed: before !== after };
    },
    defaultProject() {
      const row = db.prepare(
        `select p.* from projects p
           left join (select project_id, max(updated_at) as last from tasks group by project_id) t on t.project_id = p.id
          order by coalesce(t.last, p.updated_at) desc, p.rowid desc limit 1`,
      ).get();
      return rowToProject(row);
    },
    /** 会话 ↔ 项目关联（FR-63）：主会话之外，其它会话需申请、由主会话批准。 */
    listProjectSessions(projectId) {
      store.requireProject(projectId);
      return db.prepare("select * from project_sessions where project_id = ? order by created_at, rowid").all(projectId)
        .map((r) => ({ projectId: r.project_id, sessionId: r.session_id, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at }));
    },
    requestSessionAssociation(projectId, sessionId) {
      const project = store.requireProject(projectId);
      if (!sessionId) throw invalidField("sessionId", "必须提供会话标识");
      const ts = nowIso();
      const existing = db.prepare("select status from project_sessions where project_id = ? and session_id = ?").get(project.id, String(sessionId));
      if (existing?.status === "approved") return { projectId: project.id, sessionId: String(sessionId), status: "approved" };
      db.prepare(
        `insert into project_sessions (project_id, session_id, status, created_at, updated_at) values (?,?, 'pending', ?, ?)
         on conflict(project_id, session_id) do update set status = 'pending', updated_at = excluded.updated_at`,
      ).run(project.id, String(sessionId), ts, ts);
      return { projectId: project.id, sessionId: String(sessionId), status: "pending" };
    },
    approveSessionAssociation(projectId, sessionId) {
      const project = store.requireProject(projectId);
      if (!sessionId) throw invalidField("sessionId", "必须提供会话标识");
      const ts = nowIso();
      db.prepare(
        `insert into project_sessions (project_id, session_id, status, created_at, updated_at) values (?,?, 'approved', ?, ?)
         on conflict(project_id, session_id) do update set status = 'approved', updated_at = excluded.updated_at`,
      ).run(project.id, String(sessionId), ts, ts);
      return { projectId: project.id, sessionId: String(sessionId), status: "approved" };
    },
    /**
     * 该会话在本项目里「正在干 / 刚干完待验收」的任务（卡 `-263` · 需求 `R187`）—— **只读**。
     *
     * `tasks.session_id` 由认领（tool `taskboard_claim` / `startTaskExecution`）与改指写入，是执行归属的
     * 唯一事实源；`project_sessions` 只承载「人工/主会话批准的项目关联」。二者此前互不相通，导致
     * 「认得出卡归谁执行，认不出会话属于哪个项目」。这里把它做成**一条判据**，绑定态与配置页共用。
     */
    executorTasksOf(projectId, sessionId, { statuses = EXECUTOR_LIVE_STATUSES } = {}) {
      store.requireProject(projectId);
      const sid = String(sessionId ?? "");
      if (!sid) return [];
      const list = (Array.isArray(statuses) ? statuses : EXECUTOR_LIVE_STATUSES).map((x) => String(x));
      if (!list.length) return [];
      const marks = list.map(() => "?").join(",");
      return db.prepare(
        `select identifier, status from tasks
          where project_id = ? and session_id = ? and status in (${marks})
          order by updated_at desc, rowid desc`,
      ).all(projectId, sid, ...list).map((r) => ({ identifier: r.identifier, status: r.status }));
    },
    /**
     * 本项目下所有「执行会话」（按 `tasks.session_id` 聚合）—— 供配置页如实列出，**只读**。
     * 与 `listProjectSessions` 的分工：那张表是**批准记录**，这里是**当前任务归属**。
     */
    listExecutorSessions(projectId, { statuses = EXECUTOR_LIVE_STATUSES } = {}) {
      store.requireProject(projectId);
      const list = (Array.isArray(statuses) ? statuses : EXECUTOR_LIVE_STATUSES).map((x) => String(x));
      if (!list.length) return [];
      const marks = list.map(() => "?").join(",");
      // 卡 `-264`：额外回 `statuses` / `hasInProgress` —— 派发器要判「这条执行会话是不是正干着别的活」。
      // 用逐行读 + JS 聚合（不用两个 group_concat）：两列的拼接顺序不保证一一对应，错位就会误判空闲。
      const rows = db.prepare(
        `select session_id, identifier, status, updated_at
           from tasks
          where project_id = ? and session_id is not null and session_id <> '' and status in (${marks})
          order by updated_at desc, rowid desc`,
      ).all(projectId, ...list);
      const bySession = new Map();
      for (const r of rows) {
        const cur = bySession.get(r.session_id) ?? { sessionId: r.session_id, tasks: [], statuses: [], lastActivityAt: null };
        cur.tasks.push(r.identifier);
        cur.statuses.push(r.status);
        if (!cur.lastActivityAt || String(r.updated_at) > String(cur.lastActivityAt)) cur.lastActivityAt = r.updated_at ?? null;
        bySession.set(r.session_id, cur);
      }
      return [...bySession.values()]
        .map((v) => ({ ...v, hasInProgress: v.statuses.includes("in_progress") }))
        .sort((a, b) => String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? "")));
    },
    /**
     * 该会话是否已绑定该项目：**主会话=main > 已批准=associated > 执行会话=executor(派生)**；否则 none/pending。
     *
     * 卡 `-263`（需求 `R187`）第三档：认领/启动执行只写 `tasks.session_id`，不写 `project_sessions`，
     * 于是执行会话被 FR-63 绑定门全视图挡住。**不补写持久授权行**：判据从任务归属现场派生 ——
     * ① tool 认领 / 启动执行 / 回写重派全部路径自动覆盖（不靠维护写点名单）；
     * ② 任务进入终态（done/canceled）后绑定**自动收回**，不留永久授权；
     * ③ 显式批准（associated）仍优先于派生，人工口径不被派生覆盖。
     */
    sessionBinding(projectId, sessionId) {
      const project = store.requireProject(projectId);
      const sid = sessionId ? String(sessionId) : null;
      if (sid && project.initialSessionId && project.initialSessionId === sid) {
        return { bound: true, role: "main", sessionId: sid };
      }
      const row = db.prepare("select status from project_sessions where project_id = ? and session_id = ?").get(project.id, sid ?? "");
      if (row?.status === "approved") return { bound: true, role: "associated", sessionId: sid };
      const tasks = sid ? store.executorTasksOf(project.id, sid) : [];
      if (tasks.length) {
        return { bound: true, role: "executor", derived: true, tasks: tasks.map((t) => t.identifier), sessionId: sid };
      }
      return { bound: false, role: row?.status ?? "none", sessionId: sid };
    },
    /**
     * 反查：某会话归属哪个项目。用于 `/api/context?session=` 的项目解析。
     * 顺序（卡 `-263` 定档）：主会话 > 已批准关联 > **执行会话（任务归属派生）** > 待批/其它申请。
     * 派生排在 pending 之前：pending 只是「提出申请」，而派生是「这个会话正在干这个项目的卡」——
     * 拿 pending 项目去解析会让用户明明在干活却看到一个空门。
     */
    findProjectBySession(sessionId) {
      const s = String(sessionId ?? "");
      if (!s) return null;
      const main = db.prepare("select * from projects where initial_session_id = ? order by rowid limit 1").get(s);
      if (main) return { project: rowToProject(main), role: "main" };
      const approved = db.prepare("select project_id from project_sessions where session_id = ? and status = 'approved' order by rowid desc limit 1").get(s);
      if (approved) return { project: store.requireProject(approved.project_id), role: "associated" };
      const marks = EXECUTOR_LIVE_STATUSES.map(() => "?").join(",");
      const ex = db.prepare(
        `select project_id from tasks where session_id = ? and status in (${marks})
          order by updated_at desc, rowid desc limit 1`,
      ).get(s, ...EXECUTOR_LIVE_STATUSES);
      if (ex) return { project: store.requireProject(ex.project_id), role: "executor" };
      const row = db.prepare("select project_id, status from project_sessions where session_id = ? order by rowid desc limit 1").get(s);
      if (row) return { project: store.requireProject(row.project_id), role: row.status };
      return null;
    },

    createTask(input = {}) {
      const projectId = typeof input.projectId === "string" ? input.projectId : "";
      if (projectId === "") throw invalidField("projectId", "必须指定项目（--project <项目id>）");
      store.requireProject(projectId);
      const title = assertTitle(input.title);
      const description = normalizeDescription(input.description);
      // FR-94：添加任务时即记录「完成验收标准 + 复核动作」（真机反馈：便于快速复核）
      const acceptance = normalizeAcceptance(input.acceptance);
      const verifyCommand = normalizeTaskVerifyCommand(input.verifyCommand);
      const status = assertStatus(input.status ?? DEFAULT_STATUS);
      const priority = assertPriority(input.priority ?? DEFAULT_PRIORITY);
      const labels = normalizeLabels(input.labels ?? []);
      const owner = normalizeOwner(input.owner);
      const parentRef = input.parentId ?? input.parent ?? null;
      const id = input.id ?? randomUUID();
      const timestamp = nowIso();

      // ---- P0：归因在**建卡事务内**完成（本轮拍板 D1）----------------------------------
      // 为什么必须在事务内：`POST /api/tasks` + 事后 `/attribution` 是两步，中间任何失败都会留
      // 一张无归因卡；2026-10-28 一次全量修补 69 张，其中 56 张真实来源**已不可考**，只能挂兜底条目。
      // 形状：requirement（归因）与 unattributedReason（显式声明不归因）**二选一**，都给是用法错误。
      const requirementRefRaw = input.requirementId ?? input.requirement ?? null;
      const requirementRef = requirementRefRaw == null ? "" : String(requirementRefRaw).trim();
      const unattributedReason = normalizeUnattributedReason(input.unattributedReason);
      if (requirementRef !== "" && unattributedReason) {
        throw new TbError("USAGE_ERROR", "requirement 与 unattributedReason 不能同时给：要么归属需求条目，要么显式声明不归因");
      }
      if (requirementRef === "" && !unattributedReason && strictAttribution) {
        throw new TbError("REQUIREMENT_REQUIRED", "建卡必须归属需求条目：请给 requirement <条目>；确实不需要归属时用 unattributedReason <理由> 显式声明（会落审计）", { projectId });
      }

      // 契约门（D2/R-A）：**必须在 begin 之前** —— 否则旧契约会「先建出卡再回 409」。
      // 代价：审计 target 只能指到 `project:new-task`（卡号此时还不存在）。
      assertContractUsable(projectId, input.contract, `${projectId}:new-task`);

      let requirementId = null; // 事务内解析、事务外留痕（故声明在 try 之外）

      db.exec("begin immediate");
      try {
        let parentId = null;
        if (parentRef) {
          const parent = store.requireTaskRef(parentRef);
          assertParentLink({ id, projectId, parentId: null }, parent);
          assertNoCycle(id, parent.id, (candidate) => store.getTaskById(candidate));
          parentId = parent.id;
        }
        // 归因校验必须在**同一事务内**：条目不存在 / 跨项目 ⇒ 整笔回滚（连 next_seq 一起回滚，
        // 不留编号空洞、不留孤儿卡）。
        if (requirementRef !== "") {
          // 卡 `-234`：建卡**一定**有 projectId ⇒ 简写 `R170` 在这里按本项目解析（不用跨项目猜）。
          const item = store.requireRequirementItemRef(requirementRef, { projectId });
          if (item.projectId !== projectId) {
            throw new TbError("DEPENDENCY_CROSS_PROJECT", `条目与任务必须同项目（条目 ${item.projectId}，任务 ${projectId}）`, { requirementProjectId: item.projectId, taskProjectId: projectId });
          }
          requirementId = item.id;
        }
        const project = db.prepare("select * from projects where id = ?").get(projectId);
        const sequence = project.next_seq;
        const identifier = formatIdentifier(projectId, sequence);
        db.prepare("update projects set next_seq = ?, updated_at = ? where id = ?").run(sequence + 1, timestamp, projectId);
        db.prepare(
          `insert into tasks (id, identifier, project_id, title, description, acceptance, verify_command, status, priority, labels, owner, parent_id, requirement_id, version, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        ).run(id, identifier, projectId, title, description, acceptance, verifyCommand, status, priority, JSON.stringify(labels), owner, parentId, requirementId, timestamp, timestamp);
        db.exec("commit");
      } catch (error) {
        db.exec("rollback");
        if (isConstraintError(error, "tasks.identifier")) throw new TbError("IDENTIFIER_CONFLICT", "可读编号冲突，请重试", { projectId });
        throw error;
      }
      // FR-82：任务生命周期变化写入追加式事件流（详情 / 看护 / 通知共同消费）
      store.recordTaskEvent(id, { type: "created", to: status, actor: "human", detail: `创建任务（${status}）` });
      // P0 归因留痕：三种落法都要能事后盘点（这是「逃生口」与「漏填」的唯一区别所在）
      if (requirementId) {
        store.recordTaskEvent(id, { type: "attributed", to: status, actor: "human", detail: `建卡即归属需求条目（${requirementId}）` });
      } else if (unattributedReason) {
        store.recordTaskEvent(id, { type: "attribution_skipped", to: status, actor: "human", detail: `建卡未归属需求条目（显式声明：${unattributedReason}）` });
      } else {
        store.recordTaskEvent(id, { type: "attribution_missing", to: status, actor: "human", detail: "建卡未归属需求条目（未声明理由）—— 启动执行/派发团队会被归因门拒绝" });
      }
      const created = store.getTaskById(id);
      return created;
    },

    getTaskRef(ref) {
      if (typeof ref !== "string" || ref.trim() === "") return null;
      const value = ref.trim();
      return store.getTaskById(value) ?? store.getTaskByIdentifier(value);
    },

    requireTaskRef(ref) {
      const task = store.getTaskRef(ref);
      if (!task) throw new TbError("TASK_NOT_FOUND", `任务不存在：${ref}`, { ref });
      return task;
    },

    getTaskById(id) {
      if (typeof id !== "string" || id === "") return null;
      return rowToTask(db.prepare("select * from tasks where id = ?").get(id));
    },

    getTaskByIdentifier(identifier) {
      if (typeof identifier !== "string" || !parseIdentifier(identifier)) return null;
      return rowToTask(db.prepare("select * from tasks where identifier = ?").get(identifier));
    },

    listTasks(filter = {}) {
      const clauses = [];
      const params = [];
      if (filter.projectId) {
        clauses.push("project_id = ?");
        params.push(filter.projectId);
      }
      // FR-26 / FR-28：会话归属维度（与 FR-13 的其它维度取交集）。
      // 归属判据＝`session_id`（该列只在认领 / 启动执行时写入，FR-25，无需人工填写）。四档：
      //   · `linked`          —— 有没有关联会话（FR-26：「已关联」）
      //   · `unlinked`        —— 有没有关联会话（FR-26：「未关联」）
      //   · `session:<id>`    —— 关联的是**不是这一个具体会话**（FR-28：「仅本会话」，`session_id = <id>`）
      // 缺省（undefined/null/""）＝「全部」，不加任何条件。
      // 非法值（含空 id 的 `session:`）**如实报错**，不得静默降级成「全部」。
      if (filter.sessionScope !== undefined && filter.sessionScope !== null && filter.sessionScope !== "") {
        const scope = String(filter.sessionScope);
        if (scope === "linked") clauses.push("(session_id is not null and session_id != '')");
        else if (scope === "unlinked") clauses.push("(session_id is null or session_id = '')");
        else if (scope.startsWith("session:")) {
          const wanted = scope.slice("session:".length).trim();
          if (wanted === "") throw invalidField("sessionScope", `sessionScope 的 session:<会话标识> 形式必须带非空会话标识，收到：${JSON.stringify(filter.sessionScope)}`);
          clauses.push("session_id = ?");
          params.push(wanted);
        } else throw invalidField("sessionScope", `sessionScope 必须是 linked / unlinked / session:<会话标识> 之一，收到：${JSON.stringify(filter.sessionScope)}`);
      }
      if (filter.status !== undefined && filter.status !== null) {
        clauses.push("status = ?");
        params.push(assertStatus(filter.status));
      }
      if (filter.priority !== undefined && filter.priority !== null) {
        clauses.push("priority = ?");
        params.push(assertPriority(filter.priority));
      }
      if (filter.owner !== undefined && filter.owner !== null) {
        const owner = normalizeOwner(filter.owner);
        if (owner === null) clauses.push("(owner is null or owner = '')");
        else {
          clauses.push("owner = ?");
          params.push(owner);
        }
      }
      if (filter.parentId !== undefined) {
        if (filter.parentId === null) clauses.push("parent_id is null");
        else {
          clauses.push("parent_id = ?");
          params.push(filter.parentId);
        }
      }
      const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
      // FR-11 / FR-15：**列内手工顺序优先**。排序键 `(board_position is null, board_position, created_at, rowid)`：
      //   · 手工排过的卡（`board_position` 非空）按人工顺序在前；从未排过的卡保持"创建顺序"接在后面。
      //   · `board_position` 只在**列内**有意义（同 status 的卡共享一个 0..n-1 序列）；跨状态取数时各列
      //     位置会交叠，但前端按状态分列渲染，列内相对顺序即人工顺序 —— 这正是 FR-11 要的口径。
      //   · 该 ORDER BY 对"全部为空"的库**与旧的 `order by created_at, rowid` 逐行等价**（不影响既有行为）。
      let tasks = db.prepare(`select * from tasks ${where} order by (board_position is null), board_position, created_at, rowid`).all(...params).map(rowToTask);
      // FR-14：关键词搜索 —— 与上面各维度**取交集**（同一取数路径，不另开分支）。
      // 覆盖「任务编号 / 标题 / 描述 / 标签」四类字段，大小写不敏感。
      // 口径：缺省（undefined/null/空串/纯空白）＝不搜索（等价于「全部」）；
      // 非字符串入参**如实报错**，不静默当成「不搜索」。
      if (filter.q !== undefined && filter.q !== null) {
        if (typeof filter.q !== "string") throw invalidField("q", `搜索关键词 q 必须是字符串，收到：${JSON.stringify(filter.q)}`);
        const keyword = filter.q.trim().toLowerCase();
        if (keyword !== "") tasks = tasks.filter((task) => taskMatchesKeyword(task, keyword));
      }
      const wantedLabels = normalizeLabels(filter.labels ?? []);
      if (wantedLabels.length > 0) tasks = tasks.filter((task) => wantedLabels.every((label) => task.labels.includes(label)));
      // FR-15：`sort=priority` = 优先级档，**覆盖**手工顺序（这是"两档排序"里的另一档，二者互斥地主导顺序）；
      // 缺省（含 `created`）＝默认档，即 FR-15 的「默认顺序（由人工拖拽/创建顺序决定）」。
      if (filter.sort === "priority") tasks = tasks.slice().sort(compareByPriority);
      return tasks;
    },

    updateTask(ref, changes = {}) {
      const current = store.requireTaskRef(ref);
      assertContractUsable(current.projectId, changes.contract, current.identifier);
      const { expectedVersion } = changes;
      if (expectedVersion === undefined || expectedVersion === null) {
        throw new TbError("MISSING_VERSION", "更新必须提供 expectedVersion（我读到的版本）", { taskId: current.id, currentVersion: current.version });
      }
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) throw invalidField("expectedVersion", "expectedVersion 必须是 ≥1 的整数");
      if (expectedVersion !== current.version) {
        throw new TbError("VERSION_CONFLICT", "任务已被他人修改，请重新读取后再提交", {
          taskId: current.id, identifier: current.identifier, expectedVersion, currentVersion: current.version,
        });
      }

      const actor = assertActor(changes.actor ?? "human");
      const nextStatus = changes.status === undefined ? current.status : assertStatus(changes.status);
      // FR-85b：人工校验任务是升级门，不是交付物 —— 不得被置「完成」；
      // 它的唯一出口是 concludeHumanReview（结论给出后任务自动转「已取消」）。
      if (nextStatus === "done" && nextStatus !== current.status && isHumanReviewTask(current)) {
        try { store.recordAudit({ actor, action: "set-status", target: current.identifier, allowed: false, reason: "human-review-cannot-done", detail: "人工校验任务不得置 done，请用人工结论入口" }); } catch { /* ignore */ }
        throw new TbError("HUMAN_REVIEW_CANNOT_DONE", `任务 ${current.identifier} 是人工校验任务：不得置「完成」，请用人工结论入口（continue / change-requirement / close）`, { identifier: current.identifier });
      }
      // FR-83 补口（2026-10-27 · 卡 `-162`，人拍板口径 **C：门 + 显式逃生口**）：
      // `in_review → done` 必须**评审通过**，默认拒（退出码 5 冲突类，**零副作用** —— 门在 `begin` 之前）。
      //
      // 原先为何没有这道门（-158 的登记理由仍成立，只是裁定改了）：FR-83 验收原文只约束「评审通过
      // **不自动**置完成」（红线是**不得自动化**），并未要求「完成必须先评审通过」⇒ 属口径选择。
      // 裁定前 `PATCH /api/tasks/:ref` 对评审态**无任何校验**：拖拽落到「完成」列就能把未评审的卡静默收口
      // （卡片「→」/ 抽屉「下一列」已由 -158 收敛，拖拽是剩下的那条）。
      //
      // 口径边界（三条，刻意如此）：
      //   · **只约束「从待验收收口」**：从未请求过评审的卡（`todo → done`）照旧可完成；
      //     `in_review → blocked/canceled/todo`（受阻、取消、退回返工）不受影响 —— 它们不是收口。
      //   · **逃生口是显式的**：`skipReview === true`（严格布尔；字符串 `"true"` 一律不算）才放行。
      //     人有权跳过评审（完成只能人确认），但必须是**明示的一次决定**，不能是位移动作的副作用；
      //     放行后落审计 + 事件留痕（`review_skipped`），事后可回看。
      //   · **不看 `actor`**：这道门只问"这张卡的评审态够不够格收口"；"自动化不得写 done"的红线在
      //     `governance` 与 `teamSetTaskStatus` 里，两件事不混。
      const skipReview = changes.skipReview === true;
      const closingWithoutApproval = nextStatus === "done" && nextStatus !== current.status
        && current.status === "in_review" && current.reviewState !== "approved";
      if (closingWithoutApproval && !skipReview) {
        try { store.recordAudit({ actor, action: "set-status", target: current.identifier, allowed: false, reason: "review-not-approved", detail: `review_state=${current.reviewState ?? "null"} → done 被拒` }); } catch { /* ignore */ }
        throw new TbError(
          "REVIEW_NOT_APPROVED",
          `任务 ${current.identifier} 还在「待验收」且评审未通过（review_state=${current.reviewState ?? "pending"}）：请先「评审通过」再置「完成」；确需跳过评审，请显式提交 skipReview=true`,
          { identifier: current.identifier, reviewState: current.reviewState ?? null, status: current.status, nextStatus },
        );
      }
      const nextPriority = changes.priority === undefined ? current.priority : assertPriority(changes.priority);
      const nextTitle = changes.title === undefined ? current.title : assertTitle(changes.title);
      const nextDescription = changes.description === undefined ? current.description : normalizeDescription(changes.description);
      // FR-94：验收标准 / 复核动作可编辑（显式传空串即清空；复核动作清空 ⇒ 回落项目设置）
      const nextAcceptance = changes.acceptance === undefined ? (current.acceptance ?? "") : normalizeAcceptance(changes.acceptance);
      const nextVerifyCommand = changes.verifyCommand === undefined ? (current.verifyCommand ?? null) : normalizeTaskVerifyCommand(changes.verifyCommand);
      const nextOwner = changes.owner === undefined ? current.owner : normalizeOwner(changes.owner);

      let nextLabels = current.labels;
      if (changes.labels !== undefined) nextLabels = normalizeLabels(changes.labels);
      else if (changes.addLabels !== undefined || changes.removeLabels !== undefined) {
        const merged = new Set(current.labels);
        for (const label of normalizeLabels(changes.addLabels ?? [])) merged.add(label);
        for (const label of normalizeLabels(changes.removeLabels ?? [])) merged.delete(label);
        nextLabels = normalizeLabels([...merged]);
      }
      nextLabels = nextLabels.filter((label) => !String(label).startsWith("owner:"));

      const governance = checkGovernance({ actor, from: current.status, to: nextStatus }, store.policy);
      if (governance) throw governance;

      let nextParentId = current.parentId;
      if (changes.parentId !== undefined || changes.clearParent === true) {
        if (changes.clearParent === true || changes.parentId === null) nextParentId = null;
        else {
          const parent = store.requireTaskRef(changes.parentId);
          assertParentLink({ id: current.id, projectId: current.projectId, parentId: current.parentId }, parent);
          assertNoCycle(current.id, parent.id, (candidate) => store.getTaskById(candidate));
          nextParentId = parent.id;
        }
      }

      const timestamp = nowIso();
      // FR-78：任务级熔断阈值可编辑（整数 ≥1 或 null=回落到默认）
      let nextMaxRetries = current.maxRetries ?? null;
      if (changes.maxRetries !== undefined) {
        if (changes.maxRetries === null || changes.maxRetries === "") nextMaxRetries = null;
        else {
          const n = Number(changes.maxRetries);
          if (!Number.isInteger(n) || n < 1) throw invalidField("maxRetries", "maxRetries 必须是 ≥1 的整数，或 null");
          nextMaxRetries = n;
        }
      }
      // FR-77 口径对齐 `teamSetTaskStatus`：**状态离开「进行中」即释放认领**。
      // 此前人工/看板 PATCH 不走这条规则 —— 真机现场（2026-10-18）`-63`/`-69` 已进「待验收」却仍锁着
      // 一把过期认领，而回收器只扫 `in_progress`，那把锁永远没人清（幽灵在途）。
      const releaseClaim = nextStatus === "in_progress" ? "" : ", claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null";
      // FR-11：跨列移动（仅改状态、没带落点）⇒ **清空手工位置**。旧列的位置数字是**列内**坐标，
      // 带着它进新列会插到新列中间（看着像"随机插入"）；清空后按 created_at 落在新列的"未手工排过"段，
      // 这是"按钮换列"这条路径下唯一不臆断的落点。带落点的拖拽则由下面 resolveBoardOrder 显式定位。
      const clearOrder = nextStatus !== current.status ? ", board_position = null" : "";
      // FR-11 + 门序（`tests/gate-before-side-effects.test.mjs` 同一口径）：**落点必须先解析、后写库**。
      // `resolveBoardOrder` 会因「锚点不存在 / 跨列 / 非法下标」抛错 —— 若等主 UPDATE 之后再解析，
      // 被拒的拖拽就已经把状态改了、版本涨了（门后于副作用），正是那条红线要钉死的情形。
      // 错误一律在 `begin` 之前抛出 ⇒ 连事务都不开，一个字段都不写。
      const order = changes.boardPosition !== undefined
        ? resolveBoardOrder(db, { taskId: current.id, projectId: current.projectId, status: nextStatus, desiredIndex: changes.boardPosition })
        : null;
      db.exec("begin immediate");
      try {
        // 卡 `-303`（需求 `R194`）：CAS **必须校验 `res.changes`**。
        // 旧写法把 `.run()` 的返回值丢掉 —— 两个终端同时改同一张卡时，后到的 UPDATE 命中 0 行，
        // 事务照样 commit、照样回 200 ⇒ **静默丢写**（设计稿 §四·3）。这里照抄 `updateComment` 的正确写法。
        const updated = db.prepare(
          `update tasks set title = ?, description = ?, acceptance = ?, verify_command = ?, status = ?, priority = ?, labels = ?, owner = ?,
                  parent_id = ?, max_retries = ?, blocked_at = ?${releaseClaim}${clearOrder}, version = version + 1, updated_at = ? where id = ? and version = ?`,
        ).run(nextTitle, nextDescription, nextAcceptance, nextVerifyCommand, nextStatus, nextPriority, JSON.stringify(nextLabels), nextOwner,
          nextParentId, nextMaxRetries,
          // FR-79：受阻起始时间（人工置"受阻"也记；离开受阻即清空）
          nextStatus === "blocked" ? (current.blockedAt ?? timestamp) : null,
          timestamp, current.id, expectedVersion);
        if (updated.changes !== 1) {
          const fresh = store.getTaskById(current.id);
          db.exec("rollback");
          throw new TbError("VERSION_CONFLICT", "任务已被他人修改，你的本次写入**没有生效**，请重新读取后再提交", {
            taskId: current.id,
            identifier: current.identifier,
            expectedVersion,
            currentVersion: fresh?.version ?? null,
            changedFields: taskFieldDiff(current, fresh),
            changedBy: fresh?.updatedBy ?? null,
            changedAt: fresh?.updatedAt ?? null,
          });
        }
        // FR-11：显式落点（拖拽）写回 —— 放在状态更新**之后**，才能把卡放进"目标列"的正确下标
        // （列集合此刻已含它自己）。状态与位置是**同一次** PATCH 的两个字段，必须同生共死 ⇒ 同一事务。
        if (order) applyBoardOrder(db, order.ordered);
        db.exec("commit");
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
      if (nextStatus !== current.status) {
        // FR-82：状态变化 → 事件流追加（不再让各处各自造"状态历史"）。
        // 注意：**纯列内排序不写任何事件** —— 版式调整不是任务生命周期事件，塞进去只会污染事件流与通知口径。
        store.recordTaskEvent(current.id, { type: "status_changed", from: current.status, to: nextStatus, actor: changes.actor ?? "human" });
        // FR-111（`-195`）：进待验收就补评审发起时间（幂等；已有值不覆盖）
        if (nextStatus === "in_review" && !current.reviewRequestedAt) store.markReviewRequested(current.id, timestamp);
        // 卡 `-260`（R185）：进「待验收」= 本次执行结束 —— 在途尝试必须**当场**闭合。
        // 真机（2026-11-12 · `-248`）：08:37:13 卡片已 `in_review`，`run_ended` 却晚到 08:41:08，
        // 这 3 分 55 秒里抽屉同时显示「待验收」与「进行中」，人分不清到底跑完没有。
        // 卡 `-269`（R185）：收口抽成 `closeInflightRunOnReview`，与 `teamSetTaskStatus` 共用同一份口径。
        if (nextStatus === "in_review") closeInflightRunOnReview(current.identifier, { actor, at: new Date(timestamp).getTime() });
        // FR-107（`-197`）：看板 PATCH 进入「进行中」= 本项目口径下的一次认领 ⇒ 冻结授权快照
        if (nextStatus === "in_progress") freezeMandate(current.id, { scope: "board", claimOwner: nextOwner ?? actor, claimSource: current.status });
        // 卡 `-253`（需求 `R181`）：**撤单即前置终结** ⇒ 因依赖受阻的下游当场放回「可开工」
        // （事件 + 评论留痕；口径与边界见 `releaseDownstreamOnCancel`）。
        // 放行失败不反噬撤单本身 —— 撤单已经落库，这里若抛错会把一次成功的撤单变成 500。
        if (nextStatus === "canceled") {
          try { releaseDownstreamOnCancel(db, store, { id: current.id, identifier: current.identifier, title: nextTitle }, { actor, at: timestamp }); } catch { /* 下游放行失败不反噬 */ }
        }
      }
      // FR-83 补口（卡 `-162`）：逃生口放行后必须**可回看** —— 这是"人显式决定跳过评审"的取证点，
      // 否则事后只看到一张 done 卡，分不清"评审通过后收口"与"跳过评审收口"。
      if (closingWithoutApproval && skipReview) {
        store.recordTaskEvent(current.id, {
          type: "review_skipped", from: "in_review", to: "done", actor,
          detail: `跳过评审直接完成（review_state=${current.reviewState ?? "null"}）`,
        });
        try { store.recordAudit({ actor, action: "set-status", target: current.identifier, allowed: true, reason: "review-skipped", detail: `skipReview=true（review_state=${current.reviewState ?? "null"}）` }); } catch { /* ignore */ }
      }
      // 返回形状与其它路径一致（就是任务本身；`boardPosition` 是它的一个正式字段，前端重取即见）。
      return store.getTaskById(current.id);
    },

    deleteTask(ref, { expectedVersion } = {}) {
      const current = store.requireTaskRef(ref);
      if (expectedVersion === undefined || expectedVersion === null) {
        throw new TbError("MISSING_VERSION", "删除必须提供 expectedVersion（我读到的版本）", { taskId: current.id, currentVersion: current.version });
      }
      if (expectedVersion !== current.version) {
        throw new TbError("VERSION_CONFLICT", "任务已被他人修改，请重新读取后再删除", {
          taskId: current.id, expectedVersion, currentVersion: current.version,
        });
      }
      // 卡 `-303`：预检与删除之间可被插队（TOCTOU）⇒ 删除必须带版本谓词，并校验 `changes`。
      const deleted = db.prepare("delete from tasks where id = ? and version = ?").run(current.id, expectedVersion);
      if (deleted.changes !== 1) {
        const fresh = store.getTaskById(current.id);
        throw new TbError("VERSION_CONFLICT", "任务已被他人修改，请重新读取后再删除", {
          taskId: current.id, identifier: current.identifier, expectedVersion,
          currentVersion: fresh?.version ?? null, changedFields: taskFieldDiff(current, fresh),
        });
      }
      return { id: current.id, identifier: current.identifier, deleted: true };
    },

    addComment(ref, input = {}) {
      const task = store.requireTaskRef(ref);
      assertContractUsable(task.projectId, input.contract, task.identifier);
      const body = normalizeDescription(input.body);
      const id = input.id ?? randomUUID();
      const timestamp = nowIso();
      db.prepare(`insert into comments (id, task_id, body, version, created_at, updated_at) values (?, ?, ?, 1, ?, ?)`)
        .run(id, task.id, body, timestamp, timestamp);
      return rowToComment(db.prepare("select * from comments where id = ?").get(id));
    },

    listComments(ref) {
      const task = store.requireTaskRef(ref);
      return db.prepare(COMMENT_SELECT + " where c.task_id = ? order by c.created_at, c.rowid").all(task.id).map(rowToComment);
    },

    /** 单条评论（FR-17 编辑入口要先读到 `version` 才能带乐观锁提交）。 */
    getComment(commentId) {
      if (typeof commentId !== "string" || commentId === "") return null;
      return rowToComment(db.prepare(COMMENT_SELECT + " where c.id = ?").get(commentId));
    },

    /**
     * FR-17：编辑一条评论（**不静默覆盖**）。
     *
     * 三条纪律：
     * 1. **乐观锁**：必须带 `expectedVersion`（= 我读到的 `comment.version`），写时用
     *    `where id = ? and version = ?` 做 CAS；冲突抛 `VERSION_CONFLICT`（退出码 5），绝不覆盖。
     * 2. **留痕**：编辑前先把**原正文原样**写进 `comment_revisions`（rev = 被取代的那一版），
     *    所以"原内容"是**可回看的历史**，而不是一句"已编辑 N 次"的声明。
     * 3. **证据红线**：机器产出的证据评论（`【自动复核】…`）**只读**；且**不得把普通评论改成
     *    证据形态**（否则等于伪造评审证据）。见 `assertCommentEditable`。
     *
     * 正文与当前完全一致时视为无变化：不涨版本、不留痕（避免空编辑刷版本）。
     */
    updateComment(commentId, { expectedVersion, body, actor = "human" } = {}) {
      const row = db.prepare(COMMENT_SELECT + " where c.id = ?").get(commentId);
      if (!row) throw new TbError("COMMENT_NOT_FOUND", `评论不存在：${commentId}`, { commentId });
      const current = rowToComment(row);
      if (expectedVersion === undefined || expectedVersion === null) {
        throw new TbError("MISSING_VERSION", "编辑评论必须提供 expectedVersion（我读到的版本）", { commentId, currentVersion: current.version });
      }
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) throw invalidField("expectedVersion", "expectedVersion 必须是 ≥1 的整数");
      if (expectedVersion !== current.version) {
        throw new TbError("VERSION_CONFLICT", "评论已被他人修改，请重新读取后再提交（不静默覆盖）", {
          commentId, expectedVersion, currentVersion: current.version,
        });
      }
      const nextBody = normalizeDescription(body);
      assertCommentEditable(current.body, nextBody, commentId);
      if (nextBody === current.body) return { comment: current, changed: false, revision: null };

      const timestamp = nowIso();
      const revisions = Number(db.prepare("select count(*) as n from comment_revisions where comment_id = ?").get(commentId)?.n ?? 0);
      // 留痕：存**编辑前**的正文（rev 从 1 起；列表按 rev 升序 = 历史回放顺序）
      db.prepare("insert into comment_revisions (id, comment_id, rev, body, edited_at, edited_by) values (?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), commentId, revisions + 1, current.body, timestamp, actor);
      const res = db.prepare("update comments set body = ?, version = version + 1, updated_at = ?, edited_at = ?, edited_by = ? where id = ? and version = ?")
        .run(nextBody, timestamp, timestamp, actor, commentId, expectedVersion);
      if (res.changes !== 1) {
        // CAS 兜底（极端并发）：回滚刚写的留痕行，保持"未发生"。
        db.prepare("delete from comment_revisions where comment_id = ? and rev = ?").run(commentId, revisions + 1);
        throw new TbError("VERSION_CONFLICT", "评论已被他人修改，请重新读取后再提交（不静默覆盖）", {
          commentId, expectedVersion, currentVersion: Number(db.prepare("select version from comments where id = ?").get(commentId)?.version ?? 0),
        });
      }
      const comment = store.getComment(commentId);
      store.recordTaskEvent(row.task_id, { type: "comment_edited", to: "edited", actor, detail: `编辑评论（第 ${revisions + 1} 次；原正文已留痕）` });
      return { comment, changed: true, revision: store.listCommentRevisions(commentId).at(-1) };
    },

    /** 评论编辑历史（按 rev 升序；最后一个 = 上一版正文）。 */
    listCommentRevisions(commentId) {
      if (typeof commentId !== "string" || commentId === "") return [];
      return db.prepare("select * from comment_revisions where comment_id = ? order by rev").all(commentId).map(rowToCommentRevision);
    },

    deleteComment(commentId) {
      const row = db.prepare("select * from comments where id = ?").get(commentId);
      if (!row) throw new TbError("COMMENT_NOT_FOUND", `评论不存在：${commentId}`, { commentId });
      db.prepare("delete from comments where id = ?").run(commentId);
      return { id: commentId, deleted: true };
    },

    // ---------------------------------------------------------------- 需求文档（FR-34）
    getRequirementDoc(projectId) {
      if (typeof projectId !== "string" || projectId === "") return null;
      return rowToRequirementDoc(db.prepare("select * from requirement_docs where project_id = ?").get(projectId));
    },
    getRequirementDocById(id) {
      if (typeof id !== "string" || id === "") return null;
      return rowToRequirementDoc(db.prepare("select * from requirement_docs where id = ?").get(id));
    },
    listRequirementDocs(filter = {}) {
      const rows = filter.projectId
        ? db.prepare("select * from requirement_docs where project_id = ? order by created_at, rowid").all(filter.projectId)
        : db.prepare("select * from requirement_docs order by created_at, rowid").all();
      return rows.map(rowToRequirementDoc);
    },
    ensureRequirementDoc(projectId, { body = "" } = {}) {
      store.requireProject(projectId);
      const existing = store.getRequirementDoc(projectId);
      if (existing) return existing;
      const id = randomUUID();
      const ts = nowIso();
      db.prepare("insert into requirement_docs (id, project_id, body, version, created_at, updated_at) values (?, ?, ?, 1, ?, ?)")
        .run(id, projectId, String(body), ts, ts);
      return store.getRequirementDoc(projectId);
    },
    updateRequirementDoc(ref, changes = {}) {
      const doc = store.getRequirementDocById(ref) ?? store.getRequirementDoc(ref);
      if (!doc) throw new TbError("REQUIREMENT_DOC_NOT_FOUND", `需求文档不存在：${ref}`, { ref });
      const { expectedVersion } = changes;
      if (expectedVersion === undefined || expectedVersion === null) {
        throw new TbError("MISSING_VERSION", "更新需求文档必须提供 expectedVersion（我读到的版本）", { docId: doc.id, currentVersion: doc.version });
      }
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) throw invalidField("expectedVersion", "expectedVersion 必须是 ≥1 的整数");
      if (expectedVersion !== doc.version) {
        throw new TbError("VERSION_CONFLICT", "需求文档已被他人修改，请重新读取后再提交", { docId: doc.id, expectedVersion, currentVersion: doc.version });
      }
      const body = changes.body === undefined ? doc.body : String(changes.body);
      const updated = db.prepare("update requirement_docs set body = ?, version = version + 1, updated_at = ? where id = ? and version = ?")
        .run(body, nowIso(), doc.id, expectedVersion);
      if (updated.changes !== 1) {
        // 卡 `-303`：同 `updateTask` —— 预检通过≠写时仍是那一版。
        const fresh = store.getRequirementDocById(doc.id);
        throw new TbError("VERSION_CONFLICT", "需求文档已被他人修改，请重新读取后再提交", {
          docId: doc.id, expectedVersion, currentVersion: fresh?.version ?? null,
        });
      }
      return store.getRequirementDocById(doc.id);
    },

    // ---------------------------------------------------------------- 需求条目（FR-35）
    /**
     * 需求条目引用解析：条目 id / 完整 identifier（`<项目id>-R<序号>`）/ **简写 `R170`**。
     *
     * 卡 `-234`（需求 `R171`）：此前只认前两种，于是「照着需求编号写」的人写 `R170` 直接吃
     * `需求条目不存在：R170` —— 把「写法没被认出来」说成「数据没有」，引导人去查数据。
     *
     * 简写**只在给定 `projectId` 的范围内**解析（`R170` → `<projectId>-R170`，DB 唯一约束保证不打嗝）；
     * 没给 `projectId` 时**不猜**（跨项目同序号必然选错），交给 `requireRequirementItemRef` 报错并列候选。
     *
     * @param {string} ref
     * @param {{ projectId?: string }} [options]
     */
    getRequirementItemRef(ref, options = {}) {
      if (typeof ref !== "string" || ref.trim() === "") return null;
      const value = ref.trim();
      const direct = store.getRequirementItemById(value) ?? store.getRequirementItemByIdentifier(value);
      if (direct) return direct;
      const short = REQUIREMENT_SHORT_REF.exec(value);
      if (!short) return null;
      const projectId = typeof options?.projectId === "string" ? options.projectId.trim() : "";
      if (projectId === "") return null;
      return store.getRequirementItemByIdentifier(formatRequirementIdentifier(projectId, Number(short[1])));
    },
    /** 同上，查不到就抛 `REQUIREMENT_NOT_FOUND`（错误码不变；`details` 带可直接照抄的完整标识）。 */
    requireRequirementItemRef(ref, options = {}) {
      const item = store.getRequirementItemRef(ref, options);
      if (!item) throw buildRequirementNotFoundError(db, ref, options);
      return item;
    },
    getRequirementItemById(id) {
      if (typeof id !== "string" || id === "") return null;
      return rowToRequirementItem(db.prepare("select * from requirement_items where id = ?").get(id));
    },
    getRequirementItemByIdentifier(identifier) {
      if (typeof identifier !== "string" || !parseRequirementIdentifier(identifier)) return null;
      return rowToRequirementItem(db.prepare("select * from requirement_items where identifier = ?").get(identifier));
    },
    listRequirementItems(filter = {}) {
      const clauses = []; const params = [];
      if (filter.projectId) { clauses.push("project_id = ?"); params.push(filter.projectId); }
      if (filter.docId) { clauses.push("doc_id = ?"); params.push(filter.docId); }
      if (filter.status) { clauses.push("status = ?"); params.push(assertRequirementStatus(filter.status)); }
      const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
      return db.prepare(`select * from requirement_items ${where} order by created_at, rowid`).all(...params).map(rowToRequirementItem);
    },
    createRequirementItem(input = {}) {
      const projectId = typeof input.projectId === "string" ? input.projectId : "";
      if (projectId === "") throw invalidField("projectId", "必须指定项目（--project <项目id>）");
      store.requireProject(projectId);
      const title = assertTitle(input.title);
      const description = normalizeDescription(input.description);
      const acceptance = input.acceptance == null ? "" : String(input.acceptance);
      const priority = assertPriority(input.priority ?? DEFAULT_PRIORITY);
      const status = input.status == null ? "open" : assertRequirementStatus(input.status);
      const source = assertRequirementSource(input.source ?? "manual");
      let docId = null;
      if (input.docId) {
        const doc = store.getRequirementDocById(input.docId);
        if (!doc) throw new TbError("REQUIREMENT_DOC_NOT_FOUND", `需求文档不存在：${input.docId}`, { docId: input.docId });
        docId = doc.id;
      }
      const id = input.id ?? randomUUID();
      const ts = nowIso();
      // 契约门（D2/R-A）：同上，必须在 begin 之前。
      assertContractUsable(projectId, input.contract, `${projectId}:new-requirement`);
      db.exec("begin immediate");
      try {
        insertRequirementItem(db, { id, projectId, docId, title, description, acceptance, priority, status, source, ts });
        db.exec("commit");
      } catch (error) {
        db.exec("rollback");
        if (isConstraintError(error, "requirement_items.identifier")) throw new TbError("REQ_IDENTIFIER_CONFLICT", "需求条目编号冲突，请重试", { projectId });
        throw error;
      }
      const createdItem = store.getRequirementItemById(id);
      return createdItem;
    },
    /** 更新需求条目（状态/标题/说明/验收/优先级）——资料引入后的"确认/修订"。 */
    updateRequirementItem(ref, changes = {}) {
      const item = store.requireRequirementItemRef(ref);
      assertContractUsable(item.projectId, changes.contract, item.identifier);
      const sets = []; const params = [];
      if (changes.title !== undefined) {
        const nextTitle = assertTitle(changes.title);
        sets.push("title = ?"); params.push(nextTitle);
        // 卡 `-178`（2026-10-29）：改标题**必须同步去重键** `norm_title`。
        // 此前只写 `title` ⇒ 条目改名后 `norm_title` 仍指向旧标题，而 `confirmRequirementCandidates`
        // 是按 `norm_title` 去重的 ⇒ 同一条目会被当成「新条目」再插一次（陈旧键 = 静默重复）。
        // 存量实测 `normTitleMismatch = 0`（`tools/audit-intake.mjs`），所以这是**防新增**而非修存量。
        sets.push("norm_title = ?"); params.push(titleKey(nextTitle));
      }
      if (changes.description !== undefined) { sets.push("description = ?"); params.push(normalizeDescription(changes.description)); }
      if (changes.acceptance !== undefined) { sets.push("acceptance = ?"); params.push(String(changes.acceptance)); }
      if (changes.priority !== undefined) { sets.push("priority = ?"); params.push(assertPriority(changes.priority)); }
      if (changes.status !== undefined) { sets.push("status = ?"); params.push(assertRequirementStatus(changes.status)); }
      // FR-91 补口：条目 ↔ 需求文档的**关联**此前无法修改（引入资料时一次性写入、之后只能删），
      // 真机上就出现了「条目没关联到需求文档」却补不回来的死结。这里补上（docId=null 表示解除关联）。
      if (changes.docId !== undefined) {
        if (changes.docId === null || changes.docId === "") { sets.push("doc_id = ?"); params.push(null); }
        else {
          const doc = store.getRequirementDocById(String(changes.docId));
          if (!doc) throw new TbError("REQUIREMENT_DOC_NOT_FOUND", `需求文档不存在：${changes.docId}`, { docId: changes.docId });
          sets.push("doc_id = ?"); params.push(doc.id);
        }
      }
      if (!sets.length) return item;
      sets.push("updated_at = ?"); params.push(nowIso());
      db.prepare(`update requirement_items set ${sets.join(", ")} where id = ?`).run(...params, item.id);
      return store.getRequirementItemById(item.id);
    },
    /** 删除需求条目（资料引入误建 / 收编合并时清理）。 */
    deleteRequirementItem(ref) {
      const item = store.requireRequirementItemRef(ref);
      db.prepare("delete from requirement_items where id = ?").run(item.id);
      return { identifier: item.identifier, deleted: true };
    },

    // ---------------------------------------------------------------- 可行性门（FR-37，追加字段）
    setRequirementFeasibility(ref, changes = {}) {
      const item = store.requireRequirementItemRef(ref);
      const verdict = assertFeasibilityVerdict(changes.verdict);
      const reason = changes.reason == null ? "" : String(changes.reason);
      const by = changes.by === "human" ? "human" : "machine";
      const override = changes.override == null ? null : String(changes.override);
      db.prepare(
        "update requirement_items set feasibility = ?, feasibility_reason = ?, feasibility_by = ?, feasibility_override = ?, updated_at = ? where id = ?",
      ).run(verdict, reason, by, override, nowIso(), item.id);
      return store.getRequirementItemById(item.id);
    },

    // ---------------------------------------------------------------- 条目化（FR-36，规则解析，MVP 不用 AI）
    elaborateRequirementDoc(ref, options = {}) {
      const doc = options.docId
        ? store.getRequirementDocById(options.docId)
        : (store.getRequirementDocById(ref) ?? store.getRequirementDoc(ref ?? options.projectId));
      if (!doc) throw new TbError("REQUIREMENT_DOC_NOT_FOUND", `需求文档不存在：${options.docId ?? ref ?? options.projectId}`, { ref: options.docId ?? ref ?? options.projectId });
      // 规则解析 = fallback 路径（AI 版见切片2，或由宿主注入 aiElaborator）
      // B-2：规则条目化可能一次产出成百上千条（尤其对"资料索引"这类文档）→ 加数量上限，防"候选洪水"
      // 卡 `-169` P4②（2026-10-29）：默认 100 → **20**，硬顶 200，见文件头 DEFAULT_ELABORATE_LIMIT 注释。
      const limit = clampElaborateLimit(options.limit);
      const all = elaborateDocument(doc.body);
      const capped = all.slice(0, limit);
      const truncated = all.length > capped.length;
      // dryRun：**零落库**，只回预览（规则模式此前"一点就写"，人没有反悔的机会）
      if (options.dryRun === true) {
        const preview = capped.slice(0, ELABORATE_PREVIEW_SIZE).map((c) => ({
          title: c.title, description: c.description, acceptance: c.acceptance, priority: c.priority,
        }));
        return {
          docId: doc.id, dryRun: true, source: "elaborated-rule", mode: "rule",
          limit, totalFound: all.length, truncated,
          preview, previewCount: preview.length,
          candidates: [], duplicatesSkipped: 0,
        };
      }
      const res = store.addRequirementCandidates(doc.id, capped, { source: "elaborated-rule" });
      return { ...res, limit, truncated, totalFound: all.length };
    },
    /** 写入一组候选条目（AI 或规则产出共用）；去重、未确认不落 requirement_items。 */
    addRequirementCandidates(ref, candidates, { source = "elaborated-rule" } = {}) {
      const doc = store.getRequirementDocById(ref) ?? store.getRequirementDoc(ref);
      if (!doc) throw new TbError("REQUIREMENT_DOC_NOT_FOUND", `需求文档不存在：${ref}`, { ref });
      const list = normalizeCandidates(candidates);
      const existingItems = new Set(store.listRequirementItems({ projectId: doc.projectId }).map((x) => x.normTitle));
      const pending = db.prepare("select norm_title from requirement_candidates where doc_id = ? and status = 'pending'").all(doc.id).map((r) => r.norm_title);
      const seen = new Set([...existingItems, ...pending]);
      const created = [];
      const ts = nowIso();
      const insert = db.prepare(
        `insert into requirement_candidates (id, doc_id, project_id, title, description, acceptance, priority, norm_title, source, status, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      );
      for (const c of list) {
        const key = titleKey(c.title);
        if (key === "" || seen.has(key)) continue;
        seen.add(key);
        const id = randomUUID();
        insert.run(id, doc.id, doc.projectId, c.title, c.description, c.acceptance, c.priority, key, source, ts);
        created.push(rowToRequirementCandidate(db.prepare("select * from requirement_candidates where id = ?").get(id)));
      }
      return { docId: doc.id, candidates: created, duplicatesSkipped: list.length - created.length, source };
    },
    listRequirementCandidates(filter = {}) {
      const clauses = []; const params = [];
      if (filter.docId) { clauses.push("doc_id = ?"); params.push(filter.docId); }
      if (filter.status) { clauses.push("status = ?"); params.push(filter.status); }
      const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
      return db.prepare(`select * from requirement_candidates ${where} order by created_at, rowid`).all(...params).map(rowToRequirementCandidate);
    },
    /** 批量清理候选（B-4）：按 ids 或 docId+status 删除。 */
    deleteRequirementCandidates({ ids = null, docId = undefined, status = undefined } = {}) {
      let removed = 0;
      if (Array.isArray(ids) && ids.length) {
        const stmt = db.prepare("delete from requirement_candidates where id = ?");
        for (const id of ids) { const r = stmt.run(id); removed += r.changes ?? 0; }
        return { removed };
      }
      const clauses = []; const params = [];
      if (docId) { clauses.push("doc_id = ?"); params.push(docId); }
      if (status) { clauses.push("status = ?"); params.push(status); }
      if (!clauses.length) throw invalidField("candidates", "批量删除需指定 ids 或 docId/status");
      const r = db.prepare(`delete from requirement_candidates where ${clauses.join(" and ")}`).run(...params);
      return { removed: r.changes ?? 0 };
    },
    confirmRequirementCandidates(ids) {
      if (!Array.isArray(ids) || ids.length === 0) throw invalidField("ids", "必须提供要确认的候选 id 列表（非空）");
      const created = [];
      const ts = nowIso();
      const mark = db.prepare("update requirement_candidates set status = 'confirmed' where id = ? and status = 'pending'");
      db.exec("begin immediate");
      try {
        for (const cid of ids) {
          const row = db.prepare("select * from requirement_candidates where id = ?").get(cid);
          if (!row) throw new TbError("CANDIDATE_NOT_FOUND", `候选不存在：${cid}`, { candidateId: cid });
          if (row.status !== "pending") continue;
          const id = randomUUID();
          insertRequirementItem(db, {
            id, projectId: row.project_id, docId: row.doc_id, title: row.title,
            description: row.description, acceptance: row.acceptance, priority: row.priority,
            status: "open", source: row.source ?? "elaborated-rule", ts,
          });
          mark.run(cid);
          created.push(store.getRequirementItemById(id));
        }
        db.exec("commit");
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
      return { created };
    },
    rejectRequirementCandidates(ids) {
      if (!Array.isArray(ids) || ids.length === 0) throw invalidField("ids", "必须提供要拒绝的候选 id 列表（非空）");
      const run = db.prepare("update requirement_candidates set status = 'rejected' where id = ? and status = 'pending'");
      let rejected = 0;
      db.exec("begin immediate");
      try { for (const cid of ids) rejected += run.run(cid).changes; db.exec("commit"); } catch (error) { db.exec("rollback"); throw error; }
      return { rejected };
    },

    // ---------------------------------------------------------------- 任务依赖（FR-39）
    addTaskDependency(input = {}) {
      const blocker = store.requireTaskRef(input.blocker ?? input.blockerId);
      const blocked = store.requireTaskRef(input.blocked ?? input.blockedId);
      if (blocker.id === blocked.id) throw new TbError("DEPENDENCY_SELF", "任务不能依赖自己", { taskId: blocker.id });
      if (blocker.projectId !== blocked.projectId) {
        throw new TbError("DEPENDENCY_CROSS_PROJECT", `依赖不能跨项目（前置 ${blocker.projectId}，后继 ${blocked.projectId}）`, { blockerProjectId: blocker.projectId, blockedProjectId: blocked.projectId });
      }
      const cyc = db.prepare(
        `with recursive reach(x) as (
           select ?
           union
           select d.blocked_id from task_dependencies d join reach r on d.blocker_id = r.x
         ) select 1 as c from reach where x = ? limit 1`,
      ).get(blocked.id, blocker.id);
      if (cyc) throw new TbError("DEPENDENCY_CYCLE", "依赖会形成环，已拒绝", { blockerId: blocker.id, blockedId: blocked.id });
      const reason = input.reason == null || input.reason === "" ? null : String(input.reason);
      try {
        db.prepare("insert into task_dependencies (project_id, blocker_id, blocked_id, reason, created_at) values (?, ?, ?, ?, ?)")
          .run(blocker.projectId, blocker.id, blocked.id, reason, nowIso());
      } catch (error) {
        if (isConstraintError(error, "task_dependencies")) throw new TbError("DEPENDENCY_EXISTS", "该依赖已存在", { blocker: blocker.identifier, blocked: blocked.identifier });
        throw error;
      }
      return store.listTaskDependencies(blocked.id);
    },
    removeTaskDependency(input = {}) {
      const blocker = store.getTaskRef(input.blocker ?? input.blockerId);
      const blocked = store.getTaskRef(input.blocked ?? input.blockedId);
      if (!blocker || !blocked) return { removed: false };
      const r = db.prepare("delete from task_dependencies where blocker_id = ? and blocked_id = ?").run(blocker.id, blocked.id);
      return { removed: r.changes > 0 };
    },
    listTaskDependencies(ref) {
      const task = store.requireTaskRef(ref);
      const blockers = db.prepare(
        "select d.blocker_id as id, t.identifier as identifier, t.title as title, t.status as status, d.reason as reason from task_dependencies d join tasks t on t.id = d.blocker_id where d.blocked_id = ? order by d.created_at",
      ).all(task.id);
      const blocks = db.prepare(
        "select d.blocked_id as id, t.identifier as identifier, t.title as title, t.status as status from task_dependencies d join tasks t on t.id = d.blocked_id where d.blocker_id = ? order by d.created_at",
      ).all(task.id);
      return { taskId: task.id, identifier: task.identifier, blockers, blocks };
    },
    /**
     * 卡 `-253`（需求 `R181`）：**前置就绪判定 —— 唯一口径**。
     *
     * 现象（2026-11-12 真机）：撤单（`canceled`）不解除依赖阻塞 —— 下游 `ready` 恒为 `false`，
     * 人只能手动把下游拖出「受阻」，否则它一辈子卡在原地（`-252` 只补了撤单入口，缺口登记在本卡）。
     *
     * 口径（本处为**唯一真源**，与 `concludeHumanReview` 的放行循环、`loop.mjs` 的派发守卫、
     * `requirementCompletion` 的「已收口」、MCP `TERMINAL` 一致）：
     *   · `done`     = 前置**已交付** ⇒ 不再阻塞；
     *   · `canceled` = 前置**已终结**（人工撤单 / 人工校验门已消耗）⇒ 不要求它交付，因此也不阻塞；
     *   · 其余（`backlog` / `todo` / `in_progress` / `in_review` / `blocked`）= 仍可能变 `done` ⇒ 阻塞。
     *
     * **canceled ≠ done（刻意不合并）**：撤单的语义是「没做、不做了」，不是「做完了」。因此
     * `ready: true` 只回答「还要不要继续等它」，**不回答「它交付了吗」** —— 两件事靠返回的
     * `settledByCancel` / `basis` 分开呈现，调用方（人读的界面、完成度统计）不得把
     * canceled 计进「已完成」。`blockers` 里保留 status 原文，不折叠、不改写。
     *
     * 返回：
     *   · `ready`           —— 还有没有未终结的前置（`true` 才可开工）；
     *   · `blockers`        —— 全部前置（含 status 原文，UI 直接展示）；
     *   · `pending`         —— 仍会阻塞的前置（`ready=false` 时就是它们在等）；
     *   · `settledByCancel` —— 靠「撤单」终结的前置（`ready=true` 时点名「是谁没交付」）；
     *   · `basis`           —— `waiting` / `all-done` / `settled-with-canceled`（判据来源一句话）。
     */
    isTaskReady(ref) {
      const task = store.requireTaskRef(ref);
      const rows = db.prepare(
        "select d.blocker_id as id, t.identifier as identifier, t.status as status from task_dependencies d join tasks t on t.id = d.blocker_id where d.blocked_id = ?",
      ).all(task.id);
      // 口径只这一处：`done`（已交付）与 `canceled`（已终结）都不再阻塞，其余一律等。
      // 卡 `-253` 之前写的是 `status !== "done"` ⇒ canceled 前置让下游**永久**受阻。
      const pending = rows.filter((r) => r.status !== "done" && r.status !== "canceled");
      const settledByCancel = rows.filter((r) => r.status === "canceled");
      const ready = pending.length === 0;
      return {
        taskId: task.id,
        identifier: task.identifier,
        ready,
        blockers: rows,
        pending,
        settledByCancel,
        basis: !ready ? "waiting" : (settledByCancel.length > 0 ? "settled-with-canceled" : "all-done"),
      };
    },

    // ---------------------------------------------------------------- 分拆（FR-38）
    splitRequirement(ref, { tasks } = {}) {
      const item = store.requireRequirementItemRef(ref);
      const list = assertSplitTasks(tasks ?? []);
      if (list.length === 0) throw new TbError("SPLIT_EMPTY", "分拆产出为空：未提供任何任务", { requirement: item.identifier });
      const created = [];
      const byTitle = new Map();
      for (const t of list) {
        // 2026-10-28：`kind` 落到标签 `kind/work` / `kind/review`（任务表没有 kind 列，也不值得为此加列）。
        // 用标签而不是拼进描述：卡片与抽屉都能直接看到，且可按标签筛。
        const labels = [...(Array.isArray(t.labels) ? t.labels : [])];
        if (t.kind) labels.push(`kind/${t.kind}`);
        // 卡 `-273`（需求 `R189`）：**空详情卡**不许再出现。
        // 入口只传 `{title}` 时（界面「批量生成任务」、MCP、CLI 都一样），旧实现把 description / acceptance
        // 都建成空串 —— 2026-11-17 真机 16 张卡 desc=0 / acc=0，而条目正文与验收都齐备。
        // 处置：调用方给了正文就原样用；没给就按规范 07 七块**兜底装配**（只摘条目的原文，不臆造）。
        const description = String(t.description ?? "").trim() || buildSplitTaskDescription(item, t.title);
        const acceptance = String(t.acceptance ?? "").trim() || buildSplitTaskAcceptance(item);
        const task = store.createTask({
          projectId: item.projectId, title: t.title, description, acceptance,
          owner: t.owner, priority: t.priority, labels, status: "backlog",
        });
        const linked = store.associateRequirementTask(item.id, task.id);
        created.push(linked);
        byTitle.set(titleKey(t.title), linked);
      }
      for (const t of list) {
        const task = byTitle.get(titleKey(t.title));
        for (const dep of t.dependsOn) {
          const target = byTitle.get(titleKey(dep)) ?? store.getTaskRef(dep);
          if (!target) throw new TbError("TASK_NOT_FOUND", `依赖目标不存在：${dep}`, { dep });
          store.addTaskDependency({ blocker: target.id, blocked: task.id });
        }
      }
      return { requirement: item.identifier, tasks: created };
    },
    associateRequirementTask(ref, taskRef) {
      const item = store.requireRequirementItemRef(ref);
      const task = store.requireTaskRef(taskRef);
      if (item.projectId !== task.projectId) {
        throw new TbError("DEPENDENCY_CROSS_PROJECT", `条目与任务必须同项目（条目 ${item.projectId}，任务 ${task.projectId}）`, { requirementProjectId: item.projectId, taskProjectId: task.projectId });
      }
      db.prepare("update tasks set requirement_id = ?, updated_at = ? where id = ?").run(item.id, nowIso(), task.id);
      return store.getTaskById(task.id);
    },
    listTasksByRequirement(ref) {
      const item = store.requireRequirementItemRef(ref);
      return db.prepare("select * from tasks where requirement_id = ? order by created_at, rowid").all(item.id).map(rowToTask);
    },
    /**
     * 只读：条目的「完成度」——关联任务清单 + 汇总结论（FR-91）。
     * 需求详情靠它回答「这条需求关联的任务做完了没有」，自动给建议、终态仍由人确认。
     */
    requirementCompletion(ref) {
      const item = store.requireRequirementItemRef(ref);
      const tasks = store.listTasksByRequirement(item.id);
      return { item, ...summarizeRequirementCompletion(tasks) };
    },
    /** 只读：条目的技术任务 DAG（任务节点 + 依赖边），供 UI 展示。 */
    /**
     * 需求条目的「任务 DAG」投影（FR-91 补口 · 2026-10-29 二轮优化）。
     *
     * 三条口径（都是真机读出来的，不是设计想象）：
     *   ① **前置在上**：按依赖做**稳定拓扑序**（Kahn；同层保持 `created_at, rowid`）。人从上往下读就是执行顺序。
     *      环在 `addTaskDependency` 已被 reach 检查拒掉，这里仍防御一次：排不进去的尾巴按原序追加，**绝不丢节点**。
     *   ② **每个节点带 `blockedBy`**：前端不必自己反算边，节点上就能写「⬅ 前置 A、B」——
     *      真机批注只看到「⛔ 受阻」四个字，等于让人自己去猜"卡在谁身上"。
     *   ③ **每条边带 `reason`**：`task_dependencies.reason` 本来就是"为什么卡住"的原文（如「停写窗口未确认」），
     *      投影里丢掉它，等于把最有用的那句话留在库里。
     */
    requirementTaskGraph(ref) {
      const item = store.requireRequirementItemRef(ref);
      const tasks = db.prepare("select * from tasks where requirement_id = ? order by created_at, rowid").all(item.id).map(rowToTask);
      const byId = new Map(tasks.map((t) => [t.id, t]));
      const rows = db.prepare("select blocker_id, blocked_id, reason from task_dependencies").all()
        .filter((r) => byId.has(r.blocker_id) && byId.has(r.blocked_id));
      // ---- ① 稳定拓扑序 ----
      const indeg = new Map(tasks.map((t) => [t.id, 0]));
      const downstream = new Map(tasks.map((t) => [t.id, []]));
      for (const r of rows) {
        indeg.set(r.blocked_id, (indeg.get(r.blocked_id) ?? 0) + 1);
        downstream.get(r.blocker_id).push(r.blocked_id);
      }
      const queue = tasks.filter((t) => (indeg.get(t.id) ?? 0) === 0).map((t) => t.id);
      const ordered = [];
      const placed = new Set();
      while (queue.length) {
        const id = queue.shift();
        ordered.push(id);
        placed.add(id);
        for (const nextId of downstream.get(id) ?? []) {
          const left = (indeg.get(nextId) ?? 0) - 1;
          indeg.set(nextId, left);
          if (left === 0) queue.push(nextId);
        }
      }
      for (const t of tasks) if (!placed.has(t.id)) ordered.push(t.id); // 防御：环残留按原序追加
      // ---- ② 每个节点的「被谁卡住」 ----
      const blockedBy = new Map(tasks.map((t) => [t.id, []]));
      for (const r of rows) {
        const blocker = byId.get(r.blocker_id);
        blockedBy.get(r.blocked_id).push({ identifier: blocker.identifier, title: blocker.title, status: blocker.status, reason: r.reason ?? null });
      }
      return {
        item: { id: item.id, identifier: item.identifier, title: item.title, feasibility: item.feasibility },
        nodes: ordered.map((id) => {
          const t = byId.get(id);
          return { id: t.id, identifier: t.identifier, title: t.title, status: t.status, blockedBy: blockedBy.get(id) };
        }),
        // ---- ③ 边上带原始 reason ----
        edges: rows.map((r) => ({ blocker: byId.get(r.blocker_id).identifier, blocked: byId.get(r.blocked_id).identifier, reason: r.reason ?? null })),
      };
    },
    // ---------------------------------------------------------------- 执行（FR-40 启动 / FR-41 跟踪与失败）
    /** 归因门（共享断言）：任务必须归属需求条目。单执行(FR-40)与派发(FR-42)共用，防漂移。 */
    assertAttributed(ref) {
      const task = store.requireTaskRef(ref);
      if (!task.requirementId) throw new TbError("EXECUTION_NOT_ATTRIBUTED", "任务未归属需求条目：请先关联需求条目（归因门）", { taskId: task.id, identifier: task.identifier });
      return task;
    },
    /**
     * 「启动执行」的**门序列唯一来源**：人工校验门 → 归因门 → 授权/状态门。
     *
     * 真机 2026-10-22（续四十一）：`POST /api/tasks/:ref/execute` 原先**先**建宿主会话
     * （`port.createSession()` + `port.openSession()`，会把主视图切走），**之后**才在
     * `startTaskExecution` 里判这三道门 ⇒ **被拒绝的动作照样留下副作用**（多出一个空会话 +
     * 视图被切），而这条路径恰恰是用户反复踩的（可开工卡点「启动执行」被归因门/授权门拒）。
     * 修法：门序列提成这一个方法，api 层在建会话**之前**先调；`startTaskExecution` 也用它
     * （复检不算重复实现，仍只有这一份口径）。
     *
     * 顺序有意为之（FR-85b）：先判「是不是人工校验任务」再判归因门 —— 否则会先抛
     * `EXECUTION_NOT_ATTRIBUTED`，把"这是升级门"这个更根本的原因盖掉。
     */
    assertExecutable(ref) {
      const pre = store.requireTaskRef(ref);
      if (isHumanReviewTask(pre)) {
        throw new TbError("HUMAN_REVIEW_NOT_EXECUTABLE", `任务 ${pre.identifier} 是人工校验任务：不得派发执行，请用人工结论入口处置`, { identifier: pre.identifier });
      }
      const task = store.assertAttributed(ref);
      if (task.status === "backlog") throw new TbError("EXECUTION_NOT_AUTHORIZED", "任务未授权开工：请先移出待办池（backlog → todo）", { taskId: task.id, identifier: task.identifier });
      if (task.status !== "todo") throw new TbError("EXECUTION_NOT_AUTHORIZED", `只有"可开工(todo)"的任务可启动执行（当前 ${task.status}）`, { taskId: task.id, status: task.status });
      return task;
    },
    startTaskExecution(ref, { sessionId = null } = {}) {
      // 门序列见 store.assertExecutable（唯一来源）；这里必须复检 —— 调用方可能跳过 api 层的预判。
      const task = store.assertExecutable(ref);
      const directive = `任务 ${task.identifier}：${task.title}\n操作指引：认领 → 执行 → 提交"待验收"；不得置"完成"（人工确认）。`;
      db.prepare("update tasks set status = 'in_progress', session_id = ?, version = version + 1, updated_at = ? where id = ?")
        .run(sessionId ?? null, nowIso(), task.id);
      // FR-77：认领即建带过期的认领锁 + 起始心跳（来源列=todo，回收时退回这里）
      const claim = store.claimTask(task.id, { sessionId, sourceStatus: "todo" });
      return { task: store.getTaskById(task.id), claim, launch: { mode: sessionId ? "session" : "degraded", sessionId: sessionId ?? null, directive } };
    },
    getTaskExecution(ref) {
      const task = store.requireTaskRef(ref);
      return {
        taskId: task.id, identifier: task.identifier, status: task.status,
        sessionId: task.sessionId ?? null, attributed: Boolean(task.requirementId),
        sessionState: store.taskSessionState(ref),
        // FR-78：失败会计可见
        consecutiveFailures: Number(task.consecutiveFailures ?? 0),
        failureLimit: task.maxRetries ?? DEFAULT_FAILURE_LIMIT,
        lastFailureError: task.lastFailureError ?? null,
        lastSuccessAt: task.lastSuccessAt ?? null,
        guard: store.dispatchGuard(task),
        // FR-80：阻断分类与复发可见
        blockKind: task.blockKind ?? null,
        blockRecurrences: task.blockRecurrences ?? 0,
        triageAt: task.triageAt ?? null,
        // FR-82：当前尝试 + 历史尝试数（"按尝试看历史"的数据源）
        currentRun: store.getCurrentRun(task),
        attempts: store.listTaskRuns(task).length,
      };
    },
    /**
     * 执行会话实时状态（宿主 `agents` 注册表）：会话是否仍在该进程内、是否 running、还有多少待消费消息。
     * 无宿主端口（沙箱/测试）时如实返回 unknown。
     */
    taskSessionState(ref) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      const sessionId = task.sessionId ?? null;
      if (!sessionId) return { sessionId: null, live: false, running: false, status: null, pending: 0, known: false };
      let state = null;
      try { state = store.hostSessionPort?.sessionState?.(sessionId) ?? null; } catch { state = null; }
      return state ?? { sessionId, live: false, running: false, status: null, pending: 0, known: false };
    },
    // ---------------- 执行认领锁 + 心跳（FR-77） ----------------
    /**
     * 认领任务（CAS）：仅当**未被认领或原认领已过期**时成功；写 claim_lock/claim_expires/心跳/来源列。
     * 对齐 hermes `_claim_task_cas`：`rowcount!=1` 即"没抢到"，返回 claimed:false（不抛错）。
     */
    claimTask(ref, { sessionId = null, ttlMs = DEFAULT_CLAIM_TTL_MS, sourceStatus = null, now = null } = {}) {
      const task = store.requireTaskRef(ref);
      // FR-85b：人工校验任务是"人在环升级门"，执行侧不得认领（结论只能由人给出）
      if (isHumanReviewTask(task)) {
        try { store.recordAudit({ actor: sessionId ?? "team", action: "claim", target: task.identifier, allowed: false, reason: "human-review-not-claimable", detail: "人工校验任务执行侧不得认领" }); } catch { /* ignore */ }
        throw new TbError("HUMAN_REVIEW_NOT_CLAIMABLE", `任务 ${task.identifier} 是人工校验任务：执行侧不得认领，结论只能由人给出`, { identifier: task.identifier });
      }
      const ts = now ?? Date.now();
      const at = new Date(ts).toISOString();
      const expires = new Date(ts + ttlMs).toISOString();
      const lock = randomUUID();
      const cur = db.prepare("select claim_lock, claim_expires, status from tasks where id = ?").get(task.id);
      const held = cur?.claim_lock && cur.claim_expires && String(cur.claim_expires) > at;
      if (held) return { claimed: false, reason: "already-claimed", claim: { lock: cur.claim_lock, expiresAt: cur.claim_expires }, task: store.getTaskById(task.id) };
      const res = db.prepare(
        `update tasks set claim_lock = ?, claim_expires = ?, claim_owner = coalesce(?, claim_owner),
              claim_source = coalesce(?, claim_source), last_heartbeat_at = ?,
              session_id = coalesce(?, session_id), version = version + 1, updated_at = ?
          where id = ? and (claim_lock is null or claim_expires is null or claim_expires < ?)`,
      ).run(lock, expires, sessionId, sourceStatus, at, sessionId, at, task.id, at);
      if (res.changes !== 1) return { claimed: false, reason: "cas-lost", task: store.getTaskById(task.id) };
      // FR-82：**认领即开一条尝试记录**（授权→尝试→结论 可回看）
      const run = store.startTaskRun(task.identifier, { sessionId, claimLock: lock, actor: sessionId ?? "team", now: ts });
      // FR-107（`-197`）：认领即冻结**授权事实**（append-only）。失败不阻断认领（快照是留痕，不是门）。
      freezeMandate(task.id, { scope: "claim", claimOwner: sessionId ?? null, claimSource: sourceStatus ?? cur?.status ?? null });
      store.recordTaskEvent(task.id, { type: "claimed", to: "claimed", actor: sessionId ?? "team", detail: `认领（来源 ${sourceStatus ?? cur?.status ?? "-"}）`, now: ts });
      return { claimed: true, claim: { lock, expiresAt: expires, owner: sessionId ?? null, source: sourceStatus ?? cur?.status ?? null }, run: run.started ? run.run : null, task: store.getTaskById(task.id) };
    },
    /**
     * 执行侧心跳（FR-77）：只更新 `last_heartbeat_at`（可带备注）。
     * 任务不在认领态 / 认领已过期 → 返回 false（对齐 hermes `heartbeat_worker`）。
     * **缺心跳本身不计为失败**，因此这里不碰 consecutive_failures。
     */
    heartbeatTask(ref, { lock = null, note = null, now = null, silent = false, renewLease = false, ttlMs = DEFAULT_CLAIM_TTL_MS } = {}) {
      const task = store.requireTaskRef(ref);
      const ts = now ?? Date.now();
      const at = new Date(ts).toISOString();
      // 卡 `-294`（需求 `R198`）：心跳**续租**。
      // 此前心跳只刷 `last_heartbeat_at`，认领锁的 `claim_expires` 从建立那刻起**永不延长** ——
      // 于是跑过 TTL（30 分钟）的**活**任务会被回收器判成「认领过期 + 心跳陈旧」⇒ **把还在跑的当死了**
      // （`executor.mjs` 里「子进程活着期间必须持续续命认领锁」那句注释写的正是这件事，只是没落成代码）。
      // 续租**不复活已过期的认领**（过期即失效，只能被接管 / 回收）—— 与「过期后心跳应被拒」那条既有口径一致。
      const expiresAt = renewLease ? new Date(ts + ttlMs).toISOString() : null;
      let sql = "update tasks set last_heartbeat_at = ?, updated_at = ?";
      const args = [at, at];
      if (expiresAt) { sql += ", claim_expires = ?"; args.push(expiresAt); }
      sql += " where id = ? and claim_lock is not null and (claim_expires is null or claim_expires >= ?)";
      args.push(task.id, at);
      if (lock) { sql += " and claim_lock = ?"; args.push(lock); }
      const res = db.prepare(sql).run(...args);
      if (res.changes !== 1) {
        // 卡 `-303`：把「未持锁 / 已到期 / 被抢」分开报（`reason` 保留旧字符串给既有调用方，
        // 新增 `claimLostReason` 给 P1 写通道与验证台；四值口径见 `claimLostReason`）。
        const fresh = store.getTaskById(task.id);
        return {
          ok: false,
          reason: "not-claimed-or-expired",
          claimLostReason: claimLostReason(fresh, { lock, now: ts }),
          claim: {
            lock: fresh?.claimLock ?? null,
            expiresAt: fresh?.claimExpires ?? null,
            owner: fresh?.claimOwner ?? null,
          },
        };
      }
      // FR-82：心跳同时计入当前尝试（heartbeats / last_heartbeat_at）
      store.heartbeatTaskRun(task.identifier, { now: ts, silent });
      if (note) { try { store.addComment(task.id, { body: `心跳：${note}` }); } catch { /* ignore */ } }
      return { ok: true, at, expiresAt };
    },
    /**
     * 卡 `-260`（需求 `R185`）：**经主会话下发的执行也要有心跳**。
     *
     * 真机（2026-11-12 · `-248`）：`-257` 之后 CLI 执行器默认交项目主会话下发，服务端只投一条 prompt
     * 就返回 —— **没有任何本地进程**，于是 `run_heartbeat` 从来不打，一条 22 分 51 秒的成功尝试
     * `heartbeats` 恒为 1（只有认领那一拍）。看门狗因此判不了活，人也在抽屉里看不到任何进度。
     *
     * 口径（**只报可观测事实，不臆造**）：只有当该次尝试绑定的会话在宿主 `agents` 注册表里
     * **running 或有待消费消息**时才打 —— 会话空闲就一拍都不打，绝不为了「看起来在跑」而刷心跳。
     *
     * 每拍只更新计数/时间戳，**不写 `heartbeat` 事件**（`silent:true`），否则事件流会被 40 条噪音淹掉。
     */
    heartbeatDispatchedRuns({ now = null } = {}) {
      const rows = db.prepare(
        `select t.id as task_id, t.identifier, t.status, r.session_id
           from task_runs r join tasks t on t.id = r.task_id
          where r.status = 'running'`,
      ).all();
      const beat = [];
      for (const row of rows) {
        if (String(row.status) !== "in_progress") continue; // 已进待验收/已完成的不该再「在跑」
        const sid = row.session_id;
        if (!sid) continue; // 没有会话可观测 ⇒ 不臆造
        let state = null;
        try { state = store.taskSessionState({ id: row.task_id, sessionId: sid }); } catch { state = null; }
        const alive = state?.running === true || Number(state?.pending ?? 0) > 0;
        if (!alive) continue;
        try {
          // 卡 `-294`（需求 `R198`）：这一拍同时**续租**认领锁 —— 主会话下发的执行可能跑很久，
          // 锁不续租就会在 TTL 到点后被回收器当成「认领过期 + 心跳陈旧」⇒ **把还在跑的当死了**。
          const ok = store.heartbeatTask(row.identifier, { now, silent: true, renewLease: true });
          if (!ok?.ok) store.heartbeatTaskRun(row.identifier, { now, silent: true });
          beat.push(row.identifier);
        } catch { /* 单卡心跳失败不影响其它卡 */ }
      }
      return beat;
    },
    /** 认领状态只读查询（FR-77）：是否被认领 / 是否过期 / 心跳年龄（秒）。 */
    taskClaimState(ref, { now = null, heartbeatGapMs = DEFAULT_HEARTBEAT_GAP_MS } = {}) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      const ts = now ?? Date.now();
      const lock = task.claimLock ?? null;
      const expiresAt = task.claimExpires ?? null;
      const lastAt = task.lastHeartbeatAt ?? null;
      if (!lock) return { locked: false, expired: false, stale: false, lock: null, owner: task.claimOwner ?? null, source: task.claimSource ?? null, expiresAt: null, lastHeartbeatAt: null, heartbeatAgeSeconds: null };
      const expired = !expiresAt || String(expiresAt) < new Date(ts).toISOString();
      const hbAge = lastAt ? Math.max(0, Math.round((ts - new Date(lastAt).getTime()) / 1000)) : null;
      const stale = hbAge === null || hbAge * 1000 >= heartbeatGapMs;
      return { locked: true, expired, stale, lock, owner: task.claimOwner ?? null, source: task.claimSource ?? null, expiresAt, lastHeartbeatAt: lastAt, heartbeatAgeSeconds: hbAge };
    },
    /**
     * 回收失效认领（FR-77）：认领已过期**或**心跳陈旧 → 释放认领并把任务退回**来源列**。
     * 守卫（对齐 hermes `_defer_reclaim_for_live_worker`）：**执行侧仍存活则不释放**（避免重复派发）。
     */
    /**
     * 「投递到会话但没交作业」的**收口留痕**（FR-79 / FR-82 补口，真机续二十二）。
     *
     * 为什么需要：看板把派发指令投进项目主会话后，会话里的 agent 可能真干了活却**不回报**
     * （不提交「待验收」、不留评论）⇒ 被看护按心跳陈旧回收，看板只剩一句「认领已回收」，
     * 人看不出「成果可能已经落在工作区」，于是**工作成果与看板状态脱钩**。
     *
     * 判定唯一来源＝`core/delivery.mjs` 的 `detectUntakenDelivery()`（纯函数，FR-79 诊断同用一份，
     * 防两份口径漂移）；本方法只负责**落痕**：一条带 `【投递未收尾】` 前缀的评论 + 一条事件。
     * 措辞不许在这里重写一遍 —— 诊断里的文案由 diagnostics 侧从同一个 hit 产出。
     *
     * 调用时机（两处收口共用）：`reclaimStaleClaim()`（回收）与 `reconcileOrphanRuns()`（超时）。
     * **必须在写「认领已回收」那条留痕之前调用**：虽然该文案已列入系统留痕，但"先判后写"更不容易被
     * 后续改动破坏顺序（`delivery.mjs` 的系统留痕清单是第二道保险）。
     */
    noteUntakenDelivery(ref, { now = null } = {}) {
      const task = store.requireTaskRef(ref);
      let hit = null;
      try {
        // 注意：`listComments()` 只接受 ref（内部直接走 requireTaskRef），传对象会抛 TASK_NOT_FOUND ——
        // 而这里外面包着 try/catch（故意不阻断收口）⇒ 传错就**静默永不命中**（本轮实测踩到过）。统一传 identifier。
        hit = detectUntakenDelivery({ task, runs: store.listTaskRuns(task.identifier), comments: store.listComments(task.identifier) });
      } catch { hit = null; }
      if (!hit) return null;
      const sid = String(hit.run.sessionId ?? "");
      const body = `${UNTAKEN_COMMENT_MARKER}第 ${hit.run.attempt} 次尝试是**投递给执行会话**${sid ? ` ${sid.slice(0, 18)}…` : ""} 的，`
        + `但会话里没有交作业（没提交「待验收」，且该次开始后没有任何评论）⇒ 已按「${hit.reason}」收口。\n`
        + `⚠ 工作区可能已有未提交的改动：请先人工核对（打开执行会话看现场，或直接看工作目录 diff），再决定重派还是作废。`;
      try { store.addComment(task.id, { body }); } catch { /* ignore */ }
      try {
        store.recordTaskEvent(task.id, {
          type: "delivery_untaken", actor: "watchdog", to: task.status,
          detail: `投递到会话后未收尾：第 ${hit.run.attempt} 次尝试 ${hit.reason}${sid ? `（session ${sid.slice(0, 18)}…）` : ""}`,
          now: now ?? Date.now(),
        });
      } catch { /* ignore */ }
      return { run: hit.run, reason: hit.reason };
    },
    reclaimStaleClaim(ref, { now = null, heartbeatGapMs = DEFAULT_HEARTBEAT_GAP_MS, sessionState = undefined } = {}) {
      const task = store.requireTaskRef(ref);
      const state = store.taskClaimState(task, { now, heartbeatGapMs });
      if (!state.locked) return { reclaimed: false, reason: "not-claimed" };
      // 对齐 hermes `detect_stale_running`：**过期 且 心跳陈旧**才算失效——
      // 心跳新鲜即视为"执行侧仍在推进"，即便认领时间已过也先不回收。
      if (!(state.expired && state.stale)) return { reclaimed: false, reason: state.expired ? "heartbeat-fresh" : "claim-fresh" };
      // 执行侧仍活跃 → 暂不回收（下一次检查再试）
      const live = sessionState === undefined ? store.taskSessionState(task) : sessionState;
      if (live?.running) return { reclaimed: false, reason: "worker-alive", claim: state };
      const at = new Date(now ?? Date.now()).toISOString();
      const target = state.source && TEAM_WRITABLE_STATUSES.includes(state.source) ? state.source : (state.source || "todo");
      // FR-82：回收失效认领 = 本次尝试以「被回收」收场
      store.endTaskRun(task.identifier, { outcome: "reclaimed", summary: state.expired ? "认领过期被回收" : "心跳陈旧被回收", actor: "watchdog", now: now ?? Date.now() });
      db.prepare(
        "update tasks set status = ?, claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null, version = version + 1, updated_at = ? where id = ? and claim_lock = ?",
      ).run(target, at, task.id, state.lock);
      try { db.prepare("update team_tasks set status = 'cancelled', updated_at = ? where task_id = ? and status in ('open','running')").run(at, task.id); } catch { /* ignore */ }
      // FR-79/82 补口：这次收口若是「投递到会话但没交作业」，补一条可见留痕（判定只看 delivery.mjs）。
      // 必须排在下面那条「认领已回收」之前：先据事实判定，再写系统留痕。
      const untaken = (() => { try { return store.noteUntakenDelivery(task.identifier, { now: now ?? Date.now() }); } catch { return null; } })();
      try { store.addComment(task.id, { body: `认领已回收（${state.expired ? "认领过期" : "心跳陈旧"}${state.heartbeatAgeSeconds === null ? "" : `，心跳 ${state.heartbeatAgeSeconds}s 前`}）→ 退回「${target}」` }); } catch { /* ignore */ }
      try { store.recordAudit({ actor: "watchdog", action: "reclaim", target: task.identifier, allowed: true, reason: state.expired ? "claim-expired" : "heartbeat-stale" }); } catch { /* ignore */ }
      return { reclaimed: true, status: target, claim: state, untaken: untaken ? { attempt: untaken.run.attempt, reason: untaken.reason } : null };
    },
    /** 批量回收（看护/定时器用）：返回被回收的任务引用清单。 */
    reclaimStaleClaims({ projectId = undefined, now = null, heartbeatGapMs = DEFAULT_HEARTBEAT_GAP_MS } = {}) {
      const candidates = db.prepare("select identifier from tasks where claim_lock is not null and status = 'in_progress'").all().map((r) => r.identifier);
      const reclaimed = [];
      for (const ref of candidates) {
        const task = store.requireTaskRef(ref);
        if (projectId && task.projectId !== projectId) continue;
        const r = store.reclaimStaleClaim(ref, { now, heartbeatGapMs });
        if (r.reclaimed) reclaimed.push({ identifier: ref, status: r.status });
      }
      return reclaimed;
    },
    // ---------------- 无心跳在途卡的自愈（卡 `-294` · 需求 `R198`） ----------------
    /**
     * **在途状态**（只读、零写）：这张卡「到底有没有人在跑」的**可判读事实**。
     *
     * 为什么要有这一层（`R198` 的根因）：看板此前只有两个二元信号 ——
     * 「状态是不是 `in_progress`」（人设的）与「有没有人回话」（评论），
     * **中间那层「执行进程还活着吗」没人给** ⇒ 进程死了卡照样显示「进行中」。
     * 判据只用**在途尝试的心跳**（执行器每 30–45s 打一拍，见 `executor.HEARTBEAT_INTERVAL_MS`），
     * 与看护 `runInFlight()` 同一份口径。
     */
    inflightState(ref, { now = null, heartbeatGapMs = DEFAULT_HEARTBEAT_GAP_MS } = {}) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      const ts = now ?? Date.now();
      const run = typeof store.getCurrentRun === "function" ? store.getCurrentRun(task) : null;
      const claim = store.taskClaimState(task, { now: ts, heartbeatGapMs });
      const lastAt = run?.lastHeartbeatAt ?? run?.startedAt ?? null;
      const ageSeconds = lastAt ? Math.max(0, Math.round((ts - new Date(lastAt).getTime()) / 1000)) : null;
      const stale = ageSeconds === null ? null : ageSeconds * 1000 >= heartbeatGapMs;
      const executing = task.status === "in_progress";
      return {
        executing,
        hasRun: Boolean(run),
        attempt: run?.attempt ?? null,
        /** 本次尝试自己绑的会话（`null` ＝ 直跑路径：没有会话可依托，进程就在本机）。 */
        runSessionId: run?.sessionId ?? null,
        sessionId: run?.sessionId ?? task.sessionId ?? null,
        heartbeats: Number(run?.heartbeats ?? 0),
        lastHeartbeatAt: lastAt,
        heartbeatAgeSeconds: ageSeconds,
        heartbeatStale: stale,
        claimLocked: claim.locked,
        claimExpired: claim.expired,
        claimHeartbeatAgeSeconds: claim.heartbeatAgeSeconds,
        /** 有效租约：有人持着**且没过期** ⇒ 有人在管，轮不到自愈回收。 */
        leaseValid: Boolean(claim.locked && !claim.expired),
        /**
         * 「无心跳在途」：卡在「进行中」**且**挂着在途尝试，**但那次尝试的心跳已陈旧**
         * ⇒ 这一列上「看起来在跑」，其实没人真在跑。
         */
        unwatched: Boolean(executing && run && stale === true),
      };
    },
    /**
     * **无心跳在途卡**的自愈回收（卡 `-294` · 需求 `R198`）。
     *
     * 为什么既有 `reclaimStaleClaim()` 够不着：`reclaimStaleClaims()` 只扫
     * `claim_lock is not null` 的卡 ⇒ **「进行中」但没有认领锁**的卡永远扫不到。
     * 而「没有认领锁」正是 `exec-cli` 在**已在 `in_progress` 的卡上再派单**时留下的形状
     * （`claimForCliExecution` 此前只在「状态被推进」时才算认领）。
     * 真机现场：`-293`（2026-11-23 16:52 派单 → 17:03 进程中断 → 次日 11:37 仍在「进行中」/停滞 1148m）。
     *
     * 判定（**全部**成立才回收 —— 宁可晚回收，也绝不把活任务判死）：
     *   ① 卡在「进行中」；
     *   ② 存在一条 `running` 的尝试记录（= 有过派发 ⇒ 有「进程死过」的证据；**没有尝试记录的不动**）；
     *   ③ 该尝试的心跳已陈旧（沿用既有阈值 `DEFAULT_HEARTBEAT_GAP_MS` = 10 分钟）；
     *   ④ **没有有效租约**（认领锁为空或已过期）—— 有人持着没过期的租约 ⇒ 有人在管，轮不到我们；
     *   ⑤ 执行会话**不在运行**（`live.running !== true`）；
     *   ⑥ **进程不存在**：本次尝试要么根本没有会话可依托（直跑路径，进程就在本机），
     *      要么那条会话**已经不在宿主注册表里**（`live.live !== true`）。
     *      会话**还在**（`live=true`）只是暂时空闲 ⇒ **不在这里抢**：那可能是 agent 正在思考，
     *      交给既有的「认领到期」那条路（30 分钟）处置 —— 宁可晚回收，也绝不把活任务判死。
     *
     * 动作：**只改状态与留痕** —— 不删卡、不删证据、不删尝试记录（尝试只**闭合**，`outcome=reclaimed`，历史可回看）。
     */
    reclaimUnwatchedInflight(ref, { now = null, heartbeatGapMs = DEFAULT_HEARTBEAT_GAP_MS, sessionState = undefined, targetStatus = "todo" } = {}) {
      const task = store.requireTaskRef(ref);
      const ts = now ?? Date.now();
      if (task.status !== "in_progress") return { reclaimed: false, reason: "not-in-progress" };
      const inflight = store.inflightState(task, { now: ts, heartbeatGapMs });
      if (!inflight.hasRun) return { reclaimed: false, reason: "no-run" };
      if (inflight.heartbeatStale !== true) return { reclaimed: false, reason: "heartbeat-fresh" };
      if (inflight.leaseValid) return { reclaimed: false, reason: "lease-valid" };
      const live = sessionState === undefined
        ? store.taskSessionState(inflight.runSessionId ? { id: task.id, sessionId: inflight.runSessionId } : task)
        : sessionState;
      if (live?.running) return { reclaimed: false, reason: "worker-alive" };
      const sessionGone = !inflight.runSessionId || live?.live !== true;
      if (!sessionGone) return { reclaimed: false, reason: "session-alive" };
      const at = new Date(ts).toISOString();
      const age = inflight.heartbeatAgeSeconds;
      const mins = age == null ? null : Math.max(0, Math.round(age / 60));
      // 尝试记录**保留**（只闭合不删）：历史可回看，证据不丢。
      store.endTaskRun(task.identifier, { outcome: "reclaimed", summary: "执行进程已中断，已回收", actor: "watchdog", now: ts });
      db.prepare(
        "update tasks set status = ?, claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null, version = version + 1, updated_at = ? where id = ? and status = 'in_progress'",
      ).run(targetStatus, at, task.id);
      try { db.prepare("update team_tasks set status = 'cancelled', updated_at = ? where task_id = ? and status in ('open','running')").run(at, task.id); } catch { /* ignore */ }
      // FR-79/82 补口：这次收口若是「投递到会话但没交作业」，补一条可见留痕（判定只看 delivery.mjs）。
      const untaken = (() => { try { return store.noteUntakenDelivery(task.identifier, { now: ts }); } catch { return null; } })();
      const label = targetStatus === "todo" ? "可开工(todo)" : targetStatus;
      try {
        store.addComment(task.id, {
          body: `执行进程已中断，已回收 → 退回「${label}」`
            + `\n- 判据：第 ${inflight.attempt} 次尝试的最后心跳在 ${mins == null ? "?" : `${mins} 分钟`}前（阈值 ${Math.round(heartbeatGapMs / 60000)} 分钟）`
            + `，执行会话不在运行${live?.sessionId ? `（会话 ${String(live.sessionId).slice(0, 18)}…）` : ""} ⇒ 判定为「没人真在跑」`
            + `\n- 已保留本次尝试记录（outcome=reclaimed），**未删除任何卡、证据或评论**`
            + `\n- 工作区可能已有未提交的改动：请先人工核对（打开执行会话看现场，或直接看工作目录 diff），再决定重派还是作废`,
        });
      } catch { /* ignore */ }
      try { store.recordAudit({ actor: "watchdog", action: "reclaim", target: task.identifier, allowed: true, reason: "inflight-no-heartbeat", detail: `attempt=${inflight.attempt} heartbeatAgeSeconds=${age ?? "null"} target=${targetStatus}` }); } catch { /* ignore */ }
      try { store.recordTaskEvent(task.id, { type: "status_changed", from: "in_progress", to: targetStatus, actor: "watchdog", detail: "执行进程已中断，已回收（无心跳在途自愈）" }); } catch { /* ignore */ }
      return { reclaimed: true, status: targetStatus, inflight, untaken: untaken ? { attempt: untaken.run.attempt, reason: untaken.reason } : null };
    },
    /** 批量自愈回收（看护/定时器用）：只收「无心跳在途」的卡，返回被回收的任务引用清单。 */
    reclaimUnwatchedInflights({ projectId = undefined, now = null, heartbeatGapMs = DEFAULT_HEARTBEAT_GAP_MS } = {}) {
      const ts = now ?? Date.now();
      const candidates = db.prepare("select identifier from tasks where status = 'in_progress'").all().map((r) => r.identifier);
      const reclaimed = [];
      for (const ref of candidates) {
        const task = store.requireTaskRef(ref);
        if (projectId && task.projectId !== projectId) continue;
        const r = store.reclaimUnwatchedInflight(ref, { now: ts, heartbeatGapMs });
        if (r.reclaimed) reclaimed.push({ identifier: ref, status: r.status });
      }
      return reclaimed;
    },
    // ---------------- 失败会计与熔断（FR-78） ----------------
    /**
     * 记录一次**非成功**（派发失败 / 超时 / 崩溃 / 团队回报失败）。
     * 所有非成功路径都必须走这里，保证 `consecutive_failures` 一致；**成功才清零**。
     * 阈值优先级照抄 hermes：`tasks.max_retries` > 调用方 `limit` > `DEFAULT_FAILURE_LIMIT`。
     * 配额/鉴权类错误**立即熔断**（重试不会让配额回来）。
     * 返回 `{tripped, failures, effectiveLimit, limitSource, quota}`。
     */
    recordTaskFailure(ref, { error = "", outcome = "failed", limit = null, now = null, releaseClaim = true } = {}) {
      const task = store.requireTaskRef(ref);
      const at = new Date(now ?? Date.now()).toISOString();
      const msg = String(error ?? "").slice(0, 500);
      const failures = Number(task.consecutiveFailures ?? 0) + 1;
      const override = task.maxRetries ?? null;
      const effectiveLimit = override != null ? Number(override) : (limit != null ? Number(limit) : DEFAULT_FAILURE_LIMIT);
      const limitSource = override != null ? "task" : (limit != null ? "caller" : "default");
      const quota = QUOTA_AUTH_ERROR_RE.test(msg);
      const tripped = quota || failures >= effectiveLimit;
      if (tripped) {
        // 熔断：先记计数与原因，再走 FR-80 的统一受阻入口（配额类 → capability，其它 → transient）
        db.prepare("update tasks set consecutive_failures = ?, last_failure_error = ?, version = version + 1, updated_at = ? where id = ?").run(failures, msg, at, task.id);
        try { db.prepare("update team_tasks set status = 'failed', updated_at = ? where task_id = ? and status in ('open','running')").run(at, task.id); } catch { /* ignore */ }
        // FR-82：先按**失败口径**闭合尝试（blockTask 之后还会补一条"受阻"事件）
        store.endTaskRun(task.identifier, { outcome, summary: msg, error: msg, actor: "watchdog", now: now ?? Date.now() });
        store.blockTask(task.identifier, { kind: quota ? "capability" : "transient", reason: msg, actor: "watchdog", now: now ?? Date.now() });
        try {
          store.addComment(task.id, {
            body: `执行失败已熔断（第 ${failures} 次，阈值 ${effectiveLimit}${limitSource === "task" ? " · 任务级" : ""}${quota ? " · 配额/鉴权类，不重试" : ""}）→ 置「受阻」并停止自动重试。${msg ? `\n原因：${msg}` : ""}`,
          });
        } catch { /* ignore */ }
        try { store.recordAudit({ actor: "watchdog", action: "gave-up", target: task.identifier, allowed: false, reason: quota ? "quota-or-auth" : "failure-limit", detail: `failures=${failures}/${effectiveLimit}` }); } catch { /* ignore */ }
      } else {
        db.prepare(
          `update tasks set consecutive_failures = ?, last_failure_error = ?${releaseClaim ? ", claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null" : ""}, version = version + 1, updated_at = ? where id = ?`,
        ).run(failures, msg, at, task.id);
        try { db.prepare("update team_tasks set status = 'failed', updated_at = ? where task_id = ? and status in ('open','running')").run(at, task.id); } catch { /* ignore */ }
        // FR-82：非熔断的失败同样要闭合尝试（照实记 outcome，供"按尝试看历史"用）
        store.endTaskRun(task.identifier, { outcome, summary: msg, error: msg, actor: "watchdog", now: now ?? Date.now() });
      }
      store.recordTaskEvent(task.id, { type: "failure_recorded", to: quota ? "capability" : "transient", actor: "watchdog", detail: `第 ${failures}/${effectiveLimit} 次非成功：${msg || "(无原因)"}`, now: now ?? Date.now() });
      return { tripped, failures, effectiveLimit, limitSource, quota, task: store.getTaskById(task.id) };
    },
    /** 成功即清零（FR-78）；成功 = 产出已提交待验收（含团队回报完成）。 */
    markTaskSucceeded(ref, { now = null, summary = null } = {}) {
      const task = store.requireTaskRef(ref);
      const at = new Date(now ?? Date.now()).toISOString();
      // FR-80：复发计数/阻断类型/人工兜底标记**只在成功时清零**
      db.prepare("update tasks set consecutive_failures = 0, last_failure_error = null, last_success_at = ?, block_kind = null, block_recurrences = 0, triage_at = null, blocked_at = null, version = version + 1, updated_at = ? where id = ?").run(at, at, task.id);
      try {
        const labels = (store.getTaskById(task.id).labels || []).filter((l) => l !== TRIAGE_LABEL);
        db.prepare("update tasks set labels = ? where id = ?").run(JSON.stringify(labels), task.id);
      } catch { /* ignore */ }
      // FR-82：成功 = 本次尝试的终态；事件流追加（"完成"仍需人确认，这一步只记成功会计）
      // 卡 `-259`（R184）：摘要承载**执行方结论**（调用方给什么记什么）；没给就如实写「执行方未回写摘要」。
      // 记账这件事本身仍由下面的 `consecutive_failures = 0` 落库 + `run_ended` 事件承担，信息不丢。
      store.endTaskRun(task.identifier, { outcome: "success", summary: normalizeRunSummary(summary), actor: "system", now: now ?? Date.now() });
      return store.getTaskById(task.id);
    },
    /**
     * FR-80：**置"受阻"的唯一入口**（带类型 + 复发升级）。
     * `dependency` 走"回到待执行等父任务"；其它类型进入受阻，同因复发达阈值 → 人工兜底。
     */
    blockTask(ref, { kind = null, reason = null, actor = "system", now = null, route: routeMode = "wait" } = {}) {
      const task = store.requireTaskRef(ref);
      if (kind !== null && !BLOCK_KINDS.includes(kind)) throw invalidField("kind", `阻断类型必须是 ${BLOCK_KINDS.join(" / ")} 之一，或 null`);
      if (!BLOCK_ROUTES.includes(routeMode)) throw invalidField("route", `route 必须是 ${BLOCK_ROUTES.join(" / ")} 之一`);
      const at = new Date(now ?? Date.now()).toISOString();
      const route = routeBlock({ kind, reason, prevKind: task.blockKind ?? null, prevRecurrences: task.blockRecurrences ?? 0 });
      // FR-83 红线③：评审门走 `hold` —— 依赖未就绪但**必须保持受阻**（等上游整改 + 评审通过），
      // 不能按 FR-80 的默认 `wait` 回落到"可开工"，否则下游会被执行循环直接派发。
      if (routeMode === "hold") route.status = "blocked";
      const triageAt = route.triage ? at : null;
      db.prepare(
        `update tasks set status = ?, block_kind = ?, block_recurrences = ?, triage_at = ?, blocked_at = ?,
              claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null,
              version = version + 1, updated_at = ? where id = ?`,
      ).run(route.status, kind, route.recurrences, triageAt,
        // FR-79：首次受阻时间保留（"卡在受阻 N 分钟"从第一次受阻算起）；dependency 回待执行 → 清空
        route.status === "blocked" ? (task.blockedAt ?? at) : null, at, task.id);
      if (route.triage) {
        try {
          const labels = store.getTaskById(task.id).labels || [];
          if (!labels.includes(TRIAGE_LABEL)) db.prepare("update tasks set labels = ? where id = ?").run(JSON.stringify([...labels, TRIAGE_LABEL]), task.id);
        } catch { /* ignore */ }
      }
      const kindLabel = kind ? `类型=${kind}` : "类型=未分类";
      const body = route.triage
        ? `阻断循环检测：同因重复阻断 ${route.recurrences} 次（阈值 ${BLOCK_RECURRENCE_LIMIT}）→ 已转「人工兜底」。${kindLabel}${reason ? `\n原因：${reason}` : ""}`
        : route.eventKind === "dependency_wait"
        ? `依赖未就绪 → 回到「可开工」等待父任务完成（不进人工受阻队列）。${reason ? `\n原因：${reason}` : ""}`
        : `已置「受阻」。${kindLabel}${route.recurrences > 1 ? `（同因第 ${route.recurrences} 次）` : ""}${reason ? `\n原因：${reason}` : ""}`;
      try { store.addComment(task.id, { body }); } catch { /* ignore */ }
      try { store.recordAudit({ actor, action: route.triage ? "triage" : "block", target: task.identifier, allowed: route.triage, reason: route.eventKind, detail: `${kindLabel} recurrences=${route.recurrences}` }); } catch { /* ignore */ }
      // FR-82：本次尝试以「受阻」收场 + 事件流留痕（诊断/通知据此判断终态）
      store.endTaskRun(task.identifier, { outcome: "blocked", summary: reason ?? kindLabel, actor, now: at ? new Date(at).getTime() : null });
      store.recordTaskEvent(task.id, { type: "blocked", to: route.status, actor, detail: `${kindLabel} recurrences=${route.recurrences}${route.triage ? "（人工兜底）" : ""}`, now: at ? new Date(at).getTime() : null });
      return { task: store.getTaskById(task.id), route: { ...route, kind } };
    },
    /** 人工显式重跑：清计数 + 记 `requeued_at`（用于放宽"近期成功窗口"）。 */
    resetTaskFailures(ref, { now = null } = {}) {
      const task = store.requireTaskRef(ref);
      const at = new Date(now ?? Date.now()).toISOString();
      db.prepare("update tasks set consecutive_failures = 0, last_failure_error = null, requeued_at = ?, version = version + 1, updated_at = ? where id = ?").run(at, at, task.id);
      return store.getTaskById(task.id);
    },
    /**
     * 派发前置守卫（FR-78）：返回 null（可派发）或原因字符串。
     * - `circuit-open`：连续失败已达阈值（不自动重试）
     * - `quota-blocked`：上次失败是配额/鉴权类（不重试）
     * - `recent-success`：窗口内已成功且之后无人工重跑（防抖动/防重复产出）
     */
    dispatchGuard(ref, { limit = null, successWindowMs = DEFAULT_SUCCESS_WINDOW_MS, now = null } = {}) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      const ts = now ?? Date.now();
      const override = task.maxRetries ?? null;
      const effectiveLimit = override != null ? Number(override) : (limit != null ? Number(limit) : DEFAULT_FAILURE_LIMIT);
      const failures = Number(task.consecutiveFailures ?? 0);
      // 配额/鉴权类优先（照抄 hermes：重试不会让配额回来，与计数无关）
      if (QUOTA_AUTH_ERROR_RE.test(String(task.lastFailureError ?? ""))) return "quota-blocked";
      if (failures >= effectiveLimit) return "circuit-open";
      if (task.lastSuccessAt) {
        const okAt = new Date(task.lastSuccessAt).getTime();
        const requeuedAt = task.requeuedAt ? new Date(task.requeuedAt).getTime() : 0;
        // 同毫秒视为"人工重跑优先"（重跑发生在成功之后），避免同 ms 竞态误判
        if (Number.isFinite(okAt) && ts - okAt < successWindowMs && requeuedAt < okAt) return "recent-success";
      }
      return null;
    },
    recordTaskExecutionFailure(ref, { evidence = "", kind = "transient", error = null, count = true } = {}) {
      const task = store.requireTaskRef(ref);
      const at = nowIso();
      // 「结构字段里的原因」优先取 `error`（执行器传 stderr/stdout 尾段），没有才退回 `evidence`。
      const msg = String(error ?? evidence ?? "").slice(0, 500);
      if (evidence) store.addComment(task.id, { body: `执行失败：${evidence}` });
      // FR-82：人工标记失败 = 本次尝试以失败收场（再走 FR-80 的统一受阻入口）
      store.endTaskRun(task.identifier, { outcome: "failed", summary: evidence || "人工标记失败", error: msg || null, actor: "human" });
      // FR-78 记账（2026-10-26 修 · 运行期发现）：本入口此前**不写** `consecutive_failures` / `last_failure_error`，
      // 而 **CLI 执行器真跑失败走的正是这里**（`executor.mjs#executeTaskWithCli` 的失败分支）⇒ 三个下游同时瞎：
      //   ① 熔断诊断（`diagnostics.mjs` 连续失败 / 配额类）读不到数；
      //   ② `dispatchGuard` 的 `quota-blocked` 分支永不触发（`last_failure_error` 恒空）；
      //   ③ 用户可见的受阻原因（`api.mjs` 读 `task.lastFailureError`）为空 —— 卡「受阻」却不写为什么。
      // 上游注释（`recordTaskFailure` 头）早已声明「所有非成功路径都必须走这里保证计数一致」⇒ 本入口是漏网路径。
      if (count) {
        db.prepare("update tasks set consecutive_failures = consecutive_failures + 1, last_failure_error = ?, version = version + 1, updated_at = ? where id = ?")
          .run(msg, at, task.id);
        store.recordTaskEvent(task.id, { type: "failure_recorded", to: kind, actor: "executor", detail: msg || "(无原因)", now: Date.now() });
      }
      // FR-80：人工「标记失败」也走统一受阻入口（默认 transient；复发同样会升级到人工兜底）
      const r = store.blockTask(task.identifier, { kind, reason: evidence || msg || "人工标记失败", actor: "human" });
      // 释放该任务的活跃团队锁（否则一直锁着，循环永久跳过；重试才可再派发）
      db.prepare("update team_tasks set status = 'failed', updated_at = ? where task_id = ? and status in ('open','running')").run(nowIso(), task.id);
      return r.task;
    },
    submitTaskForReview(ref, { comment = "", summary = null } = {}) {
      // FR-83：提交待验收 = 请求评审（从这里进评审一等流程）
      // 卡 `-259`（R184）：`summary` 一路透传，最终落到 `run.summary`（执行方结论，不是记账文案）
      return store.requestReview(ref, { comment, summary, actor: "team" }).task;
    },
    // ---------------- 评审流程（FR-83） ----------------
    /**
     * 缺省评审者（卡 `-244` / 需求 `R178`）：项目团队模板里含 `review` 的角色名。
     *
     * 为什么要有：`requestReview` 不传 reviewer 时原来一律留空，而 `detectReviewDeadlock`
     * 对「reviewer 为空且超过阈值」**必然**产出 `unassigned` 死锁（`review.mjs:73-79`）——
     * 即「待验收」只要没人手填评审者就注定变高危诊断。真机里 8 张卡 reviewer 全空、
     * vibe-5/6 挂 37 分钟，就是这条的产物。
     * 找不到 review 角色（或项目没配团队模板）⇒ 仍返回 null，**旧行为一字不变**。
     */
    pickDefaultReviewer(projectId) {
      try {
        const roles = store.getProjectSettings(projectId)?.teamTemplate?.roles;
        const norm = (name) => String(name ?? "").trim().toLowerCase();
        if (Array.isArray(roles)) {
          const hit = roles.map((r) => norm(r?.role ?? r)).find((n) => n.includes("review"));
          if (hit) return hit;
        } else if (roles && typeof roles === "object") {
          const hit = Object.keys(roles).map(norm).find((n) => n.includes("review"));
          if (hit) return hit;
        }
      } catch { /* 项目设置读不到 ⇒ 不指派，保持旧行为 */ }
      return null;
    },
    /**
     * 请求评审（FR-83 的一等流程）：进「待验收」+ **指派评审者** + 记下**来源列**（返工退回哪一列）。
     * 释放实现认领（FR-77）；执行成功照 FR-78 记账；事件流写 `review_requested`。
     */
    requestReview(ref, { reviewer = null, dependsOn = null, comment = "", summary = null, actor = "team", now = null } = {}) {
      const task = store.requireTaskRef(ref);
      const at = new Date(now ?? Date.now()).toISOString();
      // 卡 `-244`（R178）：显式传了的优先；没传就按项目团队模板补一个评审角色，
      // 否则「待验收」必然在阈值后变成 `unassigned` 评审死锁。
      const assigned = reviewer ?? store.pickDefaultReviewer(task.projectId);
      // 来源列：第一次提交时记下当前列；返工后重提则**沿用**上次来源列（保证返工总回同一实现列）
      const source = task.status === "in_review"
        ? (task.reviewSourceStatus ?? "in_progress")
        : (REVIEW_SOURCE_STATUSES.includes(task.status) ? task.status : "in_progress");
      db.prepare(
        `update tasks set status = 'in_review', review_state = 'pending', reviewer = coalesce(?, reviewer),
              review_requested_at = ?, review_source_status = ?,
              review_depends_on = case when ? is null then review_depends_on else ? end,
              claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null,
              version = version + 1, updated_at = ? where id = ?`,
      ).run(assigned, at, source, dependsOn, dependsOn, at, task.id);
      if (comment) store.addComment(task.id, { body: comment });
      // 卡 `-259`（R184）：摘要优先级 = 调用方显式给 > 本次评论首行 > 最近一条结构化证据的 verdict 首句。
      // 三级都没有 ⇒ 交给 `normalizeRunSummary` 写「执行方未回写摘要」（不伪造）。
      let runSummary = summary;
      if (!runSummary && String(comment ?? "").trim() !== "") {
        runSummary = String(comment).split("\n").map((line) => line.trim()).find((line) => line !== "") ?? null;
      }
      if (!runSummary) {
        try { runSummary = store.latestTaskEvidence(task.identifier)?.verdict ?? null; } catch { runSummary = null; }
      }
      store.markTaskSucceeded(task.identifier, { summary: runSummary }); // FR-78：产出已提交待验收 = 本次执行成功
      // 卡 `-245`（R178）：已经在「待验收」再点一次，是同态迁移 —— 不写空转事件
      // （真机 8 卡攒了 16 条 `in_review→in_review`，纯日志噪音）。`review_requested` 照写，动作本身要留痕。
      if (task.status !== "in_review") {
        store.recordTaskEvent(task.id, { type: "status_changed", from: task.status, to: "in_review", actor });
      }
      store.recordTaskEvent(task.id, { type: "review_requested", to: "in_review", actor, detail: `${assigned ? `指派评审者 ${assigned}` : "未指派评审者"}·来源列 ${source}${comment ? `｜${comment}` : ""}` });
      const next = store.getTaskById(task.id);
      if (!assigned) {
        try { store.addComment(task.id, { body: `待评审（未指派评审者）：${REVIEW_IDLE_MS / 60000} 分钟无人处理将产出「评审死锁」诊断。` }); } catch { /* ignore */ }
      }
      return { task: next, review: { state: next.reviewState, reviewer: next.reviewer, sourceStatus: source, round: next.reviewRound }, deadlock: detectReviewDeadlock(store, next) };
    },
    /**
     * 请求返工（FR-83）：**退回来源列**（不得退成"实现"以外的错列）+ 返工说明 + 轮次 +1。
     * 释放认领让执行侧重新接手；事件流写 `changes_requested`。
     */
    requestChanges(ref, { comment = "", actor = "reviewer", now = null } = {}) {
      const task = store.requireTaskRef(ref);
      if (task.status !== "in_review") {
        throw new TbError("REVIEW_NOT_PENDING", `任务不在「待验收」，无法请求返工（当前 ${task.status}）`, { identifier: task.identifier, status: task.status });
      }
      const at = new Date(now ?? Date.now()).toISOString();
      const target = reviewReturnStatus(task.reviewSourceStatus);
      const round = Number(task.reviewRound ?? 0) + 1;
      db.prepare(
        `update tasks set status = ?, review_state = 'changes_requested', review_round = ?,
              review_requested_at = null, claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null,
              version = version + 1, updated_at = ? where id = ?`,
      ).run(target, round, at, task.id);
      store.recordTaskEvent(task.id, { type: "status_changed", from: "in_review", to: target, actor });
      store.recordTaskEvent(task.id, { type: "changes_requested", from: "in_review", to: target, actor, detail: `第 ${round} 轮返工${comment ? `｜${comment}` : ""}` });
      store.addComment(task.id, {
        body: `评审未通过 → **退回「${target}」**并请求返工（第 ${round} 轮）。${comment ? `\n返工说明：${comment}` : ""}\n（返工只回来源列；下游仍保持受阻，等评审通过才解锁）`,
      });
      try { store.recordAudit({ actor, action: "review-changes", target: task.identifier, allowed: true, reason: "review-not-passed", detail: `round=${round} → ${target}` }); } catch { /* ignore */ }
      return { task: store.getTaskById(task.id), returnedTo: target, round };
    },
    /**
     * 评审通过（FR-83）：只记"评审态=通过"，**保持「待验收」**——红线：完成只能人确认，评审通过不自动置 done。
     */
    approveReview(ref, { comment = "", actor = "reviewer", now = null } = {}) {
      const task = store.requireTaskRef(ref);
      if (task.status !== "in_review") {
        throw new TbError("REVIEW_NOT_PENDING", `任务不在「待验收」，无法评审通过（当前 ${task.status}）`, { identifier: task.identifier, status: task.status });
      }
      const at = new Date(now ?? Date.now()).toISOString();
      const round = Number(task.reviewRound ?? 0);
      db.prepare("update tasks set review_state = 'approved', review_requested_at = null, version = version + 1, updated_at = ? where id = ?").run(at, task.id);
      store.recordTaskEvent(task.id, { type: "review_approved", to: "approved", actor, detail: `评审通过（第 ${round} 轮）${comment ? `｜${comment}` : ""}` });
      store.addComment(task.id, { body: `评审通过（第 ${round} 轮）。${comment ? `\n结论：${comment}\n` : ""}**仍需人工确认后置「完成」**（红线：完成只能人确认，执行侧与评审侧都不得置 done）。` });
      try { store.recordAudit({ actor, action: "review-approved", target: task.identifier, allowed: true, reason: "review-passed", detail: `round=${round}` }); } catch { /* ignore */ }
      return { task: store.getTaskById(task.id), needsHumanConfirmation: true, round };
    },
    /** 评审队列（FR-83）：默认列出全部「待验收」任务；可按 review_state 过滤。 */
    listReviews(projectId, { state = null } = {}) {
      const tasks = store.listTasks({ projectId, status: "in_review" });
      return tasks
        .filter((t) => (state ? (t.reviewState ?? "pending") === state : true))
        .map((t) => ({ ...t, deadlock: detectReviewDeadlock(store, t) }))
        .sort((a, b) => String(a.reviewRequestedAt ?? a.updatedAt).localeCompare(String(b.reviewRequestedAt ?? b.updatedAt)));
    },
    retryTaskExecution(ref) {
      const task = store.requireTaskRef(ref);
      // 保留 session_id：派发前要据此判断"原执行会话是否仍在执行"（防重复下发）。
      // 需要显式解绑请用 releaseTaskAssignment（释放归属）。
      // FR-78：人工显式重跑 → 记 `requeued_at`（放宽"近期成功窗口"）并清零失败计数。
      // FR-80：人工介入 → 撤下「人工兜底」标记（人已看过），但**复发计数绝不清零**——
      // 清零正是 hermes 注释警告的"失忆"，会让"阻断→重跑→再阻断"无限循环且永远不升级。
      db.prepare("update tasks set status = 'todo', claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null, consecutive_failures = 0, last_failure_error = null, requeued_at = ?, triage_at = null, blocked_at = null, version = version + 1, updated_at = ? where id = ?").run(nowIso(), nowIso(), task.id);
      // FR-82：人工重跑 = 上一次尝试作废（若还挂着），并追加事件
      store.endTaskRun(task.identifier, { outcome: "cancelled", summary: "人工退回待办（重新派发）", actor: "human" });
      store.recordTaskEvent(task.id, { type: "requeued", from: task.status, to: "todo", actor: "human", detail: "人工退回待办（重新派发）" });
      try {
        const labels = (store.getTaskById(task.id).labels || []).filter((l) => l !== TRIAGE_LABEL);
        db.prepare("update tasks set labels = ? where id = ?").run(JSON.stringify(labels), task.id);
      } catch { /* ignore */ }
      // 释放该任务的活跃团队锁（否则"退回待办"后循环仍会因任务级锁跳过，永远不再派发）
      db.prepare("update team_tasks set status = 'cancelled', updated_at = ? where task_id = ? and status in ('open','running')").run(nowIso(), task.id);
      return store.getTaskById(task.id);
    },
    releaseTaskAssignment(ref) {
      const task = store.requireTaskRef(ref);
      db.prepare("update tasks set session_id = null, claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null, version = version + 1, updated_at = ? where id = ?").run(nowIso(), task.id);
      // FR-82：释放归属 = 尝试终止（避免留下永远 running 的孤儿尝试）
      store.endTaskRun(task.identifier, { outcome: "released", summary: "人工释放归属", actor: "human" });
      store.recordTaskEvent(task.id, { type: "released", actor: "human", detail: "释放执行归属" });
      return store.getTaskById(task.id);
    },
    // ---------------- 可操作诊断（FR-79） ----------------
    /**
     * 落库一批诊断（**诊断的唯一写入口**，规则在 `src/core/diagnostics.mjs`）：
     * - 同一 `(task, kind)` 只留一行：问题仍在 → `count + 1` / `last_seen_at` 前进（不重复刷屏）；
     *   曾经消解过又重新出现 → 计数重开（`count = 1`，`first_seen_at` 重置）
     * - 本次**未产出**的活跃行 → 写 `resolved_at`（问题消失即**自动消解**）
     * `minGapMs`（默认 60s）：看板轮询会反复评估同一问题，此窗口内的重复评估**只刷新文案、不再加计数**
     * —— 让 `count` 表示"问题出现的次数（分钟粒度合并）"，而不是"被轮询了几次"。
     * 返回 `{ active, resolved }`（active 已按严重度排序）。
     */
    saveTaskDiagnostics(ref, diagnostics = [], { now = null, minGapMs = 60 * 1000 } = {}) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      const ts = now ?? Date.now();
      const at = new Date(ts).toISOString();
      const existing = db.prepare("select * from task_diagnostics where task_id = ?").all(task.id).map(rowToDiagnostic);
      const byKind = new Map(existing.map((d) => [d.kind, d]));
      const upsert = db.prepare(
        `update task_diagnostics set severity = ?, title = ?, detail = ?, suggested = ?, actions = ?,
              count = ?, first_seen_at = ?, last_seen_at = ?, resolved_at = null, version = version + 1 where id = ?`,
      );
      const insert = db.prepare(
        `insert into task_diagnostics (id, task_id, kind, severity, title, detail, suggested, actions, count, first_seen_at, last_seen_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const active = [];
      for (const d of diagnostics) {
        if (!d?.kind) continue;
        const prev = byKind.get(d.kind);
        const stillActive = Boolean(prev && !prev.resolvedAt);
        const tooSoon = stillActive && (ts - new Date(prev.lastSeenAt).getTime()) < minGapMs;
        const count = stillActive ? (tooSoon ? prev.count : prev.count + 1) : 1;
        const firstSeenAt = stillActive ? prev.firstSeenAt : at;
        const lastSeenAt = tooSoon ? prev.lastSeenAt : at;
        const actions = JSON.stringify(d.actions ?? []);
        // 同一分钟内、内容也没变的重复评估 → 不写库（避免轮询制造无意义写入与版本号膨胀）
        if (prev && tooSoon && prev.severity === d.severity && prev.title === d.title && prev.detail === (d.detail ?? "") && JSON.stringify(prev.actions) === actions) {
          active.push({ ...d, taskId: task.id, taskIdentifier: task.identifier, taskTitle: task.title, count, firstSeenAt, lastSeenAt, resolvedAt: null });
          continue;
        }
        if (prev) upsert.run(d.severity, d.title, d.detail ?? "", d.suggested ?? null, actions, count, firstSeenAt, lastSeenAt, prev.id);
        else insert.run(randomUUID(), task.id, d.kind, d.severity, d.title, d.detail ?? "", d.suggested ?? null, actions, count, firstSeenAt, lastSeenAt);
        active.push({ ...d, taskId: task.id, taskIdentifier: task.identifier, taskTitle: task.title, count, firstSeenAt, lastSeenAt, resolvedAt: null });
      }
      const activeKinds = new Set(active.map((d) => d.kind));
      const resolved = [];
      const resolveSql = db.prepare("update task_diagnostics set resolved_at = ?, last_seen_at = ?, version = version + 1 where id = ?");
      for (const d of existing) {
        if (activeKinds.has(d.kind) || d.resolvedAt) continue;
        resolveSql.run(at, at, d.id);
        resolved.push({ kind: d.kind, resolvedAt: at, count: d.count });
      }
      const rank = { high: 3, medium: 2, low: 1 };
      active.sort((a, b) => (rank[b.severity] - rank[a.severity]) || a.kind.localeCompare(b.kind));
      return { active, resolved };
    },
    /** 读诊断（默认只读活跃项；`includeResolved` 带历史，供详情回溯）。 */
    listTaskDiagnostics(ref, { includeResolved = false } = {}) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      const rows = db.prepare("select * from task_diagnostics where task_id = ? order by rowid").all(task.id).map(rowToDiagnostic);
      const list = includeResolved ? rows : rows.filter((d) => !d.resolvedAt);
      const rank = { high: 3, medium: 2, low: 1 };
      return list
        .map((d) => ({ ...d, taskIdentifier: task.identifier, taskTitle: task.title }))
        .sort((a, b) => (rank[b.severity] - rank[a.severity]) || a.kind.localeCompare(b.kind));
    },
    /**
     * 人工忽略一条诊断（FR-79 / FR-76）：写**忽略留痕评论**（原文可回溯）+ 标记 `resolved_at`/`dismissed_at`。
     * 规则侧据此停止产出（见 `diagnostics.dismissedKinds`），直到出现**更新的进展评论**。
     */
    dismissTaskDiagnostic(ref, kind, { actor = "human", note = null, now = null } = {}) {
      const task = store.requireTaskRef(ref);
      const at = new Date(now ?? Date.now()).toISOString();
      const row = db.prepare("select * from task_diagnostics where task_id = ? and kind = ?").get(task.id, String(kind));
      const body = `已忽略诊断「${kind}」：${row?.title ?? "（无记录）"}（人工决策${note ? `：${note}` : ""}）`;
      store.addComment(task.id, { body });
      if (row) db.prepare("update task_diagnostics set resolved_at = ?, dismissed_at = ?, version = version + 1 where id = ?").run(at, at, row.id);
      try { store.recordAudit({ actor, action: "diagnostic-dismiss", target: task.identifier, allowed: true, reason: String(kind) }); } catch { /* ignore */ }
      return { dismissed: true, kind: String(kind), identifier: task.identifier, hadRecord: Boolean(row) };
    },
    // ---------------- 尝试记录与事件流（FR-82） ----------------
    /** 全库单调事件游标（**FR-81 的推送游标**就是它；独立计数表，任务删除也不回收已发号）。 */
    nextEventCursor() {
      db.prepare("insert into event_cursor (id, value) values (1, 1) on conflict(id) do update set value = value + 1").run();
      return Number(db.prepare("select value from event_cursor where id = 1").get()?.value ?? 0);
    },
    /**
     * 追加一条任务事件（**追加式**，供看护 / 通知 / 详情共同消费——不各自造数）。
     * 事件写失败不阻断主流程（返回 null），保证生命周期方法不被可观测性拖垮。
     */
    /**
     * FR-111（卡 `-195`）：**进了「待验收」就视为已发起评审** —— 补 `review_requested_at`。
     *
     * 为什么要兜底：`requestReview` 会写这个字段，但「看板点下一列」/ 团队回流 / 执行侧置待验收
     * 这三条路径都只改 `status`，于是出现「卡在待验收列、却没有任何人被请求评审」——
     * `-193` 快照实测 16 张里 10 张如此（中位滞留 148.4h）。
     *
     * 三条纪律：
     * 1. **幂等**：已有值不覆盖（首次提交时间才是度量口径，M1 全靠它）。
     * 2. **不涨 version**：这是同一次逻辑写入的记账字段；涨了会破坏调用方 `expectedVersion` 语义。
     * 3. **不改 `review_state`**：置 `pending` 是「显式请求评审」的动作语义（会释放认领、记来源列），
     *    混用会把「人点下一列」变成「重设评审轮次」。
     */
    markReviewRequested(taskId, at = nowIso()) {
      if (!taskId) return null;
      try {
        db.prepare("update tasks set review_requested_at = ? where id = ? and (review_requested_at is null or review_requested_at = '')").run(at, taskId);
        return at;
      } catch { return null; }
    },
    /**
     * 交付物证据（FR-106 / 卡 `-197`）：**门在落库前** —— 四字段缺一个就整笔拒绝（`EVIDENCE_INCOMPLETE`），
     * 不留半条记录。`refs_state` 由调用方给定的 `resolve` 决定（不给则 `unchecked`）：解不开的
     * `artifact_refs` 永远不许被当作"已校验通过"。
     */
    /**
     * 写一条交付物证据（FR-106 的唯一落库点：MCP `card_evidence_submit` 与 HTTP `POST /api/tasks/:ref/evidence` 都走这里）。
     *
     * 三条口径（0-B-b 卡 `-239`）：
     *   ① **四字段硬门**在事务前 —— 缺一即 `EVIDENCE_INCOMPLETE`，零落库（既有行为，不改）；
     *   ② **核验 root 绑 `project.workspacePath`** —— 不传 `resolve` 时用项目工作区，**不用 `process.cwd()`**
     *      （MCP 子进程的 cwd 是客户端目录，拿它核验等于核到别的仓库）；
     *   ③ **同指纹幂等** —— 同一张卡上 `evidenceHash` 相同 ⇒ 返回首次那条，不增行。
     */
    addTaskEvidence(ref, input = {}) {
      const task = store.requireTaskRef(ref);
      const problems = evidenceProblems(input);
      if (problems.length) {
        throw new TbError("EVIDENCE_INCOMPLETE", `交付物证据四字段不全：${problems.map((p) => p.field).join(", ")}`, { identifier: task.identifier, problems });
      }
      const artifacts = (Array.isArray(input.artifacts) ? input.artifacts : []).map((a) => String(a).trim()).filter(Boolean);
      const refs = normalizeArtifactRefs(input.artifactRefs);
      // 核验器：调用方给就用调用方的（测试注入），否则**必须**按项目工作区建。
      let resolver = input.resolve;
      if (typeof resolver !== "function") {
        const project = store.getProject(task.projectId);
        resolver = makeResolver({ root: project?.workspacePath ?? null });
      }
      const verified = verifyArtifactRefs(refs, resolver);
      const verdict = String(input.verdict).trim();
      const deviation = String(input.deviation ?? "").trim();
      const boundary = String(input.boundary ?? "").trim();
      const evidenceHash = evidenceFingerprint({ verdict, deviation, boundary, artifacts, refs });
      const existing = db.prepare("select * from task_evidence where task_id = ? and evidence_hash = ? order by created_at, rowid limit 1").get(task.id, evidenceHash);
      if (existing) return { ...rowToTaskEvidence(existing), deduped: true };
      const id = randomUUID();
      const at = nowIso();
      db.prepare(
        `insert into task_evidence (id, task_id, verdict, deviation, boundary, artifacts, artifact_refs, refs_state, evidence_hash, actor, task_version, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, task.id, verdict, deviation, boundary,
        JSON.stringify(artifacts), JSON.stringify(refs), verified.state, evidenceHash,
        String(input.actor ?? "agent"), Number(task.version), at);
      return { ...store.getTaskEvidenceById(id), deduped: false };
    },
    getTaskEvidenceById(id) {
      const row = db.prepare("select * from task_evidence where id = ?").get(id);
      return row ? rowToTaskEvidence(row) : null;
    },
    listTaskEvidence(ref) {
      const task = store.requireTaskRef(ref);
      return db.prepare("select * from task_evidence where task_id = ? order by created_at, rowid").all(task.id).map(rowToTaskEvidence);
    },
    /**
     * 登记 agent 身份（FR-108 / 0-B-b）—— **进程级本地身份**，不是鉴权。
     *
     * 幂等：同一个 `id` 再登记**复用已有行**（不新建、不换 id），只补空字段。
     * `tokenHash` 只落接口位：stdio MCP 没有鉴权通道，**本轮不宣称鉴权生效**。
     */
    registerAgent(input = {}) {
      const declared = typeof input.id === "string" ? input.id.trim() : "";
      const id = declared !== "" ? declared : `anon-${randomUUID()}`;
      const existing = db.prepare("select * from agents where id = ?").get(id);
      const at = nowIso();
      if (existing) {
        // 只补空字段，不覆盖已登记的值（否则重启时传不同 display_name 会把历史身份改掉）。
        db.prepare("update agents set display_name = case when display_name = '' then ? else display_name end, permission_profile = coalesce(permission_profile, ?) where id = ?")
          .run(String(input.displayName ?? "").trim(), input.permissionProfile ?? null, id);
        return { ...rowToAgent(db.prepare("select * from agents where id = ?").get(id)), created: false };
      }
      db.prepare("insert into agents (id, kind, display_name, token_hash, permission_profile, created_at) values (?, ?, ?, ?, ?, ?)")
        .run(id, input.kind === "human" ? "human" : "agent", String(input.displayName ?? "").trim(),
          input.tokenHash ?? null, input.permissionProfile ?? null, at);
      return { ...rowToAgent(db.prepare("select * from agents where id = ?").get(id)), created: true };
    },
    getAgent(id) {
      const row = db.prepare("select * from agents where id = ?").get(String(id));
      return row ? rowToAgent(row) : null;
    },
    listAgents() {
      return db.prepare("select * from agents order by created_at, rowid").all().map(rowToAgent);
    },
    bindAgentSession(agentId, sessionId) {
      if (!store.getAgent(agentId)) throw new TbError("AGENT_NOT_FOUND", `未登记的 agent：${agentId}`, { agentId });
      if (sessionId === null || sessionId === undefined || String(sessionId).trim() === "") return null;
      db.prepare("insert or ignore into agent_sessions (agent_id, session_id, bound_at) values (?, ?, ?)")
        .run(String(agentId), String(sessionId), nowIso());
      return { agentId: String(agentId), sessionId: String(sessionId) };
    },
    /** 有效证据 = 最新一条（历史留档但不再生效）。 */
    latestTaskEvidence(ref) {
      const all = store.listTaskEvidence(ref);
      return all.length ? all[all.length - 1] : null;
    },
    /**
     * 授权快照（FR-107）：**append-only**。没有 update / delete 方法，也别加 ——
     * 加了就等于"授权事实可以被改写"，那这张表就白建了。
     */
    recordTaskMandate(ref, input = {}) {
      const task = store.requireTaskRef(ref);
      const id = randomUUID();
      const at = nowIso();
      db.prepare(
        `insert into task_mandates (id, task_id, requirement_ref, contract_version, norms_digest, scope, claim_owner, claim_source, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, task.id, input.requirementRef ?? null, input.contractVersion ?? null, input.normsDigest ?? null,
        String(input.scope ?? ""), input.claimOwner ?? null, input.claimSource ?? null, at);
      return db.prepare("select * from task_mandates where id = ?").get(id);
    },
    listTaskMandates(ref) {
      const task = store.requireTaskRef(ref);
      return db.prepare("select * from task_mandates where task_id = ? order by created_at, rowid").all(task.id);
    },
    recordTaskEvent(ref, { type, from = null, to = null, actor = "system", detail = null, now = null } = {}) {
      try {
        if (!type) return null;
        const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
        const at = new Date(now ?? Date.now()).toISOString();
        const seq = Number(db.prepare("select coalesce(max(seq), 0) + 1 as n from task_events where task_id = ?").get(task.id)?.n ?? 1);
        const cursor = store.nextEventCursor();
        db.prepare(
          `insert into task_events (id, task_id, cursor, seq, type, from_value, to_value, actor, detail, at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(randomUUID(), task.id, cursor, seq, String(type), from, to, actor, detail, at);
        return { cursor, seq, type: String(type), at };
      } catch { return null; }
    },
    /** 读任务事件流（`since` = 已见到的 cursor，返回 **cursor 更大**的增量；FR-81 直接复用）。 */
    listTaskEvents(ref, { since = 0, limit = 200, order = "asc" } = {}) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      const dir = String(order).toLowerCase() === "desc" ? "desc" : "asc";
      return db.prepare(`select * from task_events where task_id = ? and cursor > ? order by cursor ${dir} limit ?`)
        .all(task.id, Number(since) || 0, Math.max(1, Number(limit) || 200)).map(rowToTaskEvent);
    },
    /** 读项目事件流（跨任务按全库游标排序；FR-81 订阅推送的数据源）。 */
    listProjectEvents(projectId, { since = 0, limit = 200, order = "asc" } = {}) {
      const project = store.getProject(projectId) ?? store.requireProject(projectId);
      const dir = String(order).toLowerCase() === "desc" ? "desc" : "asc";
      return db.prepare(
        `select e.* from task_events e join tasks t on t.id = e.task_id
          where t.project_id = ? and e.cursor > ? order by e.cursor ${dir} limit ?`,
      ).all(project.id, Number(since) || 0, Math.max(1, Number(limit) || 200)).map(rowToTaskEvent);
    },
    /** 全部尝试记录（按第几次尝试升序）。 */
    listTaskRuns(ref) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      return db.prepare("select * from task_runs where task_id = ? order by attempt, rowid").all(task.id).map(rowToRun);
    },
    getTaskRun(runId) {
      return rowToRun(db.prepare("select * from task_runs where id = ?").get(String(runId)));
    },
    /** 进行中的尝试（任务指针优先，兜底查最新 running 行）。 */
    getCurrentRun(ref) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      if (task.currentRunId) {
        const row = db.prepare("select * from task_runs where id = ? and status = 'running'").get(task.currentRunId);
        if (row) return rowToRun(row);
      }
      return rowToRun(db.prepare("select * from task_runs where task_id = ? and status = 'running' order by attempt desc limit 1").get(task.id));
    },
    /**
     * 开一条尝试记录（FR-82）：**认领执行即自动开**（`claimTask` 已接线），也可显式调用。
     * 已在跑则返回 `{started:false}`（幂等，不产生重复尝试）。
     */
    startTaskRun(ref, { sessionId = null, claimLock = null, maxMs = DEFAULT_RUN_MAX_MS, actor = "system", now = null } = {}) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      // FR-85b：人工校验任务不产生"尝试"（它不是可执行工作）
      if (isHumanReviewTask(task)) {
        throw new TbError("HUMAN_REVIEW_NOT_EXECUTABLE", `任务 ${task.identifier} 是人工校验任务：不得开启执行尝试`, { identifier: task.identifier });
      }
      const existing = store.getCurrentRun(task);
      if (existing) return { started: false, reason: "already-running", run: existing };
      const at = new Date(now ?? Date.now()).toISOString();
      const attempt = Number(db.prepare("select coalesce(max(attempt), 0) + 1 as n from task_runs where task_id = ?").get(task.id)?.n ?? 1);
      const id = randomUUID();
      db.prepare(
        `insert into task_runs (id, task_id, attempt, status, claim_lock, session_id, actor, started_at, heartbeats, last_heartbeat_at, max_ms, created_at, updated_at)
         values (?, ?, ?, 'running', ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(id, task.id, attempt, claimLock, sessionId, actor, at, at, maxMs == null ? null : Number(maxMs), at, at);
      db.prepare("update tasks set current_run_id = ?, version = version + 1, updated_at = ? where id = ?").run(id, at, task.id);
      store.recordTaskEvent(task.id, { type: "run_started", actor, to: "running", detail: `第 ${attempt} 次尝试开始`, now });
      return { started: true, run: rowToRun(db.prepare("select * from task_runs where id = ?").get(id)) };
    },
    /** 尝试心跳（FR-82 的 heartbeats 计数；与 FR-77 的认领心跳同源，缺心跳本身不算失败）。 */
    heartbeatTaskRun(ref, { now = null, maxMs = null, silent = false } = {}) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      const run = store.getCurrentRun(task);
      if (!run) return { ok: false, reason: "no-running-run" };
      const at = new Date(now ?? Date.now()).toISOString();
      db.prepare("update task_runs set heartbeats = heartbeats + 1, last_heartbeat_at = ?, updated_at = ? where id = ? and status = 'running'").run(at, at, run.id);
      if (maxMs != null) db.prepare("update task_runs set max_ms = ? where id = ?").run(Number(maxMs), run.id);
      // 卡 `-260`（R185）：批量心跳（`heartbeatDispatchedRuns`）每 30s 一拍，不能每拍都往事件流里
      // 塞一条 `heartbeat` —— 20 分钟的执行会攒下 40 条纯噪音。`silent:true` 只更新计数与时间戳。
      if (!silent) store.recordTaskEvent(task.id, { type: "heartbeat", to: "running", detail: `第 ${run.attempt} 次尝试心跳`, now });
      return { ok: true, runId: run.id, attempt: run.attempt, at };
    },
    /**
     * 闭合当前尝试（FR-82）：写 `outcome` + 摘要/错误 + `ended_at`/`duration_ms`，清空任务指针。
     * 只有**成功完成**（`outcome:"success"`）才算任务层面的成功；其余口径（blocked/crash/timeout/reclaimed…）照实记录。
     */
    endTaskRun(ref, { outcome = "ended", summary = null, error = null, actor = "system", now = null } = {}) {
      const task = ref && typeof ref === "object" && ref.id ? ref : store.requireTaskRef(ref);
      const run = store.getCurrentRun(task);
      if (!run) return { ended: false, reason: "no-running-run" };
      const at = new Date(now ?? Date.now()).toISOString();
      const durationMs = Math.max(0, new Date(at).getTime() - new Date(run.startedAt).getTime());
      db.prepare(
        "update task_runs set status = 'ended', outcome = ?, summary = ?, error = ?, ended_at = ?, duration_ms = ?, updated_at = ? where id = ? and status = 'running'",
      ).run(String(outcome), summary == null ? null : String(summary).slice(0, 500), error == null ? null : String(error).slice(0, 1000), at, durationMs, at, run.id);
      db.prepare("update tasks set current_run_id = null, version = version + 1, updated_at = ? where id = ?").run(at, task.id);
      store.recordTaskEvent(task.id, { type: "run_ended", actor, from: "running", to: String(outcome), detail: `第 ${run.attempt} 次尝试结束：${outcome}${summary ? ` — ${String(summary).slice(0, 200)}` : ""}`, now });
      return { ended: true, run: rowToRun(db.prepare("select * from task_runs where id = ?").get(run.id)) };
    },
    /**
     * FR-82 / FR-77 **收口**：结掉「孤儿尝试」，并清掉「幽灵认领」。
     *
     * 为什么会孤儿：尝试记录由**本进程内**的执行器收尾（`endTaskRun`）。插件进程一重启，
     * 那条尝试就再也没人闭合 → 永远停在 `running`（卡片「尝试记录」显示在跑，实际没有任何进程）。
     * **真机现场（2026-10-18）**：`taskboard-workbench-63` 第 3 次尝试、`-69` 第 1 次尝试，
     * 跨约 24 小时仍是 `running`；两张卡还各自挂着一把**早已过期**的认领锁。
     *
     * 两种触发，判据**故意不同**（这是本方法最容易写错的地方）：
     *   · `boot: true`（插件加载时调用一次）—— 本进程之前的所有执行都已随进程消失，**不看时长**，一律收口为 `interrupted`；
     *   · `boot: false`（定时器轮询）—— 只用 `runExceededMax()`（尊重该次自己的 `max_ms`）判超时收口为 `timeout`，
     *     **绝不误杀**正在跑的尝试。
     *
     * 另外收掉**幽灵认领**：任务已不在执行态（不是 `in_progress`）**且该认领已过期** —— `reclaimStaleClaims()`
     * 只扫 `status = 'in_progress'` 的已认领任务，这类锁它永远扫不到，会一直挂在卡片上。
     * **口径必须收在「已过期」上**：`claimTask` 本身不改任务状态，所以「刚认领、还没被推进到 in_progress
     * 的 todo 任务」天生就是「有锁且非 in_progress」，那是**正常在途**，不许清（单测当场抓到过这条）。
     */
    reconcileOrphanRuns({ projectId = undefined, now = null, boot = false, maxMs = null } = {}) {
      const ts = now ?? Date.now();
      const at = new Date(ts).toISOString();
      const rows = db.prepare(
        `select r.*, t.identifier as task_identifier, t.project_id as task_project_id, t.status as task_status
           from task_runs r join tasks t on t.id = r.task_id
          where r.status = 'running'`,
      ).all();
      const ended = [];
      for (const row of rows) {
        if (projectId && row.task_project_id !== projectId) continue;
        const run = rowToRun(row);
        if (!boot && !runExceededMax(run, { now: ts, maxMs })) continue;
        const outcome = boot ? "interrupted" : "timeout";
        const durationMs = Math.max(0, ts - new Date(run.startedAt).getTime());
        const summary = boot
          ? "插件进程重启：本次尝试随进程消失，收口为 interrupted"
          : `本次尝试超过运行时上限（已 ${Math.round(durationMs / 1000)}s），收口为 timeout`;
        db.prepare(
          "update task_runs set status = 'ended', outcome = ?, summary = ?, ended_at = ?, duration_ms = ?, updated_at = ? where id = ? and status = 'running'",
        ).run(outcome, summary, at, durationMs, at, run.id);
        // 只在指针确实指向这条时才清指针，避免误清别人刚开的新尝试
        db.prepare("update tasks set current_run_id = null, version = version + 1, updated_at = ? where id = ? and current_run_id = ?").run(at, row.task_id, run.id);
        store.recordTaskEvent(row.task_id, {
          type: "run_ended", actor: "system", from: "running", to: outcome,
          detail: `第 ${run.attempt} 次尝试收口：${outcome}${boot ? "（进程重启）" : "（超过运行时上限）"}`,
          now: ts,
        });
        try { store.recordAudit({ actor: "system", action: "reconcile-run", target: row.task_identifier, allowed: true, reason: boot ? "boot" : "run-exceeded-max", detail: `attempt=${run.attempt} outcome=${outcome}` }); } catch { /* ignore */ }
        // 超时收口同理（`boot` 的 `interrupted` 不在此列：那是进程重启，属另一类事故，已有自己的留痕）。
        const untakenRun = boot ? null : (() => { try { return store.noteUntakenDelivery(row.task_identifier, { now: ts }); } catch { return null; } })();
        ended.push({ identifier: row.task_identifier, attempt: run.attempt, outcome, untaken: untakenRun ? untakenRun.reason : null });
      }
      const ghostClaims = db.prepare(
        "select identifier from tasks where claim_lock is not null and status <> 'in_progress' and (claim_expires is null or claim_expires < ?)",
      ).all(at).map((r) => r.identifier);
      for (const ref of ghostClaims) {
        db.prepare(
          "update tasks set claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null, version = version + 1, updated_at = ? where identifier = ? and claim_lock is not null and status <> 'in_progress' and (claim_expires is null or claim_expires < ?)",
        ).run(at, ref, at);
        try { store.recordAudit({ actor: "system", action: "reconcile-claim", target: ref, allowed: true, reason: "claim-on-non-executing-task" }); } catch { /* ignore */ }
      }
      return { ended, ghostClaims };
    },
    /**
     * FR-76：把执行反馈里的"下一步建议"**派生为关联子任务**。
     * 子任务：`parentId=原任务`、归因**同一需求条目**、状态=待办池（`backlog`，不自动开工）。
     */
    deriveSubtask(ref, { title, description = "", actor = "human" } = {}) {
      const parent = store.requireTaskRef(ref);
      const t = assertTitle(title);
      const child = store.createTask({
        projectId: parent.projectId, title: t,
        description: description || `由 ${parent.identifier} 的执行反馈「下一步建议」派生（来源：${actor}）`,
        status: "backlog", parentId: parent.id,
      });
      if (parent.requirementId) { try { store.associateRequirementTask(parent.requirementId, child.id); } catch { /* ignore */ } }
      store.addComment(parent.id, { body: `由「下一步建议」派生为子任务 ${child.identifier}：${t}` });
      return store.getTaskById(child.id);
    },
    // ---------------- 通知订阅与唤醒（FR-81） ----------------
    /**
     * 建订阅（同 `项目 + 任务 + 会话 + 模式` 唯一，重复即复用并重新启用）。
     * `taskRef` 为空 = **项目级**订阅（该项目所有任务的终态）；`since` 可把游标放到指定位置（默认 0 = 从现在起全量）。
     */
    createNotifySubscription({ projectId, taskRef = null, sessionId = null, mode = "notify+wake", since = null } = {}) {
      const project = store.requireProject(projectId);
      const norm = normalizeDeliveryMode(mode);
      if (!norm.valid) throw invalidField("mode", `交付模式必须是 ${NOTIFY_DELIVERY_MODES.join(" / ")} 之一：${mode}`);
      const sid = String(sessionId ?? "").trim();
      if (!sid) throw invalidField("sessionId", "订阅必须指定目标会话（工作台关着时把终态闭环回去的那条会话）");
      const task = taskRef ? store.requireTaskRef(taskRef) : null;
      if (task && task.projectId !== project.id) throw invalidField("taskRef", `任务 ${task.identifier} 不属于项目 ${project.id}`);
      const ts = nowIso();
      const cursor = since == null ? null : Math.max(0, Number(since) || 0);
      const existing = db.prepare("select * from notify_subs where project_id = ? and ifnull(task_id, '') = ? and session_id = ? and mode = ?")
        .get(project.id, task?.id ?? "", sid, norm.mode);
      if (existing) {
        db.prepare("update notify_subs set active = 1, last_cursor = ?, updated_at = ? where id = ?")
          .run(cursor ?? Number(existing.last_cursor ?? 0), ts, existing.id);
        return rowToNotifySub(db.prepare("select * from notify_subs where id = ?").get(existing.id));
      }
      const id = randomUUID();
      db.prepare(
        `insert into notify_subs (id, project_id, task_id, session_id, mode, active, last_cursor, last_kinds, created_at, updated_at)
         values (?, ?, ?, ?, ?, 1, ?, '[]', ?, ?)`,
      ).run(id, project.id, task?.id ?? null, sid, norm.mode, cursor ?? 0, ts, ts);
      try {
        store.recordAudit({ actor: "human", action: "notify-subscribe", target: task ? task.identifier : project.id, allowed: true, reason: norm.mode, detail: `session=${sid}` });
      } catch { /* ignore */ }
      return rowToNotifySub(db.prepare("select * from notify_subs where id = ?").get(id));
    },
    /** 列出订阅（默认只看启用的；可按项目/任务过滤）。 */
    listNotifySubscriptions({ projectId = null, taskRef = null, activeOnly = true } = {}) {
      const clauses = []; const params = [];
      if (projectId) { clauses.push("project_id = ?"); params.push(store.requireProject(projectId).id); }
      if (taskRef) { clauses.push("task_id = ?"); params.push(store.requireTaskRef(taskRef).id); }
      if (activeOnly) clauses.push("active = 1");
      const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
      return db.prepare(`select * from notify_subs ${where} order by created_at, rowid`).all(...params).map(rowToNotifySub);
    },
    getNotifySubscription(id) {
      return rowToNotifySub(db.prepare("select * from notify_subs where id = ?").get(String(id)));
    },
    requireNotifySubscription(id) {
      const sub = store.getNotifySubscription(id);
      if (!sub) throw new TbError("NOT_FOUND", `订阅不存在：${id}`, { id });
      return sub;
    },
    /** 局部更新：只改传了的字段（`since` 可重置游标；`active:false` = 软停用）。 */
    updateNotifySubscription(id, { mode, active, sessionId, since } = {}) {
      const sub = store.requireNotifySubscription(id);
      const sets = []; const params = [];
      if (mode !== undefined) {
        const norm = normalizeDeliveryMode(mode);
        if (!norm.valid) throw invalidField("mode", `交付模式必须是 ${NOTIFY_DELIVERY_MODES.join(" / ")} 之一：${mode}`);
        sets.push("mode = ?"); params.push(norm.mode);
      }
      if (sessionId !== undefined) {
        const sid = String(sessionId ?? "").trim();
        if (!sid) throw invalidField("sessionId", "目标会话不能为空");
        sets.push("session_id = ?"); params.push(sid);
      }
      if (active !== undefined) { sets.push("active = ?"); params.push(active ? 1 : 0); }
      if (since !== undefined) { sets.push("last_cursor = ?"); params.push(Math.max(0, Number(since) || 0)); }
      if (!sets.length) return sub;
      sets.push("updated_at = ?"); params.push(nowIso());
      db.prepare(`update notify_subs set ${sets.join(", ")} where id = ?`).run(...params, sub.id);
      try {
        store.recordAudit({ actor: "human", action: "notify-update", target: sub.id, allowed: true, reason: Object.keys({ mode, active, sessionId, since }).filter((k) => ({ mode, active, sessionId, since })[k] !== undefined).join(",") });
      } catch { /* ignore */ }
      return store.getNotifySubscription(sub.id);
    },
    /** 默认**软停用**（保数据、保留游标）；`purge:true` 才真删（必须先有明确人工指示）。 */
    deleteNotifySubscription(id, { purge = false } = {}) {
      const sub = store.requireNotifySubscription(id);
      if (purge) {
        db.prepare("delete from notify_subs where id = ?").run(sub.id);
        try { store.recordAudit({ actor: "human", action: "notify-unsubscribe", target: sub.id, allowed: true, reason: "purge", detail: `${sub.mode} session=${sub.sessionId}` }); } catch { /* ignore */ }
        return { subscription: { ...sub, active: false }, purged: true };
      }
      const updated = store.updateNotifySubscription(sub.id, { active: false });
      try { store.recordAudit({ actor: "human", action: "notify-unsubscribe", target: sub.id, allowed: true, reason: "deactivate", detail: `${sub.mode} session=${sub.sessionId}` }); } catch { /* ignore */ }
      return { subscription: updated, purged: false };
    },
    /** 订阅可见的**未推送终态事件**（不推进游标；`since` 默认取订阅自己的游标）。 */
    notifySubPending(id, { since = null, limit = 200 } = {}) {
      const sub = store.getNotifySubscription(id);
      if (!sub) throw new TbError("NOT_FOUND", `订阅不存在：${id}`, { id });
      const from = since == null ? sub.lastCursor : Math.max(0, Number(since) || 0);
      const scoped = sub.taskId
        ? store.listTaskEvents(sub.taskId, { since: from, limit })
        : store.listProjectEvents(sub.projectId, { since: from, limit });
      const picked = selectNotifyEvents(scoped, { since: from });
      return {
        subscription: sub, since: from, cursor: picked.cursor, count: picked.events.length,
        events: picked.events, kinds: [...new Set(picked.events.map((e) => e.kind))],
        scanned: picked.scanned, skipped: picked.skipped, deduped: picked.deduped,
      };
    },
    /** 项目级"通知预览"：看某项目游标之后有哪些终态事件待推（不落库、不推进游标）。 */
    notifyPreviewEvents({ projectId, taskRef = null, since = 0, limit = 200 } = {}) {
      const project = store.requireProject(projectId);
      const scoped = taskRef
        ? store.listTaskEvents(taskRef, { since, limit })
        : store.listProjectEvents(project.id, { since, limit });
      const picked = selectNotifyEvents(scoped, { since });
      return { project: project.id, since: Number(since) || 0, cursor: picked.cursor, count: picked.events.length, events: picked.events, kinds: [...new Set(picked.events.map((e) => e.kind))] };
    },
    /**
     * 推送一轮（FR-81 的**唯一投递入口**）。
     * - 成功 → 按模式写评论留痕（`notify` / `notify+wake`）+ 推进 `last_cursor`；
     * - 失败 → **不推进游标**、`failed_count+1`、`last_error` 照实记录（不静默丢失，下轮自动重试）。
     * `deliver` 由调用方注入（`sync`）；不传则回落到 `store.hostSessionPort.sendPrompt`（宿主不可用 → 记为失败）。
     */
    async flushNotifySubscriptions({ projectId = null, subId = null, deliver = null, now = null } = {}) {
      const subs = subId ? [store.requireNotifySubscription(subId)] : store.listNotifySubscriptions({ projectId, activeOnly: true });
      const results = [];
      for (const sub of subs) {
        const pending = store.notifySubPending(sub.id);
        if (!pending.count) {
          results.push({ id: sub.id, projectId: sub.projectId, sessionId: sub.sessionId, mode: sub.mode, scope: sub.scope, kinds: [], count: 0, cursor: pending.cursor, delivered: false, via: null, error: null, commented: 0, reason: "no-terminal-events" });
          continue;
        }
        const project = store.getProject(sub.projectId);
        const msg = buildNotifyMessage({ project, events: pending.events, mode: sub.mode, taskOf: (tid) => store.getTaskById(tid) });
        const send = deliver ?? ((target, text) => (typeof store.hostSessionPort?.sendPrompt === "function"
          ? store.hostSessionPort.sendPrompt(target, text)
          : Promise.resolve({ sent: false, via: "unavailable", error: "宿主会话通道不可用（sessionController 未注册）" })));
        let ok = true; let via = "comment"; let error = null; let commented = 0;
        if (msg.prompt) {
          try {
            const r = await send(sub.sessionId, msg.prompt);
            ok = r?.sent !== false;
            via = r?.via ?? null;
            if (!ok) error = String(r?.error ?? "投递失败（目标会话可能已失效）");
          } catch (e) {
            ok = false; via = null; error = String(e?.message ?? e);
          }
        }
        if (ok && msg.commentBody) {
          for (const tid of msg.taskIds) {
            try { store.addComment(tid, { body: msg.commentBody }); commented += 1; } catch { /* ignore */ }
          }
        }
        const at = new Date(now ?? Date.now()).toISOString();
        if (ok) {
          db.prepare("update notify_subs set last_cursor = ?, delivered_count = delivered_count + 1, last_kinds = ?, last_delivery_at = ?, last_error = null, updated_at = ? where id = ?")
            .run(pending.cursor, JSON.stringify(pending.kinds), at, at, sub.id);
        } else {
          db.prepare("update notify_subs set failed_count = failed_count + 1, last_error = ?, last_kinds = ?, updated_at = ? where id = ?")
            .run(`${at}｜${error}`.slice(0, 500), JSON.stringify(pending.kinds), at, sub.id);
        }
        results.push({
          id: sub.id, projectId: sub.projectId, sessionId: sub.sessionId, mode: sub.mode, scope: sub.scope,
          kinds: pending.kinds, count: pending.count, cursor: pending.cursor, delivered: ok, via, error, commented,
          taskIds: msg.taskIds,
        });
      }
      return { count: results.length, results };
    },
    // ---------------- 团队执行记录（FR-42） ----------------
    createTeamRun({ targetTask = null, targetRequirement = null, status = "staged" } = {}) {
      const id = randomUUID(); const ts = nowIso();
      let taskId = null; let reqId = null;
      if (targetTask) taskId = store.requireTaskRef(targetTask).id;
      if (targetRequirement) reqId = store.requireRequirementItemRef(targetRequirement).id;
      db.prepare("insert into team_runs (id, target_task_id, target_requirement_id, status, created_at, updated_at) values (?,?,?,?,?,?)").run(id, taskId, reqId, status, ts, ts);
      return store.getTeamRun(id);
    },
    getTeamRun(id) {
      const row = db.prepare("select * from team_runs where id = ?").get(id);
      return row ? { id: row.id, targetTaskId: row.target_task_id, targetRequirementId: row.target_requirement_id, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at } : null;
    },
    // ---------------- 项目设置（FR-56）：项目环境约束 + agent 执行团队模板 ----------------
    getProjectSettings(projectId) {
      store.requireProject(projectId);
      const row = db.prepare("select * from project_settings where project_id = ?").get(projectId);
      const parse = (s) => { try { return JSON.parse(s); } catch { return {}; } };
      // `flowInjectPolicy`：P5 档 C（卡 `-210`）的开局注入策略；无设置行 / 老库（列已迁移，默认 `off`）一律 `off`。
      return row
        ? { projectId, envConfig: parse(row.env_config), teamTemplate: parse(row.team_template), loop: parse(row.loop_config), flowInjectPolicy: row.flow_inject_policy ?? "off", updatedAt: row.updated_at }
        : { projectId, envConfig: {}, teamTemplate: {}, loop: {}, flowInjectPolicy: "off", updatedAt: null };
    },
    saveProjectSettings(projectId, { envConfig, teamTemplate, loop, flowInjectPolicy } = {}) {
      store.requireProject(projectId);
      const current = store.getProjectSettings(projectId);
      const nextEnv = envConfig === undefined ? current.envConfig : envConfig;
      const nextTpl = teamTemplate === undefined ? current.teamTemplate : teamTemplate;
      const nextLoop = loop === undefined ? current.loop : loop;
      const nextPolicy = flowInjectPolicy === undefined ? (current.flowInjectPolicy ?? "off") : flowInjectPolicy;
      const ts = nowIso();
      db.prepare(
        `insert into project_settings (project_id, env_config, team_template, loop_config, flow_inject_policy, updated_at) values (?,?,?,?,?,?)
         on conflict(project_id) do update set env_config = excluded.env_config, team_template = excluded.team_template, loop_config = excluded.loop_config, flow_inject_policy = excluded.flow_inject_policy, updated_at = excluded.updated_at`,
      ).run(projectId, JSON.stringify(nextEnv ?? {}), JSON.stringify(nextTpl ?? {}), JSON.stringify(nextLoop ?? {}), String(nextPolicy ?? "off"), ts);
      return store.getProjectSettings(projectId);
    },
    /** 列出团队执行记录（可按目标任务过滤），并带出目标任务编号/标题，供工作台"归属团队"视图使用。 */
    listTeamRuns({ targetTask = null, status = null, limit = 100 } = {}) {
      const clauses = []; const params = [];
      if (targetTask) { const t = store.requireTaskRef(targetTask); clauses.push("r.target_task_id = ?"); params.push(t.id); }
      if (status) { clauses.push("r.status = ?"); params.push(status); }
      const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
      const rows = db.prepare(
        `select r.*, t.identifier as target_identifier, t.title as target_title, t.status as target_status
           from team_runs r left join tasks t on t.id = r.target_task_id ${where}
          order by r.created_at desc, r.rowid desc limit ?`,
      ).all(...params, limit);
      return rows.map((r) => ({
        id: r.id, targetTaskId: r.target_task_id, targetTaskIdentifier: r.target_identifier ?? null,
        targetTaskTitle: r.target_title ?? null, targetTaskStatus: r.target_status ?? null,
        targetRequirementId: r.target_requirement_id, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
      }));
    },
    addTeamMember({ teamId, role, model = null, executor = null, status = "ready" } = {}) {
      if (!store.getTeamRun(teamId)) throw new TbError("TEAM_NOT_FOUND", `团队不存在：${teamId}`, { teamId });
      // FR-50 验收第一条（2026-10-26 修）：模板声明的是「角色集合与**数量**、每角色模型与**执行器**」，
      // 因此同一团队同一角色**可以有多名成员**（`count>1`）——这里**不再按 role 去重**。
      // 去重会在 `count:2` 时把两名 engineer 折叠成一名，并使「按模板装配」名不副实。
      // 需要「只有一个」的调用方，请在装配计划里自行保证（建队路径已按 count 展开）。
      const id = randomUUID();
      db.prepare("insert into team_members (id, team_id, role, model, executor, status, created_at) values (?,?,?,?,?,?,?)").run(id, teamId, String(role), model, executor, status, nowIso());
      return { id, teamId, role: String(role), model, executor, status };
    },
    listTeamMembers(teamId) {
      return db.prepare("select * from team_members where team_id = ? order by created_at, rowid").all(teamId).map((r) => ({ id: r.id, teamId: r.team_id, role: r.role, model: r.model ?? null, executor: r.executor ?? null, status: r.status }));
    },
    getTeamTask(teamTaskId) {
      const r = db.prepare("select * from team_tasks where id = ?").get(teamTaskId);
      return r ? { id: r.id, teamId: r.team_id, taskId: r.task_id, memberId: r.member_id ?? null, kind: r.kind, status: r.status, attempt: r.attempt ?? null } : null;
    },
    listTeamTasks(teamId) {
      return db.prepare("select * from team_tasks where team_id = ? order by created_at, rowid").all(teamId).map((r) => ({ id: r.id, teamId: r.team_id, taskId: r.task_id, memberId: r.member_id ?? null, kind: r.kind, status: r.status, attempt: r.attempt ?? null }));
    },
    listTeamAttempts(teamTaskId) {
      return db.prepare("select * from team_attempts where team_task_id = ? order by created_at, rowid").all(teamTaskId).map((r) => ({ id: r.id, teamTaskId: r.team_task_id, attemptId: r.attempt_id ?? null, result: r.result ?? null, createdAt: r.created_at }));
    },
    /** 任务级执行锁：同任务同时只 1 个活跃团队任务；backlog 不得被团队认领（C5-②）。 */
    acquireTeamTask({ teamId, task, member = null, kind = "work" } = {}) {
      if (!store.getTeamRun(teamId)) throw new TbError("TEAM_NOT_FOUND", `团队不存在：${teamId}`, { teamId });
      const t = store.assertTeamClaimable(task);
      const id = randomUUID(); const ts = nowIso();
      try {
        db.prepare("insert into team_tasks (id, team_id, task_id, member_id, kind, status, created_at, updated_at) values (?,?,?,?,?, 'running', ?, ?)").run(id, teamId, t.id, member, kind, ts, ts);
      } catch (error) {
        if (String(error?.message ?? "").includes("team_tasks_active_lock") || String(error?.message ?? "").includes("UNIQUE")) {
          store.recordAudit({ actor: "team", action: "claim", target: t.identifier, allowed: false, reason: "task-locked" });
          throw new TbError("TASK_LOCKED", "该任务已有活跃执行单元（任务级执行锁）", { identifier: t.identifier });
        }
        throw error;
      }
      return store.getTeamTask(id);
    },
    /**
     * 「团队不得认领」的唯一判据来源（C5-②）：backlog = 未授权开工。
     *
     * 真机 2026-10-22（续四十一）：`POST /api/teams` 原先**先** `createTeamRun()`（并写成员），
     * **之后**才在 `acquireTeamTask()` 里做这条判定 ⇒ 只要 `tasks` 里混进一张 backlog 卡，
     * 请求虽被拒，库里却留下一个**空团队 run**（团队视图可见的孤儿记录）。
     * 修法：判据提成这个方法，api 层在建 run **之前**先对每个待认领 ref 预判一遍；
     * `acquireTeamTask` 仍调用它复检（口径只有这一份）。
     */
    assertTeamClaimable(ref) {
      const t = store.requireTaskRef(ref);
      if (t.status === "backlog") {
        store.recordAudit({ actor: "team", action: "claim", target: t.identifier, allowed: false, reason: "backlog-not-authorized" });
        throw new TbError("EXECUTION_NOT_AUTHORIZED", "未授权不开工：backlog 任务不得被团队认领", { identifier: t.identifier });
      }
      return t;
    },
    getTaskLock(ref) {
      const t = store.requireTaskRef(ref);
      const row = db.prepare("select * from team_tasks where task_id = ? and status in ('open','running') order by created_at desc limit 1").get(t.id);
      return row ? { id: row.id, teamId: row.team_id, taskId: row.task_id, status: row.status } : null;
    },
    releaseTeamTask(teamTaskId) {
      const row = db.prepare("select * from team_tasks where id = ?").get(teamTaskId);
      if (!row) throw new TbError("TEAM_TASK_NOT_FOUND", `团队任务不存在：${teamTaskId}`, { teamTaskId });
      db.prepare("update team_tasks set status = 'cancelled', updated_at = ? where id = ?").run(nowIso(), teamTaskId);
      return { id: teamTaskId, released: true };
    },
    recordTeamAttempt({ teamTaskId, attemptId = null, result = null } = {}) {
      const row = db.prepare("select * from team_tasks where id = ?").get(teamTaskId);
      if (!row) throw new TbError("TEAM_TASK_NOT_FOUND", `团队任务不存在：${teamTaskId}`, { teamTaskId });
      const id = randomUUID();
      db.prepare("insert into team_attempts (id, team_task_id, attempt_id, result, created_at) values (?,?,?,?,?)").run(id, teamTaskId, attemptId, result, nowIso());
      return { id, teamTaskId, attemptId, result };
    },

    // ---------------- 人工校验任务（FR-85b · 人在环升级门） ----------------
    /**
     * 由诊断 / 阻断升级落成一条**人工校验任务**（FR-85）。
     *
     * 三条硬口径：
     *   ① 只有**证据充分**才落卡 —— `draft` 必须通过 `validateHumanReviewDraft`，否则抛
     *      `HUMAN_REVIEW_DRAFT_INVALID`。「判不准就不升级」是 FR-85 的原话，不许自动臆断。
     *   ② **幂等**：同项目同类别仍有未结论的人工校验任务时抛 `HUMAN_REVIEW_ALREADY_EXISTS`，
     *      否则诊断每轮都会重复造卡。
     *   ③ 任务本身**不可执行**：执行侧认领 / 派发 / 开尝试 / 改状态 / 置 done 全部被拦（见各入口守卫）。
     */
    createHumanReviewTask({ projectId, draft, actor = "system", requirementId = null, relatedTask = null, priority = "high" } = {}) {
      const validation = validateHumanReviewDraft(draft ?? {});
      if (!validation?.ok) {
        throw new TbError("HUMAN_REVIEW_DRAFT_INVALID", `人工校验任务草案不完整：${(validation?.errors ?? []).join("；") || "未知原因"}`, { errors: validation?.errors ?? [] });
      }
      const category = String(draft.category ?? "").trim();
      const pending = store.listHumanReviews({ projectId, state: "pending" }).find((t) => (t.humanReviewCategory ?? null) === category);
      if (pending) {
        throw new TbError("HUMAN_REVIEW_ALREADY_EXISTS", `项目 ${projectId} 已有同类人工校验任务待结论：${pending.identifier}`, { identifier: pending.identifier, category });
      }
      const task = store.createTask({
        projectId,
        title: draft.title,
        description: draft.description,
        status: "backlog",
        priority,
        labels: ["FR-85", HUMAN_REVIEW_LABEL, category].filter(Boolean),
      });
      const at = nowIso();
      db.prepare(
        `update tasks set human_review_category = ?, human_review_state = 'pending',
              requirement_id = coalesce(?, requirement_id), version = version + 1, updated_at = ?
          where id = ?`,
      ).run(category, requirementId, at, task.id);
      store.recordTaskEvent(task.id, { type: "human_review_created", to: "pending", actor, detail: `人工校验（类别 ${categoryLabel(category) ?? category}）：${draft.title}` });
      try { store.recordAudit({ actor, action: "human-review-created", target: task.identifier, allowed: true, reason: "escalation", detail: `category=${category}` }); } catch { /* ignore */ }
      // 影响域：把"被这扇门挡住的下游"写成真实依赖边，结论后才能按图放行（FR-86 的"只停影响域"）。
      if (relatedTask) {
        try { store.addTaskDependency({ blocker: task.identifier, blocked: relatedTask, reason: "人在环升级门：需人工校验结论后才可推进" }); } catch { /* 建边失败不阻断建卡 */ }
      }
      return store.getTaskById(task.id);
    },
    /**
     * FR-85b：把原任务**停手**在「人在环升级门」后面（等人给结论期间不许再被派发）。
     *
     * 为什么不复用 `blockTask`：`blockTask` 是 FR-80 的**阻断分类唯一入口**，会按 kind 重算
     * `block_kind` / `block_recurrences` —— 而升级门的**证据恰恰就是这两列**（同因复发 ≥2 + 阻断类型）。
     * 用它去"挡住"原任务会把刚成立的证据抹掉（复发归 1、类型被改写），门一旦成立就自毁证据链，
     * 于是幂等判定与复核都失去依据。所以这里只做"移出可开工池"这一件事，**不碰阻断会计**。
     */
    holdForHumanReview(ref, { reason = null, actor = "human", reviewTask = null, now = null } = {}) {
      const task = store.requireTaskRef(ref);
      const at = new Date(now ?? Date.now()).toISOString();
      db.prepare(
        `update tasks set status = 'blocked', blocked_at = coalesce(blocked_at, ?),
              claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null,
              version = version + 1, updated_at = ? where id = ?`,
      ).run(at, at, task.id);
      try { store.endTaskRun(task.identifier, { outcome: "blocked", summary: reason ?? "停在人在环升级门", actor, now: now ?? Date.now() }); } catch { /* 无在途尝试则忽略 */ }
      try {
        store.addComment(task.id, {
          body: `已停在「人在环升级门」后${reviewTask ? `（人工校验任务 ${reviewTask}）` : ""}：${reason ?? "等人工结论"}\n结论给出前不会被自动派发；放行请走人工校验结论入口（continue / change-requirement / close）。`,
        });
      } catch { /* ignore */ }
      try { store.recordAudit({ actor, action: "hold-human-review", target: task.identifier, allowed: true, reason: "human-review-gate", detail: reviewTask ?? null }); } catch { /* ignore */ }
      store.recordTaskEvent(task.id, { type: "blocked", to: "blocked", actor, detail: `人在环升级门${reviewTask ? `：${reviewTask}` : ""}`, now: now ?? Date.now() });
      return store.getTaskById(task.id);
    },
    /** 人工校验任务队列（FR-85b）。`state` ∈ `pending` / `concluded`；不传即全部。 */
    listHumanReviews({ projectId, state = null } = {}) {
      return store.listTasks({ projectId })
        .filter((t) => isHumanReviewTask(t))
        .filter((t) => (state ? (t.humanReviewState ?? "pending") === state : true))
        .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
    },
    /** 待人工校验（FR-85b）：看板"待人工校验"计数与诊断去重都用它。 */
    humanReviewPending(projectId) {
      return store.listHumanReviews({ projectId, state: "pending" });
    },
    /**
     * 人工回填结论（FR-85b）：**唯一的放行出口**。
     *
     * 结论语义**只认** `human-review.mjs` 的 `conclusionOutcome()`（口径只此一处，store 不另立一套）：
     *   · `continue`            → 放行影响域（被这扇门挡住的直接下游，且其自身依赖已就绪的，回「可开工」）
     *   · `change-requirement`  → 不放行（需按新口径改写需求后由人重开）
     *   · `close`               → 不放行（等人工另行处置）
     * 结论一旦给出，这扇门就**消耗掉了**：任务本身转「已取消」（于是不再挡依赖），原任务与下游的放行
     * 由上面的影响域决定。重复结论抛 `HUMAN_REVIEW_ALREADY_CONCLUDED`。
     */
    concludeHumanReview(ref, { conclusion, comment = "", actor = "human", now = null } = {}) {
      const task = store.requireTaskRef(ref);
      if (!isHumanReviewTask(task)) {
        throw new TbError("HUMAN_REVIEW_NOT_KIND", `任务 ${task.identifier} 不是人工校验任务`, { identifier: task.identifier });
      }
      if ((task.humanReviewState ?? "pending") === "concluded") {
        throw new TbError("HUMAN_REVIEW_ALREADY_CONCLUDED", `人工校验任务 ${task.identifier} 已有结论（${task.humanReviewConclusion}），不得重复结论`, { identifier: task.identifier, conclusion: task.humanReviewConclusion });
      }
      let normalized;
      try { normalized = assertConclusion(conclusion); } catch (error) { throw invalidField("conclusion", String(error?.message ?? error)); }
      const outcome = conclusionOutcome(normalized);
      const at = new Date(now ?? Date.now()).toISOString();
      db.prepare(
        `update tasks set human_review_state = 'concluded', human_review_conclusion = ?,
              human_review_concluded_at = ?, human_review_concluded_by = ?, version = version + 1, updated_at = ?
          where id = ?`,
      ).run(normalized, at, actor, at, task.id);
      // 门已消耗：转「已取消」（canceled 不再构成阻塞，下游可被放行）
      db.prepare("update tasks set status = 'canceled', version = version + 1, updated_at = ? where id = ?").run(at, task.id);
      store.recordTaskEvent(task.id, { type: "human_review_concluded", to: "concluded", actor, detail: `人工结论=${normalized}${comment ? `｜${comment}` : ""}` });
      try { store.addComment(task.id, { body: `人工校验结论：**${normalized}**${comment ? `\n说明：${comment}` : ""}\n口径：${outcome.note ?? ""}\n操作者：${actor}` }); } catch { /* ignore */ }
      try { store.recordAudit({ actor, action: "human-review-concluded", target: task.identifier, allowed: true, reason: normalized, detail: outcome.note ?? null }); } catch { /* ignore */ }
      const released = [];
      if (outcome.releaseDownstream) {
        const downstream = db.prepare("select d.blocked_id as id from task_dependencies d where d.blocker_id = ?").all(task.id);
        for (const row of downstream) {
          const t = store.getTaskById(row.id);
          if (!t || (t.status !== "blocked" && t.status !== "todo")) continue;
          // 就绪判定只走 `isTaskReady`（唯一口径：done / canceled 都不阻塞）。卡 `-253` 之前这里
          // 另写了一套 `done || canceled`，与 `isTaskReady` 重复且容易漂移。
          if (!store.isTaskReady(t.id).ready) continue;
          db.prepare(
            `update tasks set status = 'todo', blocked_at = null, claim_lock = null, claim_expires = null,
                  claim_owner = null, last_heartbeat_at = null, version = version + 1, updated_at = ?
              where id = ?`,
          ).run(at, t.id);
          store.recordTaskEvent(t.id, { type: "human_review_released", from: t.status, to: "todo", actor, detail: `人工校验结论=${normalized} → 放行回「可开工」` });
          try { store.addComment(t.id, { body: `人工校验结论「${normalized}」→ 本任务已放行回「可开工」。${comment ? `\n结论说明：${comment}` : ""}` }); } catch { /* ignore */ }
          released.push(t.identifier);
        }
      }
      return { task: store.getTaskById(task.id), conclusion: normalized, outcome, released };
    },

    // ---------------- 内网访问令牌（卡 `-300` · 需求 `R194` · FR-117 P0-①） ----------------
    /**
     * 令牌落库**只经这里**（FR-117 硬约束「写路径只经 store.mjs · 终端禁止直连 SQLite」）。
     * 表结构见 `access_tokens`（schema 16 · 卡 `-297`）：只存 `token_hash`（sha256）+ `token_prefix`，
     * **永不存明文** ⇒ 明文只在签发那一次回包（`src/core/tokens.mjs` 的 `issueToken`）。
     */
    createAccessToken(row) {
      const id = row.id ?? randomUUID();
      db.prepare(`insert into access_tokens
        (id,label,role,actor,token_hash,token_prefix,scopes,project_scope,created_at,created_by,expires_at)
        values (?,?,?,?,?,?,?,?,?,?,?)`).run(
        id,
        row.label,
        row.role,
        row.actor,
        row.tokenHash,
        row.tokenPrefix,
        JSON.stringify(row.scopes ?? []),
        row.projectScope ?? null,
        row.createdAt ?? nowIso(),
        row.createdBy ?? null,
        row.expiresAt ?? null,
      );
      return this.getAccessToken(id);
    },
    getAccessToken(id) {
      const row = db.prepare("select * from access_tokens where id = ?").get(String(id));
      return row ? rowToAccessToken(row) : null;
    },
    /** 按哈希现查（每请求一次 ⇒ 撤销即刻生效，不缓存）。 */
    getAccessTokenByHash(tokenHash) {
      const row = db.prepare("select * from access_tokens where token_hash = ?").get(String(tokenHash));
      return row ? rowToAccessToken(row) : null;
    },
    listAccessTokens({ includeRevoked = true } = {}) {
      const rows = includeRevoked
        ? db.prepare("select * from access_tokens order by created_at, rowid").all()
        : db.prepare("select * from access_tokens where revoked_at is null order by created_at, rowid").all();
      return rows.map(rowToAccessToken);
    },
    /** 撤销：只写撤销三列，**不改 secret**（轮换＝撤销旧 + 签发新）。 */
    revokeAccessToken(id, { by = null, reason = null, at = nowIso() } = {}) {
      db.prepare("update access_tokens set revoked_at = ?, revoked_by = ?, revoke_reason = ? where id = ?").run(at, by, reason, String(id));
      return this.getAccessToken(id);
    },
    /** 活令牌计数（启动闸 G-3 判据）：未撤销 **且** 未过期。 */
    countLiveAccessTokens(at = nowIso()) {
      const row = db.prepare(`select count(*) as n from access_tokens
        where revoked_at is null and (expires_at is null or expires_at > ?)`).get(at);
      return Number(row?.n ?? 0);
    },
    /**
     * 记「最后一次使用」。**只读进程调不到这里**（它是物理只读连接，写不进去）⇒
     * 该字段由本机侧的可写路径更新；只读视图侧的认证成功**不落这一行**（见 `src/net/readonly-server.mjs` 的口径说明）。
     */
    touchAccessToken(id, at = nowIso()) {
      db.prepare("update access_tokens set last_used_at = ? where id = ?").run(at, String(id));
      return this.getAccessToken(id);
    },

    // ---------------- 治理层（C5 固定红线，不可配） ----------------
    recordAudit({ actor = null, action, target = null, allowed = true, reason = null, detail = null } = {}) {
      const id = randomUUID();
      db.prepare("insert into governance_audit (id, at, actor, action, target, allowed, reason, detail) values (?,?,?,?,?,?,?,?)").run(id, nowIso(), actor, action, target, allowed ? 1 : 0, reason, detail);
      return id;
    },

    /**
     * 卡 `-303`（R194 · FR-117 P1-②）· **幂等键**（24h 窗口，**不改 schema**）。
     *
     * 设计稿 §五 给的严格版要一张键表（schema 16 / D6）—— 但 `-303` 卡面写明「停下：需要改 schema」。
     * 因此走**过渡档 + 回放**：把「键 → 首次响应」写进 `governance_audit.detail`（TEXT 列，本来就为
     * 留痕而存在），`target` = `idem:<actor>:<key>` ⇒ 按主体隔离（D-10），`action` = `idempotency`。
     *
     * 与设计稿「乙」的差别（**更好，不是更差**）：乙只保证「不产生第二行」，本实现把首次响应体也存下来，
     * 同键同参重放时**原样回首次结果** ⇒ 验收④的「回首次结果」这一半也成立。
     * 代价：键记录与审计同表（行数会涨），24h 窗口靠读时过滤（不跑清理作业）。
     */
    findIdempotencyEntry({ actor = null, key, windowMs = IDEMPOTENCY_WINDOW_MS } = {}) {
      const target = `idem:${actor ?? ""}:${String(key ?? "")}`;
      const rows = db.prepare("select * from governance_audit where action = 'idempotency' and target = ? order by at desc, rowid desc").all(target);
      const cutoff = Date.now() - windowMs;
      for (const row of rows) {
        const atMs = Date.parse(row.at);
        if (!Number.isFinite(atMs) || atMs < cutoff) continue;
        let detail = null;
        try { detail = JSON.parse(row.detail ?? "{}"); } catch { continue; }
        if (!detail || detail.phase !== "done") continue;
        return {
          at: row.at,
          actor,
          key: String(key),
          tool: detail.tool ?? null,
          requestHash: detail.requestHash ?? null,
          statusCode: detail.statusCode ?? 200,
          responseJson: detail.responseJson ?? null,
        };
      }
      return null;
    },
    recordIdempotency({ actor = null, key, tool = null, requestHash = null, statusCode = 200, responseJson = null } = {}) {
      const target = `idem:${actor ?? ""}:${String(key ?? "")}`;
      const detail = JSON.stringify({ phase: "done", tool, requestHash, statusCode, responseJson });
      return store.recordAudit({ actor, action: "idempotency", target, allowed: true, reason: `tool=${tool ?? "-"}`, detail });
    },
    listGovernanceAudit(filter = {}) {
      const clauses = []; const params = [];
      if (filter.action) { clauses.push("action = ?"); params.push(filter.action); }
      if (filter.allowed !== undefined) { clauses.push("allowed = ?"); params.push(filter.allowed ? 1 : 0); }
      const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
      return db.prepare(`select * from governance_audit ${where} order by at, rowid`).all(...params).map((r) => ({ id: r.id, at: r.at, actor: r.actor, action: r.action, target: r.target, allowed: !!r.allowed, reason: r.reason, detail: r.detail }));
    },
    /**
     * 红线①：执行侧不得写 done → 拒绝 + 审计。
     *
     * 卡 `-303`（R194 · FR-117 P1-②）补两道闸（**均在事务之前**，拒绝时零业务写入）：
     *   · `expectedVersion` 给了 ⇒ 版本闸：不一致 ⇒ `VERSION_CONFLICT`（409 + 当前版本 + 差异字段）；
     *   · `expectLock` 给了 ⇒ 租约闸：锁不符 ⇒ `CLAIM_LOST`（reason 四值）。
     * 两者都不给时保持旧行为（团队通道现有调用方不受影响）。
     */
    teamSetTaskStatus(ref, { status, actor = "team", expectedVersion = undefined, expectLock = undefined, source = null } = {}) {
      const t = store.requireTaskRef(ref);
      if (status === "done") {
        store.recordAudit({ actor, action: "set-status", target: t.identifier, allowed: false, reason: "agent-cannot-write-done", detail: `requested done (from ${t.status})` });
        throw new TbError("GOVERNANCE_AGENT_DONE", "红线：完成只能由人确认，执行侧不得写 done", { identifier: t.identifier });
      }
      // FR-85b：人工校验任务连状态都不许执行侧改（唯一出口是人工结论入口）
      if (isHumanReviewTask(t)) {
        store.recordAudit({ actor, action: "set-status", target: t.identifier, allowed: false, reason: "human-review-not-executable", detail: `requested ${status}` });
        throw new TbError("HUMAN_REVIEW_NOT_EXECUTABLE", `任务 ${t.identifier} 是人工校验任务：执行侧不得改其状态`, { identifier: t.identifier });
      }
      // 卡 `-303`：版本闸（权限门之后、事务之前 —— 越权优先于版本，避免用 409 探测版本）。
      if (expectedVersion !== undefined && expectedVersion !== null) {
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
          throw invalidField("expectedVersion", "expectedVersion 必须是 ≥1 的整数");
        }
        if (expectedVersion !== t.version) {
          throw new TbError("VERSION_CONFLICT", "任务已被他人修改，你的本次写入**没有生效**，请重新读取后再提交", {
            identifier: t.identifier,
            expectedVersion,
            currentVersion: t.version,
            changedFields: status !== t.status ? ["status"] : [],
          });
        }
      }
      // 卡 `-303`：认领租约闸（设计稿 §六·2）。锁不是我的 ⇒ 409 `CLAIM_LOST`，**零写入**。
      if (expectLock !== undefined && expectLock !== null) {
        const lost = claimLostReason(t, { lock: expectLock });
        if (lost) {
          try {
            store.recordAudit({ actor, action: "set-status", target: t.identifier, allowed: false, reason: `claim-lost:${lost}`, detail: `requested ${status}` });
          } catch { /* 留痕失败不改变判定 */ }
          throw new TbError("CLAIM_LOST", "认领已失效：这张卡的执行锁不再属于本会话（已到期 / 已被另一终端接手）", {
            identifier: t.identifier,
            reason: lost,
            lock: expectLock,
            expiresAt: t.claimExpires ?? null,
            currentOwner: t.claimOwner ?? null,
            currentExpiresAt: t.claimExpires ?? null,
          });
        }
      }
      if (!TEAM_WRITABLE_STATUSES.includes(status)) {
        // 卡 `-262`（需求 `R186`）：旧文案只说「不允许」，不列合法值 —— 传中文时读起来像「这个状态不允许」，
        // 而不是「你填错语言了」。现在把合法枚举与中文列名一次说清（仍拒绝，不做静默映射）。
        // 卡 `-261`：若这次填的**正是某个看板列名**，再点名它对应的枚举 —— 少一次「读报错 → 猜语言 → 重试」的往返；
        // 认不得的值**不给猜测**（只列全部合法值），免得把「已取消/已完成」这类别的列名猜成某个枚举。
        const column = teamStatusEnumForColumn(status);
        const hint = column ? `。你传的「${status}」是看板列名，对应的 status 枚举是 ${column}。` : "";
        throw invalidField("status", `执行侧不允许写入 ${status}：status 只接受英文枚举 ${TEAM_WRITABLE_STATUSES.join(" / ")}（中文只是看板列名：${TEAM_WRITABLE_STATUSES.map((s) => `${s}=${TEAM_STATUS_COLUMN_LABELS[s]}`).join(" / ")}）${hint}`);
      }
      // 状态离开"进行中"即释放认领（FR-77）
      const clearClaim = status === "in_progress" ? "" : ", claim_lock = null, claim_expires = null, claim_owner = null, last_heartbeat_at = null";
      // 卡 `-303`：带版本时用 CAS 谓词并校验 `changes`（与 `updateTask` 同一口径）。
      const hasVersion = expectedVersion !== undefined && expectedVersion !== null;
      const res = hasVersion
        ? db.prepare(`update tasks set status = ?${clearClaim}, version = version + 1, updated_at = ? where id = ? and version = ?`).run(status, nowIso(), t.id, expectedVersion)
        : db.prepare(`update tasks set status = ?${clearClaim}, version = version + 1, updated_at = ? where id = ?`).run(status, nowIso(), t.id);
      if (res.changes !== 1) {
        const fresh = store.getTaskById(t.id);
        throw new TbError("VERSION_CONFLICT", "任务已被他人修改，你的本次写入**没有生效**，请重新读取后再提交", {
          identifier: t.identifier,
          expectedVersion,
          currentVersion: fresh?.version ?? null,
          changedFields: taskFieldDiff(t, fresh),
        });
      }
      store.recordAudit({ actor, action: "set-status", target: t.identifier, allowed: true, reason: source ? `${source}:set-status` : "team-writable", detail: status });
      // FR-112（卡 `-194`）：**状态变化必须进事件流**。此前全仓只有 3 处 emit（updateTask / requestReview /
      // 评审收口），本入口与 applyTeamTaskOutcome 直接写列 ⇒ 实测 175 次完成类变更里 46 次（26%）无事件，
      // 而诊断 / 看护 / 通知 / M1 度量**全部**建在事件流上 —— 漏 26% 等于度量基础不可信。
      // 只在实际变化时发（同状态重复写不产生假事件）。
      if (t.status !== status) store.recordTaskEvent(t.id, { type: "status_changed", from: t.status, to: status, actor });
      // 卡 `-253`（需求 `R181`）：团队通道撤单同样是「前置终结」⇒ 放行因依赖受阻的下游。
      if (status === "canceled" && t.status !== status) {
        try { releaseDownstreamOnCancel(db, store, t, { actor, at: nowIso() }); } catch { /* 下游放行失败不反噬撤单本身 */ }
      }
      // FR-111（`-195`）：执行侧 / 团队通道置待验收同样补评审发起时间
      if (status === "in_review" && t.status !== status && !t.reviewRequestedAt) store.markReviewRequested(t.id);
      // 卡 `-269`（R185）：**这条入口同样要当场闭尝试**。`-260` 只补了看板 PATCH（`updateTask`），
      // 而 MCP `taskboard_update_status` / `POST /tasks/:ref/team-status` / 团队通道走的是这里、
      // 直接写状态列 ⇒ 卡片已「待验收」而在途尝试仍是 `running`（本卡实测复现了同一分叉）。
      if (status === "in_review" && t.status !== status) closeInflightRunOnReview(t.identifier, { actor, at: Date.now() });
      // FR-107（`-197`）：执行侧 / 团队通道进入「进行中」同样是一次认领 ⇒ 冻结授权快照
      if (status === "in_progress" && t.status !== status) freezeMandate(t.id, { scope: "team", claimOwner: t.claimOwner ?? actor, claimSource: t.status });
      return store.getTaskById(t.id);
    },
    /** 红线③：审查未过 / 上游失败 → 下游保持 blocked（不解锁）。 */
    blockDownstream(taskId, reason = "review-not-passed") {
      const downstream = db.prepare("select d.blocked_id as id, t.identifier as identifier, t.status as status from task_dependencies d join tasks t on t.id = d.blocked_id where d.blocker_id = ?").all(taskId);
      const blocked = [];
      for (const d of downstream) {
        if (d.status !== "done" && d.status !== "canceled") {
          // FR-83：改走统一受阻入口（`hold` 路由）—— 补齐 block_kind/blocked_at/评论/事件/尝试收口，
          // 但**保持受阻**（评审门不是"等父任务自动提升"）。
          try {
            store.blockTask(d.identifier, { kind: "dependency", reason: `上游${reason === "upstream-failed" ? "失败" : "评审未过"}：${taskId}`, actor: "team", route: "hold" });
            blocked.push(d.identifier);
          } catch { /* 单个下游失败不影响其它下游 */ }
        }
      }
      if (blocked.length) store.recordAudit({ actor: "team", action: "review-gate", target: taskId, allowed: false, reason, detail: blocked.join(",") });
      return blocked;
    },
    /** 团队任务结果 → 项目任务状态（部分完成回流；不自动解锁下游）。 */
    applyTeamTaskOutcome(teamTaskId, { outcome, reviewPassed = true, evidence = "" } = {}) {
      const row = db.prepare("select * from team_tasks where id = ?").get(teamTaskId);
      if (!row) throw new TbError("TEAM_TASK_NOT_FOUND", `团队任务不存在：${teamTaskId}`, { teamTaskId });
      const t = store.getTaskById(row.task_id);
      const ev = evidence ? `（证据：${evidence}）` : "";
      if (outcome === "completed") {
        db.prepare("update tasks set status = 'in_review', version = version + 1, updated_at = ? where id = ?").run(nowIso(), t.id);
        if (t.status !== "in_review") store.recordTaskEvent(t.id, { type: "status_changed", from: t.status, to: "in_review", actor: "team" }); // FR-112
        if (!t.reviewRequestedAt) store.markReviewRequested(t.id); // FR-111（`-195`）：团队回流进待验收也补
        db.prepare("update team_tasks set status = 'completed', updated_at = ? where id = ?").run(nowIso(), teamTaskId);
        if (row.kind === "review" && reviewPassed !== true) store.blockDownstream(t.id, "review-not-passed");
        store.addComment(t.id, { body: `团队回报：完成 → 提交待验收${ev}` }); // 自动登记反馈
        // 卡 `-259`（R184）：团队回报的 evidence 就是这次尝试的结论，带进摘要
        store.markTaskSucceeded(t.identifier, { summary: evidence || "团队回报完成" }); // FR-78：成功即清零失败计数
      } else if (outcome === "failed") {
        // FR-80：团队回报失败也走统一受阻入口（transient）
        db.prepare("update tasks set status = 'blocked', version = version + 1, updated_at = ? where id = ?").run(nowIso(), t.id);
        if (t.status !== "blocked") store.recordTaskEvent(t.id, { type: "status_changed", from: t.status, to: "blocked", actor: "team" }); // FR-112
        db.prepare("update team_tasks set status = 'failed', updated_at = ? where id = ?").run(nowIso(), teamTaskId);
        store.blockDownstream(t.id, "upstream-failed");
        store.addComment(t.id, { body: `团队回报：失败 → 受阻${ev}` }); // 自动登记失败反馈
        store.recordTaskFailure(t.identifier, { error: evidence || "团队回报失败", outcome: "failed" }); // FR-78：计入熔断
      } else {
        throw invalidField("outcome", "outcome 必须是 completed 或 failed");
      }
      return store.getTaskById(t.id);
    },
    applyTeamRunProgress(teamId, outcomes = []) {
      if (!store.getTeamRun(teamId)) throw new TbError("TEAM_NOT_FOUND", `团队不存在：${teamId}`, { teamId });
      const results = outcomes.map((o) => ({ teamTaskId: o.teamTaskId, task: store.applyTeamTaskOutcome(o.teamTaskId, { outcome: o.outcome, reviewPassed: o.reviewPassed }) }));
      const status = store.finishTeamRun(teamId);
      return { teamId, status, results };
    },
    finishTeamRun(teamId) {
      if (!store.getTeamRun(teamId)) throw new TbError("TEAM_NOT_FOUND", `团队不存在：${teamId}`, { teamId });
      const tasks = db.prepare("select status from team_tasks where team_id = ?").all(teamId).map((r) => r.status);
      let status;
      if (tasks.length === 0) status = "staged";
      else if (tasks.some((s) => s === "open" || s === "running")) status = "running";
      else if (tasks.every((s) => s === "failed")) status = "failed";
      else status = "completed";
      db.prepare("update team_runs set status = ?, updated_at = ? where id = ?").run(status, nowIso(), teamId);
      return status;
    },
    stats() {
      const count = (sql) => db.prepare(sql).get().n;
      return {
        projects: count("select count(*) as n from projects"),
        tasks: count("select count(*) as n from tasks"),
        comments: count("select count(*) as n from comments"),
        ownedTasks: count("select count(*) as n from tasks where owner is not null and owner <> ''"),
        legacyOwnerLabels: count("select count(*) as n from tasks where labels like '%owner:%'"),
        dbPath,
        dataDir,
        // 卡 `-237`：`role` = writer | follower；follower 表示「另一个实例正持有写者租约」。
        // 这里刻意用 **现读**（fresh）：health 是给「我现在能不能写」这个判断看的，
        // 吃 15s 的本地缓存会让提示滞后于事实。
        role: typeof store.instanceRoleFresh === "function" ? store.instanceRoleFresh() : "writer",
        leaseOwner: typeof store.instanceLeaseOwnerFresh === "function" ? store.instanceLeaseOwnerFresh() : null,
        // 卡 `-236`：默认目录搬家后的**只读**迁移提示（空新库 + 有数据的旧库）。由宿主侧探测后挂上，探测不到就是 null。
        dataDirHint: store.dataDirHint ?? null,
        schemaVersion: SCHEMA_VERSION,
        migration,
      };
    },
  };

  // 项目记忆：同库、同事务语义，但**不感知** MCP/CLI/Web（只是用例层的又一扇门）。
  Object.assign(store, createMemoryApi({ db, nowIso, randomUUID }));
  // 卡 `-237`（R173）：多实例单写者租约（不 acquire 的调用方恒 writer ⇒ 零行为变化）。
  Object.assign(store, createLeaseApi({ db, nowIso, randomUUID }));

  return store;
}
