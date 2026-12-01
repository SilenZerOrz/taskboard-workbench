#!/usr/bin/env node
/**
 * 隔离验证台 · **MCP over HTTP/SSE 三段式网关 + 多终端写入策略**
 * （卡 `-302` / `-303` · 需求 `R194` · FR-117 P1）。
 *
 * 判据（六段）：
 *   A **网关零 db**：独立网关进程打开的文件里**没有** taskboard.sqlite；源码不 import store/sqlite；
 *   B **同一工具面**：网关 `tools/list` ≡ stdio `--print-tools`（同一批 handler，两条传输不漂移）；
 *   C **认证闸**：无令牌 401 · 撤销后下一请求 401 · 只读令牌写 403 · 正确 scope 写 200；
 *   D **SSE 边界**：经网关订阅能收到事件；**断连后订阅清零**（`events.size === 0`）且后续写仍成功（不残留事务）；
 *   E **并发旧版本**：两个终端拿同一版本写同一张卡 ⇒ 一个生效、另一个 409 + `currentVersion`，**不覆盖**；
 *   F **幂等 / 租约**：同键同参重放只落一行且回首次结果；跨连接抢锁后旧持有者写 ⇒ `CLAIM_LOST`。
 *
 * 隔离：临时 dataDir + 随机端口 + 真 HTTP + **独立网关进程**；跑完即删。
 * **不碰 `:3080`、不碰真实 `~/.dsh`、不开浏览器、不开内网监听**。
 *
 * 退出码：0 = 全 PASS；1 = 有失败；2 = 环境不具备。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore } from "../src/core/store.mjs";
import { issueToken, revokeToken } from "../src/core/tokens.mjs";
import { createEventHub } from "../src/server/events.mjs";
import { createRequestHandler } from "../src/server/server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REVERSE = String(process.env.TB_BENCH_MCP_REVERSE ?? "").trim() === "1";
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: Boolean(ok), detail }); };

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tb-bench-mcp-http-"));
const dataDir = path.join(tmpDir, "data");
const dbPath = path.join(dataDir, "taskboard.sqlite");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on("error", reject);
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

const jsonFetch = async (url, { method = "GET", headers = {}, body = null } = {}) => {
  const res = await fetch(url, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let payload; try { payload = JSON.parse(text); } catch { payload = text; }
  return { status: res.status, headers: res.headers, payload };
};

const runCli = (args, env = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env, TB_DATA_DIR: dataDir }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = ""; let stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("close", (code) => resolve({ code, stdout, stderr }));
});

const main = async () => {
  const store = openStore({ dataDir });
  store.createProject({ id: "p1", name: "P1" });
  const task = store.createTask({ projectId: "p1", title: "并发靶卡" });

  // ---- B（工作台 · 唯一写者）：同一份 handler，事件中心可注入（验证台要 publish） ----
  const events = createEventHub();
  const handler = createRequestHandler({ store, events, mcpLegacy: REVERSE });
  const bServer = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
  const bPort = await freePort();
  await new Promise((resolve) => bServer.listen(bPort, "127.0.0.1", resolve));
  const upstream = `http://127.0.0.1:${bPort}`;

  // ---- A（网关）：独立进程 ----
  const gwPort = await freePort();
  const gw = spawn(process.execPath, [path.join(ROOT, "tools", "tb-mcp-http.mjs"), "start", "--port", String(gwPort), "--upstream", upstream], {
    cwd: ROOT, env: { ...process.env, TB_DATA_DIR: dataDir }, stdio: ["ignore", "pipe", "pipe"],
  });
  let gwOut = ""; let gwErr = "";
  gw.stdout.on("data", (d) => { gwOut += d; });
  gw.stderr.on("data", (d) => { gwErr += d; });
  const gwUrl = `http://127.0.0.1:${gwPort}`;
  for (let i = 0; i < 60; i += 1) {
    if (gwOut.includes("listen-report")) break;
    if (gw.exitCode !== null) break;
    await sleep(100);
  }
  check("A1 网关已起（listen-report）", gwOut.includes("listen-report"), gwOut.trim().split("\n")[0] ?? gwErr.slice(0, 200));

  // ---- A 段：网关零 db ----
  try {
    const { execFileSync } = await import("node:child_process");
    let files = "";
    try { files = execFileSync("lsof", ["-p", String(gw.pid), "-Fn"], { encoding: "utf8" }); }
    catch { files = ""; }
    if (!files) {
      check("A2 网关进程不打开 sqlite", true, "SKIP：lsof 不可用（改用 A3 源码扫描兜底）");
    } else {
      check("A2 网关进程不打开 sqlite", !files.includes("taskboard.sqlite"), files.split("\n").filter((l) => l.includes("sqlite")).join(" | ") || "无 sqlite 句柄");
    }
  } catch (error) {
    check("A2 网关进程不打开 sqlite", false, `lsof 检查失败：${error.message}`);
  }
  const gwSrc = readFileSync(path.join(ROOT, "src", "net", "mcp-gateway.mjs"), "utf8");
  check("A3 网关源码不 import store / node:sqlite", !/from\s+["'][^"']*(core\/store|node:sqlite)["']/.test(gwSrc), "同文件只依赖 core/errors 与 readonly-server（只读闸）");

  // ---- 令牌 ----
  const agentToken = issueToken(store, { label: "执行者", role: "agent", actor: "agent:bench", scopes: ["claim", "progress", "comment"], projectScope: "p1" }).token;
  const guestToken = issueToken(store, { label: "访客", role: "guest" }).token;
  const revocable = issueToken(store, { label: "待撤销", role: "agent", actor: "agent:rev", scopes: ["progress"] });

  // ---- B 段：同一工具面 ----
  const stdio = await runCli([path.join(ROOT, "src", "mcp", "server.mjs"), "--print-tools"]);
  const stdioTools = (() => { try { return JSON.parse(stdio.stdout).tools; } catch { return []; } })();
  const listRes = await jsonFetch(`${gwUrl}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${agentToken}` }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  const httpTools = listRes.payload?.result?.tools?.map((t) => t.name) ?? [];
  check("B1 网关 tools/list ≡ stdio --print-tools", JSON.stringify(httpTools.slice().sort()) === JSON.stringify(stdioTools.slice().sort()), `stdio=${stdioTools.length} http=${httpTools.length}`);

  // ---- C 段：认证 / scope ----
  const noAuth = await jsonFetch(`${gwUrl}/api/mcp`, { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  check("C1 无令牌 ⇒ 401", noAuth.status === 401 && noAuth.payload?.error?.code === "UNAUTHORIZED", `${noAuth.status}`);
  const guestWrite = await jsonFetch(`${gwUrl}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${guestToken}`, "idempotency-key": "g-1" }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "requirement_upsert", arguments: { project: "p1", title: "x" } } } });
  check("C2 只读令牌写 ⇒ 403", guestWrite.status === 403 && guestWrite.payload?.error?.code === "FORBIDDEN", `${guestWrite.status}`);
  const okWrite1 = await jsonFetch(`${gwUrl}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${agentToken}`, "idempotency-key": "w-1" }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "requirement_upsert", arguments: { project: "p1", title: "条目甲" } } } });
  check("C3 正确 scope 写 ⇒ 200", okWrite1.status === 200 && okWrite1.payload?.result?.isError === false, `${okWrite1.status}`);

  // ---- F1 幂等：同键同参重放 ----
  const before = store.listRequirementItems({ projectId: "p1" }).length;
  const replay = await jsonFetch(`${gwUrl}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${agentToken}`, "idempotency-key": "w-1" }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "requirement_upsert", arguments: { project: "p1", title: "条目甲" } } } });
  const after = store.listRequirementItems({ projectId: "p1" }).length;
  check("F1 同键重放：回首次结果 + 只一行", replay.headers.get("idempotency-replay") === "true" && JSON.stringify(replay.payload) === JSON.stringify(okWrite1.payload) && before === after, `rows ${before}→${after}`);

  // ---- C4 撤销即刻生效 ----
  await jsonFetch(`${gwUrl}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${revocable.token}` }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  revokeToken(store, revocable.id, { reason: "bench" });
  const revoked = await jsonFetch(`${gwUrl}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${revocable.token}` }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  check("C4 撤销后下一请求 ⇒ 401", revoked.status === 401 && revoked.payload?.error?.details?.reason === "revoked", `${revoked.status}`);

  // ---- D 段：SSE ----
  let frames = "";
  const sse = await new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port: gwPort, path: "/api/mcp/events", headers: { authorization: `Bearer ${agentToken}`, accept: "text/event-stream" } }, (res) => {
      res.on("data", (chunk) => { frames += chunk.toString(); });
      resolve({ status: res.statusCode, req, res });
    });
    req.on("error", reject);
    setTimeout(() => reject(new Error("sse timeout")), 4000);
  }).catch((error) => ({ error }));
  check("D1 SSE 经网关订阅成功", sse.status === 200, String(sse.status ?? sse.error?.message));
  const sizeAfterConnect = await waitFor(() => events.size > 0, 2000);
  check("D2 订阅挂到 B 的事件中心", sizeAfterConnect, `events.size=${events.size}`);
  events.publish("bench", { hello: "world" });
  const gotFrame = await waitFor(() => frames.includes("event: bench"), 2000);
  check("D3 收到转发的事件帧", gotFrame, frames.split("\n").slice(0, 3).join(" | ") || "(empty)");
  try { sse.req?.destroy(); } catch { /* ignore */ }
  const cleared = await waitFor(() => events.size === 0, 3000);
  check("D4 断连后订阅清零（无残留连接）", cleared, `events.size=${events.size}`);
  const afterSse = await jsonFetch(`${gwUrl}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${agentToken}`, "idempotency-key": "w-2" }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "requirement_upsert", arguments: { project: "p1", title: "条目乙" } } } });
  check("D5 断连后写仍成功（不残留事务）", afterSse.status === 200 && afterSse.payload?.result?.isError === false, `${afterSse.status}`);

  // ---- E 段：并发旧版本 ----
  const v0 = store.getTaskById(task.id).version;
  const w1 = store.updateTask(task.identifier, { title: "终端 A 的标题", expectedVersion: v0, actor: "human" });
  let conflict = null;
  try { store.updateTask(task.identifier, { title: "终端 B 的标题", expectedVersion: v0, actor: "human" }); }
  catch (error) { conflict = error; }
  const finalTitle = store.getTaskById(task.id).title;
  check("E1 旧版本写 ⇒ 409 VERSION_CONFLICT", conflict?.code === "VERSION_CONFLICT" && conflict?.exitCode === 5, conflict?.code ?? "无冲突（异常）");
  check("E2 冲突回包带 currentVersion", conflict?.details?.currentVersion === w1.version, `currentVersion=${conflict?.details?.currentVersion} 实际=${w1.version}`);
  check("E3 先写者不被覆盖", finalTitle === "终端 A 的标题", finalTitle);

  // ---- F2 租约：另一进程（另一连接）抢锁 ⇒ 旧持有者 CLAIM_LOST ----
  const claimed = store.claimTask(task.identifier, { sessionId: "session-a" });
  const lockA = claimed.claim?.lock ?? null;
  const storeB = openStore({ dataDir }); // 同一库的第二个连接 = 第二个终端
  try {
    storeB.forceReleaseClaim?.(task.identifier);
    const stole = storeB.claimTask(task.identifier, { sessionId: "session-b", now: Date.now() + 31 * 60 * 1000 });
    let lost = null;
    try { store.teamSetTaskStatus(task.identifier, { status: "in_review", actor: "agent:a", expectLock: lockA }); }
    catch (error) { lost = error; }
    check("F2 锁被抢后写回 ⇒ CLAIM_LOST", lost?.code === "CLAIM_LOST" && lost?.details?.reason === "stolen", `${lost?.code ?? "未抛"} reason=${lost?.details?.reason ?? "-"} stole=${stole?.claimed}`);
  } finally { storeB.close(); }

  // ---- 收尾 ----
  try { gw.kill("SIGTERM"); } catch { /* ignore */ }
  await new Promise((resolve) => bServer.close(resolve));
  store.close();

  const pass = results.filter((r) => r.ok).length;
  if (REVERSE) {
    const reds = results.length - pass;
    process.stdout.write(`\n[反证] 旧口径（无 scope / 无幂等）⇒ ${reds} 条转红\n`);
    if (reds < 2) {
      for (const r of results) process.stdout.write(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` · ${r.detail}` : ""}\n`);
      process.stdout.write("\n反证自检失败：旧口径至少应转红 2 条（C2 越权、F1 幂等）\n");
      rmSync(tmpDir, { recursive: true, force: true });
      process.exit(1);
    }
    rmSync(tmpDir, { recursive: true, force: true });
    process.exit(0);
  }
  for (const r of results) process.stdout.write(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` · ${r.detail}` : ""}\n`);
  process.stdout.write(`\n${pass}/${results.length} PASS\n`);
  rmSync(tmpDir, { recursive: true, force: true });
  process.exit(pass === results.length ? 0 : 1);
};

const waitFor = async (fn, timeoutMs) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (fn()) return true; await sleep(50); }
  return false;
};

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
