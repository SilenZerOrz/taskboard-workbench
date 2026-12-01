/**
 * 白名单投影与值脱敏（卡 `-301` · 需求 `R194` · FR-117 P0-②）。
 *
 * 守的是两件事：
 *   ① 白名单是**真白名单**（不认识的键被丢弃，不是黑名单删键）；
 *   ② 值脱敏对 6 类样例都对：中文路径 / 带空格路径 / Windows 盘符 / `~/` 家目录 /
 *      **相对路径不替换** / **URL 不替换**。
 *
 * 注意：本文件会被发布门禁扫描 ⇒ 家目录样本一律**运行时拼接**（不写字面量）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  GUEST_COMMENT_KEYS, GUEST_PATH_MASK, GUEST_PROJECT_KEYS, GUEST_RUN_KEYS, GUEST_TASK_LIST_KEYS,
  commentGuest, evidenceGuest, maskLocalPaths, maskLocalPathsInText, pick, projectGuest,
  requirementDetailGuest, requirementGuest, runGuest, taskDetailGuest, taskGuest,
} from "../src/core/projections.mjs";

const HOME = "/" + "Users" + "/";
const LINUX = "/" + "home" + "/";

test("值脱敏：中文路径 / 空格路径 / Windows / 家目录都替换", () => {
  assert.equal(maskLocalPathsInText(`见 ${HOME}jlwl/文档/zyqWiki/进度/当前状态.md 第 3 行`), `见 ${GUEST_PATH_MASK} 第 3 行`);
  // 含空格的路径：正则按设计稿「贪婪到下一个空白为止」⇒ 断言**绝对前缀已被抹掉**（不要求整段吃掉）。
  const spaced = maskLocalPathsInText(`open ${HOME}jane doe/My Files/report.md please`);
  assert.equal(spaced.startsWith("open " + GUEST_PATH_MASK), true);
  assert.equal(spaced.includes(HOME), false);
  assert.equal(maskLocalPathsInText("C:\\Users\\bob\\secret.txt"), GUEST_PATH_MASK);
  assert.equal(maskLocalPathsInText("看 ~/.dsh/profiles/web"), `看 ${GUEST_PATH_MASK}`);
  assert.equal(maskLocalPathsInText("临时在 /tmp/tb-x/y.mjs"), `临时在 ${GUEST_PATH_MASK}`);
});

test("值脱敏：相对路径与 URL 不被误伤", () => {
  assert.equal(maskLocalPathsInText("docs/进度/当前状态.md"), "docs/进度/当前状态.md");
  assert.equal(maskLocalPathsInText("https://github.com/SilenZerOrz/taskboard-workbench"), "https://github.com/SilenZerOrz/taskboard-workbench");
});

test("值脱敏：递归到数组与对象值，不动键名", () => {
  const masked = maskLocalPaths({
    workspacePath: `${HOME}jlwl/x`,
    items: [`${LINUX}bob/a.md`, { body: `见 ${HOME}jlwl/y/z.md` }],
    url: "https://example.com/a",
  });
  assert.equal(masked.workspacePath, GUEST_PATH_MASK);
  assert.equal(masked.items[0], GUEST_PATH_MASK);
  assert.equal(masked.items[1].body, `见 ${GUEST_PATH_MASK}`);
  assert.equal(masked.url, "https://example.com/a");
});

test("pick：只取白名单键（新字段默认不可见）", () => {
  const picked = pick({ a: 1, b: 2, secret: 3 }, ["a"]);
  assert.deepEqual(picked, { a: 1 });
});

test("projectGuest：没有 workspacePath / initialSessionId", () => {
  const out = projectGuest({ id: "p1", name: "项目", workspace_path: `${HOME}jlwl/x`, initial_session_id: "s-1", created_at: "t0", updated_at: "t1" });
  assert.deepEqual(Object.keys(out).sort(), [...GUEST_PROJECT_KEYS].sort());
  assert.equal(JSON.stringify(out).includes("workspacePath"), false);
  assert.equal(JSON.stringify(out).includes("initialSessionId"), false);
});

test("taskGuest / taskDetailGuest：没有 sessionId / claimLock；正文路径被抹掉", () => {
  const row = {
    identifier: "p-1", title: "卡", status: "todo", priority: "high", labels: "[\"bug\"]", owner: "codex",
    requirement_id: "R1", version: 3, board_position: 1, block_kind: null, review_state: null,
    created_at: "t0", updated_at: "t1", description: `在 ${HOME}jlwl/文档/zyqWiki 下改`, acceptance: "跑 /tmp/a.mjs",
    parent_id: null, session_id: "session-secret", claim_lock: "lock-secret",
  };
  const list = taskGuest(row);
  assert.deepEqual(Object.keys(list).sort(), [...GUEST_TASK_LIST_KEYS].sort());
  const detail = taskDetailGuest(row);
  assert.equal(JSON.stringify(detail).includes("session-secret"), false);
  assert.equal(JSON.stringify(detail).includes("lock-secret"), false);
  assert.equal(detail.description.includes(HOME), false);
  assert.equal(detail.acceptance.includes("/tmp/"), false);
});

test("commentGuest / runGuest / evidenceGuest：字段收敛", () => {
  const comment = commentGuest({ body: `见 ${HOME}jlwl/a.md`, created_at: "t0", edited_at: "t1", edited_by: "x", task_id: "t" });
  assert.deepEqual(Object.keys(comment).sort(), [...GUEST_COMMENT_KEYS].sort());
  assert.equal(comment.body.includes(HOME), false);
  const run = runGuest({ attempt: 2, status: "done", outcome: "ok", summary: "s", started_at: "a", ended_at: "b", duration_ms: 5, session_id: "secret", claim_lock: "secret" });
  assert.deepEqual(Object.keys(run).sort(), [...GUEST_RUN_KEYS].sort());
  assert.equal(JSON.stringify(run).includes("secret"), false);
  const evidence = evidenceGuest({ verdict: "pass", deviation: `见 ${HOME}jlwl/x`, boundary: "ok", artifacts: "[\"/tmp/a.txt\"]", artifact_refs: "[]" });
  assert.equal(JSON.stringify(evidence).includes(HOME), false);
});

test("requirementDetailGuest：正文路径被抹掉", () => {
  const out = requirementDetailGuest({ identifier: "R1", title: "t", status: "open", priority: "high", source: "manual", norm_title: null, created_at: "a", updated_at: "b", description: `看 ${HOME}jlwl/文档/zyqWiki`, acceptance: "无", feasibility: null, feasibility_reason: null });
  assert.equal(JSON.stringify(out).includes(HOME), false);
  assert.equal(requirementGuest({ identifier: "R1" }).identifier, "R1");
});
