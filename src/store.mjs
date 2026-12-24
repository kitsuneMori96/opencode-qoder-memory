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
`;

function nowIso() {
  return new Date().toISOString();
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
        `a memory titled "${title}" already exists in the ${scope} scope (id=${existing.id}); pass that id to SaveMemory to update it`,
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
        `SELECT m.*, bm25(memories_fts) AS score
         FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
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
      return { row, titleHits, keywordHits };
    });
    const fieldHits = scored.filter((r) => r.titleHits > 0 || r.keywordHits > 0);
    let ranked;
    if (fieldHits.length > 0) {
      // Prefer memories whose title/keywords match the query; content-only hits
      // are only used when no title or keyword matches.
      ranked = fieldHits.sort(
        (a, b) =>
          b.titleHits - a.titleHits ||
          b.keywordHits - a.keywordHits ||
          a.row.score - b.row.score,
      );
    } else {
      ranked = scored.sort((a, b) => a.row.score - b.row.score);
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
    const allRows = (scope, scopeKey) =>
      this.db
        .prepare(
          `SELECT id, scope, title, source, pinned, updated_at FROM memories
           WHERE scope = ? AND scope_key = ? ORDER BY pinned DESC, updated_at DESC, title`,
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
