/**
 * 卡 `-306`（需求 `R183`）：主会话下发与建会话失败的**判定口径**（纯函数，无 IO）。
 *
 * 背景（真机 `dsh 0.2.2-rc.5` · pid 58392 · 2026-11-24）：
 * - `sessionController.prompt` 对一个**冷会话**（未在 DSH 里打开）会先 `resume`，
 *   而 resume 要 `agentPresets.mount(agentCtx)` → `bind(ctx)` → `scopeOf(ctx)`；
 *   插件侧自铸的 ctx 不被接受 ⇒ 抛 `Agent preset binding requires a scoped context`。
 * - 同一个函数在**热会话**上不 resume ⇒ 不触发 binding。
 * - 因此「投递失败」不是一个原因：`session-cold` 与 `prompt-unavailable` 要分开报，
 *   前者人点一下侧栏就能解决，后者是宿主能力缺失 —— 混成一个码，人无法据此行动。
 *
 * 同理，「建会话」失败后旧实现会回落到 `sessions.create()` 产出的**裸会话**（如 `session-1`：
 * 无 cwd、无 preset、不可 resume），却照样被写成项目主会话指针 ⇒ 看板说「重建成功」，
 * 实际指着一个打不开的会话。故这里给出**落指针前的统一校验**。
 */

/** 宿主 rc.5 的冷会话恢复签名：命中即判定「会话是冷的」。 */
export const COLD_SESSION_SIGNATURE = "Agent preset binding requires a scoped context";

/** 指向不存在会话的签名（`session "x" not found` / `session/not-found`）。只认「session + not found」，不误伤 workspace not found。 */
const NOT_FOUND_SIGNATURE = /session\b[^\n]{0,80}?\bnot found|session[\/-]not[- ]?found/i;

/**
 * 判定一个宿主抛出的错误是否表示「会话不存在」。
 *
 * 宿主有**两种**写法（实测 `dsh 0.2.2-rc.5`）：
 * - `dsh-session-query` 的 `SessionQueryError.code = "SESSION_QUERY_SESSION_NOT_FOUND"`
 * - `dsh-api-session-controller` 的 `ApiSessionNotFound.code = "session/not-found"`
 * 只看其中一种，另一种就会落到「判不准」⇒ 裸会话又被当成建成。故两种码 + 文本兜底一起认。
 */
export function isSessionNotFound(error) {
  const code = String(error?.code ?? "");
  if (code === "SESSION_QUERY_SESSION_NOT_FOUND" || code === "session/not-found") return true;
  return NOT_FOUND_SIGNATURE.test(String(error?.message ?? error ?? ""));
}

/**
 * 把多次投递尝试的错误信息归纳成**一个可行动的码** + 一句人话指引。
 *
 * @param {string[]} reasons - 每次尝试的错误文本（按尝试顺序）。
 * @returns {{code: string, guidance: string}} `code` ∈ `session-cold` | `session-not-found` | `prompt-unavailable`
 */
export function classifyDeliveryFailure(reasons = []) {
  const list = (Array.isArray(reasons) ? reasons : [reasons]).map((r) => String(r ?? ""));
  if (list.some((r) => r.includes(COLD_SESSION_SIGNATURE))) {
    return {
      code: "session-cold",
      guidance: "目标会话是冷的（没有在 DSH 里打开）：dsh 0.2.2-rc.5 冷会话恢复要求宿主作用域，插件侧无法自铸。请先在 DSH 侧栏打开该会话，再点一次下发。",
    };
  }
  if (list.some((r) => NOT_FOUND_SIGNATURE.test(r))) {
    return {
      code: "session-not-found",
      guidance: "目标会话在本机不存在：请「改绑到本工作区已有会话」或重建项目主会话后重试。",
    };
  }
  return {
    code: "prompt-unavailable",
    guidance: "宿主没有可用的投递通道（sessionController.prompt 与 sessions.sendMessage 都不可用）：这是宿主能力缺失，不是卡片问题。",
  };
}

/**
 * 落主会话指针前的统一校验 —— **任一不满足都不许写指针**。
 *
 * @param {object} input
 * @param {string|null} input.sessionId - 宿主返回的会话标识。
 * @param {boolean|null|undefined} input.exists - `sessionExists()` 的 `exists`（`null` = 探不到）。
 * @param {string|null} input.requestedCwd - 期望工作区（项目 workspacePath）。
 * @param {string|null} input.originCwd - 该会话的真实 cwd（`null` = 未返回 / 探不到）。
 * @param {boolean} input.requireWorkspace - **新建会话**必须为 true：建的时候我们就给了 cwd，
 *   拿不回 cwd 本身就是缺陷签名（裸会话：`header.cwd === undefined`）。
 *   对「已存在的会话」保持 false —— 那种情况探不到 cwd 只是判不准，不得据此拒绝。
 * @returns {{ok: boolean, reason: string|null, detail: string|null}}
 */
export function evaluateSessionCreation({ sessionId = null, exists = null, requestedCwd = null, originCwd = null, requireWorkspace = false } = {}) {
  if (!sessionId) return { ok: false, reason: "no-session-id", detail: "宿主没有返回会话标识" };
  if (exists === false) {
    return { ok: false, reason: "session-not-exists", detail: `宿主声称建好了 ${sessionId}，但该会话在本机不存在（通常是回落成了裸会话）` };
  }
  // 只对「**探到了会话、却拿不回 cwd**」判死。宿主没有 sessionQuery（`exists===null`）属判不准，
  // 照旧不拦 —— 否则会把不支持探测的宿主整体打死（`tests/session-naming` 就是这种情况）。
  if (requireWorkspace && exists === true && requestedCwd && !originCwd) {
    return {
      ok: false,
      reason: "session-workspace-missing",
      detail: `宿主建出的 ${sessionId} 没有工作区（header.cwd 缺失 = 裸会话签名），项目工作区是 ${requestedCwd}`,
    };
  }
  if (requestedCwd && originCwd && originCwd !== requestedCwd) {
    return { ok: false, reason: "session-other-workspace", detail: `会话落在 ${originCwd}，项目工作区是 ${requestedCwd}` };
  }
  return { ok: true, reason: null, detail: null };
}

/**
 * 卡 `-310`（需求 `R202`）：**投递失败时的下一步与卡片留痕**（纯函数，无 IO）。
 *
 * 真机事故（2026-11-25 · `/tmp/dsh-web.log:400`）：`/exec-cli` 经主会话下发回
 * `delivered:false / session-cold`，但
 *   ① 卡片上**一条评论都没有** —— 人只看到一条 toast，回看卡面是干净的；
 *   ② `nextAction` 写死「先『打开执行会话』确认主会话可用」，而该实例
 *      `host.capabilities.uiWorkspace=false` ⇒ **这个按钮在服务端那条路上必然失败**。
 *
 * 所以这里把「人话指引」收成一份判据：
 *   · `uiWorkspace === true`  ⇒ 可以指「打开执行会话」按钮；
 *   · 其它（false / null / 探不到）⇒ **按不可用处理**，改写「DSH 侧栏手动打开会话 <sid>」。
 * 判不准时偏向「给一条人真能照做的路」，而不是给人一个更漂亮的死按钮。
 */

/** 宿主是否具备「看板代打开会话」的能力位。只有**显式 true** 才算可用（判不准一律不算）。 */
export function canOpenSessionFromBoard(capabilities) {
  try { return capabilities?.uiWorkspace === true; } catch { return false; }
}

/** 把会话存活读数压成一行可核对的人话（`null` = 宿主没提供这项探测）。 */
export function formatSessionLiveness(state, sessionId = "") {
  if (!state || typeof state !== "object") return "探不到（宿主未提供 sessionState）";
  const parts = [];
  if (state.exists !== undefined) parts.push(`exists=${state.exists}`);
  if (state.live !== undefined) parts.push(`live=${state.live}`);
  if (state.running !== undefined) parts.push(`running=${state.running}`);
  if (state.pending !== undefined) parts.push(`pending=${state.pending}`);
  if (!parts.length) return "探不到（宿主未提供 sessionState）";
  const cold = state.exists === true && state.live === false ? " · 冷会话（未装载）" : "";
  return `${parts.join(" · ")}${cold}${sessionId ? `（${sessionId}）` : ""}`;
}

/**
 * @param {object} input
 * @param {string} input.reason - 失败原因码（`session-cold` / `session-not-found` / `prompt-unavailable` / 宿主原文）
 * @param {string|null} input.sessionId - 目标（主）会话
 * @param {string|null} input.source - 会话来源（`project-main` / `task` …）
 * @param {object|null} input.capabilities - 宿主能力位（与 `/api/health` 的 `host.capabilities` 同源）
 * @param {object|null} input.liveness - `sessionState()` 的返回（可空）
 * @returns {{mode: "board-open"|"sidebar-manual", nextAction: string, commentBody: string}}
 */
export function buildDeliveryFailureGuide({ reason = "", sessionId = null, source = null, capabilities = null, liveness = null } = {}) {
  const code = String(reason ?? "").trim() || "not-delivered";
  const sid = String(sessionId ?? "").trim();
  const openable = canOpenSessionFromBoard(capabilities);
  const directCaveat = "确需服务端直跑可显式传 `direct:true` —— 但直跑的执行记录不在任何会话里";
  const nextAction = openable
    ? `点卡片上的「打开执行会话」（主会话 ${sid || "（未绑定）"}）把它打开，确认可用后再点一次下发；${directCaveat}。`
    : `看板无法代打开（宿主 uiWorkspace 不可用）：请在 DSH 侧栏手动打开主会话 ${sid || "（未绑定）"}，保持打开后再点一次下发；${directCaveat}。`;
  const commentBody = [
    `⚠ 主会话下发失败：delivered:false，未回落直跑`,
    `- 原因码：${code}`,
    `- 会话：${sid || "（未绑定）"}（来源 ${source ?? "未知"}）`,
    `- 存活：${formatSessionLiveness(liveness, sid)}`,
    `- 下一步：${nextAction}`,
    `- 说明：本卡状态与归属未动（没投递成功就不认领、不绑会话）。`,
  ].join("\n");
  return { mode: openable ? "board-open" : "sidebar-manual", nextAction, commentBody };
}
