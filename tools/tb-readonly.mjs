#!/usr/bin/env node
/**
 * tb-readonly —— 内网只读视图的**本机控制面**（卡 `-300` · 需求 `R194` · FR-117 P0-①）。
 *
 * 三件事：
 *   ① `token create` —— 签发一把内网令牌（**明文只在这里出现一次**）。
 *   ② `token list` / `token revoke` —— 列出 / 撤销（撤销**即刻生效**：下一个请求就 401）。
 *   ③ `start` —— 起内网只读视图进程（**监听三闸**在此生效）；`--check-gates` 只判闸不开监听。
 *
 * 口径：
 *   · **默认只听回环**；`TB_INTRANET_LISTEN=1` 才允许开内网监听；**无令牌 ⇒ 启动失败**（fail-closed）。
 *   · 令牌明文**不落库、不落日志**（库里只存 sha256 + 前 8 位前缀）。
 *   · 成功=stdout JSON，退出码 0；失败=stderr（`token` 子命令走 JSON 契约；`start` 走可读纯文本）。
 *
 * 用法：
 *   node tools/tb-readonly.mjs token create --label "张三 · 笔记本" [--role guest|human|agent]
 *        [--actor human:zhangsan] [--project <项目id>] [--expires-at <ISO时间>] [--data-dir <dir>]
 *   node tools/tb-readonly.mjs token list [--data-dir <dir>]
 *   node tools/tb-readonly.mjs token revoke <令牌id> [--reason "换设备了"] [--data-dir <dir>]
 *   node tools/tb-readonly.mjs gates [--host <addr>] [--port <n>] [--data-dir <dir>]
 *   node tools/tb-readonly.mjs start [--host <addr>] [--port <n>] [--check-gates] [--data-dir <dir>]
 */
import { resolveDataDir, resolveDbPath } from "../src/core/config.mjs";
import { EXIT, TbError, toErrorPayload } from "../src/core/errors.mjs";
import { openStore } from "../src/core/store.mjs";
import { countLiveTokens, issueToken, listTokens, revokeToken } from "../src/core/tokens.mjs";
import {
  ENV_HOST, ENV_LISTEN, ENV_PORT, READONLY_DEFAULT_HOST, READONLY_DEFAULT_PORT,
  countLiveTokensOnDb, evaluateGates, planListen, startReadonlyServer,
} from "../src/net/readonly-server.mjs";

const argv = process.argv.slice(2);
const argOf = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null;
};
const has = (name) => argv.includes(name);

const USAGE = `tb-readonly —— 内网只读视图控制面（FR-117 P0-① · 卡 -300）

令牌
  tb-readonly token create --label <名字> [--role guest|human|agent] [--actor human:<id>]
                            [--project <项目id>] [--expires-at <ISO时间>]
  tb-readonly token list
  tb-readonly token revoke <令牌id> [--reason <原因>]

只读视图进程
  tb-readonly gates [--host <addr>] [--port <n>]        # 只判闸不开监听（三闸读数）
  tb-readonly start [--host <addr>] [--port <n>] [--check-gates]

监听三闸
  默认只听 ${READONLY_DEFAULT_HOST}；${ENV_LISTEN}=1 才允许开内网监听；无令牌 ⇒ 启动失败（fail-closed）。
  内网地址：${ENV_HOST}（默认 0.0.0.0）· 端口：${ENV_PORT}（默认 ${READONLY_DEFAULT_PORT}）

全局
  --data-dir <path>   数据目录（默认 $TB_DATA_DIR 或系统固定目录）
  --help              显示本帮助

令牌明文**只在 create 那一次**回包 —— 之后不可再取（库里只有 sha256 + 前 8 位前缀）。
`;

if (has("--help") || has("-h") || argv.length === 0) {
  process.stdout.write(USAGE);
  process.exit(argv.length === 0 ? EXIT.USAGE : EXIT.OK);
}

const dataDir = argOf("--data-dir") ?? process.env.TB_DATA_DIR ?? undefined;
const command = argv[0];

const fail = (error) => {
  const payload = toErrorPayload(error);
  process.stderr.write(`${JSON.stringify({ schemaVersion: 2, ...payload }, null, 2)}\n`);
  process.exit(payload.exitCode ?? EXIT.DATA);
};

const ok = (payload) => {
  process.stdout.write(`${JSON.stringify({ schemaVersion: 2, ...payload }, null, 2)}\n`);
  process.exit(EXIT.OK);
};

// ---------------------------------------------------------------- 令牌子命令
// 注意：`start` 分支**不退出**（进程要一直活着）⇒ 这里必须是 if/else-if 链，
// 否则控制流会落到文件末尾的「未知命令」兜底，把刚起的进程自己杀掉。
if (command === "token") {
  const sub = argv[1];
  const store = openStore({ dataDir });
  try {
    if (sub === "create") {
      const issued = issueToken(store, {
        label: argOf("--label"),
        role: argOf("--role") ?? "guest",
        actor: argOf("--actor"),
        scopes: argOf("--scopes"),
        projectScope: argOf("--project"),
        expiresAt: argOf("--expires-at"),
        createdBy: argOf("--created-by"),
      });
      // 明文**只在这里**出现一次（stdout）。此后不可再取。
      ok({ action: "token-create", token: issued });
    } else if (sub === "list") {
      ok({ action: "token-list", tokens: listTokens(store, { includeRevoked: argOf("--include-revoked") !== "0" }), liveCount: countLiveTokens(store) });
    } else if (sub === "revoke") {
      const id = argv[2];
      if (!id) throw new TbError("MISSING_FIELD", "撤销要令牌 id：`tb-readonly token revoke <令牌id>`");
      const revoked = revokeToken(store, id, { by: argOf("--by"), reason: argOf("--reason") });
      ok({ action: "token-revoke", token: revoked });
    } else {
      throw new TbError("UNKNOWN_COMMAND", `未知的令牌子命令：${sub ?? "（空）"}`);
    }
  } catch (error) {
    fail(error);
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------- 三闸读数
else if (command === "gates") {
  const env = { ...process.env };
  const host = argOf("--host");
  const port = argOf("--port");
  const plan = planListen({ env, host, port });
  const dbPath = resolveDbPath(resolveDataDir({ dataDir, env }));
  let liveTokenCount = 0;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    liveTokenCount = countLiveTokensOnDb(db, { tokensDisabled: plan.tokensDisabled });
    db.close();
  } catch {
    liveTokenCount = 0;
  }
  const gates = evaluateGates({ plan, liveTokenCount });
  ok({ action: "gates", plan: { bindHost: plan.bindHost, bindPort: plan.bindPort, intranetRequested: plan.intranetRequested, forcedLoopback: plan.forcedLoopback, switchOn: plan.switchOn }, gates: gates.gates, ok: gates.ok, liveTokenCount });
}

// ---------------------------------------------------------------- 启动只读视图
else if (command === "start") {
  const env = { ...process.env };
  const host = argOf("--host");
  const port = argOf("--port");
  try {
    const started = startReadonlyServer({
      dataDir,
      host,
      port,
      env,
      dryRun: has("--check-gates"),
    });
    if (started.dryRun) {
      process.stdout.write(`${JSON.stringify({
        schemaVersion: 2,
        action: "gates",
        dryRun: true,
        plan: { bindHost: started.plan.bindHost, bindPort: started.plan.bindPort, intranetRequested: started.plan.intranetRequested, forcedLoopback: started.plan.forcedLoopback, switchOn: started.plan.switchOn },
        gates: started.gates.gates,
        ok: started.gates.ok,
        liveTokenCount: started.gates.liveTokenCount,
      }, null, 2)}\n`);
      process.exit(started.gates.ok ? EXIT.OK : EXIT.SERVICE);
    }
    const close = () => {
      try { started.close?.(); } catch { /* ignore */ }
      process.exit(EXIT.OK);
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  } catch (error) {
    // 启动失败 ⇒ **可读纯文本**到 stderr（这是启动诊断，不是数据 API 调用）。
    const message = error instanceof TbError ? error.message : (error instanceof Error ? error.message : String(error));
    process.stderr.write(`[tb-readonly] 启动失败：\n${message}\n`);
    process.exit(EXIT.SERVICE);
  }
} else {
  process.stderr.write(`未知命令：${command}\n\n${USAGE}`);
  process.exit(EXIT.USAGE);
}
