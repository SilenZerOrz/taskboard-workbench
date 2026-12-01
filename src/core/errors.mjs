/**
 * 统一错误与退出码（FR-21 / FR-33 契约）。
 *
 * 退出码：0 成功 · 2 输入错误 · 3 服务或存储不可用 · 4 数据或响应错误 · 5 冲突
 * 所有错误都带机器可读的 `code`，CLI 以 JSON 形式写到 stderr。
 */

export const EXIT = Object.freeze({
  OK: 0,
  USAGE: 2,
  SERVICE: 3,
  DATA: 4,
  CONFLICT: 5,
});

/** 类别 → 退出码的权威映射（新增错误码时必须在此登记类别）。 */
export const ERROR_CATEGORY = Object.freeze({
  // 输入/用法
  USAGE_ERROR: EXIT.USAGE,
  MISSING_FIELD: EXIT.USAGE,
  INVALID_FIELD: EXIT.USAGE,
  INVALID_ID: EXIT.USAGE,
  INVALID_STATUS: EXIT.USAGE,
  INVALID_PRIORITY: EXIT.USAGE,
  INVALID_LABEL: EXIT.USAGE,
  MISSING_VERSION: EXIT.USAGE,
  UNKNOWN_COMMAND: EXIT.USAGE,
  UNKNOWN_OPTION: EXIT.USAGE,
  // FR-03：删除项目必须先显式确认（缺确认 ⇒ 用法错误，避免误触删掉项目）
  PROJECT_DELETE_UNCONFIRMED: EXIT.USAGE,
  // FR-57（2026-10-29 修订 · A）：资料引入**只建索引、不产生条目**。
  // 旧 `mode:"items"/"both"` 显式拒绝（不静默降级成 doc-only）——「那条路不存在」要在契约层成立。
  INTAKE_ITEMS_DISABLED: EXIT.USAGE,

  // 存储不可用
  STORE_UNAVAILABLE: EXIT.SERVICE,
  DB_OPEN_FAILED: EXIT.SERVICE,

  // 数据/响应错误
  DATA_ERROR: EXIT.DATA,
  NOT_FOUND: EXIT.DATA,
  PROJECT_NOT_FOUND: EXIT.DATA,
  TASK_NOT_FOUND: EXIT.DATA,
  COMMENT_NOT_FOUND: EXIT.DATA,
  // FR-17 红线④：机器证据评论（【自动复核】…）一旦可能被评审引用，编辑即"改写证据"的旁路 ⇒ 拒绝编辑
  COMMENT_NOT_EDITABLE: EXIT.DATA,
  PARENT_NOT_FOUND: EXIT.DATA,
  PARENT_CROSS_PROJECT: EXIT.DATA,
  PARENT_ALREADY_SET: EXIT.DATA,
  PARENT_CYCLE: EXIT.DATA,
  REQUIREMENT_NOT_FOUND: EXIT.DATA,
  REQUIREMENT_DOC_NOT_FOUND: EXIT.DATA,
  CANDIDATE_NOT_FOUND: EXIT.DATA,
  DEPENDENCY_SELF: EXIT.USAGE,
  DEPENDENCY_CROSS_PROJECT: EXIT.DATA,
  DEPENDENCY_CYCLE: EXIT.DATA,
  SPLIT_EMPTY: EXIT.DATA,
  AI_OUTPUT_INVALID: EXIT.DATA,
  AI_UNAVAILABLE: EXIT.SERVICE,
  EXECUTION_NOT_AUTHORIZED: EXIT.DATA,
  EXECUTION_NOT_ATTRIBUTED: EXIT.DATA,
  EXECUTION_ALREADY_RUNNING: EXIT.CONFLICT,
  EXECUTION_CIRCUIT_OPEN: EXIT.CONFLICT,
  TASK_LOCKED: EXIT.CONFLICT,
  // 人工校验任务（FR-85b）：人在环升级门的拒绝类错误
  HUMAN_REVIEW_NOT_CLAIMABLE: EXIT.CONFLICT,
  HUMAN_REVIEW_NOT_EXECUTABLE: EXIT.CONFLICT,
  // 评审门（FR-83 补口 · 卡 `-162`）：待验收卡未评审通过就想收口 ⇒ 冲突类（可重试的同类语义：
  // "先评审"是可走通的另一条路），显式 skipReview=true 才是合法逃生口
  REVIEW_NOT_APPROVED: EXIT.CONFLICT,
  // 自动复核（FR-90）：项目没配工作区目录，没地方跑验证命令
  PROJECT_WORKSPACE_MISSING: EXIT.USAGE,
  HUMAN_REVIEW_ALREADY_EXISTS: EXIT.CONFLICT,
  HUMAN_REVIEW_ALREADY_CONCLUDED: EXIT.CONFLICT,
  HUMAN_REVIEW_PENDING: EXIT.CONFLICT,
  HUMAN_REVIEW_NOT_CONFIDENT: EXIT.DATA,
  HUMAN_REVIEW_CANNOT_DONE: EXIT.DATA,
  HUMAN_REVIEW_NOT_KIND: EXIT.DATA,
  HUMAN_REVIEW_DRAFT_INVALID: EXIT.DATA,
  GOVERNANCE_AGENT_DONE: EXIT.DATA,
  GOVERNANCE_REVIEW_BLOCKED: EXIT.DATA,
  TEAM_NOT_FOUND: EXIT.DATA,
  TEAM_TASK_NOT_FOUND: EXIT.DATA,
  // FR-50：团队模板非法（角色缺失 / 数量为 0 / 角色名不在契约集合内）⇒ 拒绝建队
  INVALID_TEAM_TEMPLATE: EXIT.USAGE,
  AGENT_CANNOT_CLAIM_BACKLOG: EXIT.DATA,
  AGENT_CANNOT_SET_DONE: EXIT.DATA,
  AGENT_CANNOT_FINALIZE: EXIT.DATA,

  // 冲突
  // 卡 `-229`（R170）：开局缺口投递时项目还没绑主会话 ⇒ 冲突类（先绑/重建主会话再重试；非数据错误）
  NO_MAIN_SESSION: EXIT.CONFLICT,
  // 卡 `-306`（R183）：宿主声称建好了会话但该会话在本机不存在（多为回落成裸会话）⇒ 拒绝写主会话指针。
  SESSION_CREATE_UNVERIFIED: EXIT.CONFLICT,
  // 卡 `-293`（R197）：**只读文件查看端点**的逐条拒绝码。
  // 为什么每种拒绝一个码：验收③要求「`../` / workspace 外 / 不存在」各返回**明确**错误码 ——
  // 全塞进 USAGE_ERROR 等于没分。人看到码才知道是「路径写法不对」「越界」还是「文件真不在」。
  FILE_PATH_INVALID: EXIT.USAGE,      // path 参数缺失 / 不可解析
  FILE_PATH_TRAVERSAL: EXIT.USAGE,    // 路径含 `..` 穿越段 ⇒ 直接拒（不靠解析后兜底）
  FILE_OUTSIDE_WORKSPACE: EXIT.USAGE, // realpath 后落在项目 workspacePath 之外（含符号链接逃逸）
  FILE_NOT_FOUND: EXIT.DATA,           // 工作区内确实没有这个文件
  FILE_NOT_A_FILE: EXIT.DATA,         // 是目录 / 设备等，不是普通文件
  FILE_TOO_LARGE: EXIT.DATA,           // 超过只读查看上限（默认 512KB）
  FILE_NOT_TEXT: EXIT.DATA,            // 判定为二进制，不提供文本预览
  VERSION_CONFLICT: EXIT.CONFLICT,
  PROJECT_EXISTS: EXIT.CONFLICT,
  // FR-03：非空项目不得删除（仍有任务/需求条目/需求文档正文）⇒ 冲突，须先清空
  PROJECT_NOT_EMPTY: EXIT.CONFLICT,
  IDENTIFIER_CONFLICT: EXIT.CONFLICT,
  REQ_IDENTIFIER_CONFLICT: EXIT.CONFLICT,
  DEPENDENCY_EXISTS: EXIT.CONFLICT,
  DOC_EXISTS: EXIT.CONFLICT,
  // 卡 `-238`（R174）：执行者按卡选择 —— 三种「选不了」必须**分开报**，否则人分不清该去装 CLI、
  // 还是去改项目设置（forbiddenExecutors 优先级最高）。
  EXECUTOR_UNKNOWN: EXIT.USAGE,
  EXECUTOR_NOT_INSTALLED: EXIT.USAGE,
  EXECUTOR_FORBIDDEN: EXIT.USAGE,
  // 选了一个「不是 CLI 形态」的执行者（team / host-session）却打到 exec-cli 上 ⇒ 用法错误，并指路正确入口
  EXECUTOR_NOT_CLI: EXIT.USAGE,
  // 卡 `-237`（R173）：同一个库同一时刻只允许一个写者；follower 的所有写操作一律 409。
  FOLLOWER_READ_ONLY: EXIT.CONFLICT,
  // 卡 `-299`（R193 · FR-116 ③）：项目记忆 **已 accepted 的条目不许覆盖** —— 冲突类（409），
  // 回包必须带当前 digest，让人能判断「他读到的是哪一版」；原文件一个字节都不动。
  MEMORY_CONFLICT: EXIT.CONFLICT,
  // 条目不存在 / 没带 status（无法确认是 proposed）—— 数据错误，不是用法问题（先按 proposed 重写）。
  MEMORY_NOT_PROPOSED: EXIT.DATA,
  // 记忆目录还没建（先 init 再来写索引）
  MEMORY_DIR_MISSING: EXIT.DATA,
  // 子目录非法（绝对路径 / 含 `..`）—— 用法错误：只允许工作区内相对路径
  MEMORY_SUBDIR_INVALID: EXIT.USAGE,
  // 卡 `-300`（R194 · FR-117 P0-①）：内网只读视图的认证/授权与「启动闸」。
  // 为什么要单独登记：登记册里原本**没有** UNAUTHORIZED / FORBIDDEN ⇒ 不登记就会**静默落 400**，
  // 人看到「400 参数错」却不知道是「令牌不对」（设计稿 §〇 基线表的实测结论）。
  UNAUTHORIZED: EXIT.USAGE,        // 无令牌 / 令牌不认识 / 已撤销 / 已过期 ⇒ 一律 401
  FORBIDDEN: EXIT.USAGE,           // 身份成立但不许做这件事（非本机访问管理端）⇒ 403
  READ_ONLY_MODE: EXIT.USAGE,      // 只读视图里发写请求 ⇒ 403（设计稿 §六·3 闸 2）
  TOKEN_NOT_FOUND: EXIT.DATA,      // 令牌不存在
  TOKEN_ALREADY_REVOKED: EXIT.CONFLICT, // 重复撤销（幂等语义：已撤销就报冲突，不静默改写撤销时间）
  // 内网监听拒绝启动（fail-closed）：「要开内网但没有可用令牌」⇒ **进程起不来**（非 0 退出）。
  INTRANET_LISTEN_REFUSED: EXIT.SERVICE,
  // 卡 `-303`（R194 · FR-117 P1-②）：多终端写入策略的四类新码。
  // 为什么要单独登记：`TbError.exitCode = ERROR_CATEGORY[code] ?? EXIT.DATA` ⇒ 不登记就**静默落 400**，
  // 而这几条全部是「撞了」（409）或「请求本身不成立」（400），混成 400 会让人以为是参数错。
  CLAIM_LOST: EXIT.CONFLICT,            // 写回 / 心跳时执行锁不再属于本会话 ⇒ 409
  MISSING_IDEMPOTENCY_KEY: EXIT.USAGE,  // 写请求缺 `Idempotency-Key` ⇒ 400（缺参数 ≠ 撞版本）
  IDEMPOTENCY_KEY_REUSED: EXIT.CONFLICT,// 同键不同参 ⇒ 409
  IDEMPOTENCY_IN_PROGRESS: EXIT.CONFLICT,// 同键并发处理中 ⇒ 409
  RATE_LIMITED: EXIT.USAGE,             // 限流 ⇒ 显式 429（`httpStatusFor` 单列一档）
  // 卡 `-302`：内网 MCP 网关拒绝启动（上游写者不可达）⇒ 服务类错误，非 0 退出。
  MCP_GATEWAY_UPSTREAM_DOWN: EXIT.SERVICE,
});

/** 领域错误：带 code / 退出码 / 可选细节。 */
export class TbError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "TbError";
    this.code = code;
    this.details = details;
    this.exitCode = ERROR_CATEGORY[code] ?? EXIT.DATA;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

export function usageError(message, details) {
  return new TbError("USAGE_ERROR", message, details);
}

export function invalidField(field, message, details) {
  return new TbError("INVALID_FIELD", message ?? `字段 ${field} 非法`, details);
}

export function notFound(kind, key) {
  return new TbError(kind, `未找到：${key}`, { key });
}

/** 对外统一出口：任何异常都转成 { error, exitCode }。 */
export function toErrorPayload(error) {
  if (error instanceof TbError) {
    return { error: error.toJSON(), exitCode: error.exitCode };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    error: { code: "DATA_ERROR", message },
    exitCode: EXIT.DATA,
  };
}
