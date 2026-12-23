import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { MemoryStore } from "../src/store.mjs";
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

    const deleted = await fetch(`${web.base}/api/memories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    assert.equal(deleted.status, 200);
    const deletedBody = await deleted.json();
    assert.equal(deletedBody.state.memories.length, 0);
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
});
