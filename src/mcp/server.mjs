#!/usr/bin/env node
/**
 * server.mjs —— Taskboard Workbench MCP server（stdio · 零依赖 · 只读五 + 写四）。
 *
 * 方案依据：§6.1 —— **stdio 而不是 HTTP**：① 不占端口、不碰 `:3080`；② 不需要重载宿主、
 * 不写 `~/.dsh/**`；③ 每个 agent 会话一个进程，天然隔离。数据连**同一个** `taskboard.sqlite`。
 *
 * 用法：
 *   node src/mcp/server.mjs --data-dir <dir>     # 由 MCP 客户端作为子进程拉起
 *   node src/mcp/server.mjs --print-tools        # 打印工具清单（调试 / 守卫测试用）
 *   node src/mcp/server.mjs --read-only          # **只读模式**（P3 的回滚开关）：写件不出现在 tools/list，调用即 READ_ONLY_MODE
 *   node src/mcp/server.mjs --agent-id <id>      # 0-B-b：登记进程级本地身份（缺省生成匿名 id 落盘）
 *
 * 传输：newline-delimited JSON-RPC 2.0（MCP stdio transport）。
 * stdout **只允许**出现协议消息；日志一律走 stderr（否则客户端解析失败）。
 */
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore } from "../core/store.mjs";
import { TOOLS, TOOL_NAMES, PKG_ROOT } from "./tools.mjs";
import { readSkill } from "./flow-block.mjs";
import { createMcpDispatcher } from "./dispatch.mjs";

const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};
const has = (name) => argv.includes(name);

// P3 的回滚开关（方案 §十 回滚列 / 风险表 R2）：只读模式下按 annotations.readOnlyHint 过滤工具面。
// 这是**承诺过的逃生口** —— 写工具出问题时应能一条参数降级，而不是回退提交。
const READ_ONLY = has("--read-only");
const ACTIVE_TOOLS = READ_ONLY ? TOOLS.filter((t) => t.annotations?.readOnlyHint === true) : TOOLS;
const ACTIVE_NAMES = ACTIVE_TOOLS.map((t) => t.name);

if (has("--help") || has("-h")) {
  process.stderr.write(`taskboard-workbench MCP server（${TOOL_NAMES.length} 个工具：只读五 / 写五 · prompt 1）
用法: node src/mcp/server.mjs [--data-dir <dir>] [--agent-id <id>] [--print-tools] [--read-only]
只读: --read-only 关闭写件（card_create / card_progress / card_evidence_submit / requirement_upsert / requirement_change）——P3 的回滚开关
工具: ${TOOL_NAMES.join(", ")}
提示: prompt taskboard.flow（= node scripts/tb-flow.mjs start 的输出）
数据: --data-dir > $TB_DATA_DIR > 默认（同 Web/CLI）
`);
  process.exit(0);
}

const pkg = JSON.parse(readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));

if (has("--print-tools")) {
  process.stdout.write(`${JSON.stringify({ name: pkg.name, version: pkg.version, readOnly: READ_ONLY, tools: ACTIVE_NAMES }, null, 2)}\n`);
  process.exit(0);
}

const dataDir = argOf("--data-dir") ?? process.env.TB_DATA_DIR ?? undefined;
const store = openStore({ dataDir, env: process.env });
// 0-B-b（FR-108）：**进程级本地身份**。`--agent-id` 显式给就复用那一行；不给就生成匿名 id 并落盘
// （不是"每次调用一个新 id" —— 同一进程内只有一个 id，重启才可能换）。
// 注意边界：`token_hash` 只是建表留接口，stdio MCP **没有鉴权通道**，这里**不宣称鉴权生效**。
// ⚠ `--read-only` 是**零写入**的回滚开关：只读模式下**不登记**（登记本身是一条 insert），
// 用一个不落库的进程内身份代替 —— 否则"只读"会变成"只读 + 悄悄写一行 agents"。
const agent = READ_ONLY
  ? { id: argOf("--agent-id") ?? "readonly", created: false, persisted: false }
  : { ...store.registerAgent({
    id: argOf("--agent-id") ?? undefined,
    displayName: argOf("--agent-name") ?? "",
    kind: "agent",
  }), persisted: true };
const ctx = { store, agentId: agent.id };
let skillMeta = null;
try { skillMeta = readSkill().meta; } catch { /* skill 缺失时不影响工具面；prompts/* 会报出具体原因 */ }
process.stderr.write(`[tb-mcp] ready dataDir=${store.dataDir} readOnly=${READ_ONLY} agent=${agent.id}${agent.created ? "(new)" : ""} tools=${ACTIVE_NAMES.join(",")} prompt=taskboard.flow skill=${skillMeta ? `v${skillMeta.version}` : "missing"}\n`);

const SERVER_INFO = { name: "taskboard-workbench", version: pkg.version };
const DEFAULT_PROTOCOL = "2025-06-18";

const send = (payload) => {
  if (payload === null || payload === undefined) return;
  process.stdout.write(`${JSON.stringify(payload)}\n`);
};
const result = (id, value) => ({ jsonrpc: "2.0", id, result: value });
const rpcError = (id, code, message, data) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });

// 卡 `-302`（R194 · FR-117 P1-①）：**同一批工具 handler** 抽到 `dispatch.mjs`，
// stdio 只负责「喂 JSON-RPC 消息」—— 行为必须与抽离前**一字不变**（`--print-tools` 与 npm test 钉住）。
const dispatcher = createMcpDispatcher({
  store,
  agentId: agent.id,
  readOnly: READ_ONLY,
  source: "stdio:mcp",
  serverInfo: SERVER_INFO,
});
const listTools = () => dispatcher.listTools();
const handle = (message) => dispatcher.handle(message);

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (text === "") return;
  let message;
  try { message = JSON.parse(text); }
  catch (error) {
    send(rpcError(null, -32700, `Parse error: ${error.message}`));
    return;
  }
  Promise.resolve(handle(message)).then(send).catch((error) => {
    send(rpcError(message?.id ?? null, -32603, error?.message ?? "Internal error"));
  });
});
rl.on("close", () => {
  try { store.close(); } catch { /* ignore */ }
  process.exit(0);
});
