/**
 * mcp-gateway.mjs —— **内网 MCP 网关（A 段）**（卡 `-302` · 需求 `R194` · FR-117 P1-①）。
 *
 * 设计稿 §2.3 的三段式：
 *
 *   内网终端 ──HTTP/SSE──► **A 网关（本文件）** ──127.0.0.1──► B 工作台（唯一写者）──► store.mjs
 *
 * A 段只做传输面的事，**绝不打开 SQLite、绝不实现工具语义**：
 *   · 自己开 socket（监听地址在我们手里 —— 宿主形态无权决定 bind 地址）；
 *   · 监听三闸：默认只听回环 · `TB_INTRANET_LISTEN=1` 才许出网 · 上游（B）不可达 ⇒ 拒绝启动；
 *   · 按令牌前缀限流（看不清令牌内容也能限流：只 hash 前缀做桶键）；
 *   · 原样转发 `POST /api/mcp`（Authorization / Idempotency-Key / If-Match 全保留）；
 *   · SSE：`GET /api/mcp/events` ⇒ 连 B 的 `/api/events` 并原样转发帧（**长连接不持事务** —— 本进程根本没有事务）。
 *
 * 为什么认证在 B 而不在这里：令牌表只在 `store.mjs` 能读，而 A **不许开库**。
 * 于是 A 只做「路」和「闸」，令牌判活/scope/版本/租约全部在 B —— 这同时保证
 * 「stdio 与 HTTP 同一条工具面、同一套判据」，不会出现两处口径漂移（设计稿 C-1/C-3）。
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TbError } from "../core/errors.mjs";
import { isLoopbackHost, planListen, READONLY_DEFAULT_HOST } from "./readonly-server.mjs";

export const GATEWAY_DEFAULT_PORT = 47832;
export const ENV_LISTEN = "TB_INTRANET_LISTEN";
export const ENV_HOST = "TB_INTRANET_HOST";
export const ENV_PORT = "TB_MCP_PORT";
/** 上游（B）地址：默认本机 :3080 的插件前缀；可用 `--upstream` / `TB_MCP_UPSTREAM` 覆盖。 */
export const ENV_UPSTREAM = "TB_MCP_UPSTREAM";
export const DEFAULT_UPSTREAM = "http://127.0.0.1:3080/integrations/taskboard-workbench";

/** 网关限流档（写通道单列一档；读走 B 的既有额度）。 */
export const GATEWAY_RATE = Object.freeze({ capacity: 120, refillPerSec: 2 });

/** 桶（进程内存；重启清零 —— 网关是无状态转发，限流只是防打爆）。 */
export function createGatewayLimiter({ capacity = GATEWAY_RATE.capacity, refillPerSec = GATEWAY_RATE.refillPerSec, now = () => Date.now() } = {}) {
  const buckets = new Map();
  return {
    consume(key) {
      const at = now();
      let bucket = buckets.get(key);
      if (!bucket) { bucket = { tokens: capacity, at }; buckets.set(key, bucket); }
      const elapsed = Math.max(0, (at - bucket.at) / 1000);
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerSec);
      bucket.at = at;
      if (bucket.tokens >= 1) { bucket.tokens -= 1; return { ok: true, remaining: Math.floor(bucket.tokens), retryAfter: null }; }
      return { ok: false, remaining: 0, retryAfter: Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerSec)) };
    },
  };
}

/** 令牌桶键：只取**哈希前缀**（不把明文留在内存键里 / 日志里）。 */
function limiterKey(headers = {}) {
  const auth = String(headers?.authorization ?? headers?.["x-tb-token"] ?? "");
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) return `ip:anon`;
  // 简单稳定散列（不引 crypto 也行，但用 crypto 更稳妥；这里只做桶键，不是安全边界）。
  let h = 0;
  for (let i = 0; i < token.length; i += 1) h = (h * 31 + token.charCodeAt(i)) | 0;
  return `tok:${(h >>> 0).toString(16)}`;
}

/**
 * 网关三闸（纯函数）：
 *   G1 默认只听回环（由 `planListen` 构造性保证）；
 *   G2 出网必须显式 `TB_INTRANET_LISTEN=1`；
 *   G3 **上游可达**（A 不碰库 ⇒ 用「B 是否应答」代替「是否有活令牌」）。
 */
export function evaluateGatewayGates({ plan, upstreamReachable }) {
  const gates = [
    { id: "G1", name: "默认只听回环", required: true, blocking: false, ok: plan?.switchOn ? true : isLoopbackHost(plan?.bindHost), detail: `bindHost=${plan?.bindHost}` },
    { id: "G2", name: "出网需显式开关", required: true, blocking: false, ok: plan?.switchOn ? true : !plan?.beyondLoopback, detail: plan?.switchOn ? "TB_INTRANET_LISTEN=1" : `未设置 ${ENV_LISTEN}（强制回环）` },
    { id: "G3", name: "上游写者可达", required: true, blocking: true, ok: Boolean(upstreamReachable), detail: upstreamReachable ? "B 应答 /api/health" : "B 不可达：先开工作台（唯一写者）" },
  ];
  return { ok: gates.every((gate) => gate.ok || !gate.blocking), gates, beyondLoopback: Boolean(plan?.beyondLoopback), liveTokenCount: null };
}

/** 探测上游是否应答（只读 GET /api/health，3s 超时）。 */
export function probeUpstream(upstream, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL("/api/health", upstream); } catch { resolve({ ok: false, reason: "bad-upstream" }); return; }
    const req = http.request({ host: url.hostname, port: url.port || 80, path: url.pathname + url.search, method: "GET", timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 500, statusCode: res.statusCode });
    });
    req.on("timeout", () => { req.destroy(new Error("timeout")); resolve({ ok: false, reason: "timeout" }); });
    req.on("error", (error) => resolve({ ok: false, reason: error.message }));
    req.end();
  });
}

function sendJson(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload, null, 2);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(body), ...headers });
  response.end(body);
}

/** 把请求体读成 Buffer（限 1MB，与 B 的口径一致）。 */
function readRawBody(request, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new TbError("INVALID_FIELD", "请求体过大（上限 1MB）")); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/** 转发头：只保留协议需要的（**不转发 host/origin**，避免上游误判虚拟主机）。 */
const FORWARD_HEADERS = ["authorization", "x-tb-token", "idempotency-key", "if-match", "content-type", "accept", "user-agent"];

/**
 * 构造网关 handler（可注入 upstream，便于验证台用一个临时 B）。
 */
export function createGatewayHandler({ upstream = DEFAULT_UPSTREAM, limiter = createGatewayLimiter() } = {}) {
  const base = new URL(upstream);
  return async function handle(request, response) {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const method = (request.method ?? "GET").toUpperCase();

    if (url.pathname === "/healthz") {
      const probe = await probeUpstream(upstream);
      sendJson(response, probe.ok ? 200 : 503, { ok: probe.ok, role: "mcp-gateway", upstream, upstreamStatus: probe.statusCode ?? null, reason: probe.reason ?? null });
      return;
    }

    if (url.pathname !== "/api/mcp" && url.pathname !== "/api/mcp/events") {
      sendJson(response, 404, { error: { code: "NOT_FOUND", message: `网关只提供 /api/mcp 与 /api/mcp/events：${url.pathname}` } });
      return;
    }

    // 限流（按令牌散列前缀；认证在 B —— 这里不做「令牌对不对」的判定，避免两处口径）。
    const limited = limiter.consume(limiterKey(request.headers ?? {}));
    if (!limited.ok) {
      sendJson(response, 429, { error: { code: "RATE_LIMITED", message: `请求过于频繁：请 ${limited.retryAfter} 秒后重试。`, details: { retryAfter: limited.retryAfter } } }, { "retry-after": String(limited.retryAfter) });
      return;
    }

    if (method === "GET" && url.pathname === "/api/mcp/events") {
      // SSE：连 B 的既有 /api/events 并原样转发。**A 不解析事件、不落任何状态** ⇒ 断连时只关上游 socket。
      const headers = {};
      for (const name of FORWARD_HEADERS) if (request.headers[name] !== undefined) headers[name] = request.headers[name];
      headers.accept = "text/event-stream";
      const upstreamPath = `${base.pathname.replace(/\/$/, "")}/api/events`;
      const proxy = http.request({ host: base.hostname, port: base.port || 80, path: upstreamPath, method: "GET", headers }, (res) => {
        response.writeHead(res.statusCode ?? 502, res.headers);
        res.pipe(response);
        // 客户端断开 ⇒ 立刻断开上游（否则 B 的 SSE 客户端集会一直挂着一个僵尸连接）。
        response.on("close", () => { try { res.destroy(); } catch { /* ignore */ } });
      });
      proxy.on("error", (error) => { try { sendJson(response, 502, { error: { code: "UPSTREAM_UNAVAILABLE", message: `上游不可达：${error.message}` } }); } catch { /* ignore */ } });
      request.on("close", () => { try { proxy.destroy(); } catch { /* ignore */ } });
      proxy.end();
      return;
    }

    if (method !== "POST" || url.pathname !== "/api/mcp") {
      sendJson(response, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "网关只接受 POST /api/mcp 与 GET /api/mcp/events" } }, { allow: "POST, GET" });
      return;
    }

    let body;
    try { body = await readRawBody(request); }
    catch (error) { sendJson(response, 400, { error: { code: "INVALID_FIELD", message: error.message } }); return; }

    const headers = {};
    for (const name of FORWARD_HEADERS) if (request.headers[name] !== undefined) headers[name] = request.headers[name];
    headers["content-length"] = String(body.length);
    const upstreamPath = `${base.pathname.replace(/\/$/, "")}/api/mcp`;
    const proxy = http.request({ host: base.hostname, port: base.port || 80, path: upstreamPath, method: "POST", headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const payload = Buffer.concat(chunks);
        const outHeaders = { "content-type": res.headers["content-type"] ?? "application/json; charset=utf-8", "cache-control": "no-store", "content-length": String(payload.length) };
        if (res.headers["idempotency-replay"]) outHeaders["idempotency-replay"] = res.headers["idempotency-replay"];
        if (res.headers["retry-after"]) outHeaders["retry-after"] = res.headers["retry-after"];
        response.writeHead(res.statusCode ?? 502, outHeaders);
        response.end(payload);
      });
    });
    proxy.on("error", (error) => { try { sendJson(response, 502, { error: { code: "UPSTREAM_UNAVAILABLE", message: `上游不可达：${error.message}` } }); } catch { /* ignore */ } });
    proxy.end(body);
  };
}

/**
 * 启动网关进程（**闸在 listen 之前判定**）。
 */
export async function startGateway({ upstream = process.env[ENV_UPSTREAM] ?? DEFAULT_UPSTREAM, port = null, host = null, env = process.env, dryRun = false, log = console.log, note = console.error } = {}) {
  const plan = planListen({ env, host, port: port ?? env[ENV_PORT] ?? GATEWAY_DEFAULT_PORT });
  // planListen 读的是 TB_READONLY_PORT —— 网关端口单独一档，覆盖回来。
  plan.bindPort = Number(port ?? env[ENV_PORT] ?? GATEWAY_DEFAULT_PORT);
  const probe = await probeUpstream(upstream);
  const gates = evaluateGatewayGates({ plan, upstreamReachable: probe.ok });

  if (plan.forcedLoopback) note(`[mcp-gateway] ⚠ 请求了内网地址（${plan.requestedHost}）但未设置 ${ENV_LISTEN}=1 ⇒ 强制回环（只听 ${READONLY_DEFAULT_HOST}）。`);
  if (!gates.ok) {
    throw new TbError("MCP_GATEWAY_UPSTREAM_DOWN", `网关拒绝启动（fail-closed）：上游写者不可达（${upstream}）。先开工作台（唯一写者），或显式传 --upstream。`, { upstream, gates: gates.gates, probe });
  }
  if (dryRun) return { server: null, gates, plan, upstream, dryRun: true };

  const handler = createGatewayHandler({ upstream });
  const server = http.createServer((request, response) => { handler(request, response).catch((error) => { try { sendJson(response, 500, { error: { code: "DATA_ERROR", message: error?.message ?? String(error) } }); } catch { /* ignore */ } }); });
  await new Promise((resolve) => server.listen(plan.bindPort, plan.bindHost, resolve));
  const address = server.address();
  const bound = typeof address === "object" && address ? address : { address: plan.bindHost, port: plan.bindPort };
  note(`[mcp-gateway] listening on http://${bound.address}:${bound.port}/ · upstream=${upstream}`);
  log(`[mcp-gateway] listen-report ${JSON.stringify({ host: bound.address, port: bound.port, intendedHost: plan.bindHost, beyondLoopback: gates.beyondLoopback, forcedLoopback: plan.forcedLoopback, upstream, gates: gates.gates })}`);
  const close = () => { server.closeAllConnections?.(); server.close(() => { /* done */ }); };
  return { server, gates, plan, upstream, dryRun: false, close, port: bound.port, host: bound.address };
}

const entryHref = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entryHref === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; };
  startGateway({ upstream: arg("--upstream") ?? undefined, port: arg("--port"), host: arg("--host") })
    .catch((error) => { process.stderr.write(`[mcp-gateway] ${error.message}\n`); process.exit(3); });
}
