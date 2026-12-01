#!/usr/bin/env node
/**
 * 隔离验证台 · **内网只读视图：独立进程 + 监听三闸 + 令牌签发/撤销/审计**（卡 `-300` · 需求 `R194` · FR-117 P0-①）。
 *
 * 本台只做**认证 / 监听**两段（投影与脱敏是 `-301`，写通道是 `-302`/`-303`）。
 *
 * 判据（**七段**）：
 *   A **监听三闸**：默认只听回环 · 显式 `TB_INTRANET_LISTEN=1` 才开 · 无令牌启动失败且错误可读；
 *   B **认证闸**：无 / 假 / 已撤销 / 已过期令牌 ⇒ 401；有效令牌 ⇒ 200；query 参数传令牌 ⇒ 拒；
 *   C **只读闸**：只读令牌写 ⇒ 403；**零行写入**（全表行数快照相等）；WAL 不增长；只读连接物理写不进去；
 *   D **撤销即刻生效**：签发 → 用 → 撤销 → **下一请求即 401**；
 *   E **令牌密文与审计**：库里只有 sha256 + 前缀 · 无明文落库/落日志 · 审计有 `token-issue`/`token-revoke`；
 *   F **本机管理端点**：非环回 `remoteAddress` ⇒ 403；本机 ⇒ 201；
 *   G **白名单投影 / 四类脱敏 / 兼容入口 / 限流 / 页面**（卡 `-301`）。
 *
 * 反证入口：`TB_BENCH_READONLY_REVERSE=1`
 *   把**只读视图进程**换成「改前口径」的替身（**无认证闸、无方法闸** —— 任何请求都 200），
 *   再跑**同一批** B/C/D 断言 ⇒ 必须有红条（自带反证自检：要求 ≥3 条转红，否则本台退出码非 0）。
 *   为什么反证打的是**改前口径**而不是「跑旧代码」：本卡的 `src/net/readonly-server.mjs` 与
 *   `src/core/tokens.mjs` 是**新文件**，`HEAD` 里根本没有「改前实现」可抽 ⇒ 只能造等价的旧口径。
 *   **A 段（启动闸）不参与反证**，它的非空转性由**差分对照**保证：同一个二进制、同一个数据目录，
 *   **只差「有没有令牌」** —— 有令牌起得来（A1/A4），无令牌起不来（A3）⇒ 失败是闸造成的，不是环境造成的。
 *
 * 隔离：临时 dataDir + 随机端口 + **独立进程**（只读视图进程）+ 真 HTTP；跑完即删。
 * **不碰 `:3080`、不碰真实 `~/.dsh`、不开浏览器**。
 * **不开内网监听**：出网那一条用 `--check-gates`（只判闸不开监听）取证 ⇒ 本机不会真的在局域网上开端口。
 *
 * 退出码：0 = 全 PASS；1 = 有失败；2 = 环境不具备。
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { openStore } from "../src/core/store.mjs";
import { issueToken } from "../src/core/tokens.mjs";
import { createServer } from "../src/server/server.mjs";
import { createApiRouter } from "../src/server/api.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = "/" + "Users" + "/";
const REVERSE = String(process.env.TB_BENCH_READONLY_REVERSE ?? "").trim() === "1";

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: Boolean(ok), detail, skipped: false }); };

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tb-bench-readonly-"));
const dataDir = path.join(tmpDir, "data");
const dbPath = path.join(dataDir, "taskboard.sqlite");

/** 找一个空闲端口（先占再放，避免撞端口）。 */
const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

/** 跑一次只读视图进程，返回 { code, stdout, stderr }。 */
const runReadonly = (args, env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(ROOT, "tools", "tb-readonly.mjs"), "start", ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env, TB_DATA_DIR: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  child.on("close", (code) => resolve({ code, stdout, stderr }));
});

/** 起只读视图进程并等它报出 listen-report（真进程、真 socket）。 */
const spawnReadonly = async (args, env) => {
  const child = spawn(process.execPath, [path.join(ROOT, "tools", "tb-readonly.mjs"), "start", ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env, TB_DATA_DIR: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const report = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`只读视图进程 5s 内没报出 listen-report：${stdout}${stderr}`)), 5000);
    child.stdout.on("data", () => {
      const line = stdout.split("\n").find((item) => item.startsWith("[readonly] listen-report "));
      if (line) { clearTimeout(timer); resolve(JSON.parse(line.slice("[readonly] listen-report ".length))); }
    });
    child.on("close", () => { clearTimeout(timer); reject(new Error(`进程提前退出：${stdout}${stderr}`)); });
  });
  return { child, report, get stdout() { return stdout; }, get stderr() { return stderr; } };
};

const httpJson = async (base, pathname, { method = "GET", headers = {}, body = null } = {}) => {
  const response = await fetch(base + pathname, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) };
};

/** 全表行数快照（只读连接上查）。 */
const tableSnapshot = () => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db.prepare("select name from sqlite_master where type='table' order by name").all().map((r) => r.name);
    const snapshot = {};
    for (const table of tables) snapshot[table] = Number(db.prepare(`select count(*) as n from "${table}"`).get().n);
    return snapshot;
  } finally { db.close(); }
};
const walSize = () => { try { return statSync(dbPath + "-wal").size; } catch { return 0; } };

// ================================================================= 准备
const store = openStore({ dataDir });
store.createProject({ id: "p-readonly", name: "只读视图验证项目", workspacePath: `${HOME}jlwl/文档/zyqWiki/机密目录` });
const seededTask = store.createTask({
  projectId: "p-readonly", title: "被观测的卡", owner: "codex",
  description: `在 ${HOME}jlwl/文档/zyqWiki 下改`, acceptance: "跑 /tmp/tb-x.mjs",
  unattributedReason: "验证台种子",
});
store.addComment(seededTask.identifier, { body: `评论见 ${HOME}jlwl/私密/a.md` });
store.addTaskEvidence(seededTask.identifier, { verdict: "pass", deviation: `见 ${HOME}jlwl/x.md`, boundary: "ok", artifacts: [`${HOME}jlwl/art.txt`], actor: "codex", taskVersion: seededTask.version });
store.startTaskRun(seededTask.identifier, { sessionId: "session-secret", actor: "codex" });
store.createRequirementItem({ projectId: "p-readonly", title: "被观测的需求", description: `见 ${HOME}jlwl/文档/zyqWiki/需求.md`, acceptance: "无" });
const adminServer = createServer({ store, basePath: "" });
await new Promise((resolve) => adminServer.listen(0, "127.0.0.1", resolve));
const adminBase = `http://127.0.0.1:${adminServer.address().port}`;

// 签一把令牌（走**真实的本机管理端点** —— 该端点本身也在验证范围里）。
const issued = await httpJson(adminBase, "/api/admin/tokens", { method: "POST", body: { label: "验证台访客", role: "guest" } });
const validToken = issued.body?.token?.token ?? null;
// 再签两把：过期的、待撤销的。
const expiredToken = issueToken(store, { label: "过期访客", expiresAt: "2020-01-01T00:00:00.000Z" }).token;
const toRevoke = issueToken(store, { label: "待撤销访客" });
const revokeTokenId = toRevoke.id;

check("F2a 本机管理端点签发 ⇒ 201 且回包带明文一次", issued.status === 201 && typeof validToken === "string" && validToken.startsWith("tb_guest_"), `status=${issued.status}`);

// ================================================================= A 段 · 监听三闸
// A1 默认：不起任何开关 ⇒ 必须只听回环（真进程、真绑定地址）。
{
  const port = await freePort();
  const running = await spawnReadonly(["--port", String(port)], { TB_INTRANET_LISTEN: "", TB_INTRANET_HOST: "" });
  try {
    check("A1 默认只听回环（真进程绑定地址 = 127.0.0.1）", running.report.host === "127.0.0.1" && running.report.beyondLoopback === false, `绑定=${running.report.host}`);
    check("A1b 默认口径下 G3 不阻断（回环不需要令牌才能起）", running.report.gates.find((g) => g.id === "G3")?.required === false, JSON.stringify(running.report.gates.map((g) => `${g.id}:${g.required ? "required" : "n/a"}`)));
  } finally { running.child.kill("SIGTERM"); }
}

// A2 想要内网地址但没开关 ⇒ 强制回环 + **大声**说清楚（不许静默改路）。
{
  const port = await freePort();
  const running = await spawnReadonly(["--port", String(port)], { TB_INTRANET_LISTEN: "", TB_INTRANET_HOST: "0.0.0.0" });
  try {
    check("A2 无开关 + 请求 0.0.0.0 ⇒ 强制回环", running.report.host === "127.0.0.1" && running.report.forcedLoopback === true, `绑定=${running.report.host} forcedLoopback=${running.report.forcedLoopback}`);
    check("A2b 降级必须被说出来（stderr 有「强制回环」）", /强制回环/.test(running.stderr), running.stderr.trim().split("\n")[0] ?? "");
    const g2 = running.report.gates.find((g) => g.id === "G2");
    check("A2c G2 读数为「未开启」（required 且 ok=false）", g2?.required === true && g2?.ok === false, JSON.stringify(g2));
  } finally { running.child.kill("SIGTERM"); }
}

// A3 无令牌 + 要出网 ⇒ **启动失败**：退出码非 0、错误可读、端口无监听。
{
  const port = await freePort();
  const emptyDir = path.join(tmpDir, "empty");
  mkdirSync(emptyDir, { recursive: true });
  const noTokenStore = openStore({ dataDir: emptyDir });
  noTokenStore.close();
  const child = spawn(process.execPath, [path.join(ROOT, "tools", "tb-readonly.mjs"), "start", "--port", String(port)], {
    cwd: ROOT,
    env: { ...process.env, TB_DATA_DIR: emptyDir, TB_INTRANET_LISTEN: "1", TB_INTRANET_HOST: "0.0.0.0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const code = await new Promise((resolve) => child.on("close", resolve));
  check("A3a 无令牌 + 要出网 ⇒ 退出码非 0", code !== 0, `退出码=${code}`);
  check("A3b 错误信息可读（说明原因 + 下一步）", /内网监听拒绝启动/.test(stderr) && /fail-closed/.test(stderr) && /token create/.test(stderr), stderr.trim().split("\n")[0] ?? "");
  const stillOpen = await new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("connect", () => { socket.destroy(); resolve(true); });
    socket.on("error", () => resolve(false));
  });
  check("A3c 失败时根本没有 socket 被打开（端口无监听）", stillOpen === false, `端口 ${port} 可连=${stillOpen}`);
}

// A4 开关打开 + 有令牌 ⇒ 三闸全过；**只判闸不开监听**（不在真局域网上开端口）。
{
  const dry = await runReadonly(["--check-gates", "--host", "0.0.0.0"], { TB_INTRANET_LISTEN: "1", TB_INTRANET_HOST: "0.0.0.0" });
  let parsed = null;
  try { parsed = JSON.parse(dry.stdout); } catch { /* ignore */ }
  check("A4a 开关打开 + 有令牌 ⇒ 三闸全过（ok=true）", parsed?.ok === true, `ok=${parsed?.ok} gates=${JSON.stringify(parsed?.gates?.map((g) => `${g.id}:${g.ok}`))}`);
  check("A4b 开关打开 ⇒ 监听地址可出网（决策读数，未真开监听）", parsed?.plan?.bindHost === "0.0.0.0" && parsed?.plan?.intranetRequested === true, JSON.stringify(parsed?.plan));
}

// ================================================================= B/C/D 段 · 真 HTTP 打只读视图
// 只读视图的**来源**：正常＝真进程；反证＝「改前口径」的替身（无认证闸、无方法闸）。
let running = null;
let legacyStub = null;
let roBase = null;
if (REVERSE) {
  legacyStub = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, legacy: true }));
  });
  await new Promise((resolve) => legacyStub.listen(0, "127.0.0.1", resolve));
  roBase = `http://127.0.0.1:${legacyStub.address().port}`;
} else {
  const readonlyPort = await freePort();
  running = await spawnReadonly(["--port", String(readonlyPort)], { TB_INTRANET_LISTEN: "", TB_INTRANET_HOST: "" });
  roBase = `http://127.0.0.1:${readonlyPort}`;
}

// 只读视图这一段请求的前置快照（用来证明「只读进程一个字都没写」）。
const snapshot0 = tableSnapshot();
const wal0 = walSize();

try {
  // B 段 · 认证闸
  const anonymous = await httpJson(roBase, "/api/guest/ping");
  check("B1 无令牌 ⇒ 401", anonymous.status === 401 && anonymous.body?.error?.code === "UNAUTHORIZED", `status=${anonymous.status}`);

  const forgedToken = "tb_guest_" + "forged" + "0".repeat(40);
  const forged = await httpJson(roBase, "/api/guest/ping", { headers: { authorization: `Bearer ${forgedToken}` } });
  check("B2 伪造令牌 ⇒ 401", forged.status === 401, `status=${forged.status}`);

  const expired = await httpJson(roBase, "/api/guest/ping", { headers: { authorization: `Bearer ${expiredToken}` } });
  check("B3 已过期令牌 ⇒ 401", expired.status === 401 && expired.body?.error?.details?.reason === "expired", `status=${expired.status} reason=${expired.body?.error?.details?.reason}`);

  const valid = await httpJson(roBase, "/api/guest/ping", { headers: { authorization: `Bearer ${validToken}` } });
  check("B4 有效令牌 ⇒ 200 且带 guest 标记", valid.status === 200 && valid.body?.audience === "guest", `status=${valid.status}`);

  const viaQuery = await httpJson(roBase, `/api/guest/ping?token=${encodeURIComponent(validToken)}`);
  check("B5 query 参数传令牌 ⇒ 拒（401）", viaQuery.status === 401, `status=${viaQuery.status}`);

  // C 段 · 只读闸
  const write = await httpJson(roBase, "/api/guest/ping", { method: "POST", headers: { authorization: `Bearer ${validToken}` }, body: { title: "偷偷写" } });
  check("C1 只读令牌写 ⇒ 403（不是 500、不是放行）", write.status === 403 && write.body?.error?.code === "READ_ONLY_MODE", `status=${write.status}`);
  check("C2 403 回包带 Allow: GET, HEAD", write.headers?.get?.("allow") === "GET, HEAD", `allow=${write.headers?.get?.("allow")}`);

  // ---- 此刻取快照：**只读进程这一段请求（401/403/200 全打过了）一个字都没写** ----
  const snapshot1 = tableSnapshot();
  const wal1 = walSize();
  const changedByReadonly = Object.keys(snapshot0).filter((table) => snapshot0[table] !== snapshot1[table]);
  check("C3 零行写入：只读视图整段请求后，全表行数快照相等", changedByReadonly.length === 0, changedByReadonly.length ? `变了：${changedByReadonly.map((t) => `${t} ${snapshot0[t]}→${snapshot1[t]}`).join(", ")}` : `共 ${Object.keys(snapshot0).length} 张表全等`);
  check("C4 WAL 不增长（比行数快照更强：能抓到「写回同值」）", wal1 === wal0, `${wal0} → ${wal1}`);

  // D 段 · 撤销即刻生效（走**真实的管理端点**撤销 —— 这一步是**有意的写**：它自己要落一行审计）
  const used = await httpJson(roBase, "/api/guest/ping", { headers: { authorization: `Bearer ${toRevoke.token}` } });
  check("D0 撤销前可用（200）", used.status === 200, `status=${used.status}`);
  const revoked = await httpJson(adminBase, `/api/admin/tokens/${revokeTokenId}/revoke`, { method: "POST", body: { by: "human:验证台", reason: "撤销测试" } });
  check("D1 管理端点撤销 ⇒ 200", revoked.status === 200, `status=${revoked.status}`);
  const afterRevoke = await httpJson(roBase, "/api/guest/ping", { headers: { authorization: `Bearer ${toRevoke.token}` } });
  check("D2 撤销后**下一个请求**即 401（没有缓存窗口）", afterRevoke.status === 401 && afterRevoke.body?.error?.details?.reason === "revoked", `status=${afterRevoke.status} reason=${afterRevoke.body?.error?.details?.reason}`);

  // D3 撤销带来的写**只有审计一行**（业务表零改动）—— 证明「零行写入」不是靠把审计也禁掉换来的。
  const snapshot2 = tableSnapshot();
  const changedByRevoke = Object.keys(snapshot1).filter((table) => snapshot1[table] !== snapshot2[table]);
  check("D3 撤销只改了 governance_audit 一张表（业务表零改动）", changedByRevoke.length === 1 && changedByRevoke[0] === "governance_audit", changedByRevoke.length ? `变了：${changedByRevoke.join(", ")}` : "无变化");
} finally {
  const roDb = new DatabaseSync(dbPath, { readOnly: true });
  let physical = null;
  try { roDb.exec("update access_tokens set label = '偷偷改的'"); physical = "写进去了（不对！）"; }
  catch (error) { physical = error?.message ?? String(error); }
  roDb.close();
  check("C5 只读连接物理写不进去（引擎层拒绝，不是业务层自律）", /readonly/i.test(physical), physical);

  running?.child.kill("SIGTERM");
  legacyStub?.close();
}

// E 段 · 令牌密文与审计
{
  const raw = readFileSync(dbPath);
  const asText = raw.toString("latin1");
  check("E1 整个库文件里搜不到任何一把令牌明文", !asText.includes(validToken) && !asText.includes(toRevoke.token) && !asText.includes(expiredToken), "明文不得落库");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare("select token_hash, token_prefix, label from access_tokens").all();
  db.close();
  check("E2 库里只有 sha256 + 前缀（无明文列）", rows.every((row) => /^[0-9a-f]{64}$/.test(row.token_hash) && row.token_prefix.length === 8), JSON.stringify(rows.map((r) => r.token_prefix)));

  const issues = store.listGovernanceAudit({ action: "token-issue" });
  const revokes = store.listGovernanceAudit({ action: "token-revoke" });
  check("E3 审计有 token-issue 行", issues.length >= 3, `token-issue=${issues.length} 行`);
  check("E4 审计有 token-revoke 行", revokes.length >= 1, `token-revoke=${revokes.length} 行`);
  check("E5 审计明细里没有明文令牌", !JSON.stringify(issues).includes(validToken) && !JSON.stringify(revokes).includes(toRevoke.token), "审计也不得落明文");

  const list = await httpJson(adminBase, "/api/admin/tokens");
  check("E6 管理端点列表不回显明文/哈希", list.status === 200 && !JSON.stringify(list.body).includes(validToken) && !JSON.stringify(list.body).includes("tokenHash"), `status=${list.status}`);

  // E7 日志侧：只读视图进程的 stdout/stderr **不得**出现令牌明文（设计稿 §3.5「新增打印必须脱敏」）。
  const procOut = `${running?.stdout ?? ""}${running?.stderr ?? ""}`;
  check("E7 只读视图进程的输出里没有令牌明文", !procOut.includes(validToken) && !procOut.includes(toRevoke.token), "stdout/stderr 不得落明文");

  // E8 WAL 侧：明文也不许在 WAL 尾巴里（库里没有 ⇒ 尾巴里也不该有）。
  let walText = "";
  try { walText = readFileSync(dbPath + "-wal").toString("latin1"); } catch { walText = ""; }
  check("E8 WAL 文件里也搜不到令牌明文", !walText.includes(validToken) && !walText.includes(toRevoke.token), "WAL 不得落明文");
}

// F 段 · 本机管理端点的「只对本机开放」
{
  const router = createApiRouter({ store });
  const searchParams = new URLSearchParams();
  let remoteRejected = false;
  try { await router.route({ method: "POST", pathname: "/api/admin/tokens", searchParams, body: { label: "远程" }, remoteAddress: "203.0.113.9" }); }
  catch (error) { remoteRejected = error.code === "FORBIDDEN"; }
  check("F1 非环回 remoteAddress ⇒ 403（FORBIDDEN）", remoteRejected, "内网侧只有验签、没有签发");

  let unknownRejected = false;
  try { await router.route({ method: "POST", pathname: "/api/admin/tokens", searchParams, body: { label: "未知来源" }, remoteAddress: null }); }
  catch (error) { unknownRejected = error.code === "FORBIDDEN"; }
  check("F1b 判不出对端是谁 ⇒ 也拒（fail-closed）", unknownRejected, "remoteAddress 缺失不得放行");
}

// ================================================================= G 段 · 白名单投影 / 四类脱敏 / 兼容入口 / 限流 / 页面（-301）
// 注意：B/C/D 段结束时已把只读进程收掉（finally 里 kill）⇒ 本段**自己起一个**。
{
  const gPort = await freePort();
  const gRunning = await spawnReadonly(["--port", String(gPort)], { TB_INTRANET_LISTEN: "", TB_INTRANET_HOST: "" });
  const roBase = `http://127.0.0.1:${gPort}`;
  try {
  const auth = { authorization: `Bearer ${validToken}` };
  const collectKeys = (value, out = new Set()) => {
    if (Array.isArray(value)) { for (const item of value) collectKeys(item, out); return out; }
    if (value && typeof value === "object") { for (const [key, item] of Object.entries(value)) { out.add(key); collectKeys(item, out); } }
    return out;
  };
  const projects = await httpJson(roBase, "/api/guest/projects", { headers: auth });
  const pKeys = collectKeys(projects.body);
  check("G1 项目总览：audience=guest · 无 workspacePath / initialSessionId",
    projects.status === 200 && projects.body?.audience === "guest" && !pKeys.has("workspacePath") && !pKeys.has("initialSessionId"),
    `status=${projects.status} keys=${[...pKeys].join(",")}`);

  const tasks = await httpJson(roBase, "/api/guest/projects/p-readonly/tasks", { headers: auth });
  const tKeys = collectKeys(tasks.body);
  check("G2 看板列表：无 sessionId / claimLock，值里没有 /Users/",
    tasks.status === 200 && (tasks.body?.tasks ?? []).length >= 1 && !tKeys.has("sessionId") && !tKeys.has("claimLock") && !JSON.stringify(tasks.body).includes(HOME),
    `status=${tasks.status} tasks=${tasks.body?.tasks?.length}`);

  const detail = await httpJson(roBase, encodeURI(`/api/guest/tasks/${seededTask.identifier}`), { headers: auth });
  const dText = JSON.stringify(detail.body);
  check("G3 卡详情：评论 / 描述 / 证据路径已抹掉，且无会话标识",
    detail.status === 200 && !dText.includes(HOME) && !dText.includes("/tmp/") && !dText.includes("session-secret")
      && !collectKeys(detail.body).has("sessionId") && (detail.body?.comments ?? []).length === 1,
    `status=${detail.status} comments=${detail.body?.comments?.length}`);

  const reqs = await httpJson(roBase, "/api/guest/projects/p-readonly/requirement-items", { headers: auth });
  check("G4 需求列表：值里没有 /Users/",
    reqs.status === 200 && (reqs.body?.requirementItems ?? []).length >= 1 && !JSON.stringify(reqs.body).includes(HOME),
    `status=${reqs.status} items=${reqs.body?.requirementItems?.length}`);

  const alias = await httpJson(roBase, "/api/projects?audience=guest", { headers: auth });
  check("G5 ?audience=guest 与命名空间返回同一份投影",
    alias.status === 200 && JSON.stringify(alias.body?.projects) === JSON.stringify(projects.body?.projects),
    `status=${alias.status}`);

  const page = await fetch(roBase + "/");
  const html = await page.text();
  const noToken = await httpJson(roBase, "/api/guest/projects");
  check("G6 页面无令牌可读 · API 无令牌仍 401",
    page.status === 200 && html.includes("内网只读视图") && noToken.status === 401,
    `page=${page.status} api=${noToken.status}`);

  let limited = null;
  for (let i = 0; i < 40; i += 1) {
    limited = await httpJson(roBase, "/api/guest/projects/p-readonly/progress", { headers: auth });
    if (limited.status === 429) break;
  }
  check("G7 限流：R-D 档打满 ⇒ 429 + Retry-After",
    limited?.status === 429 && Number(limited.headers.get("retry-after")) >= 1 && limited.body?.error?.code === "RATE_LIMITED",
    `status=${limited?.status} retry-after=${limited?.headers?.get?.("retry-after")}`);
  } finally { gRunning.child.kill("SIGTERM"); }
}

// ================================================================= 反证自检（改前口径下这些断言必须转红）
if (REVERSE) {
  const reds = results.filter((item) => !item.ok).map((item) => item.name);
  check("R 反证自检：改前口径下 ≥3 条转红（证明断言非真空）", reds.length >= 3, `转红 ${reds.length} 条：${reds.join(" | ") || "（无）"}`);
}

// ================================================================= 收尾
adminServer.closeAllConnections?.();
adminServer.close();
store.close();
rmSync(tmpDir, { recursive: true, force: true });

const failed = results.filter((item) => !item.ok);
const nameWidth = Math.max(...results.map((item) => item.name.length));
for (const item of results) {
  console.log(`${item.ok ? "✔" : "✖"} ${item.name.padEnd(nameWidth)}  ${item.detail ?? ""}`);
}
console.log(`\n${results.length - failed.length}/${results.length} PASS${failed.length ? ` · ${failed.length} FAIL` : ""}${REVERSE ? " · 反证模式（红条是预期；自检要求 ≥3 条转红）" : ""}`);
// 反证模式：**红条才是预期**（它证明断言会红）；自检项必须为绿，否则说明反证没咬住。
const reverseSelfCheck = results.find((item) => item.name.startsWith("R 反证自检"));
const ok = REVERSE ? Boolean(reverseSelfCheck?.ok) : failed.length === 0;
process.exit(ok ? 0 : 1);
