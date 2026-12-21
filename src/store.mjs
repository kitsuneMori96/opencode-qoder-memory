// SQLite-backed memory store for opencode-qoder-memory.
// Uses Node's built-in node:sqlite (also available in Bun), FTS5, optional
// embeddings, and a best-effort Markdown mirror.

import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  categoryGroup,
  GROUP_DISPLAY,
  GROUP_ORDER,
  isGlobalDefaultCategory,
  normalizeMode,
  resolveCategory,
} from "./categories.mjs";
import {
  cosineSimilarity,
  embedText,
  fromBlob,
  getEmbeddingConfig,
  toBlob,
} from "./embeddings.mjs";
import {
  buildMatchQuery,
  buildSearchText,
  formatTimestamp,
  oneLine,
  parseRelativeTime,
  parseUsageScenario,
  splitKeywords,
} from "./text.mjs";

export class MemoryError extends Error {
  constructor(message, code = "MEMORY_ERROR") {
    super(message);
    this.name = "MemoryError";
    this.code = code;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('global','project')),
  scope_key TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '',
  usage_scenario TEXT NOT NULL DEFAULT '[]',
  category TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'auto' CHECK(source IN ('user','auto')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),
  search_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_accessed_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_active_title
  ON memories(scope_kind, scope_key, lower(title)) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memories_scope
  ON memories(scope_kind, scope_key, status);
CREATE INDEX IF NOT EXISTS idx_memories_scope_updated
  ON memories(scope_kind, scope_key, status, updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  search_text,
  content='memories',
  content_rowid='rowid',
  tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
END;
DROP TRIGGER IF EXISTS memories_au;
CREATE TRIGGER memories_au AFTER UPDATE OF search_text ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
  INSERT INTO memories_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;

CREATE TABLE IF NOT EXISTS short_term_memories (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL DEFAULT 'project' CHECK(scope_kind IN ('global','project')),
  scope_key TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  title TEXT NOT NULL,
  digest TEXT NOT NULL,
  content TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '',
  search_text TEXT NOT NULL DEFAULT '',
  event_time TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_short_term_scope ON short_term_memories(scope_kind, scope_key, event_time);
CREATE VIRTUAL TABLE IF NOT EXISTS short_term_fts USING fts5(
  search_text,
  content='short_term_memories',
  content_rowid='rowid',
  tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS short_term_ai AFTER INSERT ON short_term_memories BEGIN
  INSERT INTO short_term_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;
CREATE TRIGGER IF NOT EXISTS short_term_ad AFTER DELETE ON short_term_memories BEGIN
  INSERT INTO short_term_fts(short_term_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
END;
DROP TRIGGER IF EXISTS short_term_au;
CREATE TRIGGER short_term_au AFTER UPDATE OF search_text ON short_term_memories BEGIN
  INSERT INTO short_term_fts(short_term_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
  INSERT INTO short_term_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;

CREATE TABLE IF NOT EXISTS memory_vectors (
  memory_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_reflections (
  session_id TEXT PRIMARY KEY,
  last_message_id TEXT,
  last_reflected_at TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  summary_title TEXT
);
`;

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export function normalizeProjectKey(dir) {
  return normalizePathForLookup(dir);
}

function normalizePathForLookup(dir) {
  let resolved = path.resolve(String(dir || process.cwd()));
  // Canonicalize so the same workspace reached through an 8.3 short path, a
  // different drive-letter case, a junction/symlink or a relative path maps to
  // one project scope.
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    try {
      resolved = realpathSync(resolved);
    } catch {
      // Directory may not exist (yet); fall back to the resolved literal path.
    }
  }
  resolved = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") resolved = resolved.toLowerCase();
  return resolved || "/";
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

/**
 * Remember the OpenCode project identity (`location.project.id`) for a
 * directory so the MCP server (which only knows its cwd) resolves the same
 * project scope as the plugin.
 */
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
    atomicWrite(projectsFilePath(home), JSON.stringify(map, null, 2));
  } catch {
    // Mapping is a convenience for cross-process scope alignment; never fatal.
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
      // try next candidate
    }
  }
  return null;
}

/** Locate the git repository root for a directory and its origin remote. */
export function detectGitInfo(dir) {
  try {
    let cur = path.resolve(String(dir || process.cwd()));
    try {
      cur = realpathSync.native(cur);
    } catch {
      // keep literal path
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
          // treat as normal .git directory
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

function logWarn(...args) {
  if (process.env.OPENCODE_MEMORY_DEBUG) console.error("[opencode-memory]", ...args);
}

function withAdjustments(message, warnings) {
  return warnings && warnings.length > 0 ? `${message} (adjusted: ${warnings.join("; ")})` : message;
}

function normalizeSourceInput(value) {
  if (value == null) return null;
  const source = String(value).trim().toLowerCase();
  return source || null;
}

function safeFilePart(value, maxLen = 40) {
  const s = String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return Array.from(s).slice(0, maxLen).join("").replace(/-+$/g, "") || "memory";
}

function atomicWrite(file, content) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  writeFileSync(tmp, content, "utf8");
  try {
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(file);
    } catch {
      // ignore
    }
    renameSync(tmp, file);
  }
}

function yamlString(value) {
  return JSON.stringify(String(value ?? ""));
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
    this.mode = normalizeMode(options.mode || env.OPENCODE_MEMORY_MODE);
    this.projectDir = path.resolve(
      options.projectDir || env.OPENCODE_MEMORY_PROJECT || process.cwd(),
    );
    this.projectCanonical = options.projectCanonical ? normalizePathForLookup(options.projectCanonical) : null;
    this._explicitProjectKey = options.projectKey || env.OPENCODE_MEMORY_PROJECT_KEY || null;
    this.filesEnabled = !["0", "false", "off", "no"].includes(
      String(env.OPENCODE_MEMORY_FILES ?? "1").toLowerCase(),
    );
    this.mirrorRoot = path.join(this.home, "files");
    this.embeddingConfig = options.embeddingConfig ?? getEmbeddingConfig(env);
    this.overviewLimit = Number(env.OPENCODE_MEMORY_OVERVIEW_LIMIT ?? 50);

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
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA temp_store = MEMORY");
    this.db.exec(SCHEMA);
    this._stmts = new Map();
  }

  _prep(sql) {
    let stmt = this._stmts.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this._stmts.set(sql, stmt);
    }
    return stmt;
  }

  _transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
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

  /**
   * Re-resolve the project scope when the shared project mapping changed
   * (e.g. the plugin registered the OpenCode project.id after this store
   * opened). Cheap stat check; call before tool operations.
   */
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
      this._stmts?.clear();
      this.db.close();
    } catch {
      // ignore
    }
  }

  // ---------------------------------------------------------------------------
  // Scope helpers
  // ---------------------------------------------------------------------------

  readableScopes() {
    return [
      { kind: "global", key: "" },
      { kind: "project", key: this.projectKey },
    ];
  }

  isScopeReadable(scopeKind, scopeKey) {
    if (scopeKind === "global") return true;
    return scopeKind === "project" && scopeKey === this.projectKey;
  }

  // ---------------------------------------------------------------------------
  // Validation / normalization
  // ---------------------------------------------------------------------------

  normalizeTitle(value, warnings = []) {
    const cleaned = String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
    let title = oneLine(cleaned);
    if (!title) throw new MemoryError("title is required");
    const chars = Array.from(title);
    if (chars.length > 100) {
      title = chars.slice(0, 100).join("").trim();
      warnings.push("title truncated to 100 characters");
    }
    return title;
  }

  normalizeContent(value, label = "content") {
    const content = String(value ?? "").replace(/\r\n?/g, "\n").trim();
    if (!content) throw new MemoryError(`${label} is required`);
    if (content.length > 20000) throw new MemoryError("content must be at most 20000 characters");
    return content;
  }

  normalizeKeywords(value, warnings = [], fallback = "", fallbackLabel = "title") {
    const keywords = [];
    const seen = new Set();
    for (const raw of splitKeywords(value)) {
      let item = raw;
      if (Array.from(item).length > 60) {
        item = Array.from(item).slice(0, 60).join("").trim();
        warnings.push("keyword truncated to 60 characters");
      }
      const key = item.toLowerCase();
      if (!item || seen.has(key)) continue;
      seen.add(key);
      keywords.push(item);
    }
    if (keywords.length > 5) {
      warnings.push(`keywords truncated to 5 (${keywords.length} given)`);
      return keywords.slice(0, 5);
    }
    if (keywords.length === 0) {
      const fallbackItems = splitKeywords(fallback);
      if (fallbackItems.length > 0) {
        const item = Array.from(fallbackItems[0]).slice(0, 60).join("").trim();
        warnings.push(`keywords missing; derived from ${fallbackLabel}`);
        return [item];
      }
      throw new MemoryError("keywords is required (comma-separated terms)");
    }
    return keywords;
  }

  normalizeUsageScenario(value, warnings = []) {
    const usage = parseUsageScenario(value);
    if (usage === undefined) return [];
    const normalized = usage.map((item) => {
      if (Array.from(item).length > 200) {
        warnings.push("usage_scenario item truncated to 200 characters");
        return Array.from(item).slice(0, 200).join("").trim();
      }
      return item;
    });
    if (normalized.length > 3) {
      warnings.push(`usage_scenario truncated to 3 (${normalized.length} given)`);
      return normalized.slice(0, 3);
    }
    return normalized;
  }

  validateCategory(category, warnings = []) {
    const c = String(category ?? "").trim();
    if (!c) {
      warnings.push('category missing; using "others"');
      return "others";
    }
    const resolved = resolveCategory(c, this.mode);
    if (!resolved || resolved.unsupported) {
      warnings.push(`category "${c}" is unknown or unavailable in mode "${this.mode}"; using "others"`);
      return "others";
    }
    if (resolved.adjusted) warnings.push(`category "${c}" normalized to "${resolved.code}"`);
    return resolved.code;
  }

  rowToMemory(row) {
    if (!row) return null;
    let usage = [];
    try {
      const parsed = JSON.parse(row.usage_scenario || "[]");
      if (Array.isArray(parsed)) usage = parsed;
    } catch {
      usage = [];
    }
    return {
      id: row.id,
      scopeKind: row.scope_kind,
      scopeKey: row.scope_key,
      title: row.title,
      content: row.content,
      keywords: splitKeywords(row.keywords),
      keywordsText: row.keywords,
      usageScenario: usage,
      category: row.category,
      source: row.source,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastAccessedAt: row.last_accessed_at ?? null,
      accessCount: Number(row.access_count ?? 0),
      searchText: row.search_text,
    };
  }

  /** Lightweight projection for overview/related listings (no body). */
  rowToMemoryLite(row) {
    if (!row) return null;
    let usage = [];
    try {
      const parsed = JSON.parse(row.usage_scenario || "[]");
      if (Array.isArray(parsed)) usage = parsed;
    } catch {
      usage = [];
    }
    return {
      id: row.id,
      scopeKind: row.scope_kind,
      scopeKey: row.scope_key,
      title: row.title,
      keywords: splitKeywords(row.keywords),
      keywordsText: row.keywords,
      usageScenario: usage,
      category: row.category,
      source: row.source,
      status: "active",
      createdAt: row.created_at ?? row.updated_at,
      updatedAt: row.updated_at,
    };
  }

  rowToShortTerm(row) {
    if (!row) return null;
    return {
      id: row.id,
      scopeKind: row.scope_kind,
      scopeKey: row.scope_key,
      sessionId: row.session_id,
      title: row.title,
      digest: row.digest,
      content: row.content,
      keywords: splitKeywords(row.keywords),
      eventTime: row.event_time,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ---------------------------------------------------------------------------
  // Long-term memory CRUD
  // ---------------------------------------------------------------------------

  createMemory(input = {}) {
    const warnings = [];
    const source = normalizeSourceInput(input.source) ?? "auto";
    if (source !== "user" && source !== "auto") {
      throw new MemoryError('source must be "user" or "auto"');
    }
    let scopeKind = input.scopeKind == null ? null : String(input.scopeKind).trim().toLowerCase();
    if (scopeKind === "") scopeKind = null;
    if (scopeKind != null) {
      if (scopeKind !== "global" && scopeKind !== "project") {
        throw new MemoryError("scopeKind must be global or project");
      }
      if (source !== "user") {
        throw new MemoryError(
          "scopeKind can only be set explicitly together with source=\"user\" (explicit user intent); omit it to route by category",
        );
      }
    }
    const category = this.validateCategory(input.category, warnings);
    if (scopeKind == null) {
      scopeKind = isGlobalDefaultCategory(category) ? "global" : "project";
    }
    const scopeKey = scopeKind === "global" ? "" : this.projectKey;
    const title = this.normalizeTitle(input.title, warnings);
    const content = this.normalizeContent(input.content);
    const keywords = this.normalizeKeywords(input.keywords, warnings, title);
    const usage = this.normalizeUsageScenario(input.usage_scenario, warnings);
    const keywordsText = keywords.join(", ");

    const existing = this.db
      .prepare(
        `SELECT id FROM memories WHERE status = 'active' AND lower(title) = lower(?) AND scope_kind = ? AND scope_key = ?`,
      )
      .get(title, scopeKind, scopeKey);
    if (existing) {
      throw new MemoryError(
        `a memory titled "${title}" already exists in the ${scopeKind} scope (id=${existing.id}); use action=update with that id instead of creating a duplicate`,
      );
    }

    const id = newId("mem");
    const now = nowIso();
    const searchText = buildSearchText([title, keywordsText, usage.join(" "), content]);
    this.db
      .prepare(
        `INSERT INTO memories (id, scope_kind, scope_key, title, content, keywords, usage_scenario, category, source, status, search_text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        id,
        scopeKind,
        scopeKey,
        title,
        content,
        keywordsText,
        JSON.stringify(usage),
        category,
        source,
        searchText,
        now,
        now,
      );

    const row = this.getMemoryRow(id);
    this.mirrorUpsert(row);
    return {
      success: true,
      id,
      scopeKind,
      category,
      source,
      title,
      message: withAdjustments(
        `created long-term memory id=${id} in ${scopeKind} scope (category=${category}, source=${source})`,
        warnings,
      ),
      warnings,
      memory: this.rowToMemory(row),
    };
  }

  updateMemory(input = {}) {
    if (!input.id) throw new MemoryError("id is required for update");
    const row = this.db
      .prepare(`SELECT * FROM memories WHERE id = ? AND status = 'active'`)
      .get(String(input.id));
    if (!row) {
      throw new MemoryError(
        `no active long-term memory with id=${input.id}; update accepts long-term IDs only (short-term records allow delete only)`,
      );
    }
    if (!this.isScopeReadable(row.scope_kind, row.scope_key)) {
      throw new MemoryError(
        `memory id=${row.id} belongs to another workspace scope and cannot be modified from here`,
      );
    }
    const warnings = [];
    const reqSource = normalizeSourceInput(input.source);
    if (reqSource !== null && reqSource !== "user" && reqSource !== "auto") {
      throw new MemoryError('source must be "user" or "auto"');
    }
    if (row.source === "user" && reqSource === "auto") {
      throw new MemoryError(
        `memory id=${row.id} is user-maintained (source=user) and cannot be modified with source=auto; pass source="user" with the user's requested change, or omit source to keep its current source`,
      );
    }
    if (input.scopeKind != null) {
      const reqScope = String(input.scopeKind).trim().toLowerCase();
      if (reqScope !== "global" && reqScope !== "project") {
        throw new MemoryError("scopeKind must be global or project");
      }
      if (reqScope !== row.scope_kind) {
        throw new MemoryError(
          "update cannot move a memory between scopes in place; to change scopeKind, read the full record, create a new memory with source=user in the target scope, and only then delete the original",
        );
      }
    }
    if (input.category != null && String(input.category).trim() !== "") {
      const resolved = resolveCategory(input.category, this.mode);
      const provided = resolved && !resolved.unsupported ? resolved.code : null;
      if (provided !== row.category) {
        throw new MemoryError(
          `category is immutable (current category=${row.category}); omit category on update`,
        );
      }
      if (resolved.adjusted) warnings.push(`category "${String(input.category).trim()}" normalized to "${row.category}"`);
    }

    const fields = [];
    const values = [];
    let title = row.title;
    let content = row.content;
    let keywordsText = row.keywords;
    let usageJson = row.usage_scenario;

    if (input.title != null) {
      title = this.normalizeTitle(input.title, warnings);
      fields.push("title = ?");
      values.push(title);
    }
    let nextContent = input.content != null ? this.normalizeContent(input.content) : null;
    if (input.append != null) {
      const appendText = String(input.append).replace(/\r\n?/g, "\n").trim();
      if (appendText) {
        const base = nextContent != null ? nextContent : row.content;
        nextContent = `${base.replace(/\s+$/, "")}\n\n${appendText}`;
        if (nextContent.length > 20000) {
          throw new MemoryError("content must be at most 20000 characters after append");
        }
      } else {
        warnings.push("append was empty; ignored");
      }
    }
    if (nextContent != null) {
      content = nextContent;
      fields.push("content = ?");
      values.push(content);
    }
    if (input.keywords != null) {
      const keywords = this.normalizeKeywords(input.keywords, warnings, row.keywords, "existing keywords");
      keywordsText = keywords.join(", ");
      fields.push("keywords = ?");
      values.push(keywordsText);
    }
    if (input.usage_scenario !== undefined) {
      const usage = this.normalizeUsageScenario(input.usage_scenario, warnings);
      usageJson = JSON.stringify(usage);
      fields.push("usage_scenario = ?");
      values.push(usageJson);
    }
    if (fields.length === 0) {
      return {
        success: true,
        id: row.id,
        scopeKind: row.scope_kind,
        category: row.category,
        source: row.source,
        warnings,
        message: withAdjustments(`no fields to update for id=${row.id}; nothing changed`, warnings),
        memory: this.rowToMemory(row),
      };
    }

    if (title.toLowerCase() !== row.title.toLowerCase()) {
      const dup = this.db
        .prepare(
          `SELECT id FROM memories WHERE status = 'active' AND lower(title) = lower(?) AND scope_kind = ? AND scope_key = ? AND id != ?`,
        )
        .get(title, row.scope_kind, row.scope_key, row.id);
      if (dup) {
        throw new MemoryError(
          `another active memory titled "${title}" already exists in the ${row.scope_kind} scope (id=${dup.id}); choose another title or update that record`,
        );
      }
    }

    let usage = [];
    try {
      usage = JSON.parse(usageJson);
    } catch {
      usage = [];
    }
    const searchText = buildSearchText([title, keywordsText, usage.join(" "), content]);
    fields.push("search_text = ?");
    values.push(searchText);
    const nextSource = reqSource === "user" ? "user" : reqSource === "auto" ? "auto" : row.source;
    fields.push("source = ?");
    values.push(nextSource);
    const now = nowIso();
    fields.push("updated_at = ?");
    values.push(now);
    values.push(row.id);

    this.db.prepare(`UPDATE memories SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    const updated = this.getMemoryRow(row.id);
    this.mirrorUpsert(updated, row);
    return {
      success: true,
      id: row.id,
      scopeKind: row.scope_kind,
      category: row.category,
      source: nextSource,
      warnings,
      message: withAdjustments(
        `updated long-term memory id=${row.id} (${fields
          .filter((f) => !f.startsWith("search_text") && !f.startsWith("updated_at"))
          .map((f) => f.split(" ")[0])
          .join(", ")})`,
        warnings,
      ),
      memory: this.rowToMemory(updated),
    };
  }

  deleteMemory(input = {}) {
    if (!input.id) throw new MemoryError("id is required for delete");
    const id = String(input.id);
    const rawSource = normalizeSourceInput(input.source);
    if (rawSource !== null && rawSource !== "user" && rawSource !== "auto") {
      throw new MemoryError('source must be "user" or "auto"');
    }
    // Omitting source means "not an autonomous cleanup": explicit delete is
    // allowed, while source="auto" (used by reflection) still respects the
    // source=user protection.
    const source = rawSource ?? "user";

    const stm = this.db.prepare(`SELECT * FROM short_term_memories WHERE id = ?`).get(id);
    if (stm) return this.deleteShortTerm(id, source);

    const row = this.db.prepare(`SELECT * FROM memories WHERE id = ? AND status = 'active'`).get(id);
    if (!row) throw new MemoryError(`no active memory with id=${id}`);
    if (!this.isScopeReadable(row.scope_kind, row.scope_key)) {
      throw new MemoryError(
        `memory id=${row.id} belongs to another workspace scope and cannot be deleted from here`,
      );
    }
    if (row.source === "user" && source !== "user") {
      throw new MemoryError(
        `memory id=${row.id} is user-maintained (source=user) and cannot be deleted with source=auto; pass source="user" with the user's requested deletion, or omit source`,
      );
    }
    this._transaction(() => {
      this._prep(`DELETE FROM memories WHERE id = ?`).run(id);
      this._prep(`DELETE FROM memory_vectors WHERE memory_id = ?`).run(id);
    });
    this.mirrorRemove(row);
    return {
      success: true,
      id,
      message: `deleted long-term memory id=${id}`,
    };
  }

  getMemoryRow(id) {
    return this._prep(`SELECT * FROM memories WHERE id = ?`).get(id);
  }

  touchMemories(ids) {
    if (!ids || ids.length === 0) return;
    const unique = [...new Set(ids)];
    const now = nowIso();
    try {
      // One statement keeps this atomic and avoids per-row FTS churn (the FTS
      // trigger only fires when search_text changes).
      const placeholders = unique.map(() => "?").join(",");
      this._prep(
        `UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id IN (${placeholders})`,
      ).run(now, ...unique);
    } catch (err) {
      logWarn("touch failed", err?.message);
    }
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  getMemoriesByTitles(titles = []) {
    if (!Array.isArray(titles)) throw new MemoryError("titles must be an array of strings");
    const clean = titles.map((t) => oneLine(t)).filter(Boolean);
    if (clean.length === 0) throw new MemoryError("titles is required (1-5 exact titles)");
    if (clean.length > 5) throw new MemoryError("titles: at most 5 titles per call");
    const longTerm = [];
    const shortTerm = [];
    const missing = [];
    const seen = new Set();
    const keywordPool = new Set();

    const stmtLong = this.db.prepare(
      `SELECT * FROM memories
       WHERE status = 'active' AND lower(title) = lower(?)
         AND (scope_kind = 'global' OR (scope_kind = 'project' AND scope_key = ?))
       ORDER BY CASE scope_kind WHEN 'global' THEN 0 ELSE 1 END, updated_at DESC`,
    );
    const stmtShort = this.db.prepare(
      `SELECT * FROM short_term_memories
       WHERE lower(title) = lower(?)
         AND (scope_kind = 'global' OR (scope_kind = 'project' AND scope_key = ?))
       ORDER BY event_time DESC LIMIT 5`,
    );
    for (const title of clean) {
      const rows = stmtLong.all(title, this.projectKey).map((r) => this.rowToMemory(r));
      const sts = stmtShort.all(title, this.projectKey).map((r) => this.rowToShortTerm(r));
      if (rows.length === 0 && sts.length === 0) missing.push(title);
      for (const r of rows) {
        if (!seen.has(r.id)) {
          seen.add(r.id);
          longTerm.push(r);
          for (const k of r.keywords) keywordPool.add(k.toLowerCase());
        }
      }
      for (const s of sts) shortTerm.push(s);
    }
    this.touchMemories(longTerm.map((m) => m.id));

    const related = [];
    if (keywordPool.size > 0) {
      const readable = this._prep(
        `SELECT id, title, keywords, scope_kind, category FROM memories WHERE status = 'active'
           AND (scope_kind = 'global' OR (scope_kind = 'project' AND scope_key = ?))
         ORDER BY updated_at DESC LIMIT 300`,
      ).all(this.projectKey);
      for (const m of readable) {
        if (seen.has(m.id)) continue;
        const hay = `${m.title} ${m.keywords}`.toLowerCase();
        let hit = false;
        for (const k of keywordPool) {
          if (hay.includes(k)) {
            hit = true;
            break;
          }
        }
        if (hit) {
          related.push({ id: m.id, title: m.title, scopeKind: m.scope_kind, category: m.category });
          if (related.length >= 5) break;
        }
      }
    }
    return { longTerm, shortTerm, missing, related };
  }

  async _vectorCandidates(query) {
    if (!this.embeddingConfig) return new Map();
    const qvec = await embedText(query, this.embeddingConfig, {
      timeoutMs: Math.min(this.embeddingConfig.timeoutMs, 4000),
    });
    if (!qvec) return new Map();
    // Join only readable active memories; never materialise every memory body.
    const vectors = this._prep(
      `SELECT v.memory_id AS memory_id, v.dim AS dim, v.vector AS vector
       FROM memory_vectors v JOIN memories m ON m.id = v.memory_id
       WHERE m.status = 'active'
         AND (m.scope_kind = 'global' OR (m.scope_kind = 'project' AND m.scope_key = ?))`,
    ).all(this.projectKey);
    const sims = [];
    for (const v of vectors) {
      if (v.dim !== qvec.length) continue;
      const vec = fromBlob(v.vector);
      if (!vec || vec.length !== qvec.length) continue;
      const sim = cosineSimilarity(qvec, vec);
      if (sim >= 0.25) sims.push({ id: v.memory_id, sim });
    }
    sims.sort((a, b) => b.sim - a.sim);
    const out = new Map();
    sims.slice(0, 30).forEach((s, i) => out.set(s.id, { rank: i + 1, sim: s.sim }));
    return out;
  }

  async searchMemory(options = {}) {
    const query = oneLine(options.query);
    if (!query) throw new MemoryError("query is required (one complete sentence with topic and context)");
    if (query.length > 2000) throw new MemoryError("query is too long (max 2000 characters)");
    const limit = Math.max(1, Math.min(Number(options.limit) || 5, 10));
    const now = Date.now();
    const sinceMs = options.since != null && options.since !== "" ? parseRelativeTime(options.since, now) : null;
    const untilMs = options.until != null && options.until !== "" ? parseRelativeTime(options.until, now) : null;
    if (Number.isNaN(sinceMs)) throw new MemoryError(`invalid since value "${options.since}" (use e.g. 30m, 2h, 7d, 1w)`);
    if (Number.isNaN(untilMs)) throw new MemoryError(`invalid until value "${options.until}" (use e.g. 30m, 2h, now)`);
    const extraKeywords = splitKeywords(options.keywords).map((k) => k.toLowerCase());
    const match = buildMatchQuery(query);

    const readableWhere = `(m.scope_kind = 'global' OR (m.scope_kind = 'project' AND m.scope_key = ?))`;

    let ftsRows = [];
    if (match) {
      try {
        ftsRows = this._prep(
          `SELECT m.id AS id, bm25(memories_fts) AS bm
           FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
           WHERE memories_fts MATCH ? AND m.status = 'active' AND ${readableWhere}
           ORDER BY bm LIMIT 60`,
        ).all(match, this.projectKey);
      } catch (err) {
        logWarn("fts query failed", err?.message);
      }
    }

    const vecMap = await this._vectorCandidates(query);

    const scored = new Map();
    ftsRows.forEach((r, i) => {
      scored.set(r.id, {
        id: r.id,
        score: 1 / (60 + i + 1),
        ftsRank: i + 1,
        vecSim: null,
        matchedBy: ["fts"],
      });
    });
    for (const [id, v] of vecMap) {
      const existing = scored.get(id);
      if (existing) {
        existing.score += 1 / (60 + v.rank);
        existing.vecSim = v.sim;
        existing.matchedBy.push("vector");
      } else {
        scored.set(id, {
          id,
          score: 1 / (60 + v.rank),
          ftsRank: null,
          vecSim: v.sim,
          matchedBy: ["vector"],
        });
      }
    }

    // Fetch bodies only for candidates that actually matched (FTS top-60 +
    // vector top-30), not for the whole memory table.
    const memById = new Map();
    const candidateIds = [...scored.keys()];
    if (candidateIds.length > 0) {
      const placeholders = candidateIds.map(() => "?").join(",");
      const rows = this._prep(`SELECT * FROM memories WHERE id IN (${placeholders})`).all(...candidateIds);
      for (const raw of rows) memById.set(raw.id, this.rowToMemory(raw));
    }

    const ranked = [];
    for (const item of scored.values()) {
      const memory = memById.get(item.id);
      if (!memory) continue;
      let score = item.score;
      const matchedBy = [...item.matchedBy];
      if (extraKeywords.length > 0) {
        const hay = `${memory.title}\n${memory.keywords.join(" ")}\n${memory.usageScenario.join(" ")}\n${memory.content}`.toLowerCase();
        let bonusHits = 0;
        for (const k of extraKeywords) if (hay.includes(k)) bonusHits += 1;
        if (bonusHits > 0) {
          score += 0.02 * bonusHits;
          matchedBy.push("keyword");
        }
      }
      ranked.push({
        memory,
        score,
        ftsRank: item.ftsRank,
        vecSim: item.vecSim,
        matchedBy,
      });
    }
    ranked.sort((a, b) => b.score - a.score);
    const longTerm = ranked.slice(0, limit);
    const recommended = ranked
      .slice(limit, limit + 5)
      .map((x) => ({
        id: x.memory.id,
        title: x.memory.title,
        scopeKind: x.memory.scopeKind,
        category: x.memory.category,
      }));
    this.touchMemories(longTerm.map((x) => x.memory.id));

    // Short-term history: topic matched, filtered by event time.
    let shortTerm = [];
    if (match) {
      try {
        const sts = this._prep(
          `SELECT s.* FROM short_term_fts JOIN short_term_memories s ON s.rowid = short_term_fts.rowid
           WHERE short_term_fts MATCH ? AND (s.scope_kind = 'global' OR (s.scope_kind = 'project' AND s.scope_key = ?))
           ORDER BY bm25(short_term_fts) LIMIT 20`,
        ).all(match, this.projectKey);
        shortTerm = sts
          .map((r) => this.rowToShortTerm(r))
          .filter((s) => {
            const t = Date.parse(s.eventTime);
            if (sinceMs != null && !(t >= sinceMs)) return false;
            if (untilMs != null && !(t <= untilMs)) return false;
            return true;
          })
          .slice(0, 5);
      } catch (err) {
        logWarn("short-term fts failed", err?.message);
      }
    }

    return {
      query,
      longTerm: longTerm.map((x) => ({ ...x, score: x.score, matchedBy: x.matchedBy })),
      recommended,
      shortTerm,
      maxScore: ranked[0]?.score ?? 0,
      vectorUsed: vecMap.size > 0,
    };
  }

  // ---------------------------------------------------------------------------
  // Short-term memories & reflection state
  // ---------------------------------------------------------------------------

  createShortTerm(input = {}) {
    const title = this.normalizeTitle(input.title);
    const digest = oneLine(input.digest);
    if (!digest) throw new MemoryError("short-term digest is required");
    const content = String(input.content ?? "").replace(/\r\n?/g, "\n").trim();
    if (!content) throw new MemoryError("short-term content is required");
    const keywords = splitKeywords(input.keywords).slice(0, 8).join(", ");
    const scopeKind = input.scopeKind === "global" ? "global" : "project";
    const scopeKey = scopeKind === "global" ? "" : input.scopeKey || this.projectKey;
    const eventTime = input.eventTime || nowIso();
    const id = newId("stm");
    const now = nowIso();
    const searchText = buildSearchText([title, keywords, digest, content]);
    this.db
      .prepare(
        `INSERT INTO short_term_memories (id, scope_kind, scope_key, session_id, title, digest, content, keywords, search_text, event_time, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        scopeKind,
        scopeKey,
        input.sessionId ?? null,
        title,
        digest,
        content,
        keywords,
        searchText,
        eventTime,
        now,
        now,
      );
    return { success: true, id, title, digest, eventTime };
  }

  deleteShortTerm(id, source) {
    if (source !== "user") {
      throw new MemoryError("short-term memories allow deletion only with source=\"user\"");
    }
    const stm = this.db.prepare(`SELECT * FROM short_term_memories WHERE id = ?`).get(id);
    if (!stm) throw new MemoryError(`no short-term memory with id=${id}`);
    this.db.prepare(`DELETE FROM short_term_memories WHERE id = ?`).run(id);
    return { success: true, id, message: `deleted short-term memory id=${id}` };
  }

  recentShortTerms(limit = 3) {
    return this.db
      .prepare(
        `SELECT * FROM short_term_memories
         WHERE (scope_kind = 'global' OR (scope_kind = 'project' AND scope_key = ?))
         ORDER BY event_time DESC LIMIT ?`,
      )
      .all(this.projectKey, limit)
      .map((r) => this.rowToShortTerm(r));
  }

  getReflectionState(sessionId) {
    return this.db.prepare(`SELECT * FROM session_reflections WHERE session_id = ?`).get(sessionId) ?? null;
  }

  recordReflection(sessionId, { lastMessageId = null, summaryTitle = null } = {}) {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO session_reflections (session_id, last_message_id, last_reflected_at, turns, summary_title)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           last_message_id = excluded.last_message_id,
           last_reflected_at = excluded.last_reflected_at,
           turns = session_reflections.turns + 1,
           summary_title = COALESCE(excluded.summary_title, session_reflections.summary_title)`,
      )
      .run(sessionId, lastMessageId, now, summaryTitle);
  }

  // ---------------------------------------------------------------------------
  // Overview
  // ---------------------------------------------------------------------------

  getOverview(options = {}) {
    const maxTitles = Math.max(0, Number(options.maxTitles ?? this.overviewLimit) || 50);
    const counts = this._prep(
      `SELECT scope_kind AS kind, COUNT(*) AS c FROM memories
       WHERE status = 'active' AND (scope_kind = 'global' OR (scope_kind = 'project' AND scope_key = ?))
       GROUP BY scope_kind`,
    ).all(this.projectKey);
    const scopeCounts = { global: 0, project: 0 };
    let total = 0;
    for (const r of counts) {
      const c = Number(r.c ?? 0);
      total += c;
      if (r.kind === "global" || r.kind === "project") scopeCounts[r.kind] = c;
    }
    const included = this._prep(
      `SELECT id, scope_kind, scope_key, title, keywords, usage_scenario, category, source, updated_at
       FROM memories
       WHERE status = 'active' AND (scope_kind = 'global' OR (scope_kind = 'project' AND scope_key = ?))
       ORDER BY CASE scope_kind WHEN 'global' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT ?`,
    )
      .all(this.projectKey, maxTitles === 0 ? -1 : maxTitles)
      .map((r) => this.rowToMemoryLite(r));
    const build = (scopeKind) => {
      const groups = new Map();
      for (const m of included.filter((x) => x.scopeKind === scopeKind)) {
        const g = categoryGroup(m.category);
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(m);
      }
      return [...groups.entries()].sort(
        (a, b) => (GROUP_ORDER.indexOf(a[0]) + 1 || 99) - (GROUP_ORDER.indexOf(b[0]) + 1 || 99),
      );
    };
    return {
      projectDir: this.projectDir,
      projectKey: this.projectKey,
      mode: this.mode,
      total,
      included: included.length,
      truncated: total > included.length,
      groups: { global: build("global"), project: build("project") },
      scopeCounts,
      shortTerm: options.includeShortTerm === false ? [] : this.recentShortTerms(3),
    };
  }

  getOverviewVersion() {
    const row = this._prep(
      `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS u FROM memories
       WHERE status = 'active' AND (scope_kind = 'global' OR (scope_kind = 'project' AND scope_key = ?))`,
    ).get(this.projectKey);
    const stm = this._prep(
      `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS u FROM short_term_memories
       WHERE (scope_kind = 'global' OR (scope_kind = 'project' AND scope_key = ?))`,
    ).get(this.projectKey);
    return `${row.c}:${row.u}|${stm.c}:${stm.u}`;
  }

  stats() {
    const count = (sql, ...args) => Number(this.db.prepare(sql).get(...args)?.c ?? 0);
    return {
      home: this.home,
      dbPath: this.dbPath,
      projectDir: this.projectDir,
      projectKey: this.projectKey,
      mode: this.mode,
      global: count(`SELECT COUNT(*) AS c FROM memories WHERE status='active' AND scope_kind='global'`),
      project: count(
        `SELECT COUNT(*) AS c FROM memories WHERE status='active' AND scope_kind='project' AND scope_key=?`,
        this.projectKey,
      ),
      shortTerm: count(
        `SELECT COUNT(*) AS c FROM short_term_memories WHERE scope_kind='global' OR (scope_kind='project' AND scope_key=?)`,
        this.projectKey,
      ),
      vectors: count(`SELECT COUNT(*) AS c FROM memory_vectors`),
      embeddings: this.embeddingConfig ? `${this.embeddingConfig.model} @ ${this.embeddingConfig.endpoint}` : "off",
    };
  }

  // ---------------------------------------------------------------------------
  // Embeddings
  // ---------------------------------------------------------------------------

  async tryEmbedMemory(id) {
    if (!this.embeddingConfig) return null;
    const row = this.getMemoryRow(id);
    if (!row) return null;
    const mem = this.rowToMemory(row);
    const text = `${mem.title}\n${mem.keywords.join(", ")}\n${mem.usageScenario.join(" ")}\n${mem.content}`;
    const vec = await embedText(text, this.embeddingConfig);
    if (!vec) return null;
    this.db
      .prepare(
        `INSERT INTO memory_vectors (memory_id, model, dim, vector, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET model=excluded.model, dim=excluded.dim, vector=excluded.vector, updated_at=excluded.updated_at`,
      )
      .run(id, this.embeddingConfig.model, vec.length, toBlob(vec), nowIso());
    return vec.length;
  }

  async backfillVectors(limit = 100) {
    if (!this.embeddingConfig) return { embedded: 0, pending: 0 };
    const rows = this.db
      .prepare(
        `SELECT m.id FROM memories m LEFT JOIN memory_vectors v ON v.memory_id = m.id
         WHERE m.status='active' AND v.memory_id IS NULL LIMIT ?`,
      )
      .all(limit);
    let embedded = 0;
    for (const r of rows) {
      const dim = await this.tryEmbedMemory(r.id);
      if (dim) embedded += 1;
    }
    const pending = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM memories m LEFT JOIN memory_vectors v ON v.memory_id = m.id WHERE m.status='active' AND v.memory_id IS NULL`,
        )
        .get()?.c ?? 0,
    );
    return { embedded, pending };
  }

  // ---------------------------------------------------------------------------
  // KV helpers
  // ---------------------------------------------------------------------------

  getKV(key) {
    const row = this.db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key);
    if (!row) return null;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  }

  setKV(key, value) {
    this.db
      .prepare(
        `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso());
  }

  // ---------------------------------------------------------------------------
  // Markdown mirror (best effort; DB is the source of truth)
  // ---------------------------------------------------------------------------

  scopeDir(scopeKind, scopeKey) {
    if (scopeKind === "global") return path.join(this.mirrorRoot, "global");
    let base = "project";
    try {
      base = safeFilePart(path.basename(scopeKey.replace(/\//g, path.sep)), 32) || "project";
    } catch {
      base = "project";
    }
    const hash = createHash("sha1").update(String(scopeKey)).digest("hex").slice(0, 8);
    return path.join(this.mirrorRoot, "projects", `${base}-${hash}`);
  }

  mirrorFileName(row) {
    return `${safeFilePart(row.title, 36)}-${row.id}.md`;
  }

  renderMirrorFile(row) {
    const usage = (() => {
      try {
        const u = JSON.parse(row.usage_scenario || "[]");
        return Array.isArray(u) ? u : [];
      } catch {
        return [];
      }
    })();
    const kw = splitKeywords(row.keywords);
    return [
      "---",
      `id: ${yamlString(row.id)}`,
      `title: ${yamlString(row.title)}`,
      `category: ${yamlString(row.category)}`,
      `source: ${yamlString(row.source)}`,
      `scope: ${yamlString(row.scope_kind)}`,
      `keywords: [${kw.map(yamlString).join(", ")}]`,
      `usage_scenario: [${usage.map(yamlString).join(", ")}]`,
      `created_at: ${yamlString(row.created_at)}`,
      `updated_at: ${yamlString(row.updated_at)}`,
      "---",
      "",
      row.content,
      "",
    ].join("\n");
  }

  mirrorUpsert(row, previousRow = null) {
    if (!this.filesEnabled || !row) return;
    try {
      const dir = this.scopeDir(row.scope_kind, row.scope_key);
      mkdirSync(dir, { recursive: true });
      const fileName = this.mirrorFileName(row);
      // Renames are the only case where the old filename differs; no need to
      // scan the directory on every write.
      if (previousRow && previousRow.title !== row.title) {
        const oldFile = path.join(dir, this.mirrorFileName(previousRow));
        if (oldFile !== path.join(dir, fileName)) {
          try {
            unlinkSync(oldFile);
          } catch {
            // ignore missing old file
          }
        }
      }
      atomicWrite(path.join(dir, fileName), this.renderMirrorFile(row));
      const indexChanged =
        !previousRow ||
        previousRow.title !== row.title ||
        previousRow.usage_scenario !== row.usage_scenario;
      if (indexChanged) this.rebuildMirrorIndex(row.scope_kind, row.scope_key);
    } catch (err) {
      logWarn("mirror upsert failed", err?.message);
    }
  }

  mirrorRemove(row) {
    if (!this.filesEnabled || !row) return;
    try {
      const dir = this.scopeDir(row.scope_kind, row.scope_key);
      try {
        unlinkSync(path.join(dir, this.mirrorFileName(row)));
      } catch {
        // ignore missing file
      }
      this.rebuildMirrorIndex(row.scope_kind, row.scope_key);
    } catch (err) {
      logWarn("mirror remove failed", err?.message);
    }
  }

  rebuildMirrorIndex(scopeKind, scopeKey) {
    if (!this.filesEnabled) return;
    try {
      const dir = this.scopeDir(scopeKind, scopeKey);
      mkdirSync(dir, { recursive: true });
      const rows =
        scopeKind === "global"
          ? this._prep(
              `SELECT id, title, usage_scenario, category FROM memories WHERE status='active' AND scope_kind='global' ORDER BY updated_at DESC`,
            ).all()
          : this._prep(
              `SELECT id, title, usage_scenario, category FROM memories WHERE status='active' AND scope_kind='project' AND scope_key=? ORDER BY updated_at DESC`,
            ).all(scopeKey);
      const lines = [
        `# Memory index — ${scopeKind === "global" ? "global" : `project ${scopeKey}`}`,
        "",
        `> Auto-generated by opencode-qoder-memory. ${rows.length} active memories. Edit memories via the memory tools, not by hand.`,
        "",
      ];
      const groups = new Map();
      for (const raw of rows) {
        const g = categoryGroup(raw.category);
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(raw);
      }
      const ordered = [...groups.entries()].sort(
        (a, b) => (GROUP_ORDER.indexOf(a[0]) + 1 || 99) - (GROUP_ORDER.indexOf(b[0]) + 1 || 99),
      );
      for (const [g, items] of ordered) {
        lines.push(`## ${GROUP_DISPLAY[g] ?? g}`, "");
        for (const raw of items) {
          let usage = [];
          try {
            const parsed = JSON.parse(raw.usage_scenario || "[]");
            if (Array.isArray(parsed)) usage = parsed;
          } catch {
            usage = [];
          }
          const usageText = usage.length ? ` — ${usage.join("; ")}` : "";
          lines.push(`- [${raw.title}](${this.mirrorFileName(raw)})${usageText}`);
        }
        lines.push("");
      }
      if (rows.length === 0) lines.push("_No memories yet._", "");
      atomicWrite(path.join(dir, "MEMORY.md"), lines.join("\n"));
    } catch (err) {
      logWarn("mirror index rebuild failed", err?.message);
    }
  }

  rebuildAllMirrorIndexes() {
    if (!this.filesEnabled) return;
    this.rebuildMirrorIndex("global", "");
    const projects = this.db
      .prepare(`SELECT DISTINCT scope_key FROM memories WHERE scope_kind='project'`)
      .all();
    for (const p of projects) this.rebuildMirrorIndex("project", p.scope_key);
  }
}

export { formatTimestamp };
