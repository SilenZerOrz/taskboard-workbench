#!/usr/bin/env node
/**
 * tb-mcp-http —— 内网 MCP 写通道的控制面（卡 `-302`/`-303` · 需求 `R194` · FR-117 P1）。
 *
 *   node tools/tb-mcp-http.mjs token create --label "小张 · 笔记本" --role agent --actor agent:zhang \
 *        --scopes claim,progress,comment [--project <项目id>] [--expires-at <ISO>]
 *   node tools/tb-mcp-http.mjs token list
 *   node tools/tb-mcp-http.mjs token revoke <id> [--reason "换设备"]
 *   node tools/tb-mcp-http.mjs start [--port 47832] [--host 127.0.0.1] [--upstream <url>] [--check-gates]
 *   node tools/tb-mcp-http.mjs call --token <token> --tool project_info --args '{"project":"x"}' [--url <gateway>] [--key <Idempotency-Key>]
 *   node tools/tb-mcp-http.mjs probe [--url <gateway>]
 *
 * 口径：令牌明文**只在 create 那一次**回包；出网必须 `TB_INTRANET_LISTEN=1`；网关不碰 SQLite。
 */
import { resolveDataDir } from "../src/core/config.mjs";
import { EXIT, toErrorPayload } from "../src/core/errors.mjs";
import { openStore } from "../src/core/store.mjs";
import { issueToken, listTokens, revokeToken } from "../src/core/tokens.mjs";
import { GATEWAY_DEFAULT_PORT, startGateway, ENV_UPSTREAM } from "../src/net/mcp-gateway.mjs";

const argv = process.argv.slice(2);
const argOf = (name) => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; };
const has = (name) => argv.includes(name);

const USAGE = `tb-mcp-http —— 内网 MCP 写通道（FR-117 P1 · 卡 -302 / -303）

令牌
  tb-mcp-http token create --label <名字> --role human|agent|guest [--actor human:<id>|agent:<id>]
                            [--scopes read:guest,read:full,comment,claim,progress,review]
                            [--project <项目id>] [--expires-at <ISO时间>]
  tb-mcp-http token list
  tb-mcp-http token revoke <id> [--reason <原因>]

网关（A 段 · 不碰 SQLite）
  tb-mcp-http start [--port ${GATEWAY_DEFAULT_PORT}] [--host 127.0.0.1] [--upstream <url>] [--check-gates]
  tb-mcp-http probe [--url http://127.0.0.1:${GATEWAY_DEFAULT_PORT}]
  tb-mcp-http call --token <token> --tool <name> [--args <json>] [--key <Idempotency-Key>] [--url <gateway>]

环境
  ${ENV_UPSTREAM}   上游（B）地址，默认本机插件前缀
  TB_INTRANET_LISTEN=1  才允许监听内网地址（否则强制回环）
`;

if (has("--help") || has("-h") || argv.length === 0) {
  process.stdout.write(USAGE);
  process.exit(argv.length === 0 ? EXIT.USAGE : EXIT.OK);
}

const dataDir = argOf("--data-dir") ?? process.env.TB_DATA_DIR ?? undefined;
const ok = (payload) => { process.stdout.write(`${JSON.stringify({ schemaVersion: 2, ...payload }, null, 2)}\n`); process.exit(EXIT.OK); };
const fail = (error) => { const payload = toErrorPayload(error); process.stderr.write(`${JSON.stringify({ schemaVersion: 2, ...payload }, null, 2)}\n`); process.exit(payload.exitCode ?? EXIT.DATA); };

const command = argv[0];

if (command === "token") {
  const sub = argv[1];
  const store = openStore({ dataDir, env: process.env });
  try {
    if (sub === "create") {
      const scopes = argOf("--scopes");
      const issued = issueToken(store, {
        label: argOf("--label"),
        role: argOf("--role") ?? "agent",
        actor: argOf("--actor"),
        scopes: scopes ? scopes.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        projectScope: argOf("--project"),
        expiresAt: argOf("--expires-at"),
        createdBy: argOf("--created-by"),
      });
      ok({ token: issued });
    }
    if (sub === "list") ok({ tokens: listTokens(store) });
    if (sub === "revoke") ok({ token: revokeToken(store, argv[2], { reason: argOf("--reason"), by: argOf("--by") }) });
    fail(new Error(`未知 token 子命令：${sub ?? "(missing)"}`));
  } catch (error) { fail(error); }
  finally { try { store.close(); } catch { /* ignore */ } }
} else if (command === "start") {
  startGateway({
    upstream: argOf("--upstream") ?? undefined,
    port: argOf("--port") ?? undefined,
    host: argOf("--host") ?? undefined,
    dryRun: has("--check-gates"),
  }).then((started) => {
    if (started.dryRun) ok({ dryRun: true, gates: started.gates.gates, upstream: started.upstream });
  }).catch((error) => fail(error));
} else if (command === "probe" || command === "call") {
  const base = argOf("--url") ?? `http://127.0.0.1:${GATEWAY_DEFAULT_PORT}`;
  try {
    if (command === "probe") {
      const res = await fetch(`${base}/healthz`);
      ok({ status: res.status, body: await res.json() });
    }
    const token = argOf("--token") ?? process.env.TB_MCP_TOKEN;
    if (!token) fail(new Error("call 需要 --token（或 TB_MCP_TOKEN）"));
    const args = argOf("--args") ? JSON.parse(argOf("--args")) : {};
    const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
    const key = argOf("--key");
    if (key) headers["idempotency-key"] = key;
    const res = await fetch(`${base}/api/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: argOf("--tool"), arguments: args } }),
    });
    ok({ status: res.status, replay: res.headers.get("idempotency-replay") ?? null, body: await res.json() });
  } catch (error) { fail(error); }
} else {
  process.stderr.write(USAGE);
  process.exit(EXIT.USAGE);
}
