import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { renderOverview } from "../src/contract.mjs";
import { MemoryError, MemoryStore, normalizeProjectKey } from "../src/store.mjs";
import { analyzeTokens } from "../src/text.mjs";

function tempDir(prefix = "ocmem-test-") {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("text helpers", () => {
  it("tokenizes CJK into bigrams and latin into words", () => {
    const tokens = analyzeTokens("偏好使用 TypeScript 与 Bun");
    assert.ok(tokens.includes("偏好"));
    assert.ok(tokens.includes("typescript"));
    assert.ok(tokens.includes("bun"));
  });
});

describe("MemoryStore CRUD", () => {
  let home;
  let projectDir;
  let store;

  beforeEach(() => {
    home = tempDir();
    projectDir = tempDir("ocmem-proj-");
    store = new MemoryStore({ home, projectDir, env: {} });
  });

  afterEach(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("keeps titles unique per scope and supports global/project scopes", () => {
    const g = store.createMemory({
      title: "回答语言偏好",
      content: "用户希望始终使用中文回答。",
      keywords: "中文, 语言偏好",
      scope: "global",
      source: "user",
    });
    assert.equal(g.scope, "global");
    assert.equal(g.source, "user");

    const p = store.createMemory({
      title: "项目构建命令",
      content: "使用 npm test 运行测试。",
      keywords: "npm, 测试",
    });
    assert.equal(p.scope, "project");
    assert.equal(p.source, "auto");

    // Same title in another scope is allowed.
    const p2 = store.createMemory({ title: "回答语言偏好", content: "本项目内用中文。", keywords: "中文" });
    assert.equal(p2.scope, "project");

    // Same title in same scope (case-insensitive) is rejected.
    assert.throws(
      () => store.createMemory({ title: "回答语言偏好", content: "dup", keywords: "中文", scope: "project" }),
      (err) => err instanceof MemoryError && /already exists/.test(err.message) && err.message.includes(p2.id),
    );
    store.createMemory({ title: "API Design Rules", content: "x", keywords: "api" });
    assert.throws(
      () => store.createMemory({ title: "api design rules", content: "y", keywords: "api" }),
      /already exists/,
    );

    // Re-creating after delete works.
    store.deleteMemory({ id: p2.id });
    const recreated = store.createMemory({ title: "回答语言偏好", content: "新的。", keywords: "中文" });
    assert.ok(recreated.id);
  });

  it("updates, normalizes soft limits and deletes", () => {
    const res = store.createMemory({
      title: "长标题".repeat(50),
      content: "正文",
      keywords: "a,b,c,d,e,f",
    });
    assert.equal(res.memory.keywords.length, 5);
    assert.equal(Array.from(res.memory.title).length, 100);
    assert.match(res.message, /adjusted:/);

    // Missing keywords derive from the title.
    const minimal = store.createMemory({ title: "最小记忆", content: "只给标题和正文。" });
    assert.deepEqual(minimal.memory.keywords, ["最小记忆"]);
    assert.equal(minimal.memory.scope, "project");

    // Partial update keeps untouched fields and source unless given.
    const upd = store.updateMemory({ id: minimal.id, content: "更新后的正文。", keywords: "新关键词" });
    assert.equal(upd.memory.content, "更新后的正文。");
    assert.deepEqual(upd.memory.keywords, ["新关键词"]);
    assert.equal(upd.memory.title, "最小记忆");

    const promoted = store.updateMemory({ id: minimal.id, source: "user" });
    assert.equal(promoted.source, "user");
    assert.equal(promoted.memory.content, "更新后的正文。");

    // Scope can move in place: project -> global -> project.
    const toGlobal = store.updateMemory({ id: minimal.id, scope: "global" });
    assert.equal(toGlobal.scope, "global");
    assert.equal(toGlobal.memory.scope, "global");
    assert.equal(toGlobal.memory.scopeKey, "");
    assert.match(toGlobal.message, /scope project -> global/);
    store.createMemory({ title: "最小记忆", content: "同名的 project 记忆", scope: "project" });
    assert.throws(() => store.updateMemory({ id: minimal.id, scope: "project" }), /already exists/);
    const back = store.updateMemory({ id: minimal.id, scope: "project", title: "最小记忆改" });
    assert.equal(back.memory.scope, "project");
    assert.equal(back.memory.scopeKey, store.projectKey);
    assert.equal(back.memory.title, "最小记忆改");
    const same = store.updateMemory({ id: minimal.id, scope: "project", title: "最小记忆再改" });
    assert.equal(same.memory.title, "最小记忆再改");

    // Move to an arbitrary project scope key (and create directly there).
    const foreign = store.createMemory({ title: "外部项目记忆", content: "c", scope: "global" });
    const movedOut = store.updateMemory({ id: foreign.id, scope: "project", scopeKey: "id:otherproj" });
    assert.equal(movedOut.memory.scope, "project");
    assert.equal(movedOut.memory.scopeKey, "id:otherproj");
    assert.match(movedOut.message, /scope global -> project id:otherproj/);
    assert.throws(() => store.updateMemory({ id: foreign.id, content: "x" }), /another workspace scope/);
    const direct = store.createMemory({
      title: "直接写入外部项目",
      content: "c",
      scope: "project",
      scopeKey: "id:otherproj",
    });
    assert.equal(direct.memory.scopeKey, "id:otherproj");

    // Hard errors.
    assert.throws(() => store.createMemory({ title: "", content: "c" }), /title is required/);
    assert.throws(() => store.createMemory({ title: "t", content: "" }), /content is required/);
    assert.throws(() => store.createMemory({ title: "t2", content: "c", source: "bot" }), /source must be/);
    assert.throws(() => store.createMemory({ title: "t3", content: "c", scope: "world" }), /scope must be/);
    assert.throws(() => store.getMemoriesByTitles(["a", "b", "c", "d", "e", "f"]), /at most 5/);
    assert.throws(() => store.updateMemory({ id: "mem_nope", content: "x" }), /no memory/);

    const del = store.deleteMemory({ id: minimal.id });
    assert.equal(del.success, true);
    assert.throws(() => store.updateMemory({ id: minimal.id, content: "x" }), /no memory/);
  });

  it("gets memories by exact title (case-insensitive) and reports misses", () => {
    const a = store.createMemory({
      title: "API Design Rules",
      content: "Always version APIs.",
      keywords: "api, versioning",
    });
    store.createMemory({
      title: "Tailscale（Android/手机）",
      content: "无线调试。",
      scope: "global",
    });
    const res = store.getMemoriesByTitles(["api design rules", "tailscale(android/手机)", "不存在", "不存在"]);
    assert.equal(res.memories.length, 2);
    assert.equal(res.memories[0].id, a.id);
    assert.ok(res.memories.some((m) => m.title === "Tailscale（Android/手机）"));
    assert.deepEqual(res.missing, ["不存在"]);
  });

  it("isolates project scopes and builds a compact overview", () => {
    store.createMemory({ title: "全局偏好", content: "用户偏好简洁。", scope: "global" });
    store.createMemory({ title: "本项目笔记", content: "本项目内容。" });
    const other = tempDir("ocmem-other-");
    try {
      const otherStore = new MemoryStore({ home, projectDir: other, env: {} });
      try {
        otherStore.createMemory({ title: "其他项目笔记", content: "别处。" });
        const found = otherStore.getMemoriesByTitles(["本项目笔记"]);
        assert.equal(found.memories.length, 0);
        const ov = store.getOverview();
        assert.equal(ov.total, 2);
        assert.deepEqual(ov.global.map((m) => m.title), ["全局偏好"]);
        assert.deepEqual(ov.project.map((m) => m.title), ["本项目笔记"]);
        assert.equal(ov.truncated, false);
        // Cannot modify memory from another project.
        const otherRow = otherStore.db.prepare("SELECT id FROM memories WHERE scope = 'project'").get();
        assert.throws(() => store.deleteMemory({ id: otherRow.id }), /another workspace scope/);
      } finally {
        otherStore.close();
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("keeps pinned memories in the overview and budgets unpinned titles", () => {
    const budgetHome = tempDir("ocmem-budget-");
    const limited = new MemoryStore({
      home: budgetHome,
      projectDir: path.join(budgetHome, "proj"),
      env: { OPENCODE_MEMORY_OVERVIEW_BUDGET: "30", OPENCODE_MEMORY_TIDY_HIDDEN: "1" },
    });
    try {
      const pinned = limited.createMemory({
        title: "始终显示的规则",
        content: "规则正文。",
        keywords: "规则",
        scope: "global",
        pinned: true,
      });
      assert.equal(pinned.memory.pinned, true);
      for (let i = 0; i < 6; i += 1) {
        limited.createMemory({
          title: `参考资料${i}号`,
          content: `参考资料正文${i}。`,
          keywords: "资料",
          scope: "global",
        });
      }
      const ov = limited.getOverview();
      assert.ok(ov.global.some((m) => m.title === "始终显示的规则"));
      assert.ok(ov.global.length >= 1 && ov.global.length < 7);
      assert.equal(ov.truncated, true);
      // Only when the overview actually overflows does the tidy hint appear.
      assert.match(renderOverview(limited, ov), /spawn memory-curator subagent to tidy/);
      // Unpinning removes the exemption.
      limited.updateMemory({ id: pinned.id, pinned: false });
      const ov2 = limited.getOverview();
      assert.ok(ov2.global.every((m) => m.pinned === false));
    } finally {
      limited.close();
      rmSync(budgetHome, { recursive: true, force: true });
    }
  });

  it("applies the same tidy alert to project pinned memories", () => {
    const projectHome = tempDir("ocmem-proj-pinned-");
    const limited = new MemoryStore({
      home: projectHome,
      projectDir: path.join(projectHome, "proj"),
      env: { OPENCODE_MEMORY_TIDY_PINNED: "1" },
    });
    try {
      limited.createMemory({ title: "项目规则一", content: "规则。", keywords: "规则", pinned: true });
      limited.createMemory({ title: "项目规则二", content: "规则。", keywords: "规则", pinned: true });
      const ov = limited.getOverview();
      assert.equal(ov.pinned.project, 2);
      assert.equal(ov.tidy.pinnedProject, 2);
      assert.match(renderOverview(limited, ov), /2 pinned project; spawn memory-curator subagent to tidy/);
    } finally {
      limited.close();
      rmSync(projectHome, { recursive: true, force: true });
    }
  });

  it("truncates the overview to the configured limit", () => {
    const limitedHome = tempDir("ocmem-limit-");
    const limited = new MemoryStore({
      home: limitedHome,
      projectDir: path.join(limitedHome, "proj"),
      env: { OPENCODE_MEMORY_OVERVIEW_LIMIT: "2" },
    });
    try {
      for (let i = 0; i < 3; i += 1) {
        limited.createMemory({ title: `记忆${i}`, content: `内容${i}`, scope: "global" });
      }
      const ov = limited.getOverview();
      assert.equal(ov.total, 3);
      assert.equal(ov.global.length, 2);
      assert.equal(ov.truncated, true);
    } finally {
      limited.close();
      rmSync(limitedHome, { recursive: true, force: true });
    }
  });

  it("searches Chinese and English memories through FTS5", async () => {
    store.createMemory({
      title: "中文沟通偏好",
      content: "用户要求所有回复使用简体中文，并且保持简洁。",
      keywords: "中文, 简洁",
      scope: "global",
    });
    store.createMemory({
      title: "Database migration policy",
      content: "All schema changes must ship with a rollback script and run through the migration runner.",
      keywords: "database, migration",
    });
    const zh = await store.searchMemory({ query: "用户希望回复用什么语言" });
    assert.ok(zh.memories.some((m) => m.title === "中文沟通偏好"));
    const en = await store.searchMemory({ query: "how do database migrations work" });
    assert.ok(en.memories.some((m) => m.title === "Database migration policy"));
    // Field (title/keyword) matches outrank content-only hits, and weak tails are dropped.
    store.createMemory({
      title: "部署前置检查",
      content: "发布前先在维护窗口停掉旧服务，再执行部署脚本。",
      keywords: "部署, 发布",
      scope: "global",
    });
    store.createMemory({
      title: "随手记录",
      content: "部署 部署 部署 旧服务 维护窗口 发布 发布 部署脚本",
      keywords: "杂项",
      scope: "global",
    });
    const ranked = await store.searchMemory({ query: "部署前先关旧服务" });
    assert.equal(ranked.memories[0].title, "部署前置检查");
    assert.ok(!ranked.memories.some((m) => m.title === "随手记录"));
    // Question filler words ("怎么") must not make "记忆怎么写" outrank a download memory.
    store.createMemory({ title: "记忆怎么写", content: "写规则和触发场景。", scope: "global" });
    store.createMemory({ title: "下载慢立即换通道", content: "换镜像或代理。", scope: "global" });
    const howto = await store.searchMemory({ query: "下载很慢怎么办" });
    assert.equal(howto.memories[0].title, "下载慢立即换通道");
    assert.ok(!howto.memories.some((m) => m.title === "记忆怎么写"));
    let none = await store.searchMemory({ query: "" }).catch((err) => err);
    assert.ok(none instanceof MemoryError);
  });
});

describe("memory usage analytics and usage-aware ranking", () => {
  function withStore(env, fn) {
    const home = tempDir("ocmem-usage-");
    const projectDir = tempDir("ocmem-usage-proj-");
    const store = new MemoryStore({ home, projectDir, env: env || {} });
    return Promise.resolve()
      .then(() => fn(store, home, projectDir))
      .finally(() => {
        store.close();
        rmSync(home, { recursive: true, force: true });
        rmSync(projectDir, { recursive: true, force: true });
      });
  }

  it("records exposures, retrievals, searches and sessions separately", async () => {
    await withStore({}, (store) => {
      const a = store.createMemory({ title: "运行时偏好", content: "中文简洁回答。", keywords: "偏好", scope: "global" });
      const b = store.createMemory({ title: "部署流程", content: "先停旧服务再发布。", keywords: "部署", scope: "global" });

      store.recordActiveSession("ses_a", "id:other");
      store.recordActiveSession("ses_b", store.projectKey);
      assert.equal(store.getRecentActiveSession(store.projectKey), "ses_b");

      store.recordMemoryUsage([a.id, b.id], { kind: "exposed", sessionId: "ses_b" });
      store.recordMemoryUsage([a.id, b.id], { kind: "exposed", sessionId: "ses_b" });
      store.recordMemoryUsage([a.id], { kind: "retrieved", tool: "GetMemory", sessionId: "ses_b" });
      store.recordMemoryUsage([b.id], { kind: "retrieved", tool: "SearchMemory", sessionId: "ses_c" });

      assert.equal(store.recordMemorySearch({ query: "部署流程", memoryIds: [b.id], sessionId: "ses_c" }), true);
      assert.equal(store.recordMemorySearch({ query: "不存在的主题", memoryIds: [], sessionId: "ses_c" }), true);

      const usage = store.getMemoryUsage();
      const ua = usage.get(a.id);
      const ub = usage.get(b.id);
      assert.equal(ua.exposedCount, 2);
      assert.equal(ua.exposedSessions, 1);
      assert.equal(ua.retrievedCount, 1);
      assert.equal(ua.retrievedSessions, 1);
      assert.equal(ua.searchHitCount, 0);
      assert.ok(ua.lastUsedAt);
      assert.equal(ub.exposedCount, 2);
      assert.equal(ub.retrievedCount, 1);
      assert.equal(ub.searchHitCount, 1);
      assert.equal(ub.retrievedSessions, 1);

      const counters = store.getUsageCounters();
      assert.deepEqual(counters.sessions, { exposed: 1, retrieved: 2 });
      assert.deepEqual(counters.searches, { total: 2, zeroHit: 1 });

      const recent = store.listRecentSearches(5);
      assert.equal(recent[0].query, "不存在的主题");
      assert.equal(recent[0].hitCount, 0);
      assert.equal(recent[1].hitCount, 1);
      assert.deepEqual(recent[1].memoryIds, [b.id]);
      assert.equal(recent[1].sessionId, "ses_c");

      // Unknown memory ids (e.g. deleted while a request was in flight) are ignored.
      assert.equal(store.recordMemoryUsage(["mem_missing"], { kind: "retrieved" }).updated, 0);
    });
  });

  it("boosts frequently retrieved memories in search ranking without overriding relevance", async () => {
    await withStore({}, async (store) => {
      const first = store.createMemory({
        title: "部署流程规范",
        content: "发布前先在维护窗口检查配置，然后执行部署脚本。",
        keywords: "部署, 发布",
        scope: "global",
      });
      const second = store.createMemory({
        title: "部署流程清单",
        content: "发布前先在维护窗口检查配置，然后执行部署脚本。",
        keywords: "部署, 发布",
        scope: "global",
      });
      // A content-only memory with many hits should still not beat title matches.
      store.createMemory({
        title: "随手记录",
        content: "部署 流程 部署 流程 部署 流程",
        keywords: "杂项",
        scope: "global",
      });

      const before = await store.searchMemory({ query: "部署流程" });
      assert.deepEqual(before.memories.map((m) => m.id).sort(), [first.id, second.id].sort());
      const originallyFirst = before.memories[0].id;
      const originallySecond = before.memories[1].id;

      // Retrieve the memory that used to rank second several times.
      for (let i = 0; i < 3; i += 1) {
        store.recordMemoryUsage([originallySecond], { kind: "retrieved", tool: "GetMemory" });
      }
      // Exposure alone must not affect ranking.
      for (let i = 0; i < 10; i += 1) {
        store.recordMemoryUsage([originallyFirst], { kind: "exposed" });
      }

      const after = await store.searchMemory({ query: "部署流程" });
      assert.equal(after.memories[0].id, originallySecond);
      assert.ok(!after.memories.some((m) => m.title === "随手记录"));
    });
  });

  it("keeps frequently retrieved memories inside the overview budget", async () => {
    await withStore({ OPENCODE_MEMORY_OVERVIEW_LIMIT: "1" }, (store) => {
      const used = store.createMemory({
        title: "常用排障手册",
        content: "遇到问题先看日志。",
        keywords: "排障",
        scope: "global",
      });
      // Newer memory that is only exposed (never retrieved) must not displace the used one.
      const newer = store.createMemory({
        title: "新写入但未使用",
        content: "刚写进来的内容。",
        keywords: "新",
        scope: "global",
      });
      store.recordMemoryUsage([used.id], { kind: "retrieved", tool: "GetMemory" });
      for (let i = 0; i < 5; i += 1) store.recordMemoryUsage([newer.id], { kind: "exposed" });

      const ov = store.getOverview();
      assert.equal(ov.total, 2);
      assert.deepEqual(ov.global.map((m) => m.id), [used.id]);
      assert.equal(ov.truncated, true);
    });
  });
});

describe("v2 to v3 migration", () => {
  it("backs up the old DB, keeps active core fields, and drops legacy structures", () => {
    const home = tempDir("ocmem-mig-");
    const projectDir = tempDir("ocmem-mig-proj-");
    const dbPath = path.join(home, "memory.db");
    const projectKey = normalizeProjectKey(projectDir);
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        scope_kind TEXT NOT NULL,
        scope_key TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        keywords TEXT NOT NULL DEFAULT '',
        usage_scenario TEXT NOT NULL DEFAULT '[]',
        category TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'auto',
        status TEXT NOT NULL DEFAULT 'active',
        search_text TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_accessed_at TEXT,
        access_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE short_term_memories (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE memory_vectors (memory_id TEXT PRIMARY KEY, dim INTEGER);
      CREATE TABLE session_reflections (session_id TEXT PRIMARY KEY);
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO memories (id, scope_kind, scope_key, title, content, keywords, usage_scenario, category, source, status, search_text, created_at, updated_at)
      VALUES
        ('mem_old1', 'global', '', '旧全局偏好', '用户喜欢简洁回答。', '简洁, 偏好', '["回答时"]', 'communication_style', 'user', 'active', 'old', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('mem_old2', 'project', '${projectKey}', '旧项目约定', '项目使用 npm test。', 'npm, 测试', '[]', 'project_architecture', 'auto', 'active', 'old', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
        ('mem_old3', 'project', '${projectKey}', '已停用', '不应迁移。', 'x', '[]', 'others', 'auto', 'inactive', 'old', '2026-01-01T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
      INSERT INTO short_term_memories VALUES ('st_1', '旧短期');
    `);
    old.close();
    mkdirSync(path.join(home, "files", "global"), { recursive: true });
    writeFileSync(path.join(home, "files", "global", "old.md"), "# old", "utf8");

    const store = new MemoryStore({ home, projectDir, env: {} });
    try {
      assert.equal(store.migratedFromV2, true);
      assert.ok(store.backupPath && existsSync(store.backupPath));
      const backup = new DatabaseSync(store.backupPath, { readOnly: true });
      const backupCols = backup.prepare("PRAGMA table_info(memories)").all().map((r) => r.name);
      assert.ok(backupCols.includes("category"));
      assert.equal(backup.prepare("SELECT COUNT(*) AS c FROM memories").get().c, 3);
      backup.close();

      // Legacy mirror moved aside.
      assert.equal(existsSync(path.join(home, "files")), false);
      assert.ok(readdirSync(home).some((name) => name.startsWith("files.bak-v2-")));

      // Legacy tables and columns are gone.
      for (const name of ["short_term_memories", "memory_vectors", "session_reflections"]) {
        assert.equal(store._hasTable(name), false, `${name} should be dropped`);
      }
      const cols = store.db.prepare("PRAGMA table_info(memories)").all().map((r) => r.name);
      assert.equal(cols.includes("category"), false);
      assert.equal(cols.includes("usage_scenario"), false);
      assert.equal(cols.includes("status"), false);

      const rows = store.listMemories();
      assert.equal(rows.length, 2);
      const g = rows.find((m) => m.id === "mem_old1");
      assert.equal(g.scope, "global");
      assert.equal(g.source, "user");
      assert.deepEqual(g.keywords, ["简洁", "偏好"]);
      const p = rows.find((m) => m.id === "mem_old2");
      assert.equal(p.scope, "project");
      assert.equal(p.scopeKey, store.projectKey);
      assert.equal(p.title, "旧项目约定");

      return store
        .searchMemory({ query: "用户喜欢什么回答风格" })
        .then((res) => {
          assert.ok(res.memories.some((m) => m.id === "mem_old1"));
        })
        .finally(() => {
          store.close();
          rmSync(home, { recursive: true, force: true });
          rmSync(projectDir, { recursive: true, force: true });
        });
    } catch (err) {
      store.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
      throw err;
    }
  });
});
