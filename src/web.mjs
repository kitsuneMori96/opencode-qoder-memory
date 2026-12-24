#!/usr/bin/env node
// Local management web server for opencode-qoder-memory.
// Zero runtime dependencies: node:http + SQLite store + static assets in web/.

import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";

import { renderOverview, SERVER_VERSION } from "./contract.mjs";
import {
  MemoryError,
  MemoryStore,
  memoryUsageScore,
  normalizeProjectKey,
  readProjectMapping,
} from "./store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, "..", "web");

const ASSET_ROUTES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/style.css", { file: "style.css", type: "text/css; charset=utf-8" }],
]);

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

function sendText(res, status, text, type = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error("request body too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const err = new Error("invalid JSON body");
    err.statusCode = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error("JSON body must be an object");
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function stateByAge(iso, now, activeMs = DAY, idleMs = 7 * DAY) {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "unknown";
  const age = Math.max(0, now - t);
  if (age < activeMs) return "active";
  if (age < idleMs) return "idle";
  return "stale";
}

function summarizePlugin(runtime, overviewVersion, now) {
  const p = runtime.plugin;
  if (!p) {
    return {
      state: "missing",
      label: "未检测到插件上报",
      hint: "确认插件已加载并执行一次对话；升级后需 opencode reload 才会开始上报。",
    };
  }
  const state = p.lastHookAt ? stateByAge(p.lastHookAt, now) : "loaded";
  const labels = {
    active: "活跃",
    idle: "近期不活跃",
    stale: "较久未活动",
    loaded: "已加载，尚未注入",
  };
  const lastVersion = p.lastOverviewVersion == null ? null : String(p.lastOverviewVersion);
  return {
    state,
    label: labels[state] || state,
    startedAt: p.startedAt ?? null,
    lastHookAt: p.lastHookAt ?? null,
    lastInjectAt: p.lastInjectAt ?? null,
    hooks: Number(p.hooks ?? 0),
    injections: Number(p.injections ?? 0),
    sessions: Number(p.sessions ?? 0),
    errors: Number(p.errors ?? 0),
    lastError: p.lastError ?? null,
    lastErrorAt: p.lastErrorAt ?? null,
    projectDir: p.projectDir ?? null,
    projectKey: p.projectKey ?? null,
    pid: p.pid ?? null,
    lastOverviewVersion: lastVersion,
    overviewVersion: String(overviewVersion),
    overviewInSync: lastVersion != null && lastVersion === String(overviewVersion),
  };
}

function summarizeMcp(runtime, now) {
  const m = runtime.mcp;
  if (!m) {
    return {
      state: "missing",
      label: "未检测到 MCP 运行记录",
      hint: "MCP 服务尚未启动，或在旧版本下运行。",
    };
  }
  const state = m.lastCallAt ? stateByAge(m.lastCallAt, now) : "started";
  const labels = {
    active: "活跃",
    idle: "近期不活跃",
    stale: "较久未活动",
    started: "已启动，尚无工具调用",
  };
  const calls = m.calls && typeof m.calls === "object" ? m.calls : {};
  const byTool = calls.byTool && typeof calls.byTool === "object" ? calls.byTool : {};
  return {
    state,
    label: labels[state] || state,
    startedAt: m.startedAt ?? null,
    lastCallAt: m.lastCallAt ?? null,
    lastTool: m.lastTool ?? null,
    callsTotal: Number(calls.total ?? 0),
    callsByTool: byTool,
    errors: Number(m.errors ?? 0),
    lastError: m.lastError ?? null,
    lastErrorAt: m.lastErrorAt ?? null,
    pid: m.pid ?? null,
  };
}

function readDebugTail(home, maxLines = 30) {
  const file = process.env.OPENCODE_MEMORY_DEBUG_FILE || path.join(home, "debug.log");
  if (!existsSync(file)) return { file, exists: false, lines: [] };
  try {
    const st = statSync(file);
    const size = Math.min(st.size, 64 * 1024);
    const text = readFileSync(file, "utf8");
    const slice = size < st.size ? text.slice(-size) : text;
    const lines = slice.split(/\r?\n/).filter(Boolean).slice(-maxLines);
    return { file, exists: true, size: st.size, lines };
  } catch {
    return { file, exists: false, lines: [] };
  }
}

function fileSize(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function buildStats(store, overview, memories, now) {
  const global = memories.filter((m) => m.scope === "global");
  const project = memories.filter((m) => m.scope === "project");
  const source = { user: 0, auto: 0 };
  const pinned = { global: 0, project: 0 };
  let contentChars = 0;
  let largest = null;
  let updatedAt = null;
  let recent7d = 0;
  for (const m of memories) {
    if (m.source === "user") source.user += 1;
    else source.auto += 1;
    if (m.pinned) pinned[m.scope] += 1;
    const chars = String(m.content ?? "").length;
    contentChars += chars;
    if (!largest || chars > largest.chars) largest = { id: m.id, title: m.title, chars };
    if (m.updatedAt && (!updatedAt || m.updatedAt > updatedAt)) updatedAt = m.updatedAt;
    const t = Date.parse(m.updatedAt);
    if (Number.isFinite(t) && now - t <= 7 * DAY) recent7d += 1;
  }
  const hiddenGlobal = Math.max(0, overview.scopeCounts.global - overview.global.length);
  const hiddenProject = Math.max(0, overview.scopeCounts.project - overview.project.length);
  const dbSizeBytes =
    fileSize(store.dbPath) + fileSize(`${store.dbPath}-wal`) + fileSize(`${store.dbPath}-shm`);
  return {
    home: store.home,
    dbPath: store.dbPath,
    projectDir: store.projectDir,
    projectKey: store.projectKey,
    dbSizeBytes,
    contentChars,
    avgContentChars: memories.length ? Math.round(contentChars / memories.length) : 0,
    largest,
    updatedAt,
    recent7d,
    counts: {
      total: memories.length,
      global: global.length,
      project: project.length,
      pinnedGlobal: pinned.global,
      pinnedProject: pinned.project,
      user: source.user,
      auto: source.auto,
      hiddenGlobal,
      hiddenProject,
      hidden: hiddenGlobal + hiddenProject,
    },
    overview: {
      version: String(store.getOverviewVersion()),
      included: overview.included,
      total: overview.total,
      truncated: overview.truncated,
      budget: store.overviewBudget,
      limit: store.overviewLimit,
      tidyHidden: store.tidyHidden,
      tidyPinned: store.tidyPinned,
      tidy: overview.tidy,
      text: renderOverview(store, overview),
    },
  };
}

function projectScopeCounts(store) {
  const counts = new Map();
  try {
    const rows = store.db
      .prepare("SELECT scope_key AS key, COUNT(*) AS n FROM memories WHERE scope = 'project' GROUP BY scope_key")
      .all();
    for (const row of rows) counts.set(String(row.key || ""), Number(row.n || 0));
  } catch {
    // Counts are cosmetic; ignore if the database is unavailable.
  }
  return counts;
}

function opencodeDbFile(home, env = process.env) {
  if (env.OPENCODE_DB_PATH) return env.OPENCODE_DB_PATH;
  if (env.OPENCODE_MEMORY_DB_PATH) return env.OPENCODE_MEMORY_DB_PATH;
  return path.join(path.dirname(home), "opencode.db");
}

function isoFromEpochMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  try {
    return new Date(n).toISOString();
  } catch {
    return null;
  }
}

// OpenCode stores the authoritative project list (worktree + activity times)
// in its own SQLite database: <opencode-home>/opencode.db table `project`.
function readOpencodeProjects(home, env = process.env) {
  const file = opencodeDbFile(home, env);
  if (!existsSync(file)) return [];
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000");
    return db
      .prepare(
        "SELECT id, worktree, name, time_created, time_updated, time_active, time_archived FROM project ORDER BY id",
      )
      .all()
      .filter((r) => r && r.id && r.id !== "global")
      .map((r) => ({
        projectId: String(r.id),
        directory: String(r.worktree || r.id).replace(/\\/g, "/"),
        name: r.name ? String(r.name) : null,
        createdAt: isoFromEpochMs(r.time_created),
        timeUpdated: isoFromEpochMs(r.time_updated),
        lastActiveAt: isoFromEpochMs(r.time_active) || isoFromEpochMs(r.time_updated),
        archived: !!r.time_archived,
        archivedAt: isoFromEpochMs(r.time_archived),
      }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function listProjects(store, selectedKey, defaultStore) {
  const mapping = readProjectMapping(store.home);
  const counts = projectScopeCounts(store);
  const byKey = new Map();
  const addProject = (entry) => {
    if (!entry || !entry.key) return;
    const prev = byKey.get(entry.key);
    if (!prev) {
      byKey.set(entry.key, { ...entry });
      return;
    }
    byKey.set(entry.key, {
      key: prev.key,
      projectId: prev.projectId || entry.projectId || null,
      directory: prev.directory || entry.directory || "",
      canonical: prev.canonical || entry.canonical || "",
      name: prev.name || entry.name || null,
      gitRoot: prev.gitRoot || entry.gitRoot || null,
      remote: prev.remote || entry.remote || null,
      updatedAt: prev.updatedAt || entry.updatedAt || null,
      lastActiveAt: prev.lastActiveAt || entry.lastActiveAt || null,
      archived: prev.archived || entry.archived || false,
      archivedAt: prev.archivedAt || entry.archivedAt || null,
      source: prev.source || entry.source || null,
      unregistered: prev.unregistered && entry.unregistered,
    });
  };
  for (const p of readOpencodeProjects(store.home, store.env)) {
    addProject({
      key: `id:${p.projectId}`,
      projectId: p.projectId,
      directory: p.directory,
      canonical: "",
      name: p.name,
      gitRoot: null,
      remote: null,
      updatedAt: p.timeUpdated,
      lastActiveAt: p.lastActiveAt,
      archived: p.archived,
      archivedAt: p.archivedAt,
      source: "opencode",
      unregistered: false,
    });
  }
  for (const entry of Object.values(mapping)) {
    if (!entry || !entry.projectId) continue;
    addProject({
      key: `id:${entry.projectId}`,
      projectId: String(entry.projectId),
      directory: entry.directory || entry.canonical || "",
      canonical: entry.canonical || "",
      name: null,
      gitRoot: entry.gitRoot || null,
      remote: entry.remote || null,
      updatedAt: entry.updatedAt || null,
      lastActiveAt: null,
      archived: false,
      archivedAt: null,
      source: "mapping",
      unregistered: false,
    });
  }
  for (const s of [store, defaultStore]) {
    if (!s) continue;
    addProject({
      key: s.projectKey,
      projectId: s.projectId || (s.projectKey.startsWith("id:") ? s.projectKey.slice(3) : null),
      directory: s.projectDir || "",
      canonical: "",
      name: null,
      gitRoot: s.gitRoot || null,
      remote: s.gitRemote || null,
      updatedAt: null,
      lastActiveAt: null,
      archived: false,
      archivedAt: null,
      source: "store",
      unregistered: !mapping[String(s.projectDir || "").toLowerCase().replace(/\\/g, "/")],
    });
  }
  for (const [key, n] of counts) {
    if (!key || byKey.has(key)) continue;
    addProject({
      key,
      projectId: key.startsWith("id:") ? key.slice(3) : null,
      directory: key,
      canonical: "",
      name: null,
      gitRoot: null,
      remote: null,
      updatedAt: null,
      lastActiveAt: null,
      archived: false,
      archivedAt: null,
      source: "memory",
      unregistered: true,
    });
  }
  return [...byKey.values()]
    .map((p) => ({
      ...p,
      name: p.name || null,
      archived: !!p.archived,
      count: counts.get(p.key) ?? 0,
      active: p.key === selectedKey,
    }))
    .sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        Number(a.archived) - Number(b.archived) ||
        Number(b.count > 0) - Number(a.count > 0) ||
        String(b.lastActiveAt || b.updatedAt || "").localeCompare(String(a.lastActiveAt || a.updatedAt || "")) ||
        String(a.directory).localeCompare(String(b.directory)),
    );
}

function findProjectSelection(store, raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (value === store.projectKey) {
    return { key: store.projectKey, directory: store.projectDir, projectId: store.projectId || null };
  }
  const mapping = readProjectMapping(store.home);
  const bare = value.startsWith("id:") ? value.slice(3) : value;
  const lowered = value.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  const dirCandidates = new Set([lowered]);
  try {
    dirCandidates.add(normalizeProjectKey(value));
  } catch {
    // keep literal candidate
  }
  for (const [mapKey, entry] of Object.entries(mapping)) {
    if (!entry || !entry.projectId) continue;
    const id = String(entry.projectId);
    const dirs = [mapKey, entry.directory, entry.canonical, entry.gitRoot]
      .filter(Boolean)
      .map((v) => String(v).toLowerCase().replace(/\\/g, "/").replace(/\/+$/, ""));
    if (value === `id:${id}` || bare === id || dirs.some((d) => dirCandidates.has(d))) {
      return {
        key: `id:${id}`,
        directory: entry.directory || entry.canonical || entry.gitRoot || `id:${id}`,
        projectId: id,
      };
    }
  }
  for (const project of readOpencodeProjects(store.home, store.env)) {
    const id = String(project.projectId);
    const dirNorm = String(project.directory || "")
      .toLowerCase()
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (value === `id:${id}` || bare === id || (dirNorm && dirCandidates.has(dirNorm))) {
      return {
        key: `id:${id}`,
        directory: project.directory || `id:${id}`,
        projectId: id,
      };
    }
  }
  try {
    const exists = store.db
      .prepare("SELECT 1 AS ok FROM memories WHERE scope = 'project' AND scope_key = ? LIMIT 1")
      .get(value);
    if (exists) {
      return {
        key: value,
        directory: value,
        projectId: value.startsWith("id:") ? value.slice(3) : null,
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function createProjectStorePool(defaultStore) {
  const extras = new Map();
  return {
    get(selection) {
      if (!selection || selection.key === defaultStore.projectKey) return defaultStore;
      let s = extras.get(selection.key);
      if (!s) {
        s = new MemoryStore({
          home: defaultStore.home,
          dbPath: defaultStore.dbPath,
          env: defaultStore.env,
          projectDir: selection.directory || selection.key,
          projectKey: selection.key,
          projectId: selection.projectId || undefined,
          registerProject: false,
        });
        extras.set(selection.key, s);
      }
      return s;
    },
    closeAll() {
      for (const s of extras.values()) {
        try {
          s.close();
        } catch {
          // ignore
        }
      }
      extras.clear();
    },
  };
}

function emptyUsage() {
  return {
    exposedCount: 0,
    exposedLastAt: null,
    retrievedCount: 0,
    retrievedLastAt: null,
    searchHitCount: 0,
    lastUsedAt: null,
    exposedSessions: 0,
    retrievedSessions: 0,
    updatedAt: null,
  };
}

function buildUsageState(store, memories) {
  let usageMap = new Map();
  try {
    usageMap = store.getMemoryUsage?.() ?? new Map();
  } catch {
    usageMap = new Map();
  }
  const attached = memories.map((m) => {
    const found = usageMap.get(m.id);
    const usage = found ? { ...emptyUsage(), ...found } : emptyUsage();
    return { ...m, usage, usageScore: memoryUsageScore(usage) };
  });
  let exposedTotal = 0;
  let retrievedTotal = 0;
  let searchHitTotal = 0;
  let used = 0;
  let exposedOnly = 0;
  let neverExposed = 0;
  let searchedOnly = 0;
  for (const m of attached) {
    const u = m.usage;
    exposedTotal += u.exposedCount;
    retrievedTotal += u.retrievedCount;
    searchHitTotal += u.searchHitCount;
    if (u.retrievedCount > 0) used += 1;
    if (u.exposedCount > 0 && u.retrievedCount === 0) exposedOnly += 1;
    if (u.exposedCount === 0) neverExposed += 1;
    if (u.exposedCount === 0 && u.searchHitCount > 0) searchedOnly += 1;
  }
  let counters = { sessions: { exposed: 0, retrieved: 0 }, searches: { total: 0, zeroHit: 0 } };
  let recentSearches = [];
  try {
    counters = store.getUsageCounters?.() ?? counters;
  } catch {
    // counters are cosmetic
  }
  try {
    recentSearches = store.listRecentSearches?.(20) ?? [];
  } catch {
    recentSearches = [];
  }
  return {
    memories: attached,
    usage: {
      summary: {
        total: attached.length,
        exposedTotal,
        retrievedTotal,
        searchHitTotal,
        usedMemories: used,
        exposedOnly,
        neverUsed: attached.length - used,
        neverExposed,
        searchedOnly,
        exposedSessions: counters.sessions.exposed,
        retrievedSessions: counters.sessions.retrieved,
        searchesTotal: counters.searches.total,
        searchesZeroHit: counters.searches.zeroHit,
      },
      recentSearches,
    },
  };
}

export function buildState(store, options = {}) {
  const now = Date.now();
  const overview = store.getOverview();
  const usageState = buildUsageState(store, store.listMemories());
  const memories = usageState.memories;
  const runtime = store.listRuntimeStatus();
  const stats = buildStats(store, overview, memories, now);
  const overviewVersion = stats.overview.version;
  const plugin = summarizePlugin(runtime, overviewVersion, now);
  const mcp = summarizeMcp(runtime, now);
  const overviewHealth = {
    state: overview.truncated || overview.tidy ? "warn" : "ok",
    hidden: stats.counts.hidden,
    truncated: overview.truncated,
    tidy: overview.tidy,
  };
  const defaultStore = options.defaultStore || store;
  return {
    generatedAt: new Date(now).toISOString(),
    version: SERVER_VERSION,
    projectDir: store.projectDir,
    projectKey: store.projectKey,
    defaultProjectKey: defaultStore.projectKey,
    overviewVersion,
    stats,
    memories,
    usage: usageState.usage,
    projects: listProjects(store, store.projectKey, defaultStore),
    runtime,
    health: { plugin, mcp, overview: overviewHealth },
    debug: readDebugTail(store.home),
  };
}

function memoryIdFromPath(pathname) {
  const match = /^\/api\/memories\/([^/]+)$/.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function createMemoryWebServer(store) {
  const pool = createProjectStorePool(store);
  const stateFor = (activeStore) => buildState(activeStore, { defaultStore: store });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = url.pathname;
      const method = req.method || "GET";

      if (method === "GET" && ASSET_ROUTES.has(pathname)) {
        const asset = ASSET_ROUTES.get(pathname);
        try {
          const text = readFileSync(path.join(WEB_DIR, asset.file), "utf8");
          sendText(res, 200, text, asset.type);
        } catch {
          sendText(res, 404, "asset not found");
        }
        return;
      }

      if (!pathname.startsWith("/api/")) {
        sendText(res, 404, "not found");
        return;
      }

      const rawProject = url.searchParams.get("project") || req.headers["x-memory-project"] || "";
      let activeStore = store;
      if (String(rawProject).trim()) {
        const selection = findProjectSelection(store, rawProject);
        if (!selection) {
          sendJson(res, 400, { error: `unknown project: ${rawProject}` });
          return;
        }
        activeStore = pool.get(selection);
      }

      if (method === "GET" && pathname === "/api/state") {
        sendJson(res, 200, stateFor(activeStore));
        return;
      }

      if (pathname === "/api/memories" && method === "POST") {
        if (!sameOrigin(req)) {
          sendJson(res, 403, { error: "cross-origin request rejected" });
          return;
        }
        if (!String(req.headers["content-type"] || "").toLowerCase().includes("application/json")) {
          sendJson(res, 415, { error: "Content-Type must be application/json" });
          return;
        }
        const body = await readJsonBody(req);
        const result = activeStore.createMemory({
          title: body.title,
          content: body.content,
          keywords: body.keywords,
          scope: body.scope,
          scopeKey: body.scopeKey,
          source: body.source,
          pinned: body.pinned,
        });
        sendJson(res, 201, { ok: true, result, state: stateFor(activeStore) });
        return;
      }

      const id = memoryIdFromPath(pathname);
      if (id && method === "PUT") {
        if (!sameOrigin(req)) {
          sendJson(res, 403, { error: "cross-origin request rejected" });
          return;
        }
        if (!String(req.headers["content-type"] || "").toLowerCase().includes("application/json")) {
          sendJson(res, 415, { error: "Content-Type must be application/json" });
          return;
        }
        const body = await readJsonBody(req);
        const result = activeStore.updateMemory({
          id,
          title: body.title,
          content: body.content,
          keywords: body.keywords,
          scope: body.scope,
          scopeKey: body.scopeKey,
          source: body.source,
          pinned: body.pinned,
        });
        sendJson(res, 200, { ok: true, result, state: stateFor(activeStore) });
        return;
      }

      if (id && method === "DELETE") {
        if (!sameOrigin(req)) {
          sendJson(res, 403, { error: "cross-origin request rejected" });
          return;
        }
        const result = activeStore.deleteMemory({ id });
        sendJson(res, 200, { ok: true, result, state: stateFor(activeStore) });
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const status = err?.statusCode || (err instanceof MemoryError ? 400 : 500);
      if (status >= 500) console.error("[opencode-memory-web]", err);
      const message =
        err instanceof MemoryError || err?.statusCode ? String(err.message || err) : "internal error";
      sendJson(res, status, { error: message });
    }
  });
  server.on("close", () => pool.closeAll());
  return server;
}

export function startMemoryWebServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const port = Number.isFinite(Number(options.port)) ? Number(options.port) : 8788;
  const store = options.store || new MemoryStore(options);
  const server = createMemoryWebServer(store);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      resolve({
        server,
        store,
        host,
        port: actualPort,
        url: `http://${displayHost}:${actualPort}/`,
        close: () =>
          new Promise((done) => {
            server.close(() => {
              store.close();
              done();
            });
          }),
      });
    });
  });
}

function isMainModule() {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].startsWith("--")) {
      const key = args[i].slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) flags[key] = true;
      else {
        flags[key] = next;
        i += 1;
      }
    }
  }
  const host =
    typeof flags.host === "string" ? flags.host : process.env.OPENCODE_MEMORY_WEB_HOST || "127.0.0.1";
  const envPort = Number(process.env.OPENCODE_MEMORY_WEB_PORT);
  const port =
    typeof flags.port === "string" ? Number(flags.port) : Number.isFinite(envPort) && envPort > 0 ? envPort : 8788;
  startMemoryWebServer({
    host,
    port,
    home: typeof flags.home === "string" ? flags.home : undefined,
    projectDir: typeof flags.project === "string" ? flags.project : undefined,
  })
    .then((handle) => {
      console.log(`opencode-memory web: ${handle.url}`);
      console.log(`project: ${handle.store.projectDir} (${handle.store.projectKey})`);
      console.log("Ctrl+C to stop");
      const stop = () => {
        handle.close().then(() => process.exit(0));
        setTimeout(() => process.exit(0), 2000).unref();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((err) => {
      console.error(`opencode-memory web failed: ${err?.message ?? err}`);
      process.exit(1);
    });
}
