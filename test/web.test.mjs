import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";

import { MemoryStore, registerProjectMapping } from "../src/store.mjs";
import { createMemoryWebServer } from "../src/web.mjs";

function tempDir(prefix = "ocmem-web-") {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startWeb(store) {
  const server = createMemoryWebServer(store);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe("management web API", () => {
  let home;
  let projectDir;
  let store;
  let web;

  beforeEach(async () => {
    home = tempDir("ocmem-web-home-");
    projectDir = tempDir("ocmem-web-proj-");
    store = new MemoryStore({ home, projectDir, env: {} });
    web = await startWeb(store);
  });

  afterEach(async () => {
    await web.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("serves the UI assets and a complete state snapshot", async () => {
    store.createMemory({ title: "全局偏好", content: "用中文回答。", scope: "global", source: "user", pinned: true });
    store.createMemory({ title: "项目笔记", content: "本地项目内容。", source: "auto" });

    const page = await fetch(`${web.base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /OpenCode Memory/);
    assert.equal((await fetch(`${web.base}/app.js`)).status, 200);
    assert.equal((await fetch(`${web.base}/style.css`)).status, 200);

    const res = await fetch(`${web.base}/api/state`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const state = await res.json();
    assert.equal(state.stats.counts.total, 2);
    assert.equal(state.stats.counts.global, 1);
    assert.equal(state.stats.counts.project, 1);
    assert.equal(state.stats.counts.pinnedGlobal, 1);
    assert.equal(state.stats.counts.user, 1);
    assert.equal(state.stats.counts.auto, 1);
    assert.equal(state.stats.overview.included, 2);
    assert.match(state.stats.overview.text, /全局偏好/);
    assert.equal(state.memories.length, 2);
    assert.equal(state.health.plugin.state, "missing");
    assert.equal(state.health.mcp.state, "missing");
    assert.equal(state.health.overview.state, "ok");
    assert.ok(Array.isArray(state.projects));
    assert.equal(state.debug.exists, false);
    for (const m of state.memories) {
      assert.equal(typeof m.content, "string");
      assert.ok(Array.isArray(m.keywords));
    }
  });

  it("creates, updates, pins, searches and deletes memories through the API", async () => {
    const created = await fetch(`${web.base}/api/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "发布前检查",
        content: "先停旧服务再部署。",
        keywords: "部署, 发布",
        scope: "global",
        source: "user",
        pinned: true,
      }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    const id = createdBody.result.id;
    assert.equal(createdBody.state.memories.length, 1);
    assert.equal(createdBody.state.health.overview.state, "ok");

    // Duplicate title is rejected with a readable error.
    const dup = await fetch(`${web.base}/api/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "发布前检查", content: "dup", scope: "global" }),
    });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /already exists/);

    // Partial update: toggle pin and edit content.
    const updated = await fetch(`${web.base}/api/memories/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pinned: false, content: "先备份，再停旧服务。" }),
    });
    assert.equal(updated.status, 200);
    const updatedBody = await updated.json();
    const memory = updatedBody.state.memories.find((m) => m.id === id);
    assert.equal(memory.pinned, false);
    assert.equal(memory.content, "先备份，再停旧服务。");
    assert.equal(updatedBody.state.stats.counts.pinnedGlobal, 0);

    // Scope can be changed through the editor API (global -> current project).
    const moved = await fetch(`${web.base}/api/memories/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "project" }),
    });
    assert.equal(moved.status, 200);
    const movedBody = await moved.json();
    const movedMemory = movedBody.state.memories.find((m) => m.id === id);
    assert.equal(movedMemory.scope, "project");
    assert.equal(movedMemory.scopeKey, store.projectKey);
    assert.equal(movedBody.state.stats.counts.global, 0);
    assert.equal(movedBody.state.stats.counts.project, 1);

    const deleted = await fetch(`${web.base}/api/memories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    assert.equal(deleted.status, 200);
    const deletedBody = await deleted.json();
    assert.equal(deletedBody.state.memories.length, 0);

    // Move a memory from global to an arbitrary project scope key via the API.
    const created2 = await fetch(`${web.base}/api/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "跨项目移动", content: "移动到外部项目。", scope: "global", source: "user" }),
    });
    const id2 = (await created2.json()).result.id;
    const movedOut = await fetch(`${web.base}/api/memories/${encodeURIComponent(id2)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "project", scopeKey: "id:otherproj" }),
    });
    assert.equal(movedOut.status, 200);
    const movedOutBody = await movedOut.json();
    assert.equal(movedOutBody.result.memory.scopeKey, "id:otherproj");
    assert.ok(!movedOutBody.state.memories.some((m) => m.id === id2));
    const otherState = await (await fetch(`${web.base}/api/state?project=id:otherproj`)).json();
    assert.equal(otherState.projectKey, "id:otherproj");
    assert.ok(otherState.memories.some((m) => m.id === id2 && m.scopeKey === "id:otherproj"));
  });

  it("rejects malformed or cross-origin mutations and unknown routes", async () => {
    const noJson = await fetch(`${web.base}/api/memories`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "x",
    });
    assert.equal(noJson.status, 415);

    const badJson = await fetch(`${web.base}/api/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad",
    });
    assert.equal(badJson.status, 400);
    assert.match((await badJson.json()).error, /invalid JSON/);

    const crossOrigin = await fetch(`${web.base}/api/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ title: "x", content: "y" }),
    });
    assert.equal(crossOrigin.status, 403);

    assert.equal((await fetch(`${web.base}/api/nope`)).status, 404);
    assert.equal(
      (
        await fetch(`${web.base}/api/memories/mem_missing`, {
          method: "DELETE",
        })
      ).status,
      400,
    );
  });

  it("summarizes plugin and MCP runtime telemetry for health checks", async () => {
    const now = new Date().toISOString();
    const version = store.getOverviewVersion();
    store.recordRuntime("plugin", {
      startedAt: now,
      pid: 1234,
      projectDir,
      projectKey: store.projectKey,
      lastHookAt: now,
      lastInjectAt: now,
      lastOverviewVersion: version,
      hooks: 3,
      injections: 1,
      sessions: 1,
      errors: 0,
      lastError: null,
      lastErrorAt: null,
    });
    store.recordRuntime("mcp", {
      startedAt: now,
      pid: 5678,
      lastCallAt: now,
      lastTool: "SearchMemory",
      calls: { total: 2, byTool: { SearchMemory: 2 } },
      errors: 0,
      lastError: null,
      lastErrorAt: null,
    });

    let state = await (await fetch(`${web.base}/api/state`)).json();
    assert.equal(state.health.plugin.state, "active");
    assert.equal(state.health.plugin.overviewInSync, true);
    assert.equal(state.health.mcp.state, "active");
    assert.equal(state.health.mcp.callsTotal, 2);
    assert.equal(state.health.mcp.callsByTool.SearchMemory, 2);

    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
    store.recordRuntime("plugin", {
      startedAt: old,
      lastHookAt: old,
      lastInjectAt: old,
      lastOverviewVersion: "old-version",
      hooks: 1,
      injections: 1,
      sessions: 1,
      errors: 1,
      lastError: "boom",
      lastErrorAt: old,
    });
    store.recordRuntime("mcp", {
      startedAt: old,
      lastCallAt: old,
      lastTool: "GetMemory",
      calls: { total: 1, byTool: { GetMemory: 1 } },
      errors: 0,
    });
    state = await (await fetch(`${web.base}/api/state`)).json();
    assert.equal(state.health.plugin.state, "stale");
    assert.equal(state.health.plugin.overviewInSync, false);
    assert.equal(state.health.plugin.errors, 1);
    assert.equal(state.health.plugin.lastError, "boom");
    assert.equal(state.health.mcp.state, "stale");
  });

  it("exposes per-memory usage stats and recent searches in the state snapshot", async () => {
    const used = store.createMemory({
      title: "常用回复规范",
      content: "回答保持简洁。",
      keywords: "回复",
      scope: "global",
    });
    const untouched = store.createMemory({
      title: "未被使用的笔记",
      content: "躺在库里。",
      keywords: "笔记",
      scope: "global",
    });
    store.recordActiveSession("ses_web", store.projectKey);
    store.recordMemoryUsage([used.id, untouched.id], { kind: "exposed", sessionId: "ses_web" });
    store.recordMemoryUsage([used.id], { kind: "retrieved", tool: "SearchMemory", sessionId: "ses_web" });
    store.recordMemorySearch({ query: "回复规范", memoryIds: [used.id], sessionId: "ses_web" });
    store.recordMemorySearch({ query: "零命中查询", memoryIds: [], sessionId: "ses_web" });

    const state = await (await fetch(`${web.base}/api/state`)).json();
    const usedMemory = state.memories.find((m) => m.id === used.id);
    const untouchedMemory = state.memories.find((m) => m.id === untouched.id);
    assert.equal(usedMemory.usage.exposedCount, 1);
    assert.equal(usedMemory.usage.retrievedCount, 1);
    assert.equal(usedMemory.usage.searchHitCount, 1);
    assert.equal(usedMemory.usageScore, 5);
    assert.ok(usedMemory.usage.lastUsedAt);
    assert.equal(untouchedMemory.usage.exposedCount, 1);
    assert.equal(untouchedMemory.usage.retrievedCount, 0);
    assert.equal(untouchedMemory.usageScore, 0);

    assert.deepEqual(
      {
        total: state.usage.summary.total,
        exposedTotal: state.usage.summary.exposedTotal,
        retrievedTotal: state.usage.summary.retrievedTotal,
        searchHitTotal: state.usage.summary.searchHitTotal,
        usedMemories: state.usage.summary.usedMemories,
        exposedOnly: state.usage.summary.exposedOnly,
        neverUsed: state.usage.summary.neverUsed,
        neverExposed: state.usage.summary.neverExposed,
        searchesTotal: state.usage.summary.searchesTotal,
        searchesZeroHit: state.usage.summary.searchesZeroHit,
        exposedSessions: state.usage.summary.exposedSessions,
        retrievedSessions: state.usage.summary.retrievedSessions,
      },
      {
        total: 2,
        exposedTotal: 2,
        retrievedTotal: 1,
        searchHitTotal: 1,
        usedMemories: 1,
        exposedOnly: 1,
        neverUsed: 1,
        neverExposed: 0,
        searchesTotal: 2,
        searchesZeroHit: 1,
        exposedSessions: 1,
        retrievedSessions: 1,
      },
    );
    assert.equal(state.usage.recentSearches.length, 2);
    assert.equal(state.usage.recentSearches[0].query, "零命中查询");
    assert.equal(state.usage.recentSearches[0].hitCount, 0);
  });

  it("switches project scope with the project query parameter", async () => {
    const otherDir = tempDir("ocmem-web-proj2-");
    const otherId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    try {
      registerProjectMapping(home, { projectId: otherId, directory: otherDir, canonical: otherDir });
      const otherStore = new MemoryStore({ home, projectDir: otherDir, env: {} });
      try {
        otherStore.createMemory({ title: "项目B记忆", content: "只在项目B。", scope: "project", source: "auto" });
        store.createMemory({ title: "项目A记忆", content: "只在项目A。", scope: "project", source: "auto" });
      } finally {
        otherStore.close();
      }

      const otherKey = `id:${otherId}`;
      let state = await (await fetch(`${web.base}/api/state?project=${encodeURIComponent(otherKey)}`)).json();
      assert.equal(state.projectKey, otherKey);
      assert.equal(state.defaultProjectKey, store.projectKey);
      assert.ok(state.memories.some((m) => m.title === "项目B记忆"));
      assert.ok(!state.memories.some((m) => m.title === "项目A记忆"));
      const otherEntry = state.projects.find((p) => p.key === otherKey);
      assert.equal(otherEntry.active, true);
      assert.equal(otherEntry.count, 1);
      assert.ok(state.projects.some((p) => p.key === store.projectKey && p.active === false));

      // Directory path also resolves to the mapped project key.
      state = await (await fetch(`${web.base}/api/state?project=${encodeURIComponent(otherDir)}`)).json();
      assert.equal(state.projectKey, otherKey);

      const created = await fetch(`${web.base}/api/memories?project=${encodeURIComponent(otherKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "项目B新记忆", content: "写入项目B。", scope: "project", source: "user" }),
      });
      assert.equal(created.status, 201);
      const createdBody = await created.json();
      assert.equal(createdBody.state.projectKey, otherKey);
      const added = createdBody.state.memories.find((m) => m.title === "项目B新记忆");
      assert.equal(added.scopeKey, otherKey);

      const defaultState = await (await fetch(`${web.base}/api/state`)).json();
      assert.equal(defaultState.projectKey, store.projectKey);
      assert.ok(!defaultState.memories.some((m) => m.title === "项目B新记忆"));

      const unknown = await fetch(`${web.base}/api/state?project=id:missing`);
      assert.equal(unknown.status, 400);
      assert.match((await unknown.json()).error, /unknown project/);
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("lists every OpenCode project from opencode.db alongside project memory counts", async () => {
    const base = tempDir("ocmem-web-ocdb-");
    const dbFile = path.join(base, "opencode.db");
    const db = new DatabaseSync(dbFile);
    db.exec(`CREATE TABLE project (
      id TEXT PRIMARY KEY, worktree TEXT NOT NULL, name TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      time_active INTEGER DEFAULT 0 NOT NULL, time_archived INTEGER
    )`);
    const insert = db.prepare(
      "INSERT INTO project (id, worktree, name, time_created, time_updated, time_active, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("aaa", "D:/Work/alpha", null, 1, 3000, 3000, null);
    insert.run("bbb", "D:/Work/beta", "Beta 项目", 1, 2000, 2000, 1500);
    insert.run("ccc", "C:/tmp/gamma", null, 1, 1000, 1000, null);
    insert.run("global", "/", null, 1, 9000, 9000, null);
    db.close();
    const nestedHome = path.join(base, "memory");
    mkdirSync(nestedHome, { recursive: true });
    const nestedStore = new MemoryStore({
      home: nestedHome,
      projectDir: "D:/Work/alpha",
      projectKey: "id:aaa",
      projectId: "aaa",
      registerProject: false,
      env: {},
    });
    const nestedWeb = await startWeb(nestedStore);
    try {
      nestedStore.createMemory({ title: "beta 记忆", content: "只在 beta。", scope: "project" });
      // Move the memory into beta's scope key so the count is visible from the list.
      const betaKey = "id:bbb";
      nestedStore.db
        .prepare("UPDATE memories SET scope_key = ? WHERE scope = 'project'")
        .run(betaKey);
      const state = await (await fetch(`${nestedWeb.base}/api/state`)).json();
      const keys = state.projects.map((p) => p.key);
      assert.ok(keys.includes("id:aaa"));
      assert.ok(keys.includes("id:bbb"));
      assert.ok(keys.includes("id:ccc"));
      assert.ok(!keys.includes("id:global"));
      const beta = state.projects.find((p) => p.key === "id:bbb");
      assert.equal(beta.name, "Beta 项目");
      assert.equal(beta.archived, true);
      assert.equal(beta.count, 1);
      const alpha = state.projects.find((p) => p.key === "id:aaa");
      assert.equal(alpha.active, true);
      // Active project first, then unarchived projects before archived ones.
      assert.equal(state.projects[0].key, "id:aaa");
      assert.equal(state.projects[1].key, "id:ccc");
      assert.equal(state.projects[2].key, "id:bbb");

      // Every project from opencode.db can be selected, even without a mapping.
      const selected = await (await fetch(`${nestedWeb.base}/api/state?project=id:ccc`)).json();
      assert.equal(selected.projectKey, "id:ccc");
      assert.equal(selected.projectDir, path.resolve("C:/tmp/gamma"));
      assert.equal(selected.projects.find((p) => p.key === "id:ccc").active, true);
    } finally {
      await nestedWeb.close();
      nestedStore.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
