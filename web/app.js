/* global fetch, document, window */

const $ = (sel) => document.querySelector(sel);

const PROJECT_STORAGE_KEY = "ocm.web.project";

function readStoredProject() {
  try {
    return localStorage.getItem(PROJECT_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function saveStoredProject(key) {
  try {
    if (key) localStorage.setItem(PROJECT_STORAGE_KEY, key);
    else localStorage.removeItem(PROJECT_STORAGE_KEY);
  } catch {
    // ignore storage failures (private mode etc.)
  }
}

const state = {
  data: null,
  editing: null,
  projectKey: readStoredProject(),
  projectOpen: false,
  projectSearch: "",
  projectHighlight: 0,
  scopeOpen: false,
  scopeSearch: "",
  scopeHighlight: 0,
  scopeValue: "global",
  scopeOptions: [],
  filters: { q: "", scope: "all", source: "all", pin: "all", usage: "all", sort: "usage" },
};

function projectQuery() {
  return state.projectKey ? `?project=${encodeURIComponent(state.projectKey)}` : "";
}

function samePath(a, b) {
  const norm = (v) => String(v || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtAbs(iso) {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return String(iso);
  return new Date(t).toLocaleString("zh-CN", { hour12: false });
}

function relTime(iso) {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return String(iso);
  const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (sec < 15) return "刚刚";
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  return fmtAbs(iso);
}

function fmtBytes(n) {
  const v = Number(n || 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

let toastTimer = null;
function toast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.toggle("error", isError);
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), isError ? 6000 : 2800);
}

async function api(path, options = {}) {
  const init = { method: options.method || "GET", headers: {} };
  if (options.body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = options.body;
  }
  const res = await fetch(path, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error((data && data.error) || `请求失败（HTTP ${res.status}）`);
  return data;
}

function healthClass(status) {
  if (["active", "ok"].includes(status)) return "green";
  if (["idle", "loaded", "started"].includes(status)) return "amber";
  if (["stale", "warn"].includes(status)) return "amber";
  return "red";
}

function healthSubtitle(health) {
  const map = {
    active: "最近 24 小时内有活动",
    idle: "最近 7 天内无新活动",
    stale: "超过 7 天没有活动",
    loaded: "进程已加载，还没走到注入",
    started: "本次进程已启动，累计还没有调用过工具",
    missing: "没有运行记录",
    ok: "无异常",
    warn: "需要关注",
  };
  return map[health.state] || "";
}

function kvRow(label, valueHtml, title = "") {
  return `<dt>${esc(label)}</dt><dd${title ? ` title="${esc(title)}"` : ""}>${valueHtml}</dd>`;
}

function projectBaseName(p) {
  const dir = p.directory || p.projectId || p.key;
  return String(dir).replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean).pop() || dir;
}

function projectTitle(p) {
  return p.name || projectBaseName(p);
}

function filteredProjects() {
  const projects = state.data?.projects || [];
  const q = state.projectSearch.trim().toLowerCase();
  if (!q) return projects;
  return projects.filter((p) =>
    `${p.name || ""}\n${projectTitle(p)}\n${p.directory || ""}\n${p.key || ""}\n${p.projectId || ""}`
      .toLowerCase()
      .includes(q),
  );
}

function renderProjectMenu() {
  const listEl = $("#projectList");
  if (!state.projectOpen) return;
  const rows = filteredProjects();
  const total = (state.data?.projects || []).length;
  $("#projectCount").textContent = rows.length === total ? `共 ${total} 个` : `${rows.length} / ${total} 个`;
  if (rows.length === 0) {
    listEl.innerHTML = `<div class="project-menu-empty">没有匹配的项目</div>`;
    state.projectHighlight = 0;
    return;
  }
  if (state.projectHighlight >= rows.length) state.projectHighlight = rows.length - 1;
  if (state.projectHighlight < 0) state.projectHighlight = 0;
  listEl.innerHTML = rows
    .map((p, index) => {
      const count = p.count ?? 0;
      const tags = [
        p.active ? `<span class="badge blue">当前</span>` : "",
        count > 0 ? `<span class="badge green">${count} 条 project 记忆</span>` : "",
        p.archived ? `<span class="badge gray">已归档</span>` : "",
      ].join("");
      const last = p.lastActiveAt || p.updatedAt;
      const meta = `${count === 0 ? "无 project 记忆" : ""}${last ? `${count === 0 ? " · " : ""}最近活动 ${relTime(last)}` : ""}`;
      return `
      <button
        type="button"
        class="project-option ${p.active ? "active" : ""} ${index === state.projectHighlight ? "highlighted" : ""}"
        role="option"
        aria-selected="${p.active ? "true" : "false"}"
        data-project-key="${esc(p.key)}"
        data-index="${index}"
        title="${esc(p.key)}"
      >
        <div class="project-option-top">
          <span class="project-option-name">${esc(projectTitle(p))}</span>
          ${tags}
        </div>
        <div class="project-option-dir">${esc(p.directory || p.key)}</div>
        ${meta ? `<div class="project-option-meta">${esc(meta)}</div>` : ""}
      </button>`;
    })
    .join("");
  listEl.querySelector(".project-option.highlighted")?.scrollIntoView({ block: "nearest" });
}

function renderProjectPicker() {
  const d = state.data;
  const projects = d.projects || [];
  const current = projects.find((p) => p.active) || projects.find((p) => p.key === d.projectKey);
  const label = current ? `${projectTitle(current)} · ${current.count ?? 0} 条` : d.projectKey;
  const triggerLabel = $("#projectTriggerLabel");
  triggerLabel.textContent = label;
  $("#projectTrigger").title = current
    ? `${projectTitle(current)}\n${current.directory || ""}\n${current.key}`
    : d.projectKey;
  renderProjectMenu();
}

function openProjectMenu() {
  if (!state.data) return;
  state.projectOpen = true;
  state.projectHighlight = 0;
  state.projectSearch = "";
  $("#projectSearch").value = "";
  $("#projectMenu").classList.remove("hidden");
  $("#projectTrigger").setAttribute("aria-expanded", "true");
  renderProjectMenu();
  $("#projectSearch").focus();
}

function closeProjectMenu() {
  if (!state.projectOpen) return;
  state.projectOpen = false;
  $("#projectMenu").classList.add("hidden");
  $("#projectTrigger").setAttribute("aria-expanded", "false");
}

function renderHeader() {
  const d = state.data;
  renderProjectPicker();
  $("#projectLine").textContent = `${d.projectDir}  ·  ${d.projectKey}`;
  $("#projectLine").title = d.projectDir;
  $("#updatedAt").textContent = `更新于 ${relTime(d.generatedAt)} · 每 15s 自动刷新`;
}

function renderHealth() {
  const d = state.data;
  const p = d.health.plugin;
  const m = d.health.mcp;
  const o = d.health.overview;
  const ov = d.stats.overview;

  const syncBadge = !p.startedAt && !p.lastInjectAt
    ? ""
    : p.overviewInSync
      ? ` <span class="badge green">版本一致</span>`
      : p.lastOverviewVersion == null
        ? ` <span class="badge gray">尚未记录版本</span>`
        : ` <span class="badge amber">待下回合刷新</span>`;

  const pluginKv = [
    kvRow("最后 hook", p.lastHookAt ? `${relTime(p.lastHookAt)}` : "—", fmtAbs(p.lastHookAt)),
    kvRow("最后注入", p.lastInjectAt ? `${relTime(p.lastInjectAt)}` : "—", fmtAbs(p.lastInjectAt)),
    kvRow(
      "概览版本",
      `v${esc(p.lastOverviewVersion ?? "—")} → 当前 v${esc(p.overviewVersion)}${syncBadge}`,
    ),
    kvRow("注入 / 会话", `${p.injections ?? 0} 次 / ${p.sessions ?? 0} 个会话`),
    kvRow("hook 调用", `${p.hooks ?? 0} 次`),
    kvRow("错误", `${p.errors ?? 0} 次`, fmtAbs(p.lastErrorAt)),
  ].join("");

  const pluginExtra = [
    p.lastError ? `<p class="health-error">最近错误：${esc(p.lastError)}</p>` : "",
    p.hint ? `<p class="health-hint">${esc(p.hint)}</p>` : "",
    !p.hint && p.projectDir && !samePath(p.projectDir, d.projectDir)
      ? `<p class="health-hint">插件上报的项目路径：${esc(p.projectDir)}（与管理台当前项目不同）</p>`
      : "",
  ].join("");

  const pluginCard = `
    <article class="health-card ${esc(p.state)}">
      <div class="health-head">
        <div>
          <div class="health-title">OpenCode 插件</div>
          <div class="health-sub">${esc(healthSubtitle(p))}</div>
        </div>
        <span class="badge ${healthClass(p.state)}">${esc(p.label)}</span>
      </div>
      <dl class="kv">${pluginKv}</dl>
      ${pluginExtra}
    </article>`;

  const tools = Object.entries(m.callsByTool || {})
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map(([name, count]) => `${name} ${count}`)
    .join(" · ");

  const mcpKv = [
    kvRow("本次启动", m.startedAt ? relTime(m.startedAt) : "—", fmtAbs(m.startedAt)),
    kvRow("最后调用", m.lastCallAt ? relTime(m.lastCallAt) : "—", fmtAbs(m.lastCallAt)),
    kvRow("最后工具", m.lastTool ? `<code>${esc(m.lastTool)}</code>` : "—"),
    kvRow("工具调用（累计）", `${m.callsTotal ?? 0} 次`),
    kvRow("按工具", tools ? esc(tools) : "—"),
    kvRow("错误", `${m.errors ?? 0} 次`, fmtAbs(m.lastErrorAt)),
  ].join("");

  const mcpExtra = [
    m.lastError ? `<p class="health-error">最近错误：${esc(m.lastError)}</p>` : "",
    m.hint ? `<p class="health-hint">${esc(m.hint)}</p>` : "",
  ].join("");

  const mcpCard = `
    <article class="health-card ${esc(m.state)}">
      <div class="health-head">
        <div>
          <div class="health-title">MCP 服务</div>
          <div class="health-sub">${esc(healthSubtitle(m))}</div>
        </div>
        <span class="badge ${healthClass(m.state)}">${esc(m.label)}</span>
      </div>
      <dl class="kv">${mcpKv}</dl>
      ${mcpExtra}
    </article>`;

  const tidyText = ov.tidy
    ? `隐藏 ${ov.tidy.hidden} 条，pinned 全局 ${ov.tidy.pinnedGlobal || 0} / 项目 ${ov.tidy.pinnedProject || 0}`
    : "无整理提示";

  const overviewKv = [
    kvRow("概览版本", `v${esc(ov.version)}`),
    kvRow("显示 / 总数", `${ov.included} / ${ov.total}`),
    kvRow("未列出", `${o.hidden ?? 0} 条`),
    kvRow("置顶 pinned", `全局 ${ov.pinned?.global ?? d.stats.counts.pinnedGlobal} · 项目 ${ov.pinned?.project ?? d.stats.counts.pinnedProject}`),
    kvRow("预算", `${ov.budget} 字符 / 每 scope ${ov.limit} 条`),
    kvRow("整理提示", esc(tidyText)),
  ].join("");

  const overviewCard = `
    <article class="health-card ${esc(o.state)}">
      <div class="health-head">
        <div>
          <div class="health-title">记忆概览注入</div>
          <div class="health-sub">${esc(healthSubtitle(o))}</div>
        </div>
        <span class="badge ${healthClass(o.state)}">${o.state === "ok" ? "概览完整" : "需要关注"}</span>
      </div>
      <dl class="kv">${overviewKv}</dl>
      ${o.truncated ? `<p class="health-hint">有 ${o.hidden} 条记忆因字符预算或条数上限未进入概览，模型仍可通过 search_memory 检索。</p>` : ""}
      ${ov.tidy ? `<p class="health-hint">整理阈值：隐藏 ≥ ${ov.tidyHidden} 或 pinned &gt; ${ov.tidyPinned}；已触发 memory-curator 提示。</p>` : ""}
    </article>`;

  $("#healthGrid").innerHTML = pluginCard + mcpCard + overviewCard;
}

function usageOf(m) {
  return (
    m?.usage || {
      exposedCount: 0,
      retrievedCount: 0,
      searchHitCount: 0,
      lastUsedAt: null,
      exposedSessions: 0,
      retrievedSessions: 0,
    }
  );
}

function usageStatus(m) {
  const u = usageOf(m);
  if (u.retrievedCount > 0) {
    if (u.exposedCount === 0) return { key: "hidden", label: "仅搜索命中", cls: "purple" };
    return { key: "used", label: u.retrievedCount >= 3 ? "常用" : "已读取", cls: "green" };
  }
  if (u.exposedCount > 0) return { key: "exposed", label: "只看未取", cls: "amber" };
  return { key: "unused", label: "未使用", cls: "gray" };
}

function renderStats() {
  const s = state.data.stats;
  const c = s.counts;
  const u = state.data.usage?.summary || {};
  const cards = [
    {
      label: "记忆总数",
      value: c.total,
      sub: `Global ${c.global} · Project ${c.project}`,
    },
    {
      label: "置顶 pinned",
      value: c.pinnedGlobal + c.pinnedProject,
      sub: `Global ${c.pinnedGlobal} · Project ${c.pinnedProject}`,
    },
    {
      label: "来源分布",
      value: `user ${c.user}`,
      sub: `auto ${c.auto} · 总计 ${c.total}`,
    },
    {
      label: "未进入概览",
      value: c.hidden,
      sub: c.hidden ? `Global ${c.hiddenGlobal} · Project ${c.hiddenProject}` : "全部条目已进入概览",
    },
    {
      label: "正文规模",
      value: s.contentChars.toLocaleString(),
      sub: `字符 · 平均 ${s.avgContentChars}${s.largest ? ` · 最大 ${s.largest.chars}` : ""}`,
    },
    {
      label: "最近 7 天更新",
      value: s.recent7d,
      sub: `DB ${fmtBytes(s.dbSizeBytes)}${s.updatedAt ? ` · 最后 ${relTime(s.updatedAt)}` : ""}`,
    },
    {
      label: "已读取记忆",
      value: `${u.usedMemories ?? 0} / ${u.total ?? 0}`,
      sub: `读取 ${u.retrievedTotal ?? 0} 次 · 搜索命中 ${u.searchHitTotal ?? 0} 次 · ${u.retrievedSessions ?? 0} 个会话`,
    },
    {
      label: "只看未取 / 零命中",
      value: `${u.exposedOnly ?? 0} / ${u.searchesZeroHit ?? 0}`,
      sub: `暴露 ${u.exposedTotal ?? 0} 条次 · 从未暴露 ${u.neverExposed ?? 0} 条 · 搜索 ${u.searchesTotal ?? 0} 次`,
    },
  ];
  $("#statsGrid").innerHTML = cards
    .map(
      (card) => `
      <article class="stat-card">
        <div class="stat-label">${esc(card.label)}</div>
        <div class="stat-value">${esc(card.value)}</div>
        <div class="stat-sub">${esc(card.sub)}</div>
      </article>`,
    )
    .join("");
}

function filteredMemories() {
  const f = state.filters;
  const q = f.q.trim().toLowerCase();
  const rows = state.data.memories.filter((m) => {
    if (f.scope !== "all" && m.scope !== f.scope) return false;
    if (f.source !== "all" && m.source !== f.source) return false;
    if (f.pin === "pinned" && !m.pinned) return false;
    if (f.pin === "unpinned" && m.pinned) return false;
    const u = usageOf(m);
    if (f.usage === "retrieved" && u.retrievedCount <= 0) return false;
    if (f.usage === "exposed_only" && !(u.exposedCount > 0 && u.retrievedCount === 0)) return false;
    if (f.usage === "hidden_used" && !(u.exposedCount === 0 && u.retrievedCount > 0)) return false;
    if (f.usage === "unused" && u.retrievedCount > 0) return false;
    if (!q) return true;
    const haystack = `${m.title}\n${m.keywords.join(" ")}\n${m.content}\n${m.id}`.toLowerCase();
    return haystack.includes(q);
  });
  const time = (iso) => Date.parse(iso || "") || 0;
  const sorters = {
    usage: (a, b) =>
      (b.usageScore || 0) - (a.usageScore || 0) ||
      usageOf(b).retrievedCount - usageOf(a).retrievedCount ||
      time(b.updatedAt) - time(a.updatedAt) ||
      a.title.localeCompare(b.title, "zh-CN"),
    updated: (a, b) => time(b.updatedAt) - time(a.updatedAt) || a.title.localeCompare(b.title),
    lastUsed: (a, b) =>
      time(usageOf(b).lastUsedAt) - time(usageOf(a).lastUsedAt) ||
      time(b.updatedAt) - time(a.updatedAt),
    retrieved: (a, b) =>
      usageOf(b).retrievedCount - usageOf(a).retrievedCount ||
      usageOf(b).exposedCount - usageOf(a).exposedCount ||
      time(b.updatedAt) - time(a.updatedAt),
    title: (a, b) => a.title.localeCompare(b.title, "zh-CN"),
    size: (a, b) => b.content.length - a.content.length,
  };
  rows.sort(sorters[f.sort] || sorters.updated);
  return rows;
}

function renderMemories() {
  const listEl = $("#memoryList");
  const prevScroll = listEl.scrollTop;
  const rows = filteredMemories();
  $("#listCount").textContent = `${rows.length} / ${state.data.memories.length}`;
  if (rows.length === 0) {
    listEl.innerHTML = `<div class="empty">没有符合条件的记忆。<br />可以调整筛选条件，或点击右上角「新建记忆」。</div>`;
    return;
  }
  listEl.innerHTML = rows
    .map((m) => {
      const excerpt = m.content.replace(/\s+/g, " ").slice(0, 180);
      const u = usageOf(m);
      const st = usageStatus(m);
      const usedText = u.lastUsedAt ? `最近使用 ${relTime(u.lastUsedAt)}` : "尚未被读取";
      return `
      <div class="memory-item">
        <div class="memory-main" data-action="edit" data-id="${esc(m.id)}">
          <div class="memory-title-row">
            <span class="memory-title">${esc(m.title)}</span>
            <span class="badge ${m.scope === "global" ? "purple" : "blue"}">${esc(m.scope)}</span>
            <span class="badge ${m.source === "user" ? "green" : "gray"}">${esc(m.source)}</span>
            <span class="badge ${st.cls}">${esc(st.label)}</span>
            ${m.pinned ? `<span class="badge amber">pinned</span>` : ""}
          </div>
          <div class="memory-excerpt">${esc(excerpt)}</div>
          <div class="memory-meta">${esc(m.id)} · ${m.content.length} 字符 · 更新 ${relTime(m.updatedAt)}</div>
          <div class="memory-meta memory-usage">暴露 ${u.exposedCount} · 读取 ${u.retrievedCount}（搜索命中 ${u.searchHitCount}） · ${esc(usedText)}</div>
        </div>
        <div class="memory-actions">
          <button type="button" class="btn ghost" data-action="pin" data-id="${esc(m.id)}">${m.pinned ? "取消置顶" : "置顶"}</button>
          <button type="button" class="btn ghost" data-action="edit" data-id="${esc(m.id)}">编辑</button>
          <button type="button" class="btn danger" data-action="delete" data-id="${esc(m.id)}">删除</button>
        </div>
      </div>`;
    })
    .join("");
  listEl.scrollTop = prevScroll;
}

function renderUsageTab() {
  const d = state.data;
  const u = d.usage?.summary || {};
  const memories = d.usage?.memories || d.memories || [];
  const searches = d.usage?.recentSearches || [];
  const topUsed = memories
    .filter((m) => usageOf(m).retrievedCount > 0)
    .sort(
      (a, b) =>
        (b.usageScore || 0) - (a.usageScore || 0) ||
        (Date.parse(usageOf(b).lastUsedAt || "") || 0) - (Date.parse(usageOf(a).lastUsedAt || "") || 0),
    )
    .slice(0, 10);
  const exposedOnly = memories
    .filter((m) => {
      const x = usageOf(m);
      return x.exposedCount > 0 && x.retrievedCount === 0;
    })
    .sort((a, b) => usageOf(b).exposedCount - usageOf(a).exposedCount)
    .slice(0, 10);
  const hiddenUsed = memories
    .filter((m) => {
      const x = usageOf(m);
      return x.exposedCount === 0 && x.retrievedCount > 0;
    })
    .sort((a, b) => usageOf(b).retrievedCount - usageOf(a).retrievedCount)
    .slice(0, 10);

  const listHtml = (rows, renderMeta) =>
    rows.length
      ? `<div class="usage-list">${rows
          .map(
            (m) => `
          <button type="button" class="usage-row" data-usage-edit="${esc(m.id)}">
            <span class="usage-row-title">${esc(m.title)}</span>
            <span class="usage-row-meta">${esc(renderMeta(usageOf(m), m))}</span>
          </button>`,
          )
          .join("")}</div>`
      : `<p class="hint">暂无</p>`;

  const searchHtml = searches.length
    ? `<div class="usage-list">${searches
        .map(
          (s) => `
        <div class="usage-row static ${s.hitCount === 0 ? "zero" : ""}">
          <span class="usage-row-title">${esc(s.query)}</span>
          <span class="usage-row-meta">${s.hitCount === 0 ? "零命中" : `命中 ${s.hitCount} 条`} · ${esc(relTime(s.createdAt))}${s.sessionId ? ` · ${esc(s.sessionId)}` : ""}</span>
        </div>`,
        )
        .join("")}</div>`
    : `<p class="hint">还没有 search_memory 调用记录。</p>`;

  $("#tab-usage").innerHTML = `
    <p class="hint">口径：<strong>暴露</strong> = 标题出现在本次请求的 <code>&lt;memory_overview&gt;</code>；<strong>读取</strong> = <code>get_memory</code> / <code>search_memory</code> 实际返回正文（搜索命中是其中 <code>search_memory</code> 的部分）。暴露只是看到标题，不算使用；排序热度 = 读取 × 3 + 搜索命中 × 2。</p>
    <div class="usage-funnel">
      <div class="usage-step"><span>携带概览的请求（暴露条次）</span><strong>${u.exposedTotal ?? 0}</strong><em>${u.exposedSessions ?? 0} 个会话</em></div>
      <div class="usage-step"><span>实际读取正文（条次）</span><strong>${u.retrievedTotal ?? 0}</strong><em>${u.retrievedSessions ?? 0} 个会话 · ${u.usedMemories ?? 0} 条记忆</em></div>
      <div class="usage-step"><span>其中 search_memory 命中</span><strong>${u.searchHitTotal ?? 0}</strong><em>共搜索 ${u.searchesTotal ?? 0} 次 · 零命中 ${u.searchesZeroHit ?? 0} 次</em></div>
    </div>
    <div class="usage-kpi">
      <span><strong>${u.exposedOnly ?? 0}</strong> 只看未取</span>
      <span><strong>${u.neverExposed ?? 0}</strong> 从未暴露</span>
      <span><strong>${u.searchedOnly ?? 0}</strong> 仅搜索命中</span>
      <span><strong>${u.neverUsed ?? 0}</strong> 从未读取</span>
    </div>
    <h3 class="usage-heading">使用最多</h3>
    ${listHtml(topUsed, (x, m) => `读取 ${x.retrievedCount} · 搜索命中 ${x.searchHitCount} · 暴露 ${x.exposedCount} · 热度 ${m.usageScore ?? 0}${x.lastUsedAt ? ` · ${relTime(x.lastUsedAt)}` : ""}`)}
    <h3 class="usage-heading">只看未取（暴露过但从未读取）</h3>
    ${listHtml(exposedOnly, (x) => `暴露 ${x.exposedCount} 次 · 最近暴露 ${relTime(x.exposedLastAt)}`)}
    <h3 class="usage-heading">仅搜索命中（未进入概览）</h3>
    ${listHtml(hiddenUsed, (x) => `读取 ${x.retrievedCount} · 搜索命中 ${x.searchHitCount}${x.lastUsedAt ? ` · ${relTime(x.lastUsedAt)}` : ""}`)}
    <h3 class="usage-heading">最近搜索 <span class="muted small">（最近 ${searches.length} 条）</span></h3>
    ${searchHtml}`;
}

function renderSide() {
  const d = state.data;
  $("#overviewText").textContent = d.stats.overview.text;
  renderUsageTab();

  const runtimeEntries = Object.entries(d.runtime || {});
  const runtimeHtml = runtimeEntries.length
    ? runtimeEntries
        .map(
          ([name, data]) => `
        <div class="runtime-block">
          <h3><code>${esc(name)}</code> <span class="muted small">更新 ${relTime(data.updatedAt)}</span></h3>
          <pre class="code-block">${esc(JSON.stringify(data, null, 2))}</pre>
        </div>`,
        )
        .join("")
    : `<p class="hint">还没有任何运行时上报。插件和 MCP 服务使用新代码并运行过一次后，这里会出现 plugin / mcp 记录。</p>`;
  $("#tab-runtime").innerHTML = `
    <p class="hint">插件与 MCP 进程写入 <code>runtime_status</code> 表的原始记录。插件按 15 秒节流更新，注入发生时立即写入。</p>
    ${runtimeHtml}`;

  const projects = d.projects || [];
  $("#tab-projects").innerHTML = projects.length
    ? `<p class="hint">共 ${projects.length} 个项目（来自 OpenCode 项目库与 projects.json）；切换请用顶部「项目」搜索选择器。</p>` +
      projects
        .map(
          (p) => `
        <div class="project-item ${p.active ? "active" : ""}">
          <div class="project-item-head">
            <div>
              ${p.active ? `<span class="badge blue">当前管理</span>` : `<span class="badge gray">其他项目</span>`}
              ${p.archived ? `<span class="badge gray">已归档</span>` : ""}
              <strong style="margin-left:6px">${esc(p.name || projectBaseName(p) || p.canonical || p.projectId)}</strong>
            </div>
            ${
              p.active
                ? ""
                : `<button type="button" class="btn ghost" data-project="${esc(p.key)}">切换到此项目</button>`
            }
          </div>
          <div class="path">目录: ${esc(p.directory || p.canonical || "—")}</div>
          <div class="path">key: ${esc(p.key)}</div>
          <div class="path">project 记忆: ${p.count ?? 0} 条${p.lastActiveAt ? ` · 最近活动 ${esc(relTime(p.lastActiveAt))}` : ""}</div>
          ${p.gitRoot ? `<div class="path">git: ${esc(p.gitRoot)}</div>` : ""}
          ${p.remote ? `<div class="path">remote: ${esc(p.remote)}</div>` : ""}
          ${p.updatedAt ? `<div class="path">更新: ${esc(fmtAbs(p.updatedAt))}</div>` : ""}
        </div>`,
        )
        .join("")
    : `<p class="hint">还没有可用的项目记录。</p>`;

  const dbg = d.debug || { exists: false, lines: [] };
  $("#tab-debug").innerHTML = `
    <p class="hint">调试日志文件：<code>${esc(dbg.file || "—")}</code>${dbg.exists ? `（${fmtBytes(dbg.size || 0)}，最近 ${dbg.lines.length} 行）` : "（不存在；需要时设置 OPENCODE_MEMORY_DEBUG=1）"}</p>
    ${
      dbg.lines && dbg.lines.length
        ? `<pre class="code-block">${esc(dbg.lines.join("\n"))}</pre>`
        : `<p class="hint">暂无日志行。</p>`
    }`;
}

function renderAll() {
  if (!state.data) return;
  renderHeader();
  renderHealth();
  renderStats();
  renderMemories();
  renderSide();
}

function applyState(next) {
  state.data = next;
  if (next.projectKey && state.projectKey !== next.projectKey) {
    state.projectKey = next.projectKey;
    saveStoredProject(state.projectKey);
  }
  renderAll();
}

async function load(showError) {
  try {
    let data;
    try {
      data = await api(`/api/state${projectQuery()}`);
    } catch (err) {
      if (state.projectKey && /unknown project/i.test(err.message || "")) {
        state.projectKey = "";
        saveStoredProject("");
        data = await api("/api/state");
      } else {
        throw err;
      }
    }
    applyState(data);
  } catch (err) {
    if (showError !== false) toast(err.message || String(err), true);
  }
}

function switchProject(key) {
  const next = String(key || "");
  if (!next || next === state.projectKey) {
    closeProjectMenu();
    return;
  }
  closeProjectMenu();
  state.projectKey = next;
  saveStoredProject(next);
  closeEditor();
  const label = $("#projectTriggerLabel");
  if (label) label.textContent = "切换中…";
  load(true);
}

function findMemory(id) {
  return state.data?.memories.find((m) => m.id === id) || null;
}

function buildScopeOptions(m) {
  const data = state.data || {};
  const projects = data.projects || [];
  const options = [
    {
      value: "global",
      kind: "global",
      title: "global（全局，所有项目可见）",
      shortTitle: "global（全局）",
      directory: "全局作用域 · 所有项目可见",
      searchText: "global 全局 所有项目",
    },
  ];
  const seen = new Set();
  for (const p of projects) {
    const key = p.key;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const name = projectTitle(p);
    options.push({
      value: `project:${key}`,
      kind: "project",
      title: name,
      shortTitle: `project · ${name}${p.archived ? "（已归档）" : ""}`,
      directory: p.directory || key,
      count: p.count ?? 0,
      active: !!p.active,
      archived: !!p.archived,
      lastActiveAt: p.lastActiveAt || p.updatedAt || null,
      projectId: key,
      searchText: `${name}\n${p.directory || ""}\n${key}\n${p.projectId || ""}`,
    });
  }
  const targetKey = m && m.scope === "project" ? m.scopeKey : "";
  if (targetKey && !seen.has(targetKey)) {
    options.push({
      value: `project:${targetKey}`,
      kind: "project",
      title: targetKey,
      shortTitle: `project · ${targetKey}`,
      directory: targetKey,
      count: 0,
      active: false,
      archived: false,
      lastActiveAt: null,
      projectId: targetKey,
      searchText: targetKey,
    });
  }
  return options;
}

function currentScopeOption() {
  return state.scopeOptions.find((o) => o.value === state.scopeValue) || state.scopeOptions[0] || null;
}

function setScopeValue(value) {
  const exists = state.scopeOptions.some((o) => o.value === value);
  state.scopeValue = exists ? value : "global";
  const opt = currentScopeOption();
  const label = $("#scopeTriggerLabel");
  if (label && opt) label.textContent = opt.shortTitle;
  const trigger = $("#scopeTrigger");
  if (trigger && opt) {
    trigger.title = opt.kind === "global" ? opt.directory : `${opt.title}\n${opt.directory}\n${opt.value}`;
  }
}

function filteredScopeOptions() {
  const q = state.scopeSearch.trim().toLowerCase();
  if (!q) return state.scopeOptions;
  return state.scopeOptions.filter((o) =>
    `${o.searchText || ""}\n${o.title || ""}\n${o.value || ""}`.toLowerCase().includes(q),
  );
}

function renderScopeMenu() {
  if (!state.scopeOpen) return;
  const listEl = $("#scopeList");
  const rows = filteredScopeOptions();
  const total = state.scopeOptions.length;
  $("#scopeCount").textContent = rows.length === total ? `共 ${total} 个` : `${rows.length} / ${total} 个`;
  if (rows.length === 0) {
    listEl.innerHTML = `<div class="project-menu-empty">没有匹配的 Scope</div>`;
    state.scopeHighlight = 0;
    return;
  }
  if (state.scopeHighlight >= rows.length) state.scopeHighlight = rows.length - 1;
  if (state.scopeHighlight < 0) state.scopeHighlight = 0;
  listEl.innerHTML = rows
    .map((o, index) => {
      if (o.kind === "global") {
        return `
        <button
          type="button"
          class="project-option ${state.scopeValue === o.value ? "active" : ""} ${index === state.scopeHighlight ? "highlighted" : ""}"
          role="option"
          aria-selected="${state.scopeValue === o.value ? "true" : "false"}"
          data-scope-value="${esc(o.value)}"
          data-index="${index}"
        >
          <div class="project-option-top">
            <span class="project-option-name">${esc(o.title)}</span>
            ${state.scopeValue === o.value ? `<span class="badge blue">当前</span>` : ""}
          </div>
          <div class="project-option-dir">${esc(o.directory)}</div>
          <div class="project-option-meta">任意项目都可读取</div>
        </button>`;
      }
      const tags = [
        state.scopeValue === o.value ? `<span class="badge blue">当前</span>` : "",
        o.active ? `<span class="badge purple">当前项目</span>` : "",
        (o.count ?? 0) > 0 ? `<span class="badge green">${o.count} 条 project 记忆</span>` : "",
        o.archived ? `<span class="badge gray">已归档</span>` : "",
      ].join("");
      const metaParts = [];
      if (!(o.count > 0)) metaParts.push("无 project 记忆");
      if (o.lastActiveAt) metaParts.push(`最近活动 ${relTime(o.lastActiveAt)}`);
      return `
      <button
        type="button"
        class="project-option ${state.scopeValue === o.value ? "active" : ""} ${index === state.scopeHighlight ? "highlighted" : ""}"
        role="option"
        aria-selected="${state.scopeValue === o.value ? "true" : "false"}"
        data-scope-value="${esc(o.value)}"
        data-index="${index}"
        title="${esc(o.value)}"
      >
        <div class="project-option-top">
          <span class="project-option-name">project · ${esc(o.title)}</span>
          ${tags}
        </div>
        <div class="project-option-dir">${esc(o.directory)}</div>
        ${metaParts.length ? `<div class="project-option-meta">${esc(metaParts.join(" · "))}</div>` : ""}
      </button>`;
    })
    .join("");
  listEl.querySelector(".project-option.highlighted")?.scrollIntoView({ block: "nearest" });
}

function openScopeMenu() {
  state.scopeOpen = true;
  state.scopeSearch = "";
  $("#scopeSearch").value = "";
  const rows = state.scopeOptions;
  const selectedIndex = rows.findIndex((o) => o.value === state.scopeValue);
  state.scopeHighlight = selectedIndex >= 0 ? selectedIndex : 0;
  $("#scopeMenu").classList.remove("hidden");
  $("#scopeTrigger").setAttribute("aria-expanded", "true");
  renderScopeMenu();
  $("#scopeSearch").focus();
}

function closeScopeMenu() {
  if (!state.scopeOpen) return;
  state.scopeOpen = false;
  $("#scopeMenu").classList.add("hidden");
  $("#scopeTrigger").setAttribute("aria-expanded", "false");
}

function resetScopePicker(m) {
  state.scopeOptions = buildScopeOptions(m);
  state.scopeOpen = false;
  state.scopeSearch = "";
  $("#scopeMenu").classList.add("hidden");
  $("#scopeTrigger").setAttribute("aria-expanded", "false");
  const initial = m
    ? m.scope === "global"
      ? "global"
      : `project:${m.scopeKey}`
    : state.data?.projectKey
      ? `project:${state.data.projectKey}`
      : "global";
  setScopeValue(initial);
}

function openEditor(id) {
  const editing = id || null;
  state.editing = editing || "new";
  const m = editing ? findMemory(editing) : null;
  if (editing && !m) {
    toast("记忆不存在或已被删除", true);
    return;
  }
  $("#editorTitle").textContent = m ? "编辑记忆" : "新建记忆";
  $("#fId").value = m?.id || "";
  resetScopePicker(m);
  $("#fSource").value = m?.source || "auto";
  $("#fTitle").value = m?.title || "";
  $("#fKeywords").value = m ? m.keywords.join(", ") : "";
  $("#fPinned").checked = !!m?.pinned;
  $("#fContent").value = m?.content || "";
  const mu = usageOf(m);
  const usageText = m
    ? ` · 暴露 ${mu.exposedCount} · 读取 ${mu.retrievedCount} · 搜索命中 ${mu.searchHitCount} · ${mu.lastUsedAt ? `最近使用 ${fmtAbs(mu.lastUsedAt)}` : "尚未被读取"}`
    : "";
  $("#fMeta").textContent = m
    ? `id: ${m.id} · scopeKey: ${m.scopeKey || "—"} · 创建 ${fmtAbs(m.createdAt)} · 更新 ${fmtAbs(m.updatedAt)}${usageText} · 保存时按所选 scope 立即移动到 global 或对应项目`
    : `默认写入当前项目（${state.data?.projectDir || "—"}）；可在 Scope 里直接选择 global 或其他 project。`;
  $("#deleteBtn").classList.toggle("hidden", !m);
  $("#drawer").classList.remove("hidden");
  $("#drawerBackdrop").classList.remove("hidden");
  document.body.style.overflow = "hidden";
  setTimeout(() => $("#fTitle").focus(), 20);
}

function closeEditor() {
  state.editing = null;
  closeScopeMenu();
  $("#drawer").classList.add("hidden");
  $("#drawerBackdrop").classList.add("hidden");
  document.body.style.overflow = "";
}

async function saveEditor(event) {
  event.preventDefault();
  const id = $("#fId").value.trim();
  const scopeValue = state.scopeValue || "global";
  const isGlobal = scopeValue === "global";
  const payload = {
    title: $("#fTitle").value,
    content: $("#fContent").value,
    keywords: $("#fKeywords").value,
    scope: isGlobal ? "global" : "project",
    scopeKey: isGlobal ? "" : scopeValue.replace(/^project:/, ""),
    source: $("#fSource").value,
    pinned: $("#fPinned").checked,
  };
  const saveBtn = $("#saveBtn");
  saveBtn.disabled = true;
  try {
    let res;
    if (id) {
      res = await api(`/api/memories/${encodeURIComponent(id)}${projectQuery()}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    } else {
      res = await api(`/api/memories${projectQuery()}`, { method: "POST", body: JSON.stringify(payload) });
    }
    applyState(res.state);
    closeEditor();
    toast(res.result?.message || "已保存");
  } catch (err) {
    toast(err.message || String(err), true);
  } finally {
    saveBtn.disabled = false;
  }
}

async function togglePin(id) {
  const m = findMemory(id);
  if (!m) return;
  try {
    const res = await api(`/api/memories/${encodeURIComponent(id)}${projectQuery()}`, {
      method: "PUT",
      body: JSON.stringify({ pinned: !m.pinned }),
    });
    applyState(res.state);
    toast(!m.pinned ? `已置顶「${m.title}」` : `已取消置顶「${m.title}」`);
  } catch (err) {
    toast(err.message || String(err), true);
  }
}

async function deleteMemory(id) {
  const m = findMemory(id);
  if (!m) return;
  if (!window.confirm(`确定删除「${m.title}」吗？\n此操作不可撤销。`)) return;
  try {
    const res = await api(`/api/memories/${encodeURIComponent(id)}${projectQuery()}`, { method: "DELETE" });
    applyState(res.state);
    if (state.editing === id) closeEditor();
    toast(res.result?.message || "已删除");
  } catch (err) {
    toast(err.message || String(err), true);
  }
}

function bindEvents() {
  $("#refreshBtn").addEventListener("click", () => load(true));
  $("#projectTrigger").addEventListener("click", () => {
    if (state.projectOpen) closeProjectMenu();
    else openProjectMenu();
  });
  $("#projectTrigger").addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!state.projectOpen) openProjectMenu();
    }
  });
  $("#projectSearch").addEventListener("input", (event) => {
    state.projectSearch = event.target.value;
    state.projectHighlight = 0;
    renderProjectMenu();
  });
  $("#projectSearch").addEventListener("keydown", (event) => {
    const rows = filteredProjects();
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (rows.length) {
        state.projectHighlight = (state.projectHighlight + 1) % rows.length;
        renderProjectMenu();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length) {
        state.projectHighlight = (state.projectHighlight - 1 + rows.length) % rows.length;
        renderProjectMenu();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      const picked = rows[state.projectHighlight];
      if (picked) switchProject(picked.key);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeProjectMenu();
      $("#projectTrigger").focus();
    }
  });
  $("#projectList").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-project-key]");
    if (btn) switchProject(btn.dataset.projectKey);
  });
  $("#projectList").addEventListener("mousemove", (event) => {
    const btn = event.target.closest("button[data-project-key]");
    if (!btn) return;
    const index = Number(btn.dataset.index);
    if (Number.isFinite(index) && index !== state.projectHighlight) {
      state.projectHighlight = index;
      for (const el of $("#projectList").querySelectorAll(".project-option")) {
        el.classList.toggle("highlighted", Number(el.dataset.index) === index);
      }
    }
  });
  document.addEventListener("click", (event) => {
    if (state.projectOpen && !event.target.closest("#projectPicker")) closeProjectMenu();
    if (state.scopeOpen && !event.target.closest("#scopePicker")) closeScopeMenu();
  });
  $("#scopeTrigger").addEventListener("click", () => {
    if (state.scopeOpen) closeScopeMenu();
    else openScopeMenu();
  });
  $("#scopeTrigger").addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!state.scopeOpen) openScopeMenu();
    }
  });
  $("#scopeSearch").addEventListener("input", (event) => {
    state.scopeSearch = event.target.value;
    state.scopeHighlight = 0;
    renderScopeMenu();
  });
  $("#scopeSearch").addEventListener("keydown", (event) => {
    const rows = filteredScopeOptions();
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (rows.length) {
        state.scopeHighlight = (state.scopeHighlight + 1) % rows.length;
        renderScopeMenu();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length) {
        state.scopeHighlight = (state.scopeHighlight - 1 + rows.length) % rows.length;
        renderScopeMenu();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      const picked = rows[state.scopeHighlight];
      if (picked) {
        setScopeValue(picked.value);
        closeScopeMenu();
        $("#scopeTrigger").focus();
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeScopeMenu();
      $("#scopeTrigger").focus();
    }
  });
  $("#scopeList").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-scope-value]");
    if (!btn) return;
    setScopeValue(btn.dataset.scopeValue);
    closeScopeMenu();
    $("#scopeTrigger").focus();
  });
  $("#scopeList").addEventListener("mousemove", (event) => {
    const btn = event.target.closest("button[data-scope-value]");
    if (!btn) return;
    const index = Number(btn.dataset.index);
    if (Number.isFinite(index) && index !== state.scopeHighlight) {
      state.scopeHighlight = index;
      for (const el of $("#scopeList").querySelectorAll(".project-option")) {
        el.classList.toggle("highlighted", Number(el.dataset.index) === index);
      }
    }
  });
  $("#tab-projects").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-project]");
    if (btn) switchProject(btn.dataset.project);
  });
  $("#newBtn").addEventListener("click", () => openEditor(null));
  $("#closeDrawer").addEventListener("click", closeEditor);
  $("#cancelBtn").addEventListener("click", closeEditor);
  $("#drawerBackdrop").addEventListener("click", closeEditor);
  $("#memoryForm").addEventListener("submit", saveEditor);
  $("#deleteBtn").addEventListener("click", () => {
    if ($("#fId").value) deleteMemory($("#fId").value);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (state.scopeOpen) {
      closeScopeMenu();
      $("#scopeTrigger").focus();
      return;
    }
    if (!$("#drawer").classList.contains("hidden")) closeEditor();
  });

  $("#searchInput").addEventListener("input", (event) => {
    state.filters.q = event.target.value;
    renderMemories();
  });
  $("#sourceFilter").addEventListener("change", (event) => {
    state.filters.source = event.target.value;
    renderMemories();
  });
  $("#pinFilter").addEventListener("change", (event) => {
    state.filters.pin = event.target.value;
    renderMemories();
  });
  $("#usageFilter").addEventListener("change", (event) => {
    state.filters.usage = event.target.value;
    renderMemories();
  });
  $("#sortSelect").addEventListener("change", (event) => {
    state.filters.sort = event.target.value;
    renderMemories();
  });
  $("#scopeFilter").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-scope]");
    if (!btn) return;
    state.filters.scope = btn.dataset.scope;
    for (const b of $("#scopeFilter").querySelectorAll("button")) {
      b.classList.toggle("active", b === btn);
    }
    renderMemories();
  });

  $("#tab-usage").addEventListener("click", (event) => {
    const row = event.target.closest("[data-usage-edit]");
    if (row) openEditor(row.dataset.usageEdit);
  });

  $("#memoryList").addEventListener("click", (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) return;
    const id = target.dataset.id;
    const action = target.dataset.action;
    if (action === "edit") openEditor(id);
    else if (action === "pin") togglePin(id);
    else if (action === "delete") deleteMemory(id);
  });

  $("#sideTabs").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-tab]");
    if (!btn) return;
    const tab = btn.dataset.tab;
    for (const b of $("#sideTabs").querySelectorAll("button")) {
      b.classList.toggle("active", b === btn);
    }
    for (const pane of document.querySelectorAll(".tab-pane")) {
      pane.classList.toggle("hidden", pane.id !== `tab-${tab}`);
    }
  });
}

bindEvents();
load(true);
setInterval(() => {
  if (!document.hidden) load(false);
}, 15000);
