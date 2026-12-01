/**
 * 主会话健康度（卡 `-311` / 需求 `R203`）。
 *
 * 守的是什么：配置页此前只有一枚存活徽标（`exists` / `live` 两个布尔）与一段通用说明。
 * 真机现场（2026-11-25）：主会话 `exists=true · live=false`、6 条绑定会话 `live` 0/6，
 * 页面上是有黄标的，但**没有任何一处把「它坏了」与「下一步点哪里」连起来** ——
 * 人只能自己去猜是「重建」「改绑」还是「重载」。
 *
 * 本模块只做一件事：把**已经探到的读数**翻译成一条可判定的结论。它不探活、不写库、不建会话
 * （探活在 `api.mjs` 的 `sessionStateOf` / `sessionOriginOf`，本模块接收它们的输出）。
 *
 * 六态（顺序即优先级，先命中先返回）：
 *   unbound          项目没有主会话指针
 *   missing          宿主明确说这条会话不存在（`exists===false`）
 *   foreign-workspace 会话属于另一个工作区（改绑/下发都会被归属门拦下）
 *   healthy          本实例装载着它（`live===true`）
 *   cold             文件在磁盘上、本实例没装载（投递必回 `session-cold`）
 *   unknown          探不到（`exists===null` / 没有读数）—— **不得当成失效，也不得当成健康**
 */

/** 状态 → 展示口径（severity 与前端 pill 的 ok / warn / danger 一一对应）。 */
export const MAIN_HEALTH_LABELS = Object.freeze({
  unbound: { label: "未绑定主会话", severity: "danger" },
  missing: { label: "主会话已失效", severity: "danger" },
  "foreign-workspace": { label: "主会话归属别的工作区", severity: "danger" },
  cold: { label: "存在 · 未装载", severity: "warn" },
  unknown: { label: "未探活", severity: "warn" },
  healthy: { label: "在线", severity: "ok" },
});

/** 可用动作 id（前端按 id 决定画哪些按钮；不在这里决定文案与能力位）。 */
export const MAIN_HEALTH_ACTIONS = Object.freeze({
  OPEN: "open-session",        // 去 DSH 侧栏打开它（唯一能让 cold 变 healthy 的人工动作）
  PROBE: "probe",              // 重跑只读探活（health 端点）
  PROBE_HOST: "probe-host",    // 只读探测宿主「建会话」能力
  PROBE_CANDIDATES: "probe-candidates", // 只读列出本工作区候选会话
  PROMOTE: "promote",          // 升级盖绑：把候选会话接为主会话
  REBUILD: "rebuild",          // 让宿主新建一条主会话（当前 rc.5 下不可用，仍保留入口）
});

const ACTIONS_BY_STATUS = Object.freeze({
  unbound: [MAIN_HEALTH_ACTIONS.PROBE_HOST, MAIN_HEALTH_ACTIONS.PROBE_CANDIDATES, MAIN_HEALTH_ACTIONS.PROMOTE, MAIN_HEALTH_ACTIONS.REBUILD],
  missing: [MAIN_HEALTH_ACTIONS.PROBE_CANDIDATES, MAIN_HEALTH_ACTIONS.PROMOTE, MAIN_HEALTH_ACTIONS.PROBE_HOST, MAIN_HEALTH_ACTIONS.REBUILD],
  "foreign-workspace": [MAIN_HEALTH_ACTIONS.PROBE_CANDIDATES, MAIN_HEALTH_ACTIONS.PROMOTE, MAIN_HEALTH_ACTIONS.OPEN],
  cold: [MAIN_HEALTH_ACTIONS.OPEN, MAIN_HEALTH_ACTIONS.PROMOTE, MAIN_HEALTH_ACTIONS.PROBE_CANDIDATES],
  unknown: [MAIN_HEALTH_ACTIONS.PROBE, MAIN_HEALTH_ACTIONS.PROBE_CANDIDATES, MAIN_HEALTH_ACTIONS.PROMOTE],
  healthy: [MAIN_HEALTH_ACTIONS.OPEN],
});

/**
 * @param {object} input
 * @param {string|null} input.mainSessionId  项目主会话指针
 * @param {{exists?:boolean|null, live?:boolean, running?:boolean, status?:string|null, pending?:number}|null} [input.liveness]
 *        `sessionStateOf()` 的输出（`exists` 三态：true / false / null=判不准）
 * @param {{cwd?:string|null, projectId?:string|null, mismatch?:boolean|null}|null} [input.origin]
 *        `sessionOriginOf()` 的输出
 * @param {string|null} [input.workspacePath] 项目工作区（仅用于读数展示与文案）
 * @returns {{status:string,label:string,severity:string,reasons:string[],readings:object,actions:string[],runnable:boolean}}
 */
export function evaluateMainSessionHealth({ mainSessionId = null, liveness = null, origin = null, workspacePath = null } = {}) {
  const sid = mainSessionId ? String(mainSessionId) : null;
  const exists = liveness ? (liveness.exists ?? null) : null;
  const live = Boolean(liveness?.live);
  const running = Boolean(liveness?.running);
  const readings = {
    sessionId: sid,
    exists,
    live,
    running,
    status: liveness?.status ?? null,
    pending: liveness?.pending ?? 0,
    cwd: origin?.cwd ?? null,
    workspacePath: workspacePath ?? null,
  };

  const build = (status, reasons) => {
    const meta = MAIN_HEALTH_LABELS[status] ?? MAIN_HEALTH_LABELS.unknown;
    return {
      status,
      label: meta.label,
      severity: meta.severity,
      reasons,
      readings,
      actions: [...(ACTIONS_BY_STATUS[status] ?? ACTIONS_BY_STATUS.unknown)],
      // 只有「本实例装载着」才算**可下发**：cold 会回 session-cold，missing 更不行。
      runnable: status === "healthy",
    };
  };

  if (!sid) {
    return build("unbound", ["项目没有主会话指针：所有「主会话下发 / 开局提示词」都会回 `no-main-session`。"]);
  }
  if (exists === false) {
    return build("missing", [`会话 ${sid} 在本机已不存在（宿主 \`sessionQuery.observeSession\` 明确回不存在）—— 指针指向一条空会话。`]);
  }
  if (origin?.mismatch === true) {
    return build("foreign-workspace", [
      `这条会话的工作区是 ${origin?.cwd ?? "未知"}，不属于本项目（${workspacePath ?? "未设置工作区"}）—— 下发会被归属门拦下。`,
    ]);
  }
  if (live) {
    return build("healthy", [running ? "本实例正驱动这条会话（运行中）。" : "本实例已装载这条会话（空闲）。"]);
  }
  if (exists === true) {
    return build("cold", [
      "会话文件在磁盘上，但本实例没有装载它 ⇒ 投递会回 `session-cold`。",
      "先在本实例（`:3080` 窗口）的侧栏打开它一次，或直接升级盖绑一条已在线的会话。",
    ]);
  }
  return build("unknown", ["宿主未给出存在性（`exists=null`）：判不准 —— 既不当作健康，也不当作失效。"]);
}
