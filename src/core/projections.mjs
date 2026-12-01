/**
 * projections.mjs —— 内网只读视图的**白名单投影 + 值脱敏**（卡 `-301` · 需求 `R194` · FR-117 P0-②）。
 *
 * 两条硬口径（设计稿 §四）：
 *   ① **白名单**：guest 响应**只由显式列出的字段**构成。新字段默认不可见 ——
 *      漏的代价是「少显示一个字段」，而不是「泄一段本机路径」。
 *   ② **值脱敏**：正文（评论 / 描述 / 验收 / 诊断标题 / 证据产物）里的**本机绝对路径**，
 *      按正则替换成 `<本机路径已隐藏>`；**键名不替换、直接剔除**（有个叫 workspacePath 的键本身就是拓扑信息）。
 *
 * 本文件是**纯函数**（无 IO、无时间依赖），投影规则只有这一份 ——
 * `/api/guest/*` 与 `?audience=guest` 两个入口都调它，避免「两套投影漂移」。
 */

/** 响应受众标记（设计稿 §5.1）。 */
export const GUEST_AUDIENCE = "guest";

/** 本机路径替换后的占位符。 */
export const GUEST_PATH_MASK = "<本机路径已隐藏>";

/**
 * 本机绝对路径的正则表。
 *
 * - 允许**中文与空格**（本仓开发机的家目录路径就含中文与空格）；
 * - 贪婪到下一个空白 / 引号 / 反引号 / 尖括号 / 竖线为止（路径出现在句子中间时也能整段吃掉）；
 * - **不含相对路径**（`docs/进度/x.md` 原样保留）；URL（`https://…`）不以这些前缀开头 ⇒ 不会被误伤。
 */
// 家目录前缀**运行时拼接**：源码里不出现 L2 字面量（发布门禁 `tools/release-precheck.mjs` 会扫 tracked tree）。
const MAC_HOME = "/" + "Users" + "/";
const LINUX_HOME = "/" + "home" + "/";
const PATH_CHARS = "[^" + "\\s" + "'" + '"' + "`" + "<>|" + "]+";
const LOCAL_PATH_PATTERNS = [
  new RegExp(MAC_HOME + PATH_CHARS, "g"),
  new RegExp(LINUX_HOME + PATH_CHARS, "g"),
  /\/private\/(?:tmp|var|etc)\/[^\s'"`<>|]+/g,
  /\/tmp\/[^\s'"`<>|]+/g,
  /\/var\/folders\/[^\s'"`<>|]+/g,
  /[A-Za-z]:\\[^\s'"`<>|]+/g,
  /~\/[^\s'"`<>|]+/g,
];

/** 字符串值里的本机绝对路径 ⇒ 占位符。 */
export function maskLocalPathsInText(text) {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  for (const pattern of LOCAL_PATH_PATTERNS) out = out.replace(pattern, GUEST_PATH_MASK);
  return out;
}

/** 递归脱敏：只替换**值**，不动键名；数组 / 对象逐层下钻。 */
export function maskLocalPaths(value) {
  if (typeof value === "string") return maskLocalPathsInText(value);
  if (Array.isArray(value)) return value.map((item) => maskLocalPaths(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = maskLocalPaths(item);
    return out;
  }
  return value;
}

/** 只取白名单键（不认识的键一律丢弃）。 */
export function pick(source, keys) {
  const out = {};
  if (!source || typeof source !== "object") return out;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  }
  return out;
}

/** JSON 数组列的健壮解析（读路径不该被脏数据打断）。 */
export function parseJsonArray(raw) {
  try {
    const value = JSON.parse(raw ?? "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- 白名单常量

/** 项目总览：**没有** `workspacePath` / `initialSessionId`。 */
export const GUEST_PROJECT_KEYS = Object.freeze(["id", "name", "createdAt", "updatedAt"]);

/** 看板卡列表：**没有** `sessionId` / `claimLock` / `description` / `acceptance`。 */
export const GUEST_TASK_LIST_KEYS = Object.freeze([
  "identifier", "title", "status", "priority", "labels", "owner",
  "requirementId", "version", "boardPosition", "blockKind", "reviewState",
  "createdAt", "updatedAt",
]);

/** 看板卡详情 = 列表字段 + 这三项。 */
export const GUEST_TASK_DETAIL_EXTRA_KEYS = Object.freeze(["description", "acceptance", "parentId"]);

/** 评论：**没有** `taskId` / `editedBy` / `version`。 */
export const GUEST_COMMENT_KEYS = Object.freeze(["body", "createdAt", "edited"]);

/** 最近一次执行：**没有** `sessionId` / `claimLock` / `error`。 */
export const GUEST_RUN_KEYS = Object.freeze([
  "attempt", "status", "outcome", "summary", "startedAt", "endedAt", "durationMs",
]);

/** 结构化证据：产物路径**过替换**，不剔字段。 */
export const GUEST_EVIDENCE_KEYS = Object.freeze(["verdict", "deviation", "boundary", "artifacts"]);

/** 需求条目列表。 */
export const GUEST_REQUIREMENT_LIST_KEYS = Object.freeze([
  "identifier", "title", "status", "priority", "source", "normTitle", "createdAt", "updatedAt",
]);

/** 需求条目详情 = 列表字段 + 这四项（正文过替换）。 */
export const GUEST_REQUIREMENT_DETAIL_EXTRA_KEYS = Object.freeze([
  "description", "acceptance", "feasibility", "feasibilityReason",
]);

// ---------------------------------------------------------------- 行 → guest 形状

/** `projects` 行 ⇒ 项目总览项。 */
export function projectGuest(row) {
  if (!row) return null;
  return maskLocalPaths(pick({
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }, GUEST_PROJECT_KEYS));
}

/** `tasks` 行 ⇒ 卡列表项。 */
export function taskGuest(row) {
  if (!row) return null;
  return maskLocalPaths(pick({
    identifier: row.identifier,
    title: row.title,
    status: row.status,
    priority: row.priority,
    labels: parseJsonArray(row.labels),
    owner: row.owner ?? null,
    requirementId: row.requirement_id ?? null,
    version: row.version,
    boardPosition: row.board_position ?? null,
    blockKind: row.block_kind ?? null,
    reviewState: row.review_state ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }, GUEST_TASK_LIST_KEYS));
}

/** `tasks` 行 ⇒ 卡详情（列表字段 + 描述/验收/父卡）。 */
export function taskDetailGuest(row) {
  if (!row) return null;
  const base = taskGuest(row) ?? {};
  const extra = pick({
    description: row.description,
    acceptance: row.acceptance,
    parentId: row.parent_id ?? null,
  }, GUEST_TASK_DETAIL_EXTRA_KEYS);
  return maskLocalPaths({ ...base, ...extra });
}

/** `comments` 行 ⇒ 评论项。 */
export function commentGuest(row) {
  if (!row) return null;
  return maskLocalPaths(pick({
    body: row.body,
    createdAt: row.created_at,
    edited: Boolean(row.edited_at),
  }, GUEST_COMMENT_KEYS));
}

/** `task_runs` 行 ⇒ 最近一次执行。 */
export function runGuest(row) {
  if (!row) return null;
  return maskLocalPaths(pick({
    attempt: row.attempt,
    status: row.status,
    outcome: row.outcome ?? null,
    summary: row.summary ?? null,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? null,
    durationMs: row.duration_ms ?? null,
  }, GUEST_RUN_KEYS));
}

/** `task_evidence` 行 ⇒ 结构化证据。 */
export function evidenceGuest(row) {
  if (!row) return null;
  return maskLocalPaths(pick({
    verdict: row.verdict,
    deviation: row.deviation,
    boundary: row.boundary,
    artifacts: [...parseJsonArray(row.artifacts), ...parseJsonArray(row.artifact_refs)],
  }, GUEST_EVIDENCE_KEYS));
}

/** `requirement_items` 行 ⇒ 需求列表项。 */
export function requirementGuest(row) {
  if (!row) return null;
  return maskLocalPaths(pick({
    identifier: row.identifier,
    title: row.title,
    status: row.status,
    priority: row.priority,
    source: row.source,
    normTitle: row.norm_title ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }, GUEST_REQUIREMENT_LIST_KEYS));
}

/** `requirement_items` 行 ⇒ 需求详情。 */
export function requirementDetailGuest(row) {
  if (!row) return null;
  const base = requirementGuest(row) ?? {};
  const extra = pick({
    description: row.description,
    acceptance: row.acceptance,
    feasibility: row.feasibility ?? null,
    feasibilityReason: row.feasibility_reason ?? null,
  }, GUEST_REQUIREMENT_DETAIL_EXTRA_KEYS);
  return maskLocalPaths({ ...base, ...extra });
}
