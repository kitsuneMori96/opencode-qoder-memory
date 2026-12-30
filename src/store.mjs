// SQLite-backed memory store for opencode-qoder-memory (v3 minimal core).
// Uses Node's built-in node:sqlite + FTS5. No embeddings, no mirror, no
// categories, no short-term store and no LLM reflection.

import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  analyzeQueryTokens,
  analyzeTokens,
  buildMatchQuery,
  buildSearchText,
  oneLine,
  splitKeywords,
} from "./text.mjs";

export class MemoryError extends Error {
  constructor(message, code = "MEMORY_ERROR") {
    super(message);
    this.name = "MemoryError";
    this.code = code;
  }
}

const MEMORIES_TABLE = (name = "memories") => `
CREATE TABLE IF NOT EXISTS ${name} (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK(scope IN ('global','project')),
  scope_key TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'auto' CHECK(source IN ('user','auto')),
  pinned INTEGER NOT NULL DEFAULT 0,
  search_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;

const SCHEMA = `
${MEMORIES_TABLE("memories")}
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_title
  ON memories(scope, scope_key, lower(title));
CREATE INDEX IF NOT EXISTS idx_memories_scope
  ON memories(scope, scope_key);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  search_text,
  content='memories',
  content_rowid='rowid',
  tokenize='unicode61'
);
DROP TRIGGER IF EXISTS memories_ai;
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;
DROP TRIGGER IF EXISTS memories_ad;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
END;
DROP TRIGGER IF EXISTS memories_au;
CREATE TRIGGER memories_au AFTER UPDATE OF search_text ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
  INSERT INTO memories_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_status (
  component TEXT PRIMARY KEY,
  data TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_usage (
  memory_id TEXT PRIMARY KEY,
  exposed_count INTEGER NOT NULL DEFAULT 0,
  exposed_last_at TEXT,
  retrieved_count INTEGER NOT NULL DEFAULT 0,
  retrieved_last_at TEXT,
  search_hit_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_usage_sessions (
  memory_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  session_id TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  last_at TEXT NOT NULL,
  PRIMARY KEY (memory_id, kind, session_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_usage_sessions_kind
  ON memory_usage_sessions(kind, session_id);

CREATE TABLE IF NOT EXISTS active_sessions (
  session_id TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_active_sessions_project
  ON active_sessions(project_key, last_seen_at);

CREATE TABLE IF NOT EXISTS memory_search_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  memory_ids TEXT NOT NULL DEFAULT '',
  project_key TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  created_at TEXT NOT NULL
);
`;

function nowIso() {
  return new Date().toISOString();
}

// Usage score used for ranking: retrieving a memory body is a stronger signal
// than a search hit. Exposure alone (title in the overview) is deliberately
// excluded so the overview ordering does not reinforce itself.
const USAGE_SCORE_SQL = (alias = "u") =>
  `(COALESCE(${alias}.retrieved_count, 0) * 3 + COALESCE(${alias}.search_hit_count, 0) * 2)`;

export function memoryUsageScore(usage) {
  const retrieved = Number(usage?.retrievedCount ?? 0);
  const searchHits = Number(usage?.searchHitCount ?? 0);
  return (Number.isFinite(retrieved) ? retrieved : 0) * 3 + (Number.isFinite(searchHits) ? searchHits : 0) * 2;
}

function newId(prefix) {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function normalizeSourceInput(value) {
  if (value == null) return null;
  const source = String(value).trim().toLowerCase();
  return source || null;
}

function normalizePathForLookup(dir) {
  let resolved = path.resolve(String(dir || process.cwd()));
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    try {
      resolved = realpathSync(resolved);
    } catch {
      // Directory may not exist yet; keep literal path.
    }
  }
  resolved = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") resolved = resolved.toLowerCase();
  return resolved || "/";
}

export function normalizeProjectKey(dir) {
  return normalizePathForLookup(dir);
}

function projectsFilePath(home) {
  return path.join(home, "projects.json");
}

export function readProjectMapping(home) {
  try {
    const parsed = JSON.parse(readFileSync(projectsFilePath(home), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function registerProjectMapping(home, info = {}) {
  const projectId = info.projectId ? String(info.projectId) : "";
  if (!projectId) return null;
  const entry = {
    projectId,
    directory: info.directory ? normalizePathForLookup(info.directory) : "",
    canonical: info.canonical ? normalizePathForLookup(info.canonical) : "",
    gitRoot: info.gitRoot || null,
    remote: info.remote || null,
    updatedAt: nowIso(),
  };
  const keys = new Set(
    [info.directory, info.canonical, info.gitRoot].filter(Boolean).map(normalizePathForLookup),
  );
  if (keys.size === 0) return null;
  try {
    mkdirSync(home, { recursive: true });
    const map = readProjectMapping(home);
    for (const key of keys) map[key] = entry;
    const file = projectsFilePath(home);
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
    const text = JSON.stringify(map, null, 2);
    try {
      writeFileSync(tmp, text, "utf8");
      renameSync(tmp, file);
    } catch {
      try {
        writeFileSync(file, text, "utf8");
      } catch {
        // Mapping is convenience only; never fatal.
      }
    }
  } catch {
    // ignore
  }
  return entry;
}

function normalizeRemote(remote) {
  let s = String(remote ?? "").trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^[a-z+]+:\/\//, "").replace(/^[^@/]+@/, "").replace(/^([^/:]+):(?!\d)/, "$1/");
  s = s.replace(/\.git$/, "").replace(/\/+$/, "");
  return s;
}

function readGitOriginRemote(gitDir) {
  const candidates = [path.join(gitDir, "config"), path.join(gitDir, "..", "..", "config")];
  for (const file of candidates) {
    try {
      const text = readFileSync(file, "utf8");
      const m = /\[remote\s+"origin"\][\s\S]*?^\s*url\s*=\s*(.+)$/mi.exec(text);
      if (m) return m[1].trim();
    } catch {
      // try next
    }
  }
  return null;
}

export function detectGitInfo(dir) {
  try {
    let cur = path.resolve(String(dir || process.cwd()));
    try {
      cur = realpathSync.native(cur);
    } catch {
      // keep literal
    }
    for (let i = 0; i < 64; i += 1) {
      const dotGit = path.join(cur, ".git");
      if (existsSync(dotGit)) {
        let gitDir = dotGit;
        try {
          if (statSync(dotGit).isFile()) {
            const raw = readFileSync(dotGit, "utf8");
            const m = /^gitdir:\s*(.+)$/mi.exec(raw);
            if (m) gitDir = path.resolve(cur, m[1].trim());
          }
        } catch {
          // treat as normal directory
        }
        return {
          gitRoot: normalizePathForLookup(cur),
          remote: readGitOriginRemote(gitDir),
        };
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    // ignore
  }
  return null;
}

function projectKeyFromGit(git) {
  const basis = normalizeRemote(git.remote) || git.gitRoot;
  const hash = createHash("sha1").update(basis).digest("hex").slice(0, 16);
  return `git:${hash}`;
}

export class MemoryStore {
  constructor(options = {}) {
    const env = options.env ?? process.env;
    this.env = env;
    this.home = path.resolve(
      options.home ||
        env.OPENCODE_MEMORY_HOME ||
        path.join(os.homedir(), ".local", "share", "opencode", "memory"),
    );
    this.dbPath = options.dbPath || env.OPENCODE_MEMORY_DATABASE_PATH || path.join(this.home, "memory.db");
    this.projectDir = path.resolve(
      options.projectDir || env.OPENCODE_MEMORY_PROJECT || process.cwd(),
    );
    this.projectCanonical = options.projectCanonical ? normalizePathForLookup(options.projectCanonical) : null;
    this._explicitProjectKey = options.projectKey || env.OPENCODE_MEMORY_PROJECT_KEY || null;
    const limit = Number(env.OPENCODE_MEMORY_OVERVIEW_LIMIT ?? 100);
    this.overviewLimit = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 100;
    const budget = Number(env.OPENCODE_MEMORY_OVERVIEW_BUDGET ?? 1600);
    this.overviewBudget = Number.isFinite(budget) && budget >= 0 ? Math.floor(budget) : 1600;
    const tidyHidden = Number(env.OPENCODE_MEMORY_TIDY_HIDDEN ?? 20);
    this.tidyHidden = Number.isFinite(tidyHidden) && tidyHidden > 0 ? Math.floor(tidyHidden) : 20;
    const tidyPinned = Number(env.OPENCODE_MEMORY_TIDY_PINNED ?? 50);
    this.tidyPinned = Number.isFinite(tidyPinned) && tidyPinned > 0 ? Math.floor(tidyPinned) : 50;
    this.migratedFromV2 = false;
    this.backupPath = null;

    mkdirSync(this.home, { recursive: true });
    mkdirSync(path.dirname(this.dbPath), { recursive: true });

    this.projectId = options.projectId ? String(options.projectId) : null;
    if (this.projectId && options.registerProject !== false) {
      const git = detectGitInfo(this.projectDir);
      registerProjectMapping(this.home, {
        projectId: this.projectId,
        directory: this.projectDir,
        canonical: this.projectCanonical,
        gitRoot: options.gitRoot || git?.gitRoot || null,
        remote: options.gitRemote || git?.remote || null,
      });
    }
    this._mappingStamp = this._readMappingStamp();
    const identity = this._resolveProjectIdentity();
    this.projectKey = identity.key;
    this.gitRoot = identity.gitRoot ?? null;
    this.gitRemote = identity.remote ?? null;

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA temp_store = MEMORY");
    this._migrateFromV2IfNeeded();
    this.db.exec(SCHEMA);
    this._ensurePinnedColumn();
  }

  _ensurePinnedColumn() {
    const cols = this.db
      .prepare("PRAGMA table_info(memories)")
      .all()
      .map((r) => r.name);
    if (!cols.includes("pinned")) {
      this.db.exec("ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
    }
  }

  _hasTable(name) {
    return !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
  }

  _migrateFromV2IfNeeded() {
    if (!this._hasTable("memories")) return false;
    const cols = this.db
      .prepare("PRAGMA table_info(memories)")
      .all()
      .map((r) => r.name);
    if (!cols.includes("scope_kind")) return false;

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    this.backupPath = path.join(this.home, `memory.db.bak-v2-${stamp}`);
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      this.db.exec(`VACUUM INTO ${sqlLiteral(this.backupPath)}`);
    } catch {
      try {
        copyFileSync(this.dbPath, this.backupPath);
      } catch {
        this.backupPath = null;
      }
    }
    const oldFiles = path.join(this.home, "files");
    if (existsSync(oldFiles)) {
      try {
        renameSync(oldFiles, path.join(this.home, `files.bak-v2-${stamp}`));
      } catch {
        // keep old mirror in place if rename fails
      }
    }

    const activeFilter = cols.includes("status") ? "WHERE status = 'active'" : "";
    const sourceExpr = cols.includes("source") ? "source" : "'auto'";
    const keywordsExpr = cols.includes("keywords") ? "COALESCE(keywords, '')" : "''";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const trigger of [
        "memories_ai",
        "memories_ad",
        "memories_au",
        "short_term_ai",
        "short_term_ad",
        "short_term_au",
      ]) {
        this.db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
      }
      for (const table of [
        "memories_fts",
        "short_term_fts",
        "short_term_memories",
        "memory_vectors",
        "session_reflections",
      ]) {
        this.db.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      this.db.exec(MEMORIES_TABLE("memories_v3"));
      this.db.exec(`
        INSERT INTO memories_v3 (id, scope, scope_key, title, content, keywords, source, search_text, created_at, updated_at)
        SELECT id, scope_kind, scope_key, title, content, ${keywordsExpr}, ${sourceExpr}, '', created_at, updated_at
        FROM memories ${activeFilter}
      `);
      this.db.exec("DROP TABLE memories");
      this.db.exec("ALTER TABLE memories_v3 RENAME TO memories");
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    // Compute search_text before (re)creating the FTS table and triggers.
    const rows = this.db.prepare("SELECT id, title, content, keywords FROM memories").all();
    const update = this.db.prepare("UPDATE memories SET search_text = ? WHERE id = ?");
    for (const row of rows) {
      update.run(buildSearchText([row.title, row.keywords, row.content]), row.id);
    }
    this.db.exec(SCHEMA);
    this.db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
    this._bumpOverviewVersion();
    this.migratedFromV2 = true;
    return true;
  }

  _readMappingStamp() {
    try {
      const st = statSync(projectsFilePath(this.home));
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "";
    }
  }

  _resolveProjectIdentity() {
    const git = detectGitInfo(this.projectDir);
    if (this._explicitProjectKey) {
      return {
        key: String(this._explicitProjectKey),
        projectId: this.projectId,
        gitRoot: git?.gitRoot ?? null,
        remote: git?.remote ?? null,
      };
    }
    const map = readProjectMapping(this.home);
    const keys = [this.projectDir, this.projectCanonical, git?.gitRoot]
      .filter(Boolean)
      .map(normalizePathForLookup);
    let mapped = null;
    for (const key of keys) {
      if (map[key]?.projectId) {
        mapped = map[key];
        break;
      }
    }
    if (this.projectId) {
      return {
        key: `id:${this.projectId}`,
        projectId: this.projectId,
        gitRoot: git?.gitRoot ?? null,
        remote: git?.remote ?? null,
      };
    }
    if (mapped) {
      return {
        key: `id:${mapped.projectId}`,
        projectId: mapped.projectId,
        gitRoot: mapped.gitRoot ?? git?.gitRoot ?? null,
        remote: mapped.remote ?? git?.remote ?? null,
      };
    }
    if (git?.gitRoot) {
      return {
        key: projectKeyFromGit(git),
        projectId: null,
        gitRoot: git.gitRoot,
        remote: git.remote ?? null,
      };
    }
    return {
      key: normalizeProjectKey(this.projectDir),
      projectId: null,
      gitRoot: null,
      remote: null,
    };
  }

  refreshProjectIdentity() {
    if (this._explicitProjectKey) return false;
    const stamp = this._readMappingStamp();
    if (stamp === this._mappingStamp) return false;
    this._mappingStamp = stamp;
    const prev = this.projectKey;
    const identity = this._resolveProjectIdentity();
    this.projectKey = identity.key;
    if (identity.projectId) this.projectId = identity.projectId;
    this.gitRoot = identity.gitRoot ?? this.gitRoot;
    this.gitRemote = identity.remote ?? this.gitRemote;
    return prev !== this.projectKey;
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  _scopeClause(alias = "") {
    const prefix = alias ? `${alias}.` : "";
    return `${prefix}scope = 'global' OR (${prefix}scope = 'project' AND ${prefix}scope_key = ?)`;
  }

  _bumpOverviewVersion() {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO kv (key, value, updated_at) VALUES ('overview_version', '1', ?)
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = excluded.updated_at`,
      )
      .run(now);
  }

  getOverviewVersion() {
    try {
      return this.db.prepare("SELECT value FROM kv WHERE key = 'overview_version'").get()?.value ?? "0";
    } catch {
      return "0";
    }
  }

  // ---------------------------------------------------------------------------
  // Normalization
  // ---------------------------------------------------------------------------

  normalizeTitle(value, warnings = []) {
    const cleaned = String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
    let title = oneLine(cleaned);
    if (!title) throw new MemoryError("title is required");
    const chars = Array.from(title);
    if (chars.length > 100) {
      title = chars.slice(0, 100).join("").trim();
      warnings.push("title truncated to 100 chars");
    }
    return title;
  }

  normalizeContent(value) {
    const content = String(value ?? "").replace(/\r\n?/g, "\n").trim();
    if (!content) throw new MemoryError("content is required");
    if (content.length > 20000) throw new MemoryError("content must be at most 20000 characters");
    return content;
  }

  normalizeKeywords(value, warnings = [], fallback = "") {
    const keywords = [];
    const seen = new Set();
    for (const raw of splitKeywords(value)) {
      let item = raw;
      if (Array.from(item).length > 60) {
        item = Array.from(item).slice(0, 60).join("").trim();
        warnings.push("keyword truncated to 60 chars");
      }
      const key = item.toLowerCase();
      if (!item || seen.has(key)) continue;
      seen.add(key);
      keywords.push(item);
    }
    if (keywords.length > 5) {
      warnings.push(`keywords trimmed to 5 (${keywords.length} given)`);
      return keywords.slice(0, 5);
    }
    if (keywords.length === 0) {
      const fallbackItem = splitKeywords(fallback)[0];
      if (fallbackItem) return [Array.from(fallbackItem).slice(0, 60).join("").trim()];
      throw new MemoryError("keywords is required");
    }
    return keywords;
  }

  normalizeScope(value) {
    if (value == null || String(value).trim() === "") return null;
    const scope = String(value).trim().toLowerCase();
    if (scope !== "global" && scope !== "project") {
      throw new MemoryError('scope must be "global" or "project"');
    }
    return scope;
  }

  normalizeSource(value) {
    const source = normalizeSourceInput(value);
    if (source == null) return null;
    if (source !== "user" && source !== "auto") {
      throw new MemoryError('source must be "user" or "auto"');
    }
    return source;
  }

  normalizePinned(value) {
    if (value == null) return null;
    return value === true || value === 1 || value === "1" || value === "true" ? 1 : 0;
  }

  // ---------------------------------------------------------------------------
  // CRUD
  // ---------------------------------------------------------------------------

  createMemory(input = {}) {
    const warnings = [];
    const source = this.normalizeSource(input.source) ?? "auto";
    const pinned = this.normalizePinned(input.pinned) ?? 0;
    const scope = this.normalizeScope(input.scope) ?? "project";
    const explicitScopeKey = input.scopeKey != null ? String(input.scopeKey).trim() : "";
    const scopeKey = scope === "global" ? "" : explicitScopeKey || this.projectKey;
    const title = this.normalizeTitle(input.title, warnings);
    const content = this.normalizeContent(input.content);
    const keywords = this.normalizeKeywords(input.keywords, warnings, title);
    const keywordsText = keywords.join(", ");

    const existing = this.db
      .prepare("SELECT id FROM memories WHERE lower(title) = lower(?) AND scope = ? AND scope_key = ?")
      .get(title, scope, scopeKey);
    if (existing) {
      throw new MemoryError(
        `a memory titled "${title}" already exists in the ${scope} scope (id=${existing.id}); pass that id to save_memory to update it`,
      );
    }

    const id = newId("mem");
    const now = nowIso();
    const searchText = buildSearchText([title, keywordsText, content]);
    this._bumpOverviewVersion();
    this.db
      .prepare(
        `INSERT INTO memories (id, scope, scope_key, title, content, keywords, source, pinned, search_text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, scope, scopeKey, title, content, keywordsText, source, pinned, searchText, now, now);
    const row = this.getMemoryRow(id);
    const adjusted = warnings.length ? ` (adjusted: ${warnings.join("; ")})` : "";
    return {
      success: true,
      id,
      scope,
      source,
      title,
      keywords,
      warnings,
      message: `created memory id=${id} in ${scope} scope (source=${source})${adjusted}`,
      memory: this.rowToMemory(row),
    };
  }

  updateMemory(input = {}) {
    if (!input.id) throw new MemoryError("id is required for update");
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(String(input.id));
    if (!row) throw new MemoryError(`no memory with id=${input.id}`);
    if (!this.isScopeReadable(row.scope, row.scope_key)) {
      throw new MemoryError(`memory id=${row.id} belongs to another workspace scope and cannot be modified from here`);
    }
    const reqSource = this.normalizeSource(input.source);
    const reqScope = this.normalizeScope(input.scope);
    const nextScope = reqScope ?? row.scope;
    const explicitScopeKey = input.scopeKey != null ? String(input.scopeKey).trim() : "";
    const nextScopeKey =
      nextScope === "global"
        ? ""
        : explicitScopeKey || (row.scope === "project" ? row.scope_key : this.projectKey);
    const scopeChanged = nextScope !== row.scope || nextScopeKey !== row.scope_key;
    const warnings = [];
    const fields = [];
    const values = [];
    let title = row.title;
    let content = row.content;
    let keywordsText = row.keywords;

    if (scopeChanged) {
      fields.push("scope = ?", "scope_key = ?");
      values.push(nextScope, nextScopeKey);
    }
    if (input.title != null) {
      title = this.normalizeTitle(input.title, warnings);
      fields.push("title = ?");
      values.push(title);
    }
    if (input.content != null) {
      content = this.normalizeContent(input.content);
      fields.push("content = ?");
      values.push(content);
    }
    if (input.keywords != null) {
      keywordsText = this.normalizeKeywords(input.keywords, warnings, title).join(", ");
      fields.push("keywords = ?");
      values.push(keywordsText);
    }
    if (reqSource && reqSource !== row.source) {
      fields.push("source = ?");
      values.push(reqSource);
    }
    const reqPinned = this.normalizePinned(input.pinned);
    if (reqPinned != null && reqPinned !== row.pinned) {
      fields.push("pinned = ?");
      values.push(reqPinned);
    }
    if (fields.length === 0) {
      return {
        success: true,
        id: row.id,
        scope: row.scope,
        source: row.source,
        warnings,
        message: `no fields to update for id=${row.id}; nothing changed`,
        memory: this.rowToMemory(row),
      };
    }
    if (
      title.toLowerCase() !== row.title.toLowerCase() ||
      nextScope !== row.scope ||
      nextScopeKey !== row.scope_key
    ) {
      const dup = this.db
        .prepare("SELECT id FROM memories WHERE lower(title) = lower(?) AND scope = ? AND scope_key = ? AND id != ?")
        .get(title, nextScope, nextScopeKey, row.id);
      if (dup) {
        throw new MemoryError(`another memory titled "${title}" already exists in the ${nextScope} scope (id=${dup.id})`);
      }
    }
    const nextSource = reqSource ?? row.source;
    const searchText = buildSearchText([title, keywordsText, content]);
    fields.push("search_text = ?", "updated_at = ?");
    values.push(searchText, nowIso(), row.id);
    this._bumpOverviewVersion();
    this.db.prepare(`UPDATE memories SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    const updated = this.getMemoryRow(row.id);
    const adjusted = warnings.length ? ` (adjusted: ${warnings.join("; ")})` : "";
    const scopeTarget = nextScope === "project" && nextScopeKey ? ` ${nextScopeKey}` : "";
    const moved = scopeChanged ? ` (scope ${row.scope} -> ${nextScope}${scopeTarget})` : "";
    return {
      success: true,
      id: row.id,
      scope: nextScope,
      source: nextSource,
      warnings,
      message: `updated memory id=${row.id}${moved}${adjusted}`,
      memory: this.rowToMemory(updated),
    };
  }

  deleteMemory(input = {}) {
    if (!input.id) throw new MemoryError("id is required for delete");
    const id = String(input.id);
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
    if (!row) throw new MemoryError(`no memory with id=${id}`);
    if (!this.isScopeReadable(row.scope, row.scope_key)) {
      throw new MemoryError(`memory id=${row.id} belongs to another workspace scope and cannot be deleted from here`);
    }
    this._bumpOverviewVersion();
    this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    return { success: true, id, title: row.title, message: `deleted memory id=${id}` };
  }

  getMemoryRow(id) {
    return this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
  }

  rowToMemory(row) {
    if (!row) return null;
    return {
      id: row.id,
      scope: row.scope,
      scopeKey: row.scope_key,
      title: row.title,
      content: row.content,
      keywords: splitKeywords(row.keywords),
      keywordsText: row.keywords,
      source: row.source,
      pinned: !!row.pinned,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  isScopeReadable(scope, scopeKey) {
    if (scope === "global") return true;
    return scope === "project" && scopeKey === this.projectKey;
  }

  // ---------------------------------------------------------------------------
  // Reading / search
  // ---------------------------------------------------------------------------

  getMemoriesByTitles(titles = []) {
    if (!Array.isArray(titles)) throw new MemoryError("titles must be an array of strings");
    const clean = titles.map((t) => oneLine(t)).filter(Boolean);
    if (clean.length === 0) throw new MemoryError("titles is required (1-5 exact titles)");
    if (clean.length > 5) throw new MemoryError("titles: at most 5 titles per call");
    const memories = [];
    const missing = [];
    const stmt = this.db.prepare(
      `SELECT * FROM memories WHERE lower(title) = lower(?) AND (${this._scopeClause()})`,
    );
    const titleKey = (value) => String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
    let readableRows = null;
    const findByNormalizedTitle = (title) => {
      const key = titleKey(title);
      if (!readableRows) {
        readableRows = this.db
          .prepare(`SELECT * FROM memories WHERE (${this._scopeClause()})`)
          .all(this.projectKey);
      }
      return readableRows.find((row) => titleKey(row.title) === key) ?? null;
    };
    const seen = new Set();
    for (const title of clean) {
      const row = stmt.get(title, this.projectKey) ?? findByNormalizedTitle(title);
      if (row && !seen.has(row.id)) {
        seen.add(row.id);
        memories.push(this.rowToMemory(row));
      } else if (!row && !missing.includes(title)) {
        missing.push(title);
      }
    }
    return { memories, missing };
  }

  async searchMemory(input = {}) {
    const query = String(input.query ?? "").trim();
    if (!query) throw new MemoryError("query is required");
    const limitRaw = Number(input.limit ?? 3);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(10, Math.floor(limitRaw))) : 3;
    const match = buildMatchQuery(query);
    if (!match) return { query, memories: [] };
    const candidates = this.db
      .prepare(
        `SELECT m.*, bm25(memories_fts) AS score,
                COALESCE(u.retrieved_count, 0) AS usage_retrieved,
                COALESCE(u.search_hit_count, 0) AS usage_search
         FROM memories_fts
         JOIN memories m ON m.rowid = memories_fts.rowid
         LEFT JOIN memory_usage u ON u.memory_id = m.id
         WHERE memories_fts MATCH ? AND (${this._scopeClause("m")})
         ORDER BY score LIMIT ?`,
      )
      .all(match, this.projectKey, Math.max(limit * 8, 40));
    const queryTokens = new Set(analyzeQueryTokens(query));
    const scored = candidates.map((row) => {
      const titleTokens = new Set(analyzeTokens(row.title));
      const keywordTokens = new Set(analyzeTokens(row.keywords));
      let titleHits = 0;
      let keywordHits = 0;
      for (const token of queryTokens) {
        if (titleTokens.has(token)) titleHits += 1;
        else if (keywordTokens.has(token)) keywordHits += 1;
      }
      const usage = memoryUsageScore({
        retrievedCount: row.usage_retrieved,
        searchHitCount: row.usage_search,
      });
      // Usage is a bounded tie-breaker: relevance to the query still dominates,
      // but among comparable hits the memories that proved useful rank higher.
      const relevance = titleHits * 10 + keywordHits * 4;
      return { row, titleHits, keywordHits, usage, relevance };
    });
    const fieldHits = scored.filter((r) => r.titleHits > 0 || r.keywordHits > 0);
    let ranked;
    if (fieldHits.length > 0) {
      // Prefer memories whose title/keywords match the query; content-only hits
      // are only used when no title or keyword matches.
      ranked = fieldHits.sort(
        (a, b) =>
          b.relevance + Math.min(b.usage * 0.5, 6) - (a.relevance + Math.min(a.usage * 0.5, 6)) ||
          a.row.score - b.row.score,
      );
    } else {
      // bm25 scores are negative; normalize against the best hit so usage can
      // lift a frequently used memory without drowning out a much better match.
      const bestScore = scored.reduce((min, r) => Math.min(min, r.row.score), 0);
      const bm25Norm = (score) => (bestScore < 0 ? Math.max(0, 1 - score / bestScore) : 1);
      ranked = scored.sort(
        (a, b) =>
          bm25Norm(b.row.score) * 2 + Math.min(b.usage, 20) * 0.25 -
            (bm25Norm(a.row.score) * 2 + Math.min(a.usage, 20) * 0.25) ||
          a.row.score - b.row.score,
      );
    }
    // bm25 scores are negative; drop weak tail hits far from the best match
    // so unrelated long bodies are not dumped into the context.
    const best = ranked.reduce((min, r) => Math.min(min, r.row.score), 0);
    if (best < 0) ranked = ranked.filter((r) => r.row.score <= best * 0.25);
    return {
      query,
      memories: ranked.slice(0, limit).map(({ row }) => ({
        ...this.rowToMemory(row),
        score: row.score,
      })),
    };
  }

  listMemories() {
    return this.db
      .prepare(
        `SELECT * FROM memories WHERE (${this._scopeClause()})
         ORDER BY scope, updated_at DESC, title`,
      )
      .all(this.projectKey)
      .map((row) => this.rowToMemory(row));
  }

  getOverview() {
    const limit = this.overviewLimit;
    const budget = this.overviewBudget;
    const counts = this.db
      .prepare(
        `SELECT scope, COUNT(*) AS c FROM memories WHERE (${this._scopeClause()}) GROUP BY scope`,
      )
      .all(this.projectKey);
    const countMap = Object.fromEntries(counts.map((r) => [r.scope, Number(r.c)]));
    const globalCount = countMap.global ?? 0;
    const projectCount = countMap.project ?? 0;
    // Pinned memories always lead; unpinned titles are ordered by proven usage
    // first so frequently retrieved memories stay inside the overview budget,
    // then by recency and title.
    const allRows = (scope, scopeKey) =>
      this.db
        .prepare(
          `SELECT m.id, m.scope, m.title, m.source, m.pinned, m.updated_at
           FROM memories m
           LEFT JOIN memory_usage u ON u.memory_id = m.id
           WHERE m.scope = ? AND m.scope_key = ?
           ORDER BY m.pinned DESC, ${USAGE_SCORE_SQL("u")} DESC, m.updated_at DESC, m.title`,
        )
        .all(scope, scopeKey)
        .map((r) => ({
          id: r.id,
          scope: r.scope,
          title: r.title,
          source: r.source,
          pinned: !!r.pinned,
          updatedAt: r.updated_at,
        }));
    const pick = (rows, cap) => {
      const out = [];
      let used = 0;
      for (const row of rows) {
        const cost = row.title.length + 3;
        // Pinned rules/preferences are always shown and exempt from the budget.
        if (row.pinned) {
          out.push(row);
          used += cost;
          continue;
        }
        if (out.length >= limit) continue;
        if (used + cost > cap) continue;
        out.push(row);
        used += cost;
      }
      return { items: out, used };
    };
    const projectRows = allRows("project", this.projectKey);
    const projectCap = Math.floor(budget * 0.35);
    const projectPicked = pick(projectRows, projectCap);
    const globalRows = allRows("global", "");
    const globalPicked = pick(globalRows, Math.max(0, budget - projectPicked.used));
    const global = globalPicked.items;
    const project = projectPicked.items;
    const included = global.length + project.length;
    const globalHidden = globalCount - global.length;
    const projectHidden = projectCount - project.length;
    const hidden = globalHidden + projectHidden;
    const pinnedGlobal = globalRows.filter((r) => r.pinned).length;
    const pinnedProject = projectRows.filter((r) => r.pinned).length;
    const tidy = {
      hidden: hidden >= this.tidyHidden ? hidden : 0,
      globalHidden: hidden >= this.tidyHidden ? globalHidden : 0,
      projectHidden: hidden >= this.tidyHidden ? projectHidden : 0,
      pinnedGlobal: pinnedGlobal > this.tidyPinned ? pinnedGlobal : 0,
      pinnedProject: pinnedProject > this.tidyPinned ? pinnedProject : 0,
    };
    return {
      projectDir: this.projectDir,
      total: globalCount + projectCount,
      scopeCounts: { global: globalCount, project: projectCount },
      global,
      project,
      included,
      truncated: globalCount > global.length || projectCount > project.length,
      pinned: { global: pinnedGlobal, project: pinnedProject },
      tidy: tidy.hidden || tidy.pinnedGlobal || tidy.pinnedProject ? tidy : null,
    };
  }

  // ---------------------------------------------------------------------------
  // Runtime telemetry (plugin / MCP process health for the management web)
  // ---------------------------------------------------------------------------

  recordRuntime(component, data = {}) {
    const name = String(component || "").trim();
    if (!name) throw new MemoryError("runtime component is required");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO runtime_status (component, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(component) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(name, JSON.stringify(data ?? {}), now);
    return { component: name, updatedAt: now };
  }

  getRuntime(component) {
    const row = this.db
      .prepare("SELECT component, data, updated_at FROM runtime_status WHERE component = ?")
      .get(String(component));
    if (!row) return null;
    let data = {};
    try {
      data = JSON.parse(row.data) || {};
    } catch {
      data = {};
    }
    return { component: row.component, ...data, updatedAt: row.updated_at };
  }

  listRuntimeStatus() {
    const rows = this.db
      .prepare("SELECT component, data, updated_at FROM runtime_status ORDER BY component")
      .all();
    const out = {};
    for (const row of rows) {
      let data = {};
      try {
        data = JSON.parse(row.data) || {};
      } catch {
        data = {};
      }
      out[row.component] = { component: row.component, ...data, updatedAt: row.updated_at };
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Memory usage telemetry (model exposure / retrieval / search analytics)
  // ---------------------------------------------------------------------------

  recordActiveSession(sessionId, projectKey = this.projectKey) {
    const sid = String(sessionId ?? "").trim();
    if (!sid) return false;
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO active_sessions (session_id, project_key, last_seen_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET project_key = excluded.project_key, last_seen_at = excluded.last_seen_at`,
      )
      .run(sid, String(projectKey ?? ""), now);
    return true;
  }

  getRecentActiveSession(projectKey = this.projectKey, maxAgeMs = 6 * 3600 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    const rows = this.db
      .prepare(
        `SELECT session_id, project_key, last_seen_at FROM active_sessions
         WHERE last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT 20`,
      )
      .all(new Date(cutoff).toISOString());
    if (rows.length === 0) return null;
    const sameProject = rows.find((row) => row.project_key === String(projectKey ?? ""));
    return (sameProject || rows[0]).session_id;
  }

  recordMemoryUsage(memoryIds = [], options = {}) {
    const kind = options.kind === "exposed" ? "exposed" : "retrieved";
    const rawIds = Array.isArray(memoryIds) ? memoryIds : [memoryIds];
    const ids = [...new Set(rawIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
    if (ids.length === 0) return { updated: 0 };
    const at = options.at || nowIso();
    const sessionId = options.sessionId ? String(options.sessionId).trim() : "";
    const tool = options.tool ? String(options.tool) : null;
    const countRaw = Number(options.count ?? 1);
    const count = Number.isFinite(countRaw) && countRaw > 0 ? Math.floor(countRaw) : 1;
    const existsStmt = this.db.prepare("SELECT 1 AS ok FROM memories WHERE id = ?");
    const exposedStmt = this.db.prepare(
      `INSERT INTO memory_usage (memory_id, exposed_count, exposed_last_at, retrieved_count, retrieved_last_at, search_hit_count, last_used_at, updated_at)
       VALUES (?, ?, ?, 0, NULL, 0, NULL, ?)
       ON CONFLICT(memory_id) DO UPDATE SET
         exposed_count = memory_usage.exposed_count + excluded.exposed_count,
         exposed_last_at = excluded.exposed_last_at,
         updated_at = excluded.updated_at`,
    );
    const retrievedStmt = this.db.prepare(
      `INSERT INTO memory_usage (memory_id, exposed_count, exposed_last_at, retrieved_count, retrieved_last_at, search_hit_count, last_used_at, updated_at)
       VALUES (?, 0, NULL, ?, ?, ?, ?, ?)
       ON CONFLICT(memory_id) DO UPDATE SET
         retrieved_count = memory_usage.retrieved_count + excluded.retrieved_count,
         retrieved_last_at = excluded.retrieved_last_at,
         search_hit_count = memory_usage.search_hit_count + excluded.search_hit_count,
         last_used_at = excluded.last_used_at,
         updated_at = excluded.updated_at`,
    );
    const sessionStmt = this.db.prepare(
      `INSERT INTO memory_usage_sessions (memory_id, kind, session_id, count, last_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(memory_id, kind, session_id) DO UPDATE SET
         count = memory_usage_sessions.count + excluded.count,
         last_at = excluded.last_at`,
    );
    const searchHits = String(tool ?? "").toLowerCase().replace(/_/g, "") === "searchmemory" ? count : 0;
    let updated = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of ids) {
        if (!existsStmt.get(id)) continue;
        if (kind === "exposed") {
          exposedStmt.run(id, count, at, at);
        } else {
          retrievedStmt.run(id, count, at, searchHits, at, at);
        }
        if (sessionId) sessionStmt.run(id, kind, sessionId, count, at);
        updated += 1;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
    return { updated };
  }

  recordMemorySearch(input = {}) {
    const query = oneLine(String(input.query ?? "")).slice(0, 500);
    if (!query) return false;
    const ids = Array.isArray(input.memoryIds) ? input.memoryIds.map(String).filter(Boolean) : [];
    this.db
      .prepare(
        `INSERT INTO memory_search_log (query, hit_count, memory_ids, project_key, session_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        query,
        ids.length,
        JSON.stringify(ids),
        String(input.projectKey ?? this.projectKey ?? ""),
        input.sessionId ? String(input.sessionId) : null,
        input.at || nowIso(),
      );
    return true;
  }

  listRecentSearches(limit = 12) {
    const n = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(100, Math.floor(Number(limit)))) : 12;
    return this.db
      .prepare(
        `SELECT id, query, hit_count, memory_ids, project_key, session_id, created_at
         FROM memory_search_log ORDER BY id DESC LIMIT ?`,
      )
      .all(n)
      .map((row) => ({
        id: row.id,
        query: row.query,
        hitCount: Number(row.hit_count || 0),
        memoryIds: (() => {
          try {
            const parsed = JSON.parse(row.memory_ids || "[]");
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })(),
        projectKey: row.project_key || "",
        sessionId: row.session_id || null,
        createdAt: row.created_at,
      }));
  }

  getMemoryUsage() {
    const map = new Map();
    const ensure = (id) => {
      let entry = map.get(id);
      if (!entry) {
        entry = {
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
        map.set(id, entry);
      }
      return entry;
    };
    for (const row of this.db.prepare("SELECT * FROM memory_usage").all()) {
      const entry = ensure(row.memory_id);
      entry.exposedCount = Number(row.exposed_count || 0);
      entry.exposedLastAt = row.exposed_last_at || null;
      entry.retrievedCount = Number(row.retrieved_count || 0);
      entry.retrievedLastAt = row.retrieved_last_at || null;
      entry.searchHitCount = Number(row.search_hit_count || 0);
      entry.lastUsedAt = row.last_used_at || null;
      entry.updatedAt = row.updated_at || null;
    }
    const sessions = this.db
      .prepare("SELECT memory_id, kind, COUNT(*) AS n FROM memory_usage_sessions GROUP BY memory_id, kind")
      .all();
    for (const row of sessions) {
      const entry = ensure(row.memory_id);
      if (row.kind === "exposed") entry.exposedSessions = Number(row.n || 0);
      else if (row.kind === "retrieved") entry.retrievedSessions = Number(row.n || 0);
    }
    return map;
  }

  getUsageCounters() {
    const sessions = {};
    try {
      const rows = this.db
        .prepare("SELECT kind, COUNT(DISTINCT session_id) AS n FROM memory_usage_sessions GROUP BY kind")
        .all();
      for (const row of rows) sessions[String(row.kind)] = Number(row.n || 0);
    } catch {
      // counters are best-effort
    }
    let search = { total: 0, zeroHit: 0 };
    try {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN hit_count = 0 THEN 1 ELSE 0 END), 0) AS zero_hit
           FROM memory_search_log`,
        )
        .get();
      search = { total: Number(row?.total || 0), zeroHit: Number(row?.zero_hit || 0) };
    } catch {
      // ignore
    }
    return {
      sessions: { exposed: sessions.exposed ?? 0, retrieved: sessions.retrieved ?? 0 },
      searches: search,
    };
  }

  stats() {
    const ov = this.getOverview();
    return {
      home: this.home,
      dbPath: this.dbPath,
      projectDir: this.projectDir,
      projectKey: this.projectKey,
      memories: ov.total,
      global: ov.scopeCounts.global,
      project: ov.scopeCounts.project,
      pinned: ov.pinned,
      included: ov.included,
      truncated: ov.truncated,
      overviewVersion: this.getOverviewVersion(),
      tidy: ov.tidy,
      migratedFromV2: this.migratedFromV2,
      backupPath: this.backupPath,
    };
  }
}
