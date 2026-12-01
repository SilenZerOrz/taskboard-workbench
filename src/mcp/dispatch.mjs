/**
 * dispatch.mjs —— **可被多传输复用的 MCP 调度器**（卡 `-302` · 需求 `R194` · FR-117 P1-①）。
 *
 * 设计稿 `docs/设计/内网MCP写通道-多终端写入策略-方案-2026-11-23.md` §2.2 的落点：
 *
 *   stdio 传输 ──┐
 *                 ├─► 本文件（同一批工具 handler）──► src/core/store.mjs（唯一写入口）
 *   HTTP  传输 ──┘
 *
 * 两条传输的差异**只有三处**：消息进出的通道、`actor` 的来源、鉴权。
 * 工具的校验语义 / 幂等 / 留痕**全部共享** —— 不存在「stdio 能写、HTTP 写不进去」的双口径。
 *
 * 本文件**不碰 SQLite**：`store` 由调用方注入（stdio 用 `openStore`，HTTP 用 B 进程里的同一个写者）。
 * 因此把本模块抽出来重构 stdio 时，**stdio 的行为必须一字不变**（`tests/mcp-*.test.mjs` + `--print-tools` 钉住）。
 */
import { TbError } from "../core/errors.mjs";
import { TOOLS, TOOL_NAMES, PKG_ROOT } from "./tools.mjs";
import { buildFlowBlock } from "./flow-block.mjs";

export const DEFAULT_PROTOCOL = "2025-06-18";

/** JSON-RPC 工具错误 → `isError:true` 的 content（协议层没坏，是这次调用不成立）。 */
export function toolErrorBody(error) {
  const body = error instanceof TbError
    ? { error: { code: error.code, message: error.message, details: error.details ?? null } }
    : { error: { code: "INTERNAL_ERROR", message: error?.message ?? String(error) } };
  return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }], isError: true };
}

export const result = (id, value) => ({ jsonrpc: "2.0", id, result: value });
export const rpcError = (id, code, message, data) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });

/**
 * 构造调度器。
 *
 * @param {{
 *   store: object,
 *   agentId?: string|null,   // stdio：进程级本地身份；HTTP：可省（actor 已由令牌推导）
 *   actor?: string|null,     // HTTP：令牌推导出的 `human:<id>` / `agent:<id>` / `guest:<label>`
 *   readOnly?: boolean,      // `--read-only` 回滚开关（stdio）；HTTP 令牌只有 read:guest 时等价
 *   source?: string,         // 留痕入口标签（`stdio` / `http:mcp`），写进审计 reason
 *   serverInfo?: {name: string, version: string},
 * }} options
 */
export function createMcpDispatcher({
  store,
  agentId = null,
  actor = null,
  readOnly = false,
  source = "stdio",
  serverInfo = { name: "taskboard-workbench", version: null },
  // 只读令牌 / `--read-only` 时可显式传一个裁剪后的工具名集合（scope 闸用）。
  allowTools = null,
} = {}) {
  if (!store) throw new Error("createMcpDispatcher 需要 store");
  // `--read-only` 的语义：写工具**整个从工具面消失**（不是「在但调用报错」）。
  const base = readOnly ? TOOLS.filter((t) => t.annotations?.readOnlyHint === true) : TOOLS;
  const activeTools = Array.isArray(allowTools) ? base.filter((t) => allowTools.includes(t.name)) : base;
  const activeNames = activeTools.map((t) => t.name);
  const ctx = { store, agentId, actor, source, readOnly };

  function listTools() {
    return activeTools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    }));
  }

  async function handle(message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return rpcError(null, -32600, "Invalid Request");
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    if (method === "initialize") {
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL;
      return result(id, {
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo,
      });
    }
    if (typeof method === "string" && method.startsWith("notifications/")) return null;
    if (method === "ping") return result(id, {});
    if (method === "tools/list") return result(id, { tools: listTools() });
    if (method === "tools/call") {
      const name = params?.name;
      const tool = activeTools.find((t) => t.name === name);
      if (!tool) {
        // 只读模式下「写工具存在但被关掉」与「工具根本不存在」必须分开报：
        // 前者是**预期降级**（回滚开关 / scope 不足生效），后者是客户端拼错了名字。
        if (readOnly && TOOLS.some((t) => t.name === name)) {
          return result(id, toolErrorBody(new TbError(
            "READ_ONLY_MODE",
            `只读模式：写工具 ${name} 不可用。只读工具：${activeNames.join(", ")}`,
            { tool: name, readOnly: true, available: activeNames },
          )));
        }
        return rpcError(id, -32602, `Unknown tool: ${name ?? "(missing)"}`, { tools: activeNames });
      }
      try {
        const value = await tool.handler(ctx, params?.arguments ?? {});
        return result(id, { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], isError: false });
      } catch (error) {
        return result(id, toolErrorBody(error));
      }
    }
    // ---- prompts：档 A「一键拉取装载块」（与 `node scripts/tb-flow.mjs start` 同源） ----
    if (method === "prompts/list") {
      return result(id, {
        prompts: [{
          name: "taskboard.flow",
          title: "任务看板主流程装载块",
          description: "八步主流程 + 当前项目快照 + 本轮该先做的事（只读；与 `tb-flow start` 同源）",
          arguments: [
            { name: "project", description: "项目 id（省略则按 cwd 匹配）", required: false },
            { name: "cwd", description: "工作目录（默认进程 cwd）", required: false },
          ],
        }],
      });
    }
    if (method === "prompts/get") {
      const name = params?.name;
      if (name !== "taskboard.flow") return rpcError(id, -32602, `Unknown prompt: ${name ?? "(missing)"}`, { prompts: ["taskboard.flow"] });
      const args = params?.arguments ?? {};
      try {
        const block = buildFlowBlock({ store: ctx.store, project: args.project, cwd: args.cwd });
        return result(id, {
          description: `任务看板主流程装载块（${block.project.id} · 契约 ${block.contract.version}）`,
          messages: [{ role: "user", content: { type: "text", text: block.text } }],
        });
      } catch (error) {
        return rpcError(id, -32603, error instanceof TbError ? `${error.code}: ${error.message}` : (error?.message ?? String(error)), error instanceof TbError ? { code: error.code, details: error.details ?? null } : undefined);
      }
    }
    if (isNotification) return null;
    return rpcError(id, -32601, `Method not found: ${method ?? "(missing)"}`);
  }

  return { handle, listTools, tools: activeTools, names: activeNames, ctx, readOnly, source, readSkillMeta: null };
}

export { TOOL_NAMES, PKG_ROOT };
