/**
 * tokens.mjs —— 内网访问令牌：签发 / 校验 / 撤销 / 审计
 * （卡 `-300` · 需求 `R194` · FR-117 P0-① · 设计稿 `docs/设计/内网只读共享视图-方案-2026-11-23.md` §3）。
 *
 * 守的是四件事：
 *   ① **只存 sha256 + 前缀** —— 明文只在**签发那一次**回包，之后**不可再取**（没有「查看令牌」接口）。
 *   ② **撤销即刻生效** —— 每请求**现查** `revoked_at` / `expires_at`，**不缓存**（R-10：缓存 TTL ≤5s 也救不了「下一请求即拒」）。
 *   ③ **一令牌一主体** —— `human:<id>` / `agent:<agent_id>` / `guest:<label>`，不共享。
 *   ④ **写路径只经 store.mjs** —— 本文件**不碰 SQLite**，只调 store 的令牌方法 + `recordAudit`。
 *      （FR-117 硬约束：「终端禁止直连 SQLite」；写入必须走 store 的事务与审计。）
 *
 * **为什么校验函数分成两半**（`verifyTokenRecord` 与 `verifyToken`）：
 *   判活口径（撤销 / 过期 / 哈希比对）必须**只有一份**，否则「本机管理端」与「内网只读进程」
 *   会各说各话 —— 而只读进程拿到的是**只读连接**（物理写不进去），它没法调 store 的方法。
 *   ⇒ `verifyTokenRecord(row, …)` 是**唯一判活口径**；`verifyToken(store, …)` 是 store 版包装。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { TbError } from "./errors.mjs";

/** 令牌角色（设计稿 §3.1）。P0 只有只读访客；`human`/`agent` 为后续写通道预留。 */
export const TOKEN_ROLES = Object.freeze(["human", "agent", "guest"]);

/**
 * 作用域词表（设计稿 §3.1）：**只扩不换**。
 *   · P0（卡 `-300`/`-301`）：只有 `read:guest`；
 *   · P1（卡 `-302`/`-303`）：新增 `read:full` / `comment` / `claim` / `progress` / `review`。
 *
 * ⚠ `review` **只含「请求评审」**（`in_review`）；「评审通过 / 置 done / 人工校验」**没有对应 scope**，
 * 永不对 agent 开放（FR-117 验收⑤）。这不是「少发一把钥匙」，而是**词表里根本没有这扇门**。
 */
export const TOKEN_SCOPES = Object.freeze(["read:guest", "read:full", "comment", "claim", "progress", "review"]);

/** 明文令牌格式：`tb_<role>_<random>`（设计稿 §3.1）。 */
export const TOKEN_FORMAT_PREFIX = "tb_";

/** 随机部分熵：32 字节（设计稿要求 ≥ 32 字节）。 */
export const TOKEN_ENTROPY_BYTES = 32;

/** 列表辨认用的前缀长度（设计稿 §3.1：前 8 位）。 */
export const TOKEN_PREFIX_LENGTH = 8;

/** sha256 十六进制长度。 */
const SHA256_HEX_LENGTH = 64;

/** 令牌明文 → sha256（十六进制）。库里**只**存这个。 */
export function hashToken(token) {
  return createHash("sha256").update(String(token ?? ""), "utf8").digest("hex");
}

/** 明文令牌 → 前缀（前 8 位）。只为**人眼辨认**，不能用来还原。 */
export function tokenPrefix(token) {
  return String(token ?? "").slice(0, TOKEN_PREFIX_LENGTH);
}

/** 生成一把明文令牌。 */
export function generateToken(role = "guest") {
  const random = randomBytes(TOKEN_ENTROPY_BYTES).toString("base64url");
  return `${TOKEN_FORMAT_PREFIX}${role}_${random}`;
}

/** 角色归一：不在词表内 ⇒ 报错（不静默兜底成 guest —— 兜底分支是缺陷温床）。 */
export function normalizeRole(role) {
  const value = String(role ?? "guest").trim();
  if (!TOKEN_ROLES.includes(value)) {
    throw new TbError("INVALID_FIELD", `令牌角色非法：${value}（允许：${TOKEN_ROLES.join(" / ")}）`, { role: value, allowed: TOKEN_ROLES });
  }
  return value;
}

/**
 * 作用域归一：**只允许词表内的值**，且 P0 只认 `read:guest`。
 * 不在词表内 ⇒ 报错（不静默丢弃 —— 静默丢弃会让人以为「限住了」，其实没限）。
 */
export function normalizeScopes(scopes) {
  // 默认仍是**只读**（设计稿 §3.1：最小权限）。要写必须显式给 `--scopes`，
  // 不做「按 role 自动放宽」—— 自动放宽会让「签发一把 agent 令牌」顺手拿到写权限。
  if (scopes === undefined || scopes === null) return ["read:guest"];
  const list = Array.isArray(scopes) ? scopes : String(scopes).split(",");
  const out = [];
  for (const raw of list) {
    const value = String(raw).trim();
    if (!value) continue;
    if (!TOKEN_SCOPES.includes(value)) {
      throw new TbError("INVALID_FIELD", `令牌作用域非法：${value}（允许：${TOKEN_SCOPES.join(" / ")}）`, { scope: value, allowed: TOKEN_SCOPES });
    }
    if (!out.includes(value)) out.push(value);
  }
  return out.length ? out : ["read:guest"];
}

/**
 * 主体绑定（设计稿 §3.1）：**一令牌一主体**，不共享。
 *   `human` → `human:<id>` · `agent` → `agent:<agent_id>` · `guest` → `guest:<label>`
 * 显式给了 `actor` 就用它（且必须与角色对得上 —— 否则 actor 与 role 互相矛盾，审计会骗人）。
 */
export function deriveActor({ role, actor, label }) {
  const expected = role === "human" ? "human:" : role === "agent" ? "agent:" : "guest:";
  if (actor !== undefined && actor !== null && String(actor).trim()) {
    const value = String(actor).trim();
    if (!value.startsWith(expected)) {
      throw new TbError("INVALID_FIELD", `令牌主体与角色不符：角色 ${role} 要求主体前缀「${expected}」，收到「${value}」`, { role, actor: value });
    }
    return value;
  }
  const suffix = String(label ?? "").trim();
  if (!suffix) {
    throw new TbError("MISSING_FIELD", "令牌必须绑定主体：请给 label（访客）或 actor（human:<id> / agent:<agent_id>）", { role });
  }
  return `${expected}${suffix}`;
}

/** 判活口径的**唯一实现**（纯函数）。任何调用方都走它 ⇒ 不会两处漂移。
 *
 * @param {object|null} row  `access_tokens` 的一行（**必须**含 `token_hash`）
 * @param {{token?: string, now?: number}} input
 * @returns {{ok: boolean, reason: string|null, row: object|null}}
 */
export function verifyTokenRecord(row, { token = null, now = Date.now() } = {}) {
  if (!row) return { ok: false, reason: "unknown", row: null };
  // 两种行形状都要认：**原始 SQL 行**（`token_hash` · 只读进程用）与
  // **store 的内部形状**（`tokenHash` · 本机管理端用）⇒ 判活口径只有一份，不两处漂移。
  const expected = String(row.token_hash ?? row.tokenHash ?? "");
  const actual = hashToken(token ?? "");
  // 定长比较（设计稿 §3.1）：长度不同直接拒；同长走 timingSafeEqual（不用字符串 ===）。
  if (expected.length !== actual.length || expected.length !== SHA256_HEX_LENGTH) {
    return { ok: false, reason: "unknown", row };
  }
  if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"))) {
    return { ok: false, reason: "unknown", row };
  }
  const revokedAt = row.revoked_at ?? row.revokedAt ?? null;
  const expiresAtRaw = row.expires_at ?? row.expiresAt ?? null;
  if (revokedAt) return { ok: false, reason: "revoked", row };
  if (expiresAtRaw) {
    const expiresAt = Date.parse(expiresAtRaw);
    // 过期时间解析不出来 ⇒ 当作**已过期**（fail-closed）：宁可拒一次，也不放一把期限不明的钥匙。
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return { ok: false, reason: "expired", row };
  }
  return { ok: true, reason: null, row };
}

/** store 版校验：**每请求现查**，不缓存（撤销即刻生效）。 */
export function verifyToken(store, token) {
  if (!token || typeof token !== "string") return { ok: false, reason: "missing", row: null };
  const row = store.getAccessTokenByHash(hashToken(token));
  return verifyTokenRecord(row, { token });
}

/** 对外的令牌视图：**不含 `token_hash`、不含明文**（列表接口与回包都走它）。 */
export function publicToken(row) {
  if (!row) return null;
  return {
    id: row.id,
    label: row.label,
    role: row.role,
    actor: row.actor,
    tokenPrefix: row.tokenPrefix,
    scopes: row.scopes ?? [],
    projectScope: row.projectScope ?? null,
    createdAt: row.createdAt,
    createdBy: row.createdBy ?? null,
    expiresAt: row.expiresAt ?? null,
    revokedAt: row.revokedAt ?? null,
    revokedBy: row.revokedBy ?? null,
    revokeReason: row.revokeReason ?? null,
    lastUsedAt: row.lastUsedAt ?? null,
  };
}

/**
 * 签发令牌。**明文只在这里出现一次**（返回值里的 `token`），之后库里只有 hash + 前缀。
 *
 * @param {object} store
 * @param {{label: string, role?: string, actor?: string|null, scopes?: string[], projectScope?: string|null, expiresAt?: string|null, createdBy?: string|null}} input
 */
export function issueToken(store, input = {}) {
  const label = String(input.label ?? "").trim();
  if (!label) throw new TbError("MISSING_FIELD", "令牌必须有 label（人可读的名字，如「张三 · 笔记本」）", { field: "label" });
  const role = normalizeRole(input.role ?? "guest");
  const actor = deriveActor({ role, actor: input.actor, label });
  const scopes = normalizeScopes(input.scopes);
  const projectScope = input.projectScope === undefined || input.projectScope === null ? null : String(input.projectScope).trim() || null;
  const expiresAt = input.expiresAt === undefined || input.expiresAt === null ? null : String(input.expiresAt).trim() || null;
  if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) {
    throw new TbError("INVALID_FIELD", `expiresAt 不是可解析的时间：${expiresAt}`, { field: "expiresAt", expiresAt });
  }
  const createdBy = input.createdBy === undefined || input.createdBy === null ? null : String(input.createdBy).trim() || null;

  const token = generateToken(role);
  const record = store.createAccessToken({
    label,
    role,
    actor,
    tokenHash: hashToken(token),
    tokenPrefix: tokenPrefix(token),
    scopes,
    projectScope,
    expiresAt,
    createdBy,
  });
  // 审计：**只留前缀与元信息，绝不把明文写进审计 detail**（审计表也是落盘的）。
  store.recordAudit({
    actor: createdBy,
    action: "token-issue",
    target: `token:${record.id}`,
    allowed: true,
    reason: null,
    detail: `role=${role};actor=${actor};prefix=${record.tokenPrefix};scopes=${scopes.join(",")}`,
  });
  // 明文**只在这一次**回包。
  return { ...publicToken(record), token };
}

/** 列出令牌（不含哈希、不含明文）。 */
export function listTokens(store, { includeRevoked = true } = {}) {
  return store.listAccessTokens({ includeRevoked }).map(publicToken);
}

/**
 * 撤销令牌 —— **即刻生效**（下一次请求就 401，因为校验每请求现查）。
 * 撤销**不改同一行的 secret**（设计稿 §3.3 步 6：轮换＝撤销旧 + 签发新，审计里两把令牌不混成一把）。
 */
export function revokeToken(store, id, { by = null, reason = null } = {}) {
  const existing = store.getAccessToken(String(id ?? ""));
  if (!existing) throw new TbError("TOKEN_NOT_FOUND", `令牌不存在：${id}`, { id });
  if (existing.revokedAt) {
    throw new TbError("TOKEN_ALREADY_REVOKED", `令牌已撤销：${existing.id}（撤销于 ${existing.revokedAt}）`, { id: existing.id, revokedAt: existing.revokedAt });
  }
  const revokedBy = by === null || by === undefined ? null : String(by).trim() || null;
  const revokeReason = reason === null || reason === undefined ? null : String(reason).trim() || null;
  const updated = store.revokeAccessToken(existing.id, { by: revokedBy, reason: revokeReason });
  store.recordAudit({
    actor: revokedBy,
    action: "token-revoke",
    target: `token:${existing.id}`,
    allowed: true,
    reason: revokeReason,
    detail: `prefix=${existing.tokenPrefix};role=${existing.role};actor=${existing.actor}`,
  });
  return publicToken(updated);
}

/** 活令牌计数（启动闸 G-3 的判据）：未撤销 **且** 未过期。 */
export function countLiveTokens(store, at = new Date().toISOString()) {
  return store.countLiveAccessTokens(at);
}
