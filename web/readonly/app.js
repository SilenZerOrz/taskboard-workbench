/**
 * 内网只读视图的前端（卡 `-301` · 需求 `R194` · FR-117 P0-②）。
 *
 * 三条硬口径：
 *   ① 令牌只存 `sessionStorage`（**不** localStorage / **不** URL / **不** cookie）；
 *   ② 页面本身不要令牌（空壳谁都能拉到）⇒ **真正的门在 API**；
 *   ③ 只读：这里没有任何写按钮，拿到的数据全部来自 `/api/guest/*`（服务端已白名单投影）。
 */
const state = {
  token: sessionStorage.getItem("tb.readonly.token") || "",
  projectId: null,
  view: "board",
  projects: [],
};

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

function setState(text, isError = false) {
  const node = $("state");
  node.textContent = text;
  node.className = isError ? "error" : "";
}

async function api(path) {
  const response = await fetch(path, { headers: { authorization: `Bearer ${state.token}` }, cache: "no-store" });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 429) {
      const wait = response.headers.get("retry-after") || body?.error?.details?.retryAfter || "?";
      throw new Error(`请求过于频繁（429）：请 ${wait} 秒后重试`);
    }
    if (response.status === 401) throw new Error(body?.error?.message || "令牌无效（401）");
    if (response.status === 403) throw new Error(body?.error?.message || "没有权限（403）");
    throw new Error(body?.error?.message || `请求失败（${response.status}）`);
  }
  return body;
}

function projectId() {
  return $("project").value || state.projectId;
}

function renderProjects() {
  const select = $("project");
  select.replaceChildren(...state.projects.map((project) => {
    const option = document.createElement("option");
    option.value = project.id;
    option.textContent = project.name || project.id;
    return option;
  }));
  if (!state.projects.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "（无可见项目）";
    select.replaceChildren(option);
  }
  state.projectId = select.value || null;
}

async function loadProjects() {
  const data = await api("/api/guest/projects");
  state.projects = data.projects || [];
  renderProjects();
}

async function loadBoard() {
  const pid = projectId();
  if (!pid) throw new Error("没有可见项目");
  const data = await api(`/api/guest/projects/${encodeURIComponent(pid)}/tasks`);
  const rows = (data.tasks || []).map((task) => `
    <tr class="task-row" data-ref="${esc(task.identifier)}">
      <td><code>${esc(task.identifier)}</code></td>
      <td>${esc(task.title)}</td>
      <td><span class="pill">${esc(task.status)}</span></td>
      <td class="muted">${esc(task.owner || "—")}</td>
      <td class="muted">${esc(task.priority || "—")}</td>
    </tr>`).join("");
  $("content").innerHTML = `
    <h2>看板 · ${esc(pid)}</h2>
    <table>
      <thead><tr><th>编号</th><th>标题</th><th>状态</th><th>执行者</th><th>优先级</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="muted">这个项目还没有卡。</td></tr>'}</tbody>
    </table>
    <p class="muted">点任意一行看详情（只读）。</p>`;
  $("content").querySelectorAll("tr.task-row").forEach((row) => {
    row.addEventListener("click", () => openTask(row.dataset.ref));
  });
}

async function openTask(ref) {
  const data = await api(`/api/guest/tasks/${encodeURIComponent(ref)}`);
  const task = data.task || {};
  const comments = (data.comments || []).map((comment) => `
    <div><pre>${esc(comment.body)}</pre><div class="muted">${esc(comment.createdAt)}${comment.edited ? " · 已编辑" : ""}</div></div>`).join("");
  const run = data.executionRecord?.run;
  const evidence = data.executionRecord?.evidence;
  $("content").innerHTML = `
    <button id="back">← 返回看板</button>
    <h2>${esc(task.identifier)} · ${esc(task.title)}</h2>
    <p class="muted">状态 ${esc(task.status)} · 执行者 ${esc(task.owner || "—")} · 优先级 ${esc(task.priority || "—")} · 版本 ${esc(task.version)}</p>
    <h3>详情</h3><pre>${esc(task.description || "（空）")}</pre>
    <h3>验收</h3><pre>${esc(task.acceptance || "（空）")}</pre>
    <h3>最近一次执行</h3>
    ${run ? `<p class="muted">第 ${esc(run.attempt)} 次 · ${esc(run.status)} · ${esc(run.startedAt)} → ${esc(run.endedAt || "—")}</p><pre>${esc(run.summary || run.outcome || "（无摘要）")}</pre>` : '<p class="muted">尚无执行记录。</p>'}
    <h3>结构化证据</h3>
    ${evidence ? `<pre>${esc(JSON.stringify(evidence, null, 2))}</pre>` : '<p class="muted">尚无证据。</p>'}
    <h3>评论（${(data.comments || []).length}）</h3>
    ${comments || '<p class="muted">还没有评论。</p>'}`;
  $("back").addEventListener("click", render);
}

async function loadRequirements() {
  const pid = projectId();
  if (!pid) throw new Error("没有可见项目");
  const data = await api(`/api/guest/projects/${encodeURIComponent(pid)}/requirement-items`);
  const rows = (data.requirementItems || []).map((item) => `
    <tr class="req-row" data-ref="${esc(item.identifier)}">
      <td><code>${esc(item.identifier)}</code></td>
      <td>${esc(item.title)}</td>
      <td><span class="pill">${esc(item.status)}</span></td>
      <td class="muted">${esc(item.priority || "—")}</td>
    </tr>`).join("");
  $("content").innerHTML = `
    <h2>需求 · ${esc(pid)}</h2>
    <table>
      <thead><tr><th>编号</th><th>标题</th><th>状态</th><th>优先级</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="muted">这个项目还没有需求条目。</td></tr>'}</tbody>
    </table>
    <p class="muted">点任意一行看详情（只读，正文已抹掉本机路径）。</p>`;
  $("content").querySelectorAll("tr.req-row").forEach((row) => {
    row.addEventListener("click", () => openRequirement(row.dataset.ref));
  });
}

async function openRequirement(ref) {
  const data = await api(`/api/guest/requirements/items/${encodeURIComponent(ref)}`);
  const item = data.requirementItem || {};
  $("content").innerHTML = `
    <button id="back">← 返回需求列表</button>
    <h2>${esc(item.identifier)} · ${esc(item.title)}</h2>
    <p class="muted">状态 ${esc(item.status)} · 优先级 ${esc(item.priority || "—")} · 来源 ${esc(item.source || "—")}</p>
    <h3>描述</h3><pre>${esc(item.description || "（空）")}</pre>
    <h3>验收</h3><pre>${esc(item.acceptance || "（空）")}</pre>
    ${item.feasibility ? `<h3>可行性</h3><pre>${esc(item.feasibility)}${item.feasibilityReason ? `\n${esc(item.feasibilityReason)}` : ""}</pre>` : ""}`;
  $("back").addEventListener("click", render);
}

async function loadProgress() {
  const pid = projectId();
  if (!pid) throw new Error("没有可见项目");
  const data = await api(`/api/guest/projects/${encodeURIComponent(pid)}/progress`);
  const byStatus = (data.byStatus || []).map((item) => `<tr><td>${esc(item.status)}</td><td>${esc(item.count)}</td></tr>`).join("");
  const byOwner = (data.byOwner || []).map((item) => `<tr><td>${esc(item.owner || "（未指派）")}</td><td>${esc(item.count)}</td></tr>`).join("");
  $("content").innerHTML = `
    <h2>进度 · ${esc(pid)}</h2>
    <p>共 ${esc(data.total)} 张卡 · 已完成 ${esc(data.completedCount)} · 未完成 ${esc(data.openCount)}</p>
    <h3>按状态</h3><table><thead><tr><th>状态</th><th>数量</th></tr></thead><tbody>${byStatus || '<tr><td colspan="2" class="muted">（空）</td></tr>'}</tbody></table>
    <h3>按执行者</h3><table><thead><tr><th>执行者</th><th>数量</th></tr></thead><tbody>${byOwner || '<tr><td colspan="2" class="muted">（空）</td></tr>'}</tbody></table>`;
}

async function render() {
  try {
    if (!state.token) { setState("还没有令牌", true); return; }
    if (!state.projects.length) await loadProjects();
    setState(`已连接 · 可见 ${state.projects.length} 个项目`);
    if (state.view === "board") await loadBoard();
    else if (state.view === "reqs") await loadRequirements();
    else await loadProgress();
  } catch (error) {
    setState(error.message, true);
  }
}

$("connect").addEventListener("click", async () => {
  const value = $("token").value.trim();
  if (!value) { setState("请先填令牌", true); return; }
  state.token = value;
  sessionStorage.setItem("tb.readonly.token", value);
  state.projects = [];
  await render();
});

$("project").addEventListener("change", () => { state.projectId = $("project").value; render(); });
document.querySelectorAll("nav button").forEach((button) => {
  button.addEventListener("click", () => {
    state.view = button.dataset.view;
    document.querySelectorAll("nav button").forEach((item) => item.classList.toggle("active", item === button));
    render();
  });
});

if (state.token) { $("token").value = state.token; render(); }
