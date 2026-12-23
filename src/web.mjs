#!/usr/bin/env node
// Local management web server for opencode-qoder-memory.
// Zero runtime dependencies: node:http + SQLite store + static assets in web/.

import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";

import { renderOverview, SERVER_VERSION } from "./contract.mjs";
import { MemoryError, MemoryStore, readProjectMapping } from "./store.mjs";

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

function buildProjects(store) {
  const mapping = readProjectMapping(store.home);
  const activeKey = store.projectKey;
  return Object.values(mapping)
    .filter((entry) => entry && entry.projectId)
    .map((entry) => ({
      projectId: entry.projectId,
      directory: entry.directory || "",
      canonical: entry.canonical || "",
      gitRoot: entry.gitRoot || null,
      remote: entry.remote || null,
      updatedAt: entry.updatedAt || null,
      active: activeKey === `id:${entry.projectId}`,
    }))
    .sort((a, b) => Number(b.active) - Number(a.active) || String(a.directory).localeCompare(String(b.directory)));
}

export function buildState(store) {
  const now = Date.now();
  const overview = store.getOverview();
  const memories = store.listMemories();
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
  return {
    generatedAt: new Date(now).toISOString(),
    version: SERVER_VERSION,
    projectDir: store.projectDir,
    projectKey: store.projectKey,
    overviewVersion,
    stats,
    memories,
    projects: buildProjects(store),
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
  return createServer(async (req, res) => {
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

      if (method === "GET" && pathname === "/api/state") {
        sendJson(res, 200, buildState(store));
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
        const result = store.createMemory({
          title: body.title,
          content: body.content,
          keywords: body.keywords,
          scope: body.scope,
          source: body.source,
          pinned: body.pinned,
        });
        sendJson(res, 201, { ok: true, result, state: buildState(store) });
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
        const result = store.updateMemory({
          id,
          title: body.title,
          content: body.content,
          keywords: body.keywords,
          source: body.source,
          pinned: body.pinned,
        });
        sendJson(res, 200, { ok: true, result, state: buildState(store) });
        return;
      }

      if (id && method === "DELETE") {
        if (!sameOrigin(req)) {
          sendJson(res, 403, { error: "cross-origin request rejected" });
          return;
        }
        const result = store.deleteMemory({ id });
        sendJson(res, 200, { ok: true, result, state: buildState(store) });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      sendText(res, 404, "not found");
    } catch (err) {
      const status = err?.statusCode || (err instanceof MemoryError ? 400 : 500);
      if (status >= 500) console.error("[opencode-memory-web]", err);
      const message =
        err instanceof MemoryError || err?.statusCode ? String(err.message || err) : "internal error";
      sendJson(res, status, { error: message });
    }
  });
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
