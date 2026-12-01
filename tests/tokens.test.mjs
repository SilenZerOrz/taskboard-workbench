/**
 * 内网令牌：签发 / 校验 / 撤销 / 审计（卡 `-300` · 需求 `R194` · FR-117 P0-①）。
 *
 * 守的是四件事（设计稿 §3）：
 *   ① **库里没有明文** —— 只有 sha256 + 前 8 位前缀；对外视图连哈希都不给；
 *   ② **撤销即刻生效** —— 每请求现查，不缓存 ⇒ 撤销后下一个请求就 401；
 *   ③ **一令牌一主体** —— actor 与 role 必须对得上；
 *   ④ **审计留痕** —— `token-issue` / `token-revoke` 各一行，**审计 detail 里没有明文**。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { openStore } from "../src/core/store.mjs";
import { countLiveTokens, generateToken, hashToken, issueToken, listTokens, revokeToken, verifyToken } from "../src/core/tokens.mjs";

const freshDir = (label) => mkdtempSync(path.join(os.tmpdir(), `tb-tokens-${label}-`));
const withStore = (label, fn) => {
  const dir = freshDir(label);
  const store = openStore({ dataDir: dir });
  try { return fn(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
};

test("签发：明文只在回包出现一次；库里只有 sha256 + 前缀", () => {
  withStore("issue", (store) => {
    const issued = issueToken(store, { label: "张三 · 笔记本", role: "guest" });
    assert.ok(issued.token.startsWith("tb_guest_"), "令牌格式必须是 tb_<role>_<random>");
    assert.equal(issued.tokenPrefix, issued.token.slice(0, 8));
    assert.equal(issued.actor, "guest:张三 · 笔记本");
    assert.deepEqual(issued.scopes, ["read:guest"]);

    const row = store.getAccessToken(issued.id);
    assert.equal(row.tokenHash, hashToken(issued.token), "库里必须存 sha256(明文)");
    assert.notEqual(row.tokenHash, issued.token);
    assert.ok(!JSON.stringify(row).includes(issued.token), "整行里不得出现明文");
    assert.equal(row.tokenPrefix, issued.tokenPrefix);
    assert.equal(row.revokedAt, null);
  });
});

test("对外视图（列表）不含哈希、不含明文", () => {
  withStore("list", (store) => {
    const issued = issueToken(store, { label: "访客甲" });
    const list = listTokens(store);
    assert.equal(list.length, 1);
    assert.equal(list[0].tokenHash, undefined, "对外视图不得带哈希");
    assert.equal(list[0].token, undefined, "对外视图不得带明文");
    assert.ok(!JSON.stringify(list).includes(issued.token), "列表 JSON 里不得出现明文");
    assert.equal(list[0].tokenPrefix, issued.tokenPrefix);
  });
});

test("校验：无令牌 / 不认识 / 已撤销 / 已过期，四种都拒", () => {
  withStore("verify", (store) => {
    const ok1 = issueToken(store, { label: "在用" });
    assert.equal(verifyToken(store, ok1.token).ok, true);
    assert.equal(verifyToken(store, null).reason, "missing");
    assert.equal(verifyToken(store, "tb_guest_不是真令牌").reason, "unknown");

    // 已过期：直接写 expires_at（绕开签发路径，构造边界）
    const expired = issueToken(store, { label: "过期的", expiresAt: "2020-01-01T00:00:00.000Z" });
    const expiredVerdict = verifyToken(store, expired.token);
    assert.equal(expiredVerdict.ok, false);
    assert.equal(expiredVerdict.reason, "expired");

    // 已撤销
    const revoked = issueToken(store, { label: "撤掉的" });
    revokeToken(store, revoked.id, { by: "human:张三", reason: "换设备" });
    const revokedVerdict = verifyToken(store, revoked.token);
    assert.equal(revokedVerdict.ok, false);
    assert.equal(revokedVerdict.reason, "revoked");
  });
});

test("撤销即刻生效：不缓存 —— 撤销后同一个令牌立刻 401", () => {
  withStore("revoke-now", (store) => {
    const issued = issueToken(store, { label: "撤销测试" });
    assert.equal(verifyToken(store, issued.token).ok, true, "撤销前应可用");
    revokeToken(store, issued.id, { by: "human:张三" });
    assert.equal(verifyToken(store, issued.token).ok, false, "撤销后同一个令牌必须立刻不可用（没有缓存窗口）");
    assert.equal(countLiveTokens(store), 0, "撤销后活令牌数应为 0");
  });
});

test("重复撤销 ⇒ 报冲突，不静默改写撤销时间", () => {
  withStore("revoke-twice", (store) => {
    const issued = issueToken(store, { label: "重复撤销" });
    revokeToken(store, issued.id, { by: "human:张三", reason: "第一次" });
    const first = store.getAccessToken(issued.id);
    assert.throws(() => revokeToken(store, issued.id, { by: "human:张三", reason: "第二次" }), (error) => error.code === "TOKEN_ALREADY_REVOKED");
    const second = store.getAccessToken(issued.id);
    assert.equal(second.revokedAt, first.revokedAt, "重复撤销不得改写撤销时间");
    assert.equal(second.revokeReason, "第一次");
  });
});

test("审计：token-issue / token-revoke 各留一行，且明细里没有明文", () => {
  withStore("audit", (store) => {
    const issued = issueToken(store, { label: "审计甲" });
    revokeToken(store, issued.id, { by: "human:张三", reason: "离职" });
    const issues = store.listGovernanceAudit({ action: "token-issue" });
    const revokes = store.listGovernanceAudit({ action: "token-revoke" });
    assert.equal(issues.length, 1);
    assert.equal(revokes.length, 1);
    assert.equal(issues[0].target, `token:${issued.id}`);
    assert.equal(revokes[0].actor, "human:张三");
    assert.ok(!JSON.stringify(issues).includes(issued.token), "审计里不得出现明文令牌");
    assert.ok(!JSON.stringify(revokes).includes(issued.token), "审计里不得出现明文令牌");
    assert.ok(issues[0].detail.includes(issued.tokenPrefix), "审计里应留前缀以便辨认");
  });
});

test("主体绑定：actor 与角色对不上 ⇒ 报错（不静默改写）", () => {
  withStore("actor", (store) => {
    assert.throws(() => issueToken(store, { label: "人", role: "human", actor: "agent:机器人" }), (error) => error.code === "INVALID_FIELD");
    assert.throws(() => issueToken(store, { label: "" }), (error) => error.code === "MISSING_FIELD");
    assert.throws(() => issueToken(store, { label: "x", role: "root" }), (error) => error.code === "INVALID_FIELD");
    assert.throws(() => issueToken(store, { label: "x", scopes: ["write:all"] }), (error) => error.code === "INVALID_FIELD");
    assert.throws(() => issueToken(store, { label: "x", expiresAt: "不是时间" }), (error) => error.code === "INVALID_FIELD");
  });
});

test("令牌格式：随机段足够长，不同令牌不重复", () => {
  const tokens = new Set(Array.from({ length: 50 }, () => generateToken("guest")));
  assert.equal(tokens.size, 50, "50 把令牌必须互不相同");
  for (const token of tokens) assert.ok(token.length > 40, "随机段不得太短");
});
