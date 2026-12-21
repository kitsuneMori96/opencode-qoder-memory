import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { MemoryError, MemoryStore, normalizeProjectKey } from "../src/store.mjs";
import { analyzeTokens, parseRelativeTime } from "../src/text.mjs";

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

  it("parses relative times", () => {
    const now = 1_000_000_000;
    assert.equal(parseRelativeTime("30m", now), now - 30 * 60_000);
    assert.equal(parseRelativeTime("2h", now), now - 2 * 3_600_000);
    assert.equal(parseRelativeTime("7d", now), now - 7 * 86_400_000);
    assert.equal(parseRelativeTime("1w", now), now - 7 * 86_400_000);
    assert.equal(parseRelativeTime("now", now), now);
    assert.ok(Number.isNaN(parseRelativeTime("soon", now)));
    assert.equal(parseRelativeTime("", now), null);
  });
});

describe("MemoryStore CRUD and protection rules", () => {
  let home;
  let projectDir;
  let store;

  beforeEach(() => {
    home = tempDir();
    projectDir = tempDir("ocmem-proj-");
    store = new MemoryStore({ home, projectDir, env: { OPENCODE_MEMORY_FILES: "1" } });
  });

  afterEach(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("routes scope by category and keeps titles unique per scope", () => {
    const g = store.createMemory({
      title: "回答语言偏好",
      content: "用户希望始终使用中文回答。",
      keywords: "中文, 语言偏好",
      usage_scenario: ["回答任何问题时"],
      category: "communication_style",
      source: "user",
    });
    assert.equal(g.scopeKind, "global");

    const p = store.createMemory({
      title: "项目构建命令",
      content: "使用 npm test 运行测试。",
      keywords: "npm, 测试",
      category: "project_engineering_configuration",
      source: "auto",
    });
    assert.equal(p.scopeKind, "project");

    // Same title in another scope is allowed.
    const p2 = store.createMemory({
      title: "回答语言偏好",
      content: "本项目内用中文。",
      keywords: "中文",
      category: "project_introduction",
    });
    assert.equal(p2.scopeKind, "project");

    // Same title in same scope (case-insensitive) is rejected.
    assert.throws(
      () =>
        store.createMemory({
          title: "回答语言偏好",
          content: "dup",
          keywords: "中文",
          category: "user_habit",
        }),
      (err) =>
        err instanceof MemoryError &&
        /already exists/.test(err.message) &&
        err.message.includes(g.id),
    );

    // Unknown / mode-restricted categories fall back to others with a note.
    const fallback = store.createMemory({ title: "兜底类目", content: "y", keywords: "z", category: "nope" });
    assert.equal(fallback.category, "others");
    assert.match(fallback.message, /using "others"/);
    const alias = store.createMemory({
      title: "类目别名",
      content: "y",
      keywords: "z",
      category: "Project Architecture",
    });
    assert.equal(alias.category, "project_architecture");
    assert.match(alias.message, /normalized to "project_architecture"/);
  });

  it("enforces source/scope/category protection on update and delete", () => {
    const userMem = store.createMemory({
      title: "用户偏好",
      content: "喜欢简洁回答。",
      keywords: "简洁",
      category: "communication_style",
      source: "user",
    });
    const autoMem = store.createMemory({
      title: "自动笔记",
      content: "自动记录。",
      keywords: "笔记",
      category: "project_introduction",
      source: "auto",
    });

    // auto cannot modify or delete source=user
    assert.throws(
      () => store.updateMemory({ id: userMem.id, source: "auto", content: "changed" }),
      /user-maintained/,
    );
    assert.throws(() => store.deleteMemory({ id: userMem.id, source: "auto" }), /user-maintained/);

    // user can modify user memory; it stays source=user
    const upd = store.updateMemory({ id: userMem.id, source: "user", content: "喜欢非常简洁的回答。" });
    assert.equal(upd.source, "user");
    assert.match(upd.memory.content, /非常简洁/);

    // omitting source on update inherits the existing source (no retry needed)
    const inherited = store.updateMemory({ id: userMem.id, append: "补充：不喜欢冗长解释。" });
    assert.equal(inherited.source, "user");
    assert.match(inherited.memory.content, /非常简洁[\s\S]*不喜欢冗长解释/);
    // explicit auto is still rejected for user-maintained records
    assert.throws(
      () => store.updateMemory({ id: userMem.id, source: "auto", content: "changed" }),
      /user-maintained/,
    );

    // auto can update auto memory, and promoting to user works
    const upd2 = store.updateMemory({ id: autoMem.id, source: "auto", content: "更新后的笔记。" });
    assert.equal(upd2.source, "auto");
    const upd3 = store.updateMemory({ id: autoMem.id, source: "user", content: "用户确认的笔记。" });
    assert.equal(upd3.source, "user");

    // category immutable
    const autoMem2 = store.createMemory({
      title: "自动笔记二",
      content: "内容",
      keywords: "内容",
      category: "project_introduction",
    });
    assert.throws(
      () => store.updateMemory({ id: autoMem2.id, category: "domain_knowledge" }),
      /immutable/,
    );

    // scope cannot move in place
    assert.throws(
      () => store.updateMemory({ id: autoMem2.id, source: "user", scopeKind: "global" }),
      /cannot move/,
    );
    // same scopeKind is a no-op and accepted
    const same = store.updateMemory({ id: autoMem2.id, source: "user", scopeKind: "project", title: "自动笔记二改" });
    assert.equal(same.memory.title, "自动笔记二改");

    // scopeKind on create only with source=user
    assert.throws(
      () =>
        store.createMemory({
          title: "t",
          content: "c",
          keywords: "k",
          category: "project_introduction",
          source: "auto",
          scopeKind: "global",
        }),
      /scopeKind can only be set explicitly/,
    );
    const explicitGlobal = store.createMemory({
      title: "全局项目笔记",
      content: "显式全局。",
      keywords: "全局",
      category: "project_introduction",
      source: "user",
      scopeKind: "global",
    });
    assert.equal(explicitGlobal.scopeKind, "global");

    // delete user memory: omitted source is allowed, explicit auto is not
    assert.throws(() => store.deleteMemory({ id: userMem.id, source: "auto" }), /user-maintained/);
    const del = store.deleteMemory({ id: userMem.id });
    assert.equal(del.success, true);
    // updating deleted id fails
    assert.throws(() => store.updateMemory({ id: userMem.id, content: "x" }), /no active long-term memory/);

    // re-creating with same title after delete works
    const recreated = store.createMemory({
      title: "用户偏好",
      content: "新的偏好。",
      keywords: "简洁",
      category: "communication_style",
    });
    assert.ok(recreated.id);
  });

  it("auto-normalizes soft limits and reports adjustments", () => {
    const res = store.createMemory({
      title: "长标题".repeat(50),
      content: "正文",
      keywords: "a,b,c,d,e,f",
      category: "others",
      usage_scenario: ["1", "2", "3", "4"],
    });
    assert.equal(res.memory.keywords.length, 5);
    assert.equal(res.memory.usageScenario.length, 3);
    assert.equal(Array.from(res.memory.title).length, 100);
    assert.ok(res.warnings.length >= 3);
    assert.match(res.message, /adjusted:/);

    // Missing keywords / category are derived rather than rejected.
    const minimal = store.createMemory({ title: "最小记忆", content: "只给标题和正文。" });
    assert.deepEqual(minimal.memory.keywords, ["最小记忆"]);
    assert.equal(minimal.category, "others");
    assert.match(minimal.message, /derived from title/);

    // Partial update with append; content + append replaces then appends.
    const appended = store.updateMemory({ id: minimal.id, append: "追加的一段。" });
    assert.match(appended.memory.content, /只给标题和正文。\n\n追加的一段。/);
    const both = store.updateMemory({ id: minimal.id, content: "新正文", append: "再加一段" });
    assert.equal(both.memory.content, "新正文\n\n再加一段");
    assert.throws(() => store.updateMemory({ id: minimal.id, append: "x".repeat(20001) }), /20000/);

    // Hard errors remain for missing title/content/source and oversized titles list.
    assert.throws(() => store.createMemory({ title: "", content: "c" }), /title is required/);
    assert.throws(() => store.createMemory({ title: "t", content: "" }), /content is required/);
    assert.throws(
      () => store.createMemory({ title: "t", content: "c", keywords: "a", category: "others", source: "bot" }),
      /source must be/,
    );
    assert.throws(
      () => store.getMemoriesByTitles(["a", "b", "c", "d", "e", "f"]),
      /at most 5/,
    );
  });

  it("gets memories by exact title (case-insensitive) and reports misses", () => {
    const a = store.createMemory({
      title: "API Design Rules",
      content: "Always version APIs.",
      keywords: "api, versioning",
      category: "development_architecture_specification",
    });
    const res = store.getMemoriesByTitles(["api design rules", "不存在"]);
    assert.equal(res.longTerm.length, 1);
    assert.equal(res.longTerm[0].id, a.id);
    assert.deepEqual(res.missing, ["不存在"]);
    assert.equal(store.getMemoryRow(a.id).access_count, 1);
  });

  it("creates, searches and deletes short-term memories", () => {
    const st = store.createShortTerm({
      sessionId: "ses_1",
      title: "修复登录超时",
      digest: "定位到会话过期时间配置错误并修复。",
      content: "详细内容：修改了 session.ttl。",
      keywords: "登录, 超时",
    });
    assert.equal(st.success, true);
    // auto delete is rejected
    assert.throws(() => store.deleteMemory({ id: st.id, source: "auto" }), /source="user"/);
    // update is rejected (treated as long-term lookup miss)
    assert.throws(() => store.updateMemory({ id: st.id, content: "x" }), /no active long-term memory/);
    // user delete works, and omitting source also works for explicit delete
    const del = store.deleteMemory({ id: st.id });
    assert.equal(del.success, true);
  });
});

describe("MemoryStore search and mirror", () => {
  let home;
  let projectDir;
  let store;

  beforeEach(() => {
    home = tempDir();
    projectDir = tempDir("ocmem-proj-");
    store = new MemoryStore({ home, projectDir, env: { OPENCODE_MEMORY_FILES: "1" } });
  });

  afterEach(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("finds Chinese and English memories through FTS5", async () => {
    const zh = store.createMemory({
      title: "中文沟通偏好",
      content: "用户要求所有回复使用简体中文，并且保持简洁。",
      keywords: "中文, 简洁",
      usage_scenario: ["回复用户时"],
      category: "communication_style",
    });
    const en = store.createMemory({
      title: "Database migration policy",
      content: "All schema changes must ship with a rollback script and run through the migration runner.",
      keywords: "database, migration",
      category: "behavior_specification",
    });
    const other = store.createMemory({
      title: "周末习惯",
      content: "用户通常周末去爬山。",
      keywords: "爬山, 周末",
      category: "user_habit",
    });

    const r1 = await store.searchMemory({ query: "回复用户应该用什么语言？" });
    assert.equal(r1.longTerm[0].memory.id, zh.id);
    const r2 = await store.searchMemory({ query: "how should database schema migrations be handled?" });
    assert.equal(r2.longTerm[0].memory.id, en.id);
    const r3 = await store.searchMemory({ query: "周末 爬山" });
    assert.equal(r3.longTerm[0].memory.id, other.id);
    assert.ok(r3.recommended.length >= 0);

    // Keyword boost does not crash with unknown keywords.
    const r4 = await store.searchMemory({ query: "language", keywords: "中文, 简洁" });
    assert.ok(Array.isArray(r4.longTerm));

    // No match -> empty, no throw.
    const r5 = await store.searchMemory({ query: "quantum entanglement photonics" });
    assert.equal(r5.longTerm.length, 0);
  });

  it("filters short-term memories by since/until", async () => {
    const now = Date.now();
    store.createShortTerm({
      title: "旧任务 部署脚本",
      digest: "部署脚本调整",
      content: "旧的部署脚本修改记录",
      eventTime: new Date(now - 3 * 86_400_000).toISOString(),
    });
    store.createShortTerm({
      title: "新任务 部署脚本",
      digest: "部署脚本修复",
      content: "刚刚修复了部署脚本",
      eventTime: new Date(now - 5 * 60_000).toISOString(),
    });
    const recent = await store.searchMemory({ query: "部署脚本", since: "1h" });
    assert.equal(recent.shortTerm.length, 1);
    assert.match(recent.shortTerm[0].title, /^新任务/);
    const between = await store.searchMemory({ query: "部署脚本", since: "7d", until: "1d" });
    assert.equal(between.shortTerm.length, 1);
    assert.match(between.shortTerm[0].title, /^旧任务/);
    await assert.rejects(store.searchMemory({ query: "x", since: "yesterday" }), /invalid since/);
    await assert.rejects(store.searchMemory({ query: "  " }), /query is required/);
  });

  it("builds overview and writes Markdown mirror + MEMORY.md index", () => {
    store.createMemory({
      title: "回答语言偏好",
      content: "用中文回答。",
      keywords: "中文",
      usage_scenario: ["回答问题时"],
      category: "communication_style",
      source: "user",
    });
    store.createMemory({
      title: "项目使用 ESM",
      content: "所有源码为 ESM 模块。",
      keywords: "ESM, 模块",
      category: "project_tech_stack",
    });

    const ov = store.getOverview();
    assert.equal(ov.total, 2);
    assert.equal(ov.scopeCounts.global, 1);
    assert.equal(ov.scopeCounts.project, 1);

    const globalDir = path.join(home, "files", "global");
    const index = readFileSync(path.join(globalDir, "MEMORY.md"), "utf8");
    assert.match(index, /回答语言偏好/);
    assert.match(index, /回答问题时/);

    const globalFiles = readdirSync(globalDir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md");
    assert.equal(globalFiles.length, 1);
    const md = readFileSync(path.join(globalDir, globalFiles[0]), "utf8");
    assert.match(md, /category: "communication_style"/);
    assert.match(md, /source: "user"/);
    assert.match(md, /用中文回答。/);

    const projectsRoot = path.join(home, "files", "projects");
    const projDirs = readdirSync(projectsRoot);
    assert.equal(projDirs.length, 1);
    const projIndex = readFileSync(path.join(projectsRoot, projDirs[0], "MEMORY.md"), "utf8");
    assert.match(projIndex, /项目使用 ESM/);

    // Deleting removes the markdown file and updates index.
    const row = store.db.prepare("SELECT id FROM memories WHERE title = ?").get("项目使用 ESM");
    store.deleteMemory({ id: row.id, source: "auto" });
    const projIndexAfter = readFileSync(path.join(projectsRoot, projDirs[0], "MEMORY.md"), "utf8");
    assert.doesNotMatch(projIndexAfter, /项目使用 ESM/);
    const projFilesAfter = readdirSync(path.join(projectsRoot, projDirs[0])).filter(
      (f) => f.endsWith(".md") && f !== "MEMORY.md",
    );
    assert.equal(projFilesAfter.length, 0);
    assert.ok(existsSync(path.join(globalDir, "MEMORY.md")));
  });

  it("normalizes project keys", () => {
    const key = normalizeProjectKey(projectDir);
    assert.ok(!key.includes("\\"));
    assert.ok(!key.endsWith("/"));
    // Different spellings of the same directory resolve to one scope key.
    assert.equal(normalizeProjectKey(path.join(projectDir, ".", "sub", "..")), key);
    assert.equal(normalizeProjectKey(projectDir.toUpperCase()), key);
  });

  it("shares project scope across processes through OpenCode project.id mapping", () => {
    const dirA = tempDir("ocmem-map-a-");
    const dirB = tempDir("ocmem-map-b-");
    try {
      // Plugin opens the store first with OpenCode's project.id.
      const pluginStore = new MemoryStore({
        home,
        projectDir: dirA,
        projectId: "prj_abc123",
        env: { OPENCODE_MEMORY_FILES: "0" },
      });
      assert.equal(pluginStore.projectKey, "id:prj_abc123");
      pluginStore.createMemory({
        title: "项目使用 Bun",
        content: "这个项目用 Bun 运行测试。",
        keywords: "Bun, 测试",
        category: "project_tech_stack",
      });

      // MCP server started later (only knows cwd) resolves the same scope.
      const mcpStore = new MemoryStore({ home, projectDir: dirA, env: { OPENCODE_MEMORY_FILES: "0" } });
      assert.equal(mcpStore.projectKey, "id:prj_abc123");
      assert.equal(mcpStore.getOverview().total, 1);

      // A server that opened before the plugin registered can refresh lazily.
      const early = new MemoryStore({ home, projectDir: dirB, env: { OPENCODE_MEMORY_FILES: "0" } });
      const before = early.projectKey;
      assert.notEqual(before, "id:prj_abc123");
      const pluginB = new MemoryStore({
        home,
        projectDir: dirB,
        projectId: "prj_abc123",
        env: { OPENCODE_MEMORY_FILES: "0" },
      });
      pluginB.close();
      assert.equal(early.refreshProjectIdentity(), true);
      assert.equal(early.projectKey, "id:prj_abc123");
      assert.equal(early.getOverview().total, 1);
      early.close();
      mcpStore.close();
      pluginStore.close();
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("falls back to git root + origin remote for project scope", () => {
    const repoA = tempDir("ocmem-git-a-");
    const repoB = tempDir("ocmem-git-b-");
    try {
      const writeRepo = (root, remote) => {
        mkdirSync(path.join(root, ".git"), { recursive: true });
        mkdirSync(path.join(root, "src", "deep"), { recursive: true });
        writeFileSync(
          path.join(root, ".git", "config"),
          `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
        );
      };
      writeRepo(repoA, "git@github.com:Example/Shared.git");
      writeRepo(repoB, "https://github.com/example/shared");
      const a = new MemoryStore({
        home,
        projectDir: path.join(repoA, "src", "deep"),
        env: { OPENCODE_MEMORY_FILES: "0" },
      });
      const b = new MemoryStore({ home, projectDir: repoB, env: { OPENCODE_MEMORY_FILES: "0" } });
      try {
        assert.match(a.projectKey, /^git:[0-9a-f]{16}$/);
        // scp-style and https remotes of the same repo normalize identically.
        assert.equal(a.projectKey, b.projectKey);
        a.createMemory({
          title: "仓库约定",
          content: "提交信息使用中文 conventional commits。",
          keywords: "提交, 约定",
          category: "project_engineering_configuration",
        });
        assert.equal(b.getOverview().total, 1);
      } finally {
        a.close();
        b.close();
      }
    } finally {
      rmSync(repoA, { recursive: true, force: true });
      rmSync(repoB, { recursive: true, force: true });
    }
  });
});
