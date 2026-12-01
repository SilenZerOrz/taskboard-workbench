/**
 * readonly-server.mjs —— 内网只读视图的**独立进程**（卡 `-300` · 需求 `R194` · FR-117 P0-①）。
 *
 * 为什么必须是**独立进程**（设计稿 §2.1/§2.3）：
 *   宿主内嵌形态（DSH 插件）的 bind 地址由**宿主**决定，插件无权；宿主若绑 `0.0.0.0`，
 *   工作台**整条 API（含全部写路由）**就已经在内网上了 ⇒ 「默认只听 127.0.0.1」这条红线守不住。
 *   独立进程**自己开 socket** ⇒ 监听地址与令牌闸都在我们手里。
 *
 * 本进程承担两批卡：
 *   · `-300`（P0-①）**认证 / 监听**：监听三闸 · 令牌认证 · 撤销即刻生效；
 *   · `-301`（P0-②）**白名单投影 / 四类脱敏 / 只读路由 / 限流**（写通道是 `-302`/`-303`）：
 *   · **监听三闸**（§一）：默认 `127.0.0.1` · 显式 `TB_INTRANET_LISTEN=1` 才开 · 无令牌启动即失败并说明原因。
 *   · **认证闸**：每个请求都要带令牌（`Authorization: Bearer` 或 `X-TB-Token`）⇒ 无 / 错 / 已撤销 ⇒ 401。
 *   · **方法闸**：非 GET/HEAD 一律 403（只读令牌不写库 ⇒ 零行写入）。
 *
 * **物理只读**（设计稿 §六·3 闸 1）：本进程用 `DatabaseSync(dbPath, { readOnly: true })` 打开库 ⇒
 * 引擎层就写不进去，**不是**靠业务代码自律。因此：
 *   · 本进程**不跑 schema 迁移**、**不建默认项目**（也不需要 `openStore`）；
 *   · 本进程**一个字都不写** —— 连 401/403 的审计行都不写（否则设计稿 §6.4 的 V-1
 *     「全表行数快照相等」自相矛盾：审计行也是行）。审计落在**本机管理端**（可写连接）。
 */
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { resolveDataDir, resolveDbPath } from "../core/config.mjs";
import { TbError } from "../core/errors.mjs";
import {
  commentGuest, evidenceGuest, projectGuest, requirementDetailGuest, requirementGuest, runGuest, taskDetailGuest, taskGuest,
} from "../core/projections.mjs";
import { hashToken, verifyTokenRecord } from "../core/tokens.mjs";

/** 默认监听地址：环回。**绝不**默认 `0.0.0.0`（卡面硬禁令）。 */
export const READONLY_DEFAULT_HOST = "127.0.0.1";
/** 默认端口（与本机工作台 `:3080` / 独立验证台 `:47830` 都不冲突）。 */
export const READONLY_DEFAULT_PORT = 47831;

/** 显式内网监听开关（卡面口径）：非 `1` ⇒ 一律只听回环。 */
export const ENV_LISTEN = "TB_INTRANET_LISTEN";
/** 内网监听地址（仅在开关打开时生效）。 */
export const ENV_HOST = "TB_INTRANET_HOST";
/** 端口。 */
export const ENV_PORT = "TB_READONLY_PORT";
/** 进程级「全部令牌作废」开关（设计稿 §3.3 步 5）：启动即全拒（fail-closed 侧）。 */
export const ENV_TOKENS_DISABLED = "TB_TOKENS_DISABLED";

/** 只读视图的 API 命名空间（设计稿 §5.1：与本机端点**物理分开**）。 */
export const READONLY_API_PREFIX = "/api/guest/";
/** 响应里恒带的受众标记（设计稿 §5.1：便于脚本判定「这是 guest 视图」）。 */
export const READONLY_AUDIENCE = "guest";
/** 只读视图的 API 契约版本。 */
export const READONLY_SCHEMA_VERSION = 2;

/** 环回判定：`127.0.0.0/8` · `::1` · `localhost`。 */
export function isLoopbackHost(host) {
  const value = String(host ?? "").trim().toLowerCase();
  if (!value) return false;
  if (value === "localhost" || value === "::1" || value === "[::1]") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(value)) return true;
  return false;
}

/**
 * **监听计划**（纯函数）：把「要不要出网、听哪个地址、听哪个端口」一次性算清。
 *
 * 关键口径：**开关没开 ⇒ 监听地址一律被强制成环回**（哪怕显式给了 `0.0.0.0`）。
 * 这就是卡面「默认不得监听 `0.0.0.0`」的落点 —— 不是「默认值是环回」，而是
 * 「**没有显式开关就没有出网的可能**」。
 */
export function planListen({ env = process.env, host = null, port = null } = {}) {
  const switchOn = String(env?.[ENV_LISTEN] ?? "").trim() === "1";
  const tokensDisabled = String(env?.[ENV_TOKENS_DISABLED] ?? "").trim() === "1";
  const envHost = String(env?.[ENV_HOST] ?? "").trim();
  const argHost = typeof host === "string" && host.trim() ? host.trim() : "";
  const requestedHost = argHost || envHost || null;
  const wantedBeyondLoopback = Boolean(requestedHost && !isLoopbackHost(requestedHost));
  const intranetRequested = switchOn || wantedBeyondLoopback;
  // 只有开关打开，请求的地址才作数；否则一律环回。
  const bindHost = switchOn ? (requestedHost ?? "0.0.0.0") : READONLY_DEFAULT_HOST;
  const rawPort = port ?? env?.[ENV_PORT] ?? null;
  const parsedPort = Number(rawPort ?? READONLY_DEFAULT_PORT);
  const bindPort = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : READONLY_DEFAULT_PORT;
  return {
    switchOn,
    tokensDisabled,
    requestedHost,
    intranetRequested,
    wantedBeyondLoopback,
    // 「想要出网但没开关」⇒ 强制回环（**不许静默改路**：调用方必须把这件事说出来）。
    forcedLoopback: wantedBeyondLoopback && !switchOn,
    bindHost,
    bindPort,
    beyondLoopback: !isLoopbackHost(bindHost),
  };
}

/**
 * **监听三闸**（纯函数）：逐条给读数。
 *
 * | 闸 | 判据 | 不过时 |
 * | --- | --- | --- |
 * | **G1** 默认只听回环 | 开关关闭 ⇒ 监听地址必须是环回 | 由 `planListen` 构造性保证 |
 * | **G2** 显式开关 `TB_INTRANET_LISTEN=1` | 开关为 `1` | **强制回环**（降级，不失败）+ 大声报告 |
 * | **G3** 至少一把未撤销未过期的令牌 | `access_tokens` 活令牌数 ≥ 1 | **启动失败**（fail-closed） |
 *
 * 只有 G3 是**阻断性**的（G2 不过 ⇒ 降级成回环，仍然起得来，但必须让人看见）。
 */
export function evaluateGates({ plan, liveTokenCount = 0 }) {
  const beyondLoopback = Boolean(plan?.beyondLoopback);
  const gates = [
    {
      id: "G1",
      name: "默认只听回环",
      required: true,
      blocking: false,
      ok: plan?.switchOn ? true : isLoopbackHost(plan?.bindHost),
      detail: plan?.switchOn
        ? `已由显式开关取得出网许可 · bindHost=${plan.bindHost}`
        : `bindHost=${plan?.bindHost}（无开关 ⇒ 构造性回环）`,
    },
    {
      id: "G2",
      name: `显式开关 ${ENV_LISTEN}=1`,
      required: Boolean(plan?.intranetRequested),
      blocking: false,
      ok: plan?.intranetRequested ? Boolean(plan?.switchOn) : true,
      detail: plan?.switchOn
        ? "已开启"
        : (plan?.intranetRequested
          ? `未开启 ⇒ 强制回环（被忽略的地址：${plan.requestedHost}）`
          : "未请求内网监听"),
    },
    {
      id: "G3",
      name: "至少一把未撤销未过期的令牌",
      required: beyondLoopback,
      blocking: true,
      ok: beyondLoopback ? Number(liveTokenCount ?? 0) >= 1 : true,
      detail: plan?.tokensDisabled
        ? `${ENV_TOKENS_DISABLED}=1 ⇒ 全部令牌作废`
        : `活令牌数=${Number(liveTokenCount ?? 0)}${beyondLoopback ? "（出网监听必须 ≥ 1）" : "（回环监听不强制）"}`,
    },
  ];
  return {
    ok: gates.every((gate) => !gate.blocking || gate.ok),
    blocking: gates.filter((gate) => gate.blocking && !gate.ok).map((gate) => gate.id),
    gates,
    liveTokenCount: Number(liveTokenCount ?? 0),
    beyondLoopback,
  };
}

/** 活令牌计数（只读连接上现查；`TB_TOKENS_DISABLED=1` ⇒ 恒 0）。 */
export function countLiveTokensOnDb(db, { tokensDisabled = false, at = new Date().toISOString() } = {}) {
  if (tokensDisabled) return 0;
  try {
    const row = db.prepare(`select count(*) as n from access_tokens
      where revoked_at is null and (expires_at is null or expires_at > ?)`).get(at);
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** 从请求头取令牌。**只认两个头**；query 参数**不认**（会进 access log / Referer / 浏览器历史）。 */
export function extractToken(headers = {}) {
  const auth = headers?.authorization ?? headers?.Authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
  }
  const alt = headers?.["x-tb-token"];
  if (typeof alt === "string" && alt.trim()) return alt.trim();
  return null;
}

function sendJson(response, status, payload, { head = false, headers = {} } = {}) {
  const body = JSON.stringify({ schemaVersion: READONLY_SCHEMA_VERSION, audience: READONLY_AUDIENCE, ...payload }, null, 2);
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("cache-control", "no-store");
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...headers,
  });
  if (head) { response.end(); return; }
  response.end(body);
}

function sendError(response, status, code, message, details = undefined, { head = false, headers = {} } = {}) {
  sendJson(response, status, { error: { code, message, ...(details === undefined ? {} : { details }) } }, { head, headers });
}

function sendRateLimited(response, { retryAfter = 1, remaining = 0 }, head = false) {
  sendError(response, 429, "RATE_LIMITED", `请求过于频繁：请 ${retryAfter} 秒后重试。`, { retryAfter }, {
    head,
    headers: { "retry-after": String(retryAfter), "x-ratelimit-remaining": String(remaining) },
  });
}

// ---------------------------------------------------------------- 限流（进程内存令牌桶 · 不落库）

/**
 * 限流档位（设计稿 §6.1 · D-5 口径：先用这组值，跑一周看真实 QPS 再调）。
 * **不落库**：落库就是写 ⇒ P0 的「GET 零写副作用」直接不成立。进程重启即清零（可接受）。
 */
export const RATE_TIERS = Object.freeze({
  "R-A": { capacity: 60, refillPerSec: 1 },     // 项目总览
  "R-B": { capacity: 120, refillPerSec: 2 },    // 看板（列表 / 详情）
  "R-C": { capacity: 60, refillPerSec: 1 },     // 需求
  "R-D": { capacity: 30, refillPerSec: 0.5 },   // 进度 / 诊断
  "R-S": { capacity: 300, refillPerSec: 10 },   // 静态资源
});

/** 令牌桶：`consume(scopeKey, tierId)` ⇒ `{ ok, remaining, retryAfter }`。 */
export function createTokenBucketLimiter({ tiers = RATE_TIERS, now = () => Date.now() } = {}) {
  const buckets = new Map();
  return {
    consume(scopeKey, tierId) {
      const tier = tiers?.[tierId];
      if (!tier) return { ok: true, remaining: null, retryAfter: null };
      const key = `${tierId}:${scopeKey}`;
      const at = now();
      let bucket = buckets.get(key);
      if (!bucket) { bucket = { tokens: tier.capacity, at }; buckets.set(key, bucket); }
      const elapsedSec = Math.max(0, (at - bucket.at) / 1000);
      bucket.tokens = Math.min(tier.capacity, bucket.tokens + elapsedSec * tier.refillPerSec);
      bucket.at = at;
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return { ok: true, remaining: Math.floor(bucket.tokens), retryAfter: null };
      }
      const waitSec = Math.max(1, Math.ceil((1 - bucket.tokens) / tier.refillPerSec));
      return { ok: false, remaining: 0, retryAfter: waitSec };
    },
  };
}

/** 认证失败限流：**10 次 / 5 分钟**（按令牌前缀或来源地址）⇒ 超限直接 429 且不查库。 */
export const AUTH_FAILURE_LIMIT = 10;
export const AUTH_FAILURE_WINDOW_MS = 5 * 60 * 1000;

export function createAuthFailureLimiter({ now = () => Date.now(), limit = AUTH_FAILURE_LIMIT, windowMs = AUTH_FAILURE_WINDOW_MS } = {}) {
  const state = new Map();
  return {
    isBlocked(key) {
      const entry = state.get(key);
      if (!entry) return false;
      if (now() - entry.start >= windowMs) { state.delete(key); return false; }
      return entry.count >= limit;
    },
    record(key) {
      const at = now();
      const entry = state.get(key);
      if (!entry || at - entry.start >= windowMs) { state.set(key, { count: 1, start: at }); return; }
      entry.count += 1;
    },
  };
}

// ---------------------------------------------------------------- 路由（4 组 · 白名单投影）

/**
 * 入口解析（设计稿 §5.1 · D-1）：**命名空间为主 + `?audience=guest` 兼容**。
 * 两个入口返回同一份 `rest`，后面只走**同一条**匹配与投影 ⇒ 不存在「两套投影漂移」。
 */
export function resolveGuestPath(pathname, searchParams) {
  const value = String(pathname ?? "");
  if (value.startsWith(READONLY_API_PREFIX)) {
    return { rest: value.slice(READONLY_API_PREFIX.length), via: "namespace" };
  }
  if (value.startsWith("/api/") && searchParams?.get?.("audience") === READONLY_AUDIENCE) {
    return { rest: value.slice("/api/".length), via: "audience" };
  }
  return null;
}

/** 把 `rest` 匹配成一条路由（按段解码一次；未知 ⇒ null）。 */
export function matchGuestRoute(rest) {
  const clean = String(rest ?? "").replace(/\/+$/, "");
  let parts = [];
  try { parts = clean.split("/").filter(Boolean).map((part) => decodeURIComponent(part)); } catch { return null; }
  const one = (name, tier) => ({ name, tier, params: {} });
  if (parts.length === 1 && parts[0] === "health") return one("health", "R-A");
  if (parts.length === 1 && parts[0] === "ping") return one("ping", "R-A");
  if (parts.length === 1 && parts[0] === "projects") return one("projects", "R-A");
  if (parts.length === 3 && parts[0] === "projects" && parts[2] === "tasks") return { name: "projectTasks", tier: "R-B", params: { projectId: parts[1] } };
  if (parts.length === 3 && parts[0] === "projects" && parts[2] === "summary") return { name: "projectSummary", tier: "R-D", params: { projectId: parts[1] } };
  if (parts.length === 3 && parts[0] === "projects" && parts[2] === "progress") return { name: "projectProgress", tier: "R-D", params: { projectId: parts[1] } };
  if (parts.length === 3 && parts[0] === "projects" && parts[2] === "requirement-items") return { name: "projectRequirements", tier: "R-C", params: { projectId: parts[1] } };
  if (parts.length === 2 && parts[0] === "tasks") return { name: "taskDetail", tier: "R-B", params: { ref: parts[1] } };
  if (parts.length === 3 && parts[0] === "requirements" && parts[1] === "items") return { name: "requirementDetail", tier: "R-C", params: { ref: parts[2] } };
  return null;
}

// ---------------------------------------------------------------- 静态页面（页面本身不要令牌；门在 API）

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");
const STATIC_FILES = Object.freeze({
  "/": { file: path.join(WEB_DIR, "readonly", "index.html"), type: "text/html; charset=utf-8" },
  "/index.html": { file: path.join(WEB_DIR, "readonly", "index.html"), type: "text/html; charset=utf-8" },
  "/app.js": { file: path.join(WEB_DIR, "readonly", "app.js"), type: "text/javascript; charset=utf-8" },
  "/tokens.css": { file: path.join(WEB_DIR, "tokens.css"), type: "text/css; charset=utf-8" },
});

function serveStatic(response, entry, head) {
  let body;
  try { body = readFileSync(entry.file); }
  catch { sendError(response, 404, "NOT_FOUND", "静态资源不存在。"); return; }
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("cache-control", "no-store");
  response.writeHead(200, { "content-type": entry.type, "content-length": body.length });
  if (head) { response.end(); return; }
  response.end(body);
}

// ---------------------------------------------------------------- 查询与投影

const countBy = (db, sql, ...params) => db.prepare(sql).all(...params);

function projectExists(db, projectId) {
  return Boolean(db.prepare("select 1 as ok from projects where id = ?").get(projectId));
}

function guestProjectById(db, projectId) {
  return db.prepare("select id,name,created_at,updated_at from projects where id = ?").get(projectId) ?? null;
}

function guestTasks(db, projectId) {
  return db.prepare(`select identifier,title,status,priority,labels,owner,requirement_id,version,
      board_position,block_kind,review_state,created_at,updated_at
      from tasks where project_id = ? order by status, board_position, created_at, identifier`).all(projectId);
}

function guestTaskRow(db, ref) {
  return db.prepare(`select * from tasks where identifier = ? or id = ? limit 1`).get(ref, ref) ?? null;
}

function guestRequirements(db, projectId) {
  return db.prepare(`select identifier,title,status,priority,source,norm_title,created_at,updated_at
      from requirement_items where project_id = ? order by created_at, identifier`).all(projectId);
}

function statusCounts(db, projectId) {
  return countBy(db, "select status, count(*) as n from tasks where project_id = ? group by status", projectId)
    .map((row) => ({ status: row.status, count: Number(row.n) }));
}

function ownerCounts(db, projectId) {
  return countBy(db, "select coalesce(owner, '') as owner, count(*) as n from tasks where project_id = ? group by owner", projectId)
    .map((row) => ({ owner: row.owner || null, count: Number(row.n) }));
}

/** 令牌的项目绑定：`project_scope` 非空时，只许看本项目。 */
function assertScope(verdict, projectId) {
  const scope = verdict?.row?.project_scope ?? null;
  if (scope && projectId && String(scope) !== String(projectId)) {
    throw new TbError("FORBIDDEN", "这把令牌只允许访问指定项目。", { projectScope: scope });
  }
}

/**
 * 构造只读视图的请求处理器。
 *
 * @param {{db: object, gates?: object, plan?: object, now?: Function, tiers?: object}} options
 */
export function createReadonlyHandler({ db, gates = null, plan = null, now = () => Date.now(), tiers = RATE_TIERS } = {}) {
  if (!db) throw new Error("createReadonlyHandler 需要 db（只读连接）");
  const limiter = createTokenBucketLimiter({ tiers, now });
  const authFailures = createAuthFailureLimiter({ now });

  /**
   * 认证闸：**每请求现查**（不缓存）⇒ 撤销后的**下一个请求**就是 401（设计稿 §3.3 步 4）。
   * 走的是 `tokens.mjs` 的 `verifyTokenRecord` —— 与本机管理端**同一份判活口径**。
   */
  function authenticate(headers) {
    const token = extractToken(headers);
    if (!token) return { ok: false, reason: "missing", token: null, row: null };
    let row = null;
    try {
      row = db.prepare("select * from access_tokens where token_hash = ?").get(hashToken(token));
    } catch {
      return { ok: false, reason: "unknown", token: null, row: null };
    }
    const verdict = verifyTokenRecord(row, { token });
    return { ...verdict, token };
  }

  return async function handle(request, response) {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const method = (request.method ?? "GET").toUpperCase();
    const head = method === "HEAD";
    const remote = request.socket?.remoteAddress ?? "";

    // ---- 静态资源（页面本身不要令牌 —— 真正的门在 API；按来源地址限流） ----
    if ((method === "GET" || head) && STATIC_FILES[url.pathname]) {
      const limited = limiter.consume(`static:${remote || "?"}`, "R-S");
      if (!limited.ok) { sendRateLimited(response, limited, head); return; }
      serveStatic(response, STATIC_FILES[url.pathname], head);
      return;
    }

    // ---- 认证失败限流（先于查库：防令牌枚举打满 DB） ----
    const token = extractToken(request.headers ?? {});
    const failKey = token ? `tok:${token.slice(0, 12)}` : `ip:${remote || "?"}`;
    if (authFailures.isBlocked(failKey)) {
      sendRateLimited(response, { retryAfter: Math.round(AUTH_FAILURE_WINDOW_MS / 1000), remaining: 0 }, head);
      return;
    }

    // ---- 认证闸（先于一切路由与副作用） ----
    const verdict = authenticate(request.headers ?? {});
    if (!verdict.ok) {
      authFailures.record(failKey);
      const messages = {
        missing: "缺少令牌：请用 `Authorization: Bearer <token>` 或 `X-TB-Token: <token>` 请求（令牌不接受 query 参数）。",
        unknown: "令牌无效：不认识这把令牌。",
        revoked: "令牌已被撤销：请在本机重新签发一把。",
        expired: "令牌已过期：请在本机重新签发一把。",
      };
      response.setHeader("www-authenticate", 'Bearer realm="taskboard-readonly"');
      sendError(response, 401, "UNAUTHORIZED", messages[verdict.reason] ?? "令牌无效。", { reason: verdict.reason }, { head });
      return;
    }

    // ---- 方法闸（闸 2）：只读视图没有写路由 ⇒ 非 GET/HEAD 一律 403，**且不碰库** ----
    if (method !== "GET" && !head) {
      response.setHeader("allow", "GET, HEAD");
      sendError(response, 403, "READ_ONLY_MODE", "只读视图不支持写操作；写通道（MCP over HTTP/SSE）见卡 `-302` / `-303`。", {
        method,
        allowed: ["GET", "HEAD"],
      }, { head });
      return;
    }

    // ---- 路由（命名空间与本机端点**物理分开**；`?audience=guest` 是同一投影的兼容入口） ----
    const resolved = resolveGuestPath(url.pathname, url.searchParams);
    if (!resolved) { sendError(response, 404, "NOT_FOUND", `只读视图没有这个端点：${url.pathname}`, undefined, { head }); return; }
    const route = matchGuestRoute(resolved.rest);
    if (!route) { sendError(response, 404, "NOT_FOUND", `只读视图没有这个端点：${url.pathname}`, undefined, { head }); return; }

    const scopeKey = `tok:${String(verdict.row?.token_hash ?? "").slice(0, 12)}`;
    const limited = limiter.consume(scopeKey, route.tier);
    if (!limited.ok) { sendRateLimited(response, limited, head); return; }
    const rateHeaders = { "x-ratelimit-remaining": String(limited.remaining ?? "") };

    try {
      if (route.name === "health") {
        sendJson(response, 200, {
          ok: true,
          mode: "readonly-view",
          readOnly: true,
          // 只报闸的**结论**，不报库路径 / 数据目录 / 主机名（设计稿 §5.3 排除清单）。
          gates: (gates?.gates ?? []).map((gate) => ({ id: gate.id, name: gate.name, required: gate.required, ok: gate.ok, detail: gate.detail })),
          serverTime: new Date().toISOString(),
        }, { head, headers: rateHeaders });
        return;
      }
      if (route.name === "ping") {
        sendJson(response, 200, { ok: true, mode: "readonly-view", serverTime: new Date().toISOString() }, { head, headers: rateHeaders });
        return;
      }
      if (route.name === "projects") {
        assertScope(verdict, null);
        const rows = db.prepare("select id,name,created_at,updated_at from projects order by created_at, id").all();
        sendJson(response, 200, { projects: rows.map(projectGuest) }, { head, headers: rateHeaders });
        return;
      }
      if (route.name === "projectTasks" || route.name === "projectSummary" || route.name === "projectProgress" || route.name === "projectRequirements") {
        const projectId = route.params.projectId;
        assertScope(verdict, projectId);
        if (!projectExists(db, projectId)) throw new TbError("NOT_FOUND", `没有这个项目：${projectId}`);
        if (route.name === "projectTasks") {
          sendJson(response, 200, { projectId, tasks: guestTasks(db, projectId).map(taskGuest) }, { head, headers: rateHeaders });
          return;
        }
        if (route.name === "projectSummary") {
          const project = guestProjectById(db, projectId);
          sendJson(response, 200, { projectId, name: project?.name ?? null, counts: { byStatus: statusCounts(db, projectId) }, updatedAt: project?.updated_at ?? null }, { head, headers: rateHeaders });
          return;
        }
        if (route.name === "projectProgress") {
          const byStatus = statusCounts(db, projectId);
          const total = byStatus.reduce((sum, item) => sum + item.count, 0);
          const done = byStatus.filter((item) => item.status === "done").reduce((sum, item) => sum + item.count, 0);
          sendJson(response, 200, {
            projectId,
            byStatus,
            byOwner: ownerCounts(db, projectId),
            completedCount: done,
            openCount: total - done,
            total,
          }, { head, headers: rateHeaders });
          return;
        }
        sendJson(response, 200, { projectId, requirementItems: guestRequirements(db, projectId).map(requirementGuest) }, { head, headers: rateHeaders });
        return;
      }
      if (route.name === "taskDetail") {
        const row = guestTaskRow(db, route.params.ref);
        if (!row) throw new TbError("NOT_FOUND", `没有这张卡：${route.params.ref}`);
        assertScope(verdict, row.project_id);
        const comments = db.prepare("select body,created_at,edited_at from comments where task_id = ? order by created_at, rowid").all(row.id);
        const run = db.prepare("select attempt,status,outcome,summary,started_at,ended_at,duration_ms from task_runs where task_id = ? order by attempt desc, started_at desc limit 1").get(row.id) ?? null;
        const evidence = db.prepare("select verdict,deviation,boundary,artifacts,artifact_refs from task_evidence where task_id = ? order by created_at desc, rowid desc limit 1").get(row.id) ?? null;
        sendJson(response, 200, {
          task: taskDetailGuest(row),
          comments: comments.map(commentGuest),
          executionRecord: { run: runGuest(run), evidence: evidenceGuest(evidence) },
        }, { head, headers: rateHeaders });
        return;
      }
      if (route.name === "requirementDetail") {
        const row = db.prepare("select * from requirement_items where identifier = ? or id = ? limit 1").get(route.params.ref, route.params.ref) ?? null;
        if (!row) throw new TbError("NOT_FOUND", `没有这个需求条目：${route.params.ref}`);
        assertScope(verdict, row.project_id);
        sendJson(response, 200, { requirementItem: requirementDetailGuest(row) }, { head, headers: rateHeaders });
        return;
      }
      sendError(response, 404, "NOT_FOUND", `只读视图没有这个端点：${url.pathname}`, undefined, { head });
    } catch (error) {
      if (error instanceof TbError) {
        const status = error.code === "FORBIDDEN" ? 403 : (error.code === "NOT_FOUND" || error.code.endsWith("_NOT_FOUND") ? 404 : 400);
        sendError(response, status, error.code, error.message, error.details, { head, headers: rateHeaders });
        return;
      }
      throw error;
    }
  };
}

/** 打开**只读**连接（物理写不进去）。 */
export function openReadonlyDb(dbPath) {
  if (!existsSync(dbPath)) {
    throw new TbError("STORE_UNAVAILABLE", `数据库不存在：${dbPath}（先在本机跑一次工作台以建库）`, { dbPath });
  }
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    throw new TbError("STORE_UNAVAILABLE", `无法以只读方式打开数据库：${error instanceof Error ? error.message : String(error)}`, { dbPath });
  }
}

/**
 * 启动只读视图进程。
 *
 * **闸在 `listen()` 之前判定** ⇒ 失败时**根本没有 socket 被打开**（设计稿 §2.4 失败语义）。
 *
 * @param {{dataDir?: string, port?: number, host?: string, env?: object, dryRun?: boolean, log?: Function}} options
 */
export function startReadonlyServer({ dataDir, port, host, env = process.env, dryRun = false, log = console.log, note = console.error } = {}) {
  const plan = planListen({ env, host, port });
  const dbPath = resolveDbPath(resolveDataDir({ dataDir, env }));
  const db = openReadonlyDb(dbPath);
  const liveTokenCount = countLiveTokensOnDb(db, { tokensDisabled: plan.tokensDisabled });
  const gates = evaluateGates({ plan, liveTokenCount });

  if (plan.forcedLoopback) {
    // 「不许静默改路」：降级成回环必须**大声**说出来（设计稿 §二·回落纪律）。
    // 走 **stderr**：stdout 只留机器可读的一行（`listen-report`），诊断信息不污染数据通道。
    note(`[readonly] ⚠ 检测到内网地址请求（${plan.requestedHost}）但未设置 ${ENV_LISTEN}=1 ⇒ 已强制回环（只听 ${READONLY_DEFAULT_HOST}）。`);
  }
  if (!gates.ok) {
    db.close();
    const failed = gates.gates.filter((gate) => gate.blocking && !gate.ok).map((gate) => gate.id);
    throw new TbError(
      "INTRANET_LISTEN_REFUSED",
      [
        `内网监听拒绝启动（fail-closed）：${failed.join(" / ")} 闸未通过。`,
        `  判据：${gates.gates.find((gate) => gate.blocking && !gate.ok)?.detail ?? "（无活令牌）"}`,
        "  处置：先在本机签发一把令牌，再开内网监听：",
        '        node tools/tb-readonly.mjs token create --label "<谁在用>" --role guest',
        `  （本进程**没有开 socket**；监听地址：${plan.bindHost}）`,
      ].join("\n"),
      { gates: gates.gates, plan, liveTokenCount },
    );
  }

  if (dryRun) {
    // **只判闸不开监听**：给「先看三闸读数再决定开不开」用（也是验证台取证用）。
    db.close();
    return { server: null, db: null, plan, gates, dryRun: true, dbPath };
  }

  const handler = createReadonlyHandler({ db, gates, plan });
  const server = http.createServer((request, response) => {
    handler(request, response).catch((error) => {
      sendError(response, 500, "DATA_ERROR", error instanceof Error ? error.message : String(error));
    });
  });
  server.listen(plan.bindPort, plan.bindHost, () => {
    const address = server.address();
    const boundHost = typeof address === "object" && address ? address.address : plan.bindHost;
    const boundPort = typeof address === "object" && address ? address.port : plan.bindPort;
    note(`[readonly] listening on http://${boundHost}:${boundPort}/`);
    // 机器可读的一行（**stdout**）：验证台据此读**真实**的绑定地址（不是「我们以为绑在哪」）。
    log(`[readonly] listen-report ${JSON.stringify({
      host: boundHost,
      port: boundPort,
      intendedHost: plan.bindHost,
      beyondLoopback: gates.beyondLoopback,
      forcedLoopback: plan.forcedLoopback,
      liveTokenCount: gates.liveTokenCount,
      gates: gates.gates,
    })}`);
    note(`[readonly] gates ${gates.gates.map((gate) => `${gate.id}:${gate.ok ? "ok" : "NO"}`).join(" ")}`);
  });

  const close = () => {
    server.closeAllConnections?.();
    server.close(() => {
      try { db.close(); } catch { /* ignore */ }
    });
  };
  return { server, db, plan, gates, dryRun: false, dbPath, close };
}
