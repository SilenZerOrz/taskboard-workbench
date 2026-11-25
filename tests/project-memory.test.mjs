/**
 * 项目记忆骨架（FR-116 / 卡 `-298` · 设计稿 `-288` C-1/C-2/C-3/C-12）
 *
 * 守四件事：① 六份文件一次成型且 digest 可复算；② **不覆盖已有正文**（二次 init zero write）；
 * ③ 坏文件不炸（跳过并报错，同 `readProjectNorms` 的逐份容错口径）；④ 索引是派生品，可重生成且幂等。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MEMORY_FILES, MEMORY_FILE_NAMES, MEMORY_SUBDIR, acceptMemoryEntry, buildMemoryGuide, ensureProjectMemory,
  memoryDigest, memoryDirOf, memoryRefsOf, normalizeMemoryBody, normalizeMemorySubdir, parseMemoryEntries,
  parseMemoryFile, proposeMemoryEntry, refreshMemoryIndex, scanProjectMemory,
} from "../src/core/project-memory.mjs";

const freshWs = (label) => mkdtempSync(path.join(os.tmpdir(), `tb-mem-${label}-`));
const cleanup = (ws) => rmSync(ws, { recursive: true, force: true });

test("初始化：六份文件齐、frontmatter 六字段齐、digest 与正文可复算", () => {
  const ws = freshWs("init");
  try {
    const r = ensureProjectMemory({ workspacePath: ws, date: "2026-11-24" });
    assert.equal(r.created.length, 6);
    assert.deepEqual(r.created.sort(), [...MEMORY_FILE_NAMES].sort());
    const dir = memoryDirOf(ws);
    assert.equal(r.dir, dir);
    for (const name of MEMORY_FILE_NAMES) {
      const parsed = parseMemoryFile(readFileSync(path.join(dir, name), "utf8"), name);
      assert.equal(parsed.ok, true, `${name} 必须可解析`);
      assert.equal(parsed.meta.scope, "project");
      assert.equal(parsed.meta.updated, "2026-11-24");
      assert.equal(parsed.meta.provenance, "human");
      assert.equal(parsed.meta.norm_version, "1");
      assert.equal(parsed.meta.digest, memoryDigest(parsed.body), `${name} 的 digest 必须是正文现算值`);
    }
    const scan = scanProjectMemory({ workspacePath: ws });
    assert.equal(scan.errors.length, 0);
    assert.equal(scan.extra.length, 0);
    assert.ok(scan.files.every((f) => f.digestMatches), "全部文件 digestMatches 必须为 true");
  } finally { cleanup(ws); }
});

test("不覆盖：二次 init 一字不动（created 为空、内容与 mtime 不变）", () => {
  const ws = freshWs("nooverwrite");
  try {
    const dir = ensureProjectMemory({ workspacePath: ws, date: "2026-11-24" }).dir;
    const target = path.join(dir, "decisions.md");
    appendFileSync(target, "\n## decision:keep · 人写的决策\n正文不许被初始化覆盖。\n");
    const before = readFileSync(target, "utf8");
    const beforeMtime = statSync(target).mtimeMs;
    const again = ensureProjectMemory({ workspacePath: ws, date: "2026-11-25" });
    assert.deepEqual(again.created, []);
    assert.equal(again.existing.length, 6);
    assert.equal(readFileSync(target, "utf8"), before, "正文不得被覆盖");
    assert.equal(statSync(target).mtimeMs, beforeMtime, "未写就不该更新 mtime");
  } finally { cleanup(ws); }
});

test("digest 随正文变化：手写 digest 被视为过期（digestMatches=false），刷新索引后对齐", () => {
  const ws = freshWs("digest");
  try {
    const dir = ensureProjectMemory({ workspacePath: ws, date: "2026-11-24" }).dir;
    const target = path.join(dir, "facts.md");
    appendFileSync(target, "\n## fact:dsh-version · 真机版本\n- 值：0.2.2-rc.5\n");
    let scan = scanProjectMemory({ workspacePath: ws });
    let facts = scan.files.find((f) => f.name === "facts.md");
    assert.equal(facts.entries, 1);
    assert.equal(facts.digestMatches, false, "改了正文却没重算 digest ⇒ 必须报不一致");
    const first = refreshMemoryIndex({ workspacePath: ws, date: "2026-11-24" });
    assert.equal(first.changed, true);
    const index = readFileSync(path.join(dir, "README.md"), "utf8");
    assert.ok(index.includes(facts.digestShort), "索引必须写现算的 digest 短码");
    assert.ok(index.includes("| `facts.md`"), "索引必须有 facts.md 行");
    const second = refreshMemoryIndex({ workspacePath: ws, date: "2026-11-24" });
    assert.equal(second.changed, false, "索引刷新必须幂等");
  } finally { cleanup(ws); }
});

test("坏文件不炸：缺 title ⇒ errors 命中 MISSING_TITLE，其余文件照常入索引", () => {
  const ws = freshWs("bad");
  try {
    const dir = ensureProjectMemory({ workspacePath: ws, date: "2026-11-24" }).dir;
    const target = path.join(dir, "glossary.md");
    const broken = readFileSync(target, "utf8").replace(/^title:.*\n/m, "");
    writeFileSync(target, broken, "utf8");
    const scan = scanProjectMemory({ workspacePath: ws });
    assert.ok(scan.errors.some((e) => e.file === "glossary.md" && e.error === "MISSING_TITLE"));
    assert.ok(!scan.files.some((f) => f.name === "glossary.md"), "坏文件不进 files");
    assert.ok(scan.files.some((f) => f.name === "decisions.md"), "好文件不受影响");
  } finally { cleanup(ws); }
});

test("漂移可见：多余 .md 进 extra；缺文件进 errors(MISSING)", () => {
  const ws = freshWs("drift");
  try {
    const dir = ensureProjectMemory({ workspacePath: ws, date: "2026-11-24" }).dir;
    writeFileSync(path.join(dir, "notes.md"), "# 野文件\n", "utf8");
    rmSync(path.join(dir, "handoff.md"));
    const scan = scanProjectMemory({ workspacePath: ws });
    assert.deepEqual(scan.extra, ["notes.md"]);
    assert.ok(scan.errors.some((e) => e.file === "handoff.md" && e.error === "MISSING"));
  } finally { cleanup(ws); }
});

test("归一化：CRLF / 行尾空白 / 多余空行不影响 digest", () => {
  const a = "line1\nline2\n";
  const b = "line1  \r\nline2\t\r\n\r\n\r\n";
  assert.equal(normalizeMemoryBody(a), normalizeMemoryBody(b));
  assert.equal(memoryDigest(a), memoryDigest(b));
});

test("npm 包边界：`package.json#files` 不含 `.taskboard/`（记忆不进包）", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const files = pkg.files ?? [];
  assert.ok(!files.some((f) => String(f).includes(".taskboard")), "记忆目录不得随包分发");
  assert.ok(MEMORY_FILES.length === 6, "六份文件钉死，多一份少一份都算改格式");
});

// ============================================================================
// 卡 `-299`（R193 · FR-116 ②③④⑤⑥）：proposed / accepted 写入流
// ----------------------------------------------------------------------------
// 守六件事：
//   ① agent 只能写 `proposed`（正文里落 `> status: proposed`，不会自己变 accepted）；
//   ② 人确认后才 `accepted`，且**幂等**（第二次 changed=false、字节不变）；
//   ③ 已 accepted 的键再提 ⇒ `MEMORY_CONFLICT` + 当前 digest，且**原文件字节不变**；
//   ④ 每次写入都重算 frontmatter digest（digestMatches 恒 true）；
//   ⑤ `memoryRefs[]` 一文件一条、路径为工作区内相对路径、与磁盘文件数一一对应；
//   ⑥ 子目录只允许工作区内相对路径（绝对路径 / `..` 拒）。
// ============================================================================

test("-299 ① proposed：写入即 proposed（证据必填），digest 现算且一致", () => {
  const ws = freshWs("propose");
  try {
    const dir = ensureProjectMemory({ workspacePath: ws, date: "2026-11-25" }).dir;
    const r = proposeMemoryEntry({
      workspacePath: ws, file: "decisions.md", key: "keep", title: "先不改 schema 17",
      text: "记忆只写文件，不动表结构。", by: "agent:codex",
      evidence: [{ kind: "file", ref: "src/core/project-memory.mjs" }], date: "2026-11-25",
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.status, "proposed");
    assert.equal(r.key, "decision:keep");
    const parsed = parseMemoryFile(readFileSync(path.join(dir, "decisions.md"), "utf8"), "decisions.md");
    const entries = parseMemoryEntries(parsed.body);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].status, "proposed");
    assert.equal(entries[0].by, "agent:codex");
    assert.equal(parsed.meta.digest, parsed.digest, "写入后 frontmatter digest 必须等于正文现算值");
    assert.equal(parsed.meta.provenance, "mixed", "agent 提的条目 ⇒ provenance 记 mixed");
  } finally { cleanup(ws); }
});

test("-299 ① 证据必填：没有 evidence[] ⇒ MISSING_FIELD，且不写盘", () => {
  const ws = freshWs("noevidence");
  try {
    const dir = ensureProjectMemory({ workspacePath: ws, date: "2026-11-25" }).dir;
    const before = readFileSync(path.join(dir, "facts.md"), "utf8");
    const r = proposeMemoryEntry({ workspacePath: ws, file: "facts.md", key: "port", title: "端口", text: "3080", by: "agent:x", evidence: [] });
    assert.equal(r.ok, false);
    assert.equal(r.code, "MISSING_FIELD");
    assert.equal(readFileSync(path.join(dir, "facts.md"), "utf8"), before, "失败不得改字节");
  } finally { cleanup(ws); }
});

test("-299 ②③ accepted：确认后幂等；再提同键 ⇒ MEMORY_CONFLICT 且原字节不变", () => {
  const ws = freshWs("accept-conflict");
  try {
    const dir = ensureProjectMemory({ workspacePath: ws, date: "2026-11-25" }).dir;
    const p = proposeMemoryEntry({
      workspacePath: ws, file: "decisions.md", key: "keep", title: "先不改 schema 17",
      text: "记忆只写文件，不动表结构。", by: "agent:codex",
      evidence: [{ kind: "command", ref: "npm test" }], date: "2026-11-25",
    });
    assert.equal(p.ok, true);
    const a = acceptMemoryEntry({ workspacePath: ws, file: "decisions.md", key: "keep", by: "human:zyq", date: "2026-11-25" });
    assert.equal(a.ok, true);
    assert.equal(a.changed, true);
    const accepted = readFileSync(path.join(dir, "decisions.md"), "utf8");
    assert.match(accepted, /> status: accepted · by: human:zyq/);
    const again = acceptMemoryEntry({ workspacePath: ws, file: "decisions.md", key: "keep", by: "human:zyq", date: "2026-11-25" });
    assert.equal(again.ok, true);
    assert.equal(again.changed, false, "二次确认必须幂等");
    assert.equal(readFileSync(path.join(dir, "decisions.md"), "utf8"), accepted, "幂等确认不得改字节");

    const conflict = proposeMemoryEntry({
      workspacePath: ws, file: "decisions.md", key: "keep", title: "推翻它",
      text: "其实要改 schema。", by: "agent:codex", evidence: [{ kind: "file", ref: "x" }], date: "2026-11-25",
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "MEMORY_CONFLICT");
    assert.equal(conflict.digest, memoryDigest(parseMemoryFile(accepted, "decisions.md").body), "冲突必须回当前 digest");
    assert.ok(conflict.existing && conflict.existing.status === "accepted");
    assert.equal(readFileSync(path.join(dir, "decisions.md"), "utf8"), accepted, "冲突时原文件一个字节都不许动");
  } finally { cleanup(ws); }
});

test("-299 ③ 确认不存在 / 无 status 的条目分别报 MEMORY_NOT_FOUND / MEMORY_NOT_PROPOSED", () => {
  const ws = freshWs("accept-bad");
  try {
    const dir = ensureProjectMemory({ workspacePath: ws, date: "2026-11-25" }).dir;
    const missing = acceptMemoryEntry({ workspacePath: ws, file: "facts.md", key: "nope" });
    assert.equal(missing.code, "MEMORY_NOT_FOUND");
    appendFileSync(path.join(dir, "facts.md"), "\n## fact:raw · 人手工写的条目\n没有 status 行。\n");
    const raw = acceptMemoryEntry({ workspacePath: ws, file: "facts.md", key: "raw", by: "human" });
    assert.equal(raw.code, "MEMORY_NOT_PROPOSED");
  } finally { cleanup(ws); }
});

test("-299 ⑤ memoryRefs：一文件一条、相对路径、与索引重建幂等", () => {
  const ws = freshWs("refs");
  try {
    ensureProjectMemory({ workspacePath: ws, date: "2026-11-25" });
    proposeMemoryEntry({ workspacePath: ws, file: "pitfalls.md", key: "p1", title: "坑", text: "内容", by: "agent:x", evidence: [{ kind: "file", ref: "a" }], date: "2026-11-25" });
    const first = refreshMemoryIndex({ workspacePath: ws, date: "2026-11-25" });
    assert.equal(first.changed, true);
    const second = refreshMemoryIndex({ workspacePath: ws, date: "2026-11-25" });
    assert.equal(second.changed, false, "索引重建必须幂等（内容没变就不落盘）");
    const scan = scanProjectMemory({ workspacePath: ws });
    const refs = memoryRefsOf(scan, {});
    assert.equal(refs.length, scan.files.length);
    assert.equal(refs.length, 6, "六份文件 ⇒ 六条 ref");
    assert.ok(refs.every((r) => r.path.startsWith(".taskboard/memory/")), JSON.stringify(refs.map((r) => r.path)));
    assert.ok(refs.every((r) => !path.isAbsolute(r.path)));
    assert.equal(refs.filter((r) => r.digestMatches).length, refs.length, "重建索引后全部 digestMatches");

    // 改一份记忆 ⇒ digest 变
    const p2 = proposeMemoryEntry({ workspacePath: ws, file: "pitfalls.md", key: "p2", title: "坑二", text: "内容二", by: "agent:x", evidence: [{ kind: "file", ref: "b" }], date: "2026-11-25" });
    const after = memoryRefsOf(scanProjectMemory({ workspacePath: ws }), {});
    const before1 = refs.find((r) => r.file === "pitfalls.md").digest;
    const after1 = after.find((r) => r.file === "pitfalls.md").digest;
    assert.notEqual(after1, before1, "改条目必须让 digest 变化");
    assert.equal(after1, p2.digest);
  } finally { cleanup(ws); }
});

test("-299 ⑥ 子目录：允许相对路径；绝对路径 / `..` 一律拒", () => {
  assert.equal(normalizeMemorySubdir("docs/mem"), path.join("docs", "mem"));
  assert.equal(normalizeMemorySubdir(""), MEMORY_SUBDIR);
  assert.equal(normalizeMemorySubdir("/tmp/x"), null);
  assert.equal(normalizeMemorySubdir("../x"), null);
  assert.equal(normalizeMemorySubdir("a/../../b"), null);
  assert.equal(memoryDirOf("/ws", "/abs"), null);
  const ws = freshWs("custom");
  try {
    const r = ensureProjectMemory({ workspacePath: ws, subdir: "docs/mem", date: "2026-11-25" });
    assert.ok(r.dir.endsWith(path.join("docs", "mem")));
    const refs = memoryRefsOf(scanProjectMemory({ workspacePath: ws, subdir: "docs/mem" }), { subdir: "docs/mem" });
    assert.ok(refs.every((x) => x.path.startsWith("docs/mem/")));
    const guide = buildMemoryGuide({ projectId: "p1", refs, subdir: "docs/mem" });
    assert.match(guide, /docs\/mem/);
    assert.match(guide, /\/memory\/entries\/propose/);
  } finally { cleanup(ws); }
});
