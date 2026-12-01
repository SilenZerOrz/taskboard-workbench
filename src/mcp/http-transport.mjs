/**
 * http-transport.mjs —— **MCP over HTTP/SSE 的传输层**（卡 `-302` · 需求 `R194` · FR-117 P1-①）。
 *
 * 设计稿 §2.1 选型 **B**：`POST /api/mcp`（JSON-RPC 2.0 请求-响应）+ `GET /api/mcp/events`（SSE 通知）。
 *
 * 三条硬约束（都是从既有代码事实推出来的，不是风格偏好）：
 *   ① 路径必须落 `/api/` 前缀下 —— 非 `/api/` 一律走静态分支，POST 直接 405（`server.mjs:145-153`）；
 *   ② SSE 端点**不能做成 router 分支** —— router 只回 `{status,payload}`，拿不到裸 response
 *      ⇒ 必须在 `createRequestHandler` 里像 `/api/events` 那样特判（`server.mjs:140-143`）；
 *   ③ **不另写一套工具逻辑** —— 复用 `dispatch.mjs`（stdio 与 HTTP 同一批 handler）。
 *
 * 本文件只做**传输层该做的事**：认证（令牌 → actor）、scope 闸、幂等闸、JSON-RPC 进出。
 * 业务门（归因 / 评审 / 治理 / 人工校验）仍在 `src/core/store.mjs` —— 那是唯一写入口。
 */
import { TbError } from "../core/errors.mjs";
import { verifyToken } from "../core/tokens.mjs";
import { createMcpDispatcher, rpcError, result } from "./dispatch.mjs";
import { TOOLS } from "./tools.mjs";

/** 工具 → 所需 scope（设计稿 §3.1 的五档词表；`read:full` 覆盖 `read:guest`）。 */
export const TOOL_SCOPES = Object.freeze({
  flow_start: "read:guest",
  project_info: "read:guest",
  norm_get: "read:guest",
  workbench_audit: "read:guest",
  requirement_list: "read:guest",
  requirement_upsert: "progress",
  requirement_change: "progress",
  card_create: "claim",
  card_progress: "progress",
  card_evidence_submit: "progress",
});

/** 写工具集合（幂等键只对它们必填；读工具带键无意义 —— D-9）。 */
export const WRITE_TOOLS = Object.freeze(TOOLS.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name));

export const MCP_PATH = "/api/mcp";
export const MCP_EVENTS_PATH = "/api/mcp/events";

/** 从请求头取令牌：`Authorization: Bearer` 首选；`X-TB-Token` 兼容；**不接受 query**。 */
export function extractBearer(headers = {}) {
  const auth = headers?.authorization ?? headers?.Authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
  }
  const alt = headers?.["x-tb-token"];
  if (typeof alt === "string" && alt.trim()) return alt.trim();
  return null;
}

/** scope 解析：库里存的是 JSON 数组字符串。 */
export function parseScopes(row) {
  const raw = row?.scopes ?? row?.scopesJson ?? null;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch { /* 坏数据 ⇒ 当没有权限（fail-closed） */ }
  }
  return [];
}

/** scope 覆盖：`read:full` 覆盖 `read:guest`；其余精确匹配。 */
export function scopeCovers(granted, required) {
  const list = Array.isArray(granted) ? granted : [];
  if (!required) return true;
  if (list.includes(required)) return true;
  // **读是基线**：任何一把能写/能评的令牌都必须能读（矩阵第 ① 行动作：人/agent 全量读、访客脱敏读）。
  // 否则会出现「有 progress 却读不到卡」这种把工具面劈成两半的怪状态。
  if (required === "read:guest" && list.some((scope) => ["read:full", "comment", "claim", "progress", "review"].includes(scope))) return true;
  return false;
}

/**
 * 认证（**每请求现查，不缓存** —— 撤销即刻生效）。
 * @returns {{ok:true, actor:string, scopes:string[], row:object}|{ok:false, reason:string}}
 */
export function authenticateMcpRequest(store, headers = {}) {
  const token = extractBearer(headers);
  if (!token) return { ok: false, reason: "missing" };
  const verdict = verifyToken(store, token);
  if (!verdict.ok) return { ok: false, reason: verdict.reason ?? "unknown", row: verdict.row ?? null };
  const row = verdict.row ?? {};
  return {
    ok: true,
    actor: String(row.actor ?? row.actorId ?? "").trim() || null,
    scopes: parseScopes(row),
    row,
  };
}

/** 稳定入参指纹（用于「同键不同参」的判定）。 */
export function requestFingerprint(value) {
  // 只对「键序无关」的 JSON 做指纹：键排序后序列化 ⇒ {a:1,b:2} 与 {b:2,a:1} 同指纹。
  const canonical = (v) => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = canonical(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(canonical(value ?? {}));
}

/** 需要的 scope 列表（card_progress 带 `status=in_review` 时额外要 `review` —— 仅「请求评审」）。 */
export function requiredScopesFor(toolName, args = {}) {
  const base = TOOL_SCOPES[toolName] ?? "read:guest";
  const required = [base];
  if (toolName === "card_progress" && String(args?.status ?? "").trim() === "in_review") required.push("review");
  return [...new Set(required)];
}

/**
 * 构造 HTTP 传输处理器。
 *
 * 返回的 `handle({ method, headers, body, remoteAddress })` 只服务 **`POST /api/mcp`**；
 * SSE 由 `server.mjs` 在 `createRequestHandler` 里特判（先调 `authenticateMcpRequest`）。
 */
export function createMcpHttpHandler({ store, readOnly = false, source = "http:mcp", legacy = false } = {}) {
  if (!store) throw new Error("createMcpHttpHandler 需要 store");
  const inflight = new Set();

  return async function handle({ method = "POST", headers = {}, body = null } = {}) {
    if (String(method).toUpperCase() !== "POST") {
      return { status: 405, payload: { error: { code: "METHOD_NOT_ALLOWED", message: "MCP over HTTP 只接受 POST /api/mcp" } }, headers: { allow: "POST" } };
    }
    const auth = authenticateMcpRequest(store, headers);
    if (!auth.ok) {
      const messages = {
        missing: "缺少令牌：请用 `Authorization: Bearer <token>` 请求（令牌不接受 query 参数）。",
        unknown: "令牌无效：不认识这把令牌。",
        revoked: "令牌已被撤销：请在本机重新签发一把。",
        expired: "令牌已过期：请在本机重新签发一把。",
      };
      return {
        status: 401,
        payload: { error: { code: "UNAUTHORIZED", message: messages[auth.reason] ?? "令牌无效。", details: { reason: auth.reason } } },
        headers: { "www-authenticate": 'Bearer realm="taskboard-mcp"' },
      };
    }

    const message = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (!message) {
      return { status: 400, payload: { error: { code: "INVALID_FIELD", message: "请求体必须是单个 JSON-RPC 对象" } } };
    }

    const toolName = message.method === "tools/call" ? message.params?.name : null;
    const toolArgs = message.method === "tools/call" ? (message.params?.arguments ?? {}) : {};
    const isWrite = toolName ? WRITE_TOOLS.includes(toolName) : false;

    // ---- scope 闸（先于一切副作用）：不足 ⇒ 403，**零写入** ----
    // `legacy`：**反证入口**（仅验证台用）—— 等价于「P1 之前没有 scope 词表」的旧口径。
    if (toolName && !legacy) {
      const required = requiredScopesFor(toolName, toolArgs);
      const missing = required.filter((scope) => !scopeCovers(auth.scopes, scope));
      if (missing.length) {
        try {
          store.recordAudit({ actor: auth.actor, action: "mcp-scope", target: toolName, allowed: false, reason: `${source}:forbidden`, detail: `missing=${missing.join(",")};granted=${auth.scopes.join(",")}` });
        } catch { /* 留痕失败不改变判定 */ }
        return {
          status: 403,
          payload: { error: { code: "FORBIDDEN", message: `令牌缺少 scope：${missing.join(" / ")}（本工具需要 ${required.join(" / ")}）`, details: { tool: toolName, requiredScope: required, missing, grantedScopes: auth.scopes } } },
        };
      }
    }

    // ---- 写工具：follower 闸（与 api router 同一口径）+ 幂等闸 ----
    let idemKey = null;
    let idemFingerprint = null;
    if (isWrite && !legacy) {
      if ((typeof store.instanceRoleFresh === "function" ? store.instanceRoleFresh() : "writer") === "follower") {
        return { status: 409, payload: { error: { code: "FOLLOWER_READ_ONLY", message: "本实例是只读跟随者：另一个工作台实例正在写同一个库。", details: { role: "follower" } } } };
      }
      const rawKey = headers?.["idempotency-key"] ?? headers?.["Idempotency-Key"] ?? null;
      idemKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null;
      if (!idemKey) {
        return { status: 400, payload: { error: { code: "MISSING_IDEMPOTENCY_KEY", message: "写请求必须带 `Idempotency-Key` 头（24 小时内同键同参重放只生效一次）", details: { tool: toolName } } } };
      }
      idemFingerprint = requestFingerprint({ tool: toolName, args: toolArgs });
      const previous = store.findIdempotencyEntry({ actor: auth.actor, key: idemKey });
      if (previous) {
        if (previous.requestHash && previous.requestHash !== idemFingerprint) {
          return { status: 409, payload: { error: { code: "IDEMPOTENCY_KEY_REUSED", message: "同一个 Idempotency-Key 被用于不同的请求内容：请换一把新键", details: { key: idemKey, tool: toolName } } } };
        }
        // 同键同参 ⇒ **原样回首次响应**（不再进写路径）。
        return { status: previous.statusCode ?? 200, payload: previous.responseJson ?? { jsonrpc: "2.0", id: message.id ?? null, result: { idempotentReplay: true } }, headers: { "idempotency-replay": "true" } };
      }
      const inflightKey = `${auth.actor ?? ""}:${idemKey}`;
      if (inflight.has(inflightKey)) {
        return { status: 409, payload: { error: { code: "IDEMPOTENCY_IN_PROGRESS", message: "同一个 Idempotency-Key 的请求正在处理中，请稍后用同一把键重试", details: { key: idemKey } } }, headers: { "retry-after": "1" } };
      }
      inflight.add(inflightKey);
      try {
        return await runDispatch();
      } finally {
        inflight.delete(inflightKey);
      }
    }
    return runDispatch();

    async function runDispatch() {
      // scope 决定**可见工具面**（双保险：前端看不见 + 服务端拒）。只读令牌只看得到只读工具。
      const allowedTools = legacy
        ? TOOLS.map((t) => t.name)
        : TOOLS.filter((t) => requiredScopesFor(t.name, {}).every((scope) => scopeCovers(auth.scopes, scope))).map((t) => t.name);
      const dispatcher = createMcpDispatcher({
        store,
        actor: auth.actor,
        readOnly: readOnly || !auth.scopes.some((scope) => scope !== "read:guest" && scope !== "read:full"),
        source,
        allowTools: allowedTools,
        serverInfo: { name: "taskboard-workbench", version: null },
      });
      let payload;
      try {
        payload = await dispatcher.handle(message);
      } catch (error) {
        const tb = error instanceof TbError ? error : new TbError("INTERNAL_ERROR", error?.message ?? String(error));
        payload = rpcError(message.id ?? null, -32603, tb.message, { code: tb.code, details: tb.details ?? null });
      }
      // 协议层错误 → 400；工具内错误是 `isError:true`（HTTP 200，与 stdio 语义一致）。
      const protocolError = payload?.error && typeof payload.error.code === "number" && payload.error.code < 0;
      const status = protocolError ? 400 : 200;
      if (isWrite && idemKey && !protocolError) {
        try {
          store.recordIdempotency({ actor: auth.actor, key: idemKey, tool: toolName, requestHash: idemFingerprint, statusCode: status, responseJson: payload });
        } catch { /* 幂等记账失败不反噬本次成功写入（但下次重放会重复执行 —— 这是已知边界，写进证据） */ }
      }
      // 「每次写都有 actor 与来源」：成功写补一条入口审计（业务表已有 actor；这里记录**入口**）。
      if (isWrite && !protocolError) {
        try {
          store.recordAudit({ actor: auth.actor, action: "mcp-write", target: toolName, allowed: true, reason: `${source}:write`, detail: `key=${idemKey ?? "-"};card=${String(toolArgs?.card ?? toolArgs?.requirement ?? "-")}` });
        } catch { /* ignore */ }
      }
      return { status, payload };
    }
  };
}

/** 给 `createRequestHandler` 用的 SSE 认证结果（失败时直接 401）。 */
export function sseAuth(store, headers) {
  const auth = authenticateMcpRequest(store, headers);
  if (!auth.ok) {
    return { ok: false, status: 401, payload: { error: { code: "UNAUTHORIZED", message: "SSE 事件流需要令牌（Authorization: Bearer / X-TB-Token）", details: { reason: auth.reason } } } };
  }
  return { ok: true, actor: auth.actor, scopes: auth.scopes };
}

export { result };
