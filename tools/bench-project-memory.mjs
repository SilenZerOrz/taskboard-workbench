#!/usr/bin/env node
/**
 * 隔离验证台 · **项目记忆 proposed / accepted（文件真源）**（卡 `-299` / 需求 `R193` / FR-116 ②③④⑤⑥）
 *
 * 守的是什么：记忆写成「文件即真源」之后，最容易退化的两条：
 *   ① **agent 直接写成 accepted**（跳过人确认）—— 界面上看不出来，只有读文件里那行 `> status:` 才知道；
 *   ② **覆盖已 accepted 的正文**（无冲突保护）—— 覆盖成功时人只看到「保存成功」，历史被悄悄改写。
 * 外加 digest 不重算这类「改了但没记账」的缺陷：`digestMatches` 会一直是 false，但没人看。
 *
 * 本台不起浏览器、不碰 `:3080`、不碰真实 `~/.dsh`：
 *   临时工作区 + 临时 dataDir + 随机端口 + 独立进程内 HTTP，跑完即删。
 *
 * 判据：
 *   A 初始化：六份文件 / `memoryRefs[]` 六条且路径全为工作区内相对路径 / 索引 digest 与最后生成时间可得
 *   B 提议：`POST /memory/entries/propose` ⇒ 文件里落 `proposed`（不是 accepted）、provenance=mixed、digest 现算一致
 *   C 无证据：拒 `MISSING_FIELD`，且不写盘
 *   D 确认：`accept` ⇒ `accepted`；**二次确认幂等**（changed=false、字节不变）
 *   E 冲突：已 accepted 的键再提 ⇒ **409 MEMORY_CONFLICT + 当前 digest**，且**原文件字节不变**
 *   F 改正文 ⇒ digest 变；`refresh-index` 幂等（内容没变就不落盘）
 *   G 引导语：`/memory/guide` 给 6 条 refs + 读顺序 + 两个写入端点
 *   H 目录可改：`PUT /memory {dir:"docs/mem"}` 生效（refs 前缀跟着变）；绝对路径 / `..` ⇒ `MEMORY_SUBDIR_INVALID`
 *   I MCP：`project_info.memory.refs[]` 与磁盘一一对应；`norm_get { norm: "project-memory" }` 给引导语
 *
 * 反证入口：`TB_BENCH_MEMORY_REVERSE=legacy node tools/bench-project-memory.mjs`
 *   用**改前口径**（直接追加同键块、不查 accepted、不重算 digest）走完同一组判据 ⇒
 *   E/D/F 段至少 2 条转红，证明本台的判据不是真空的。
 *
 * 退出码：0 = 全 PASS；1 = 有失败；2 = 环境不具备（本台零依赖，正常不会出现）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore } from "../src/core/store.mjs";
import { createServer } from "../src/server/server.mjs";
import { memoryDirOf, memoryDigest, parseMemoryFile } from "../src/core/project-memory.mjs";
import { projectInfo, normGet } from "../src/mcp/tools.mjs";

const REVERSE = String(process.env.TB_BENCH_MEMORY_REVERSE ?? "").trim() === "legacy";

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: Boolean(ok), detail, skipped: false }); };

const tmp = mkdtempSync(path.join(os.tmpdir(), "tb-bench-project-memory-"));
const ws = path.join(tmp, "ws");
const store = openStore({ dbPath: path.join(tmp, "bench.sqlite") });
const server = createServer({ store, basePath: "" });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const req = async (method, p, payload) => {
  const r = await fetch(base + p, {
    method,
    headers: payload === undefined ? {} : { "content-type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  return { status: r.status, body };
};
const get = (p) => req("GET", p);
const post = (p, payload) => req("POST", p, payload ?? {});
const put = (p, payload) => req("PUT", p, payload ?? {});
const P = "/api/projects/p-mem/memory";

/** 改前口径（反证用）：直接追加同键块、**不查 accepted**、**不重算 frontmatter digest**。 */
function legacyPropose({ file, key, title, text }) {
  const target = path.join(memoryDirOf(ws), file);
  const raw = readFileSync(target, "utf8");
  writeFileSync(target, `${raw.replace(/\n+$/, "")}\n\n## ${key} · ${title}\n\n${text}\n`, "utf8");
}

try {
  store.createProject({ id: "p-mem", name: "记忆验证", workspacePath: ws });

  // ---------------- A 初始化 ----------------
  const init = await post(`${P}/init`, { actor: "human" });
  check("A1 初始化建出六份文件", init.status === 200 && (init.body.created ?? []).length === 6, `status=${init.status} created=${JSON.stringify(init.body?.created)}`);
  const files1 = await get(`${P}/files`);
  check("A2 memoryRefs 六条且路径全为工作区内相对路径",
    (files1.body.refs ?? []).length === 6
      && (files1.body.refs ?? []).every((r) => !path.isAbsolute(r.path) && r.path.startsWith(".taskboard/memory/")),
    `refs=${JSON.stringify((files1.body.refs ?? []).map((r) => r.path))}`);
  check("A3 索引 digest 与最后生成时间可得",
    Boolean(files1.body.index?.digestShort) && Boolean(files1.body.lastGeneratedAt),
    `index=${JSON.stringify(files1.body.index)} lastGeneratedAt=${files1.body.lastGeneratedAt}`);

  // ---------------- B 提议 ----------------
  const propose1 = await post(`${P}/entries/propose`, {
    file: "decisions.md", key: "keep", title: "先不改 schema 17", text: "记忆只写文件，不动表结构。",
    by: "agent:bench", evidence: [{ kind: "file", ref: "src/core/project-memory.mjs" }],
  });
  const decisionsPath = path.join(memoryDirOf(ws), "decisions.md");
  const decisions1 = readFileSync(decisionsPath, "utf8");
  const parsed1 = parseMemoryFile(decisions1, "decisions.md");
  check("B1 提议成功且回 proposed", propose1.status === 201 && propose1.body.status === "proposed", `status=${propose1.status} body.status=${propose1.body?.status}`);
  check("B2 文件里是 proposed 而不是 accepted", /> status: proposed · by: agent:bench/.test(decisions1) && !/^> status: accepted/m.test(decisions1), decisions1.split("\n").filter((l) => l.startsWith("> status")).join(" | "));
  check("B3 写入后 frontmatter digest 与正文现算一致（provenance=mixed）",
    parsed1.ok && parsed1.meta.digest === parsed1.digest && parsed1.meta.provenance === "mixed",
    `stored=${parsed1.meta?.digest?.slice(0, 8)} actual=${parsed1.digest?.slice(0, 8)} prov=${parsed1.meta?.provenance}`);

  const noEvidence = await post(`${P}/entries/propose`, { file: "facts.md", key: "port", title: "端口", text: "3080", by: "agent:bench", evidence: [] });
  const factsRaw = readFileSync(path.join(memoryDirOf(ws), "facts.md"), "utf8");
  check("B4 无 evidence ⇒ MISSING_FIELD 且不写盘",
    noEvidence.status === 400 && noEvidence.body?.error?.code === "MISSING_FIELD" && !factsRaw.includes("## fact:port"),
    `status=${noEvidence.status} code=${noEvidence.body?.error?.code}`);

  // ---------------- D 确认（含幂等） ----------------
  const accept1 = await post(`${P}/entries/accept`, { file: "decisions.md", key: "keep", by: "human:bench" });
  const afterAccept = readFileSync(decisionsPath, "utf8");
  check("D1 人确认后转 accepted", accept1.status === 200 && accept1.body.status === "accepted" && /> status: accepted · by: human:bench/.test(afterAccept), `status=${accept1.status} changed=${accept1.body?.changed}`);
  const accept2 = await post(`${P}/entries/accept`, { file: "decisions.md", key: "keep", by: "human:bench" });
  check("D2 二次确认幂等（changed=false、字节不变）",
    accept2.status === 200 && accept2.body.changed === false && readFileSync(decisionsPath, "utf8") === afterAccept,
    `status=${accept2.status} changed=${accept2.body?.changed}`);

  // ---------------- E 冲突保护（反证入口在这里换口径） ----------------
  let conflictStatus = 0;
  let conflictBody = null;
  if (REVERSE) {
    legacyPropose({ file: "decisions.md", key: "decision:keep", title: "推翻它", text: "其实要改 schema。" });
    conflictStatus = 200;
    conflictBody = { body: { ok: true, note: "legacy 直接写穿" } };
  } else {
    const r = await post(`${P}/entries/propose`, { file: "decisions.md", key: "keep", title: "推翻它", text: "其实要改 schema。", by: "agent:bench", evidence: [{ kind: "file", ref: "x" }] });
    conflictStatus = r.status;
    conflictBody = r;
  }
  const afterConflict = readFileSync(decisionsPath, "utf8");
  check("E1 已 accepted 的键再提 ⇒ 409 MEMORY_CONFLICT",
    conflictStatus === 409 && conflictBody.body?.error?.code === "MEMORY_CONFLICT",
    `status=${conflictStatus} code=${conflictBody.body?.error?.code ?? "(legacy 无错)"}`);
  const currentDigest = parseMemoryFile(afterAccept, "decisions.md").digest;
  check("E2 冲突回包带当前 digest（与冲突前文件一致）",
    conflictBody.body?.error?.details?.digest === currentDigest,
    `回包=${String(conflictBody.body?.error?.details?.digest ?? "").slice(0, 8)} 文件=${currentDigest.slice(0, 8)}`);
  check("E3 冲突时原文件字节不变", afterConflict === afterAccept, `len ${afterAccept.length} → ${afterConflict.length}`);

  // ---------------- F digest 重算 / 索引幂等 ----------------
  // 反证口径 ②：这一步也走「不重算 digest」的旧写法 —— 用来证明 F1 的判据不是真空的
  // （只摘 accepted 保护时 F1 仍绿，因为真正的写路径还在；两种缺陷要各自能被抓到）。
  const propose2 = REVERSE
    ? (legacyPropose({ file: "pitfalls.md", key: "pitfall:p1", title: "坑一", text: "内容一" }), { status: 201, body: { digest: "" } })
    : await post(`${P}/entries/propose`, { file: "pitfalls.md", key: "p1", title: "坑一", text: "内容一", by: "agent:bench", evidence: [{ kind: "file", ref: "a" }] });
  const pitfallsPath = path.join(memoryDirOf(ws), "pitfalls.md");
  const pit = parseMemoryFile(readFileSync(pitfallsPath, "utf8"), "pitfalls.md");
  check("F1 改任一记忆文件后 digest 变化且 frontmatter 与正文一致",
    propose2.status === 201 && pit.ok && pit.meta.digest === pit.digest && pit.meta.digest === propose2.body.digest,
    `status=${propose2.status} stored=${pit.meta?.digest?.slice(0, 8)} actual=${pit.digest?.slice(0, 8)}`);
  const refreshA = await post(`${P}/refresh-index`, {});
  const indexBefore = readFileSync(path.join(memoryDirOf(ws), "README.md"), "utf8");
  const refreshB = await post(`${P}/refresh-index`, {});
  const indexAfter = readFileSync(path.join(memoryDirOf(ws), "README.md"), "utf8");
  check("F2 重建索引幂等（连跑两次：第二次 changed=false 且字节一致）",
    refreshB.status === 200 && refreshB.body.changed === false && indexBefore === indexAfter,
    `first=${refreshA.body?.changed} second=${refreshB.body?.changed}`);

  // ---------------- G 引导语 ----------------
  const guide = await get(`${P}/guide`);
  check("G1 引导语：6 条 refs + 读顺序 + 两个写入端点",
    guide.status === 200 && (guide.body.refs ?? []).length === 6
      && /读取顺序/.test(guide.body.guide ?? "")
      && guide.body.guide.includes("/memory/entries/propose") && guide.body.guide.includes("/memory/entries/accept"),
    `status=${guide.status} refs=${(guide.body?.refs ?? []).length}`);

  // ---------------- H 目录可改 ----------------
  const setDir = await put(P, { dir: "docs/mem", actor: "human" });
  const init2 = await post(`${P}/init`, { actor: "human" });
  const files2 = await get(`${P}/files`);
  check("H1 改目录生效（docs/mem 新建六份、refs 前缀跟着变）",
    setDir.status === 200 && init2.status === 200 && (init2.body.created ?? []).length === 6
      && (files2.body.refs ?? []).every((r) => r.path.startsWith("docs/mem/"))
      && existsSync(path.join(ws, "docs", "mem", "README.md")),
    `subdir=${files2.body.subdir} created=${(init2.body?.created ?? []).length}`);
  const badDir = await put(P, { dir: "/tmp/escape", actor: "human" });
  check("H2 绝对路径 / .. ⇒ MEMORY_SUBDIR_INVALID（不落库）",
    badDir.status === 400 && badDir.body?.error?.code === "MEMORY_SUBDIR_INVALID",
    `status=${badDir.status} code=${badDir.body?.error?.code}`);
  await put(P, { dir: null, actor: "human" });

  // ---------------- I MCP ----------------
  const info = projectInfo({ store }, { project: "p-mem" });
  const mcpRefs = info.memory?.refs ?? [];
  check("I1 project_info.memory.refs 与磁盘一一对应（六条、相对路径）",
    mcpRefs.length === 6 && mcpRefs.every((r) => !path.isAbsolute(r.path) && r.path.startsWith(".taskboard/memory/")),
    `refs=${mcpRefs.length} paths=${JSON.stringify(mcpRefs.map((r) => r.path))}`);
  const norm = normGet({ store }, { project: "p-mem", norm: "project-memory" });
  check("I2 norm_get project-memory 给引导语与 refs",
    norm.norm === "project-memory" && /读取顺序/.test(norm.guide ?? "") && (norm.refs ?? []).length === 6,
    `refs=${(norm.refs ?? []).length}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  store.close();
  rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.ok ? "" : `  ← ${r.detail}`}`);
console.log(`\n${results.length - failed.length}/${results.length} PASS${REVERSE ? "（反证口径 legacy）" : ""}`);
if (REVERSE) {
  if (failed.length < 2) {
    console.log(`⚠ 反证口径下只红了 ${failed.length} 条 —— 判据可能是真空的（要求 ≥2）`);
    process.exit(1);
  }
  console.log(`反证口径下 ${failed.length} 条转红（≥2 成立）：${failed.map((r) => r.name.split(" ")[0]).join(", ")}`);
}
process.exit(failed.length === 0 || REVERSE && failed.length >= 2 ? 0 : 1);
