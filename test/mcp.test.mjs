import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import { buildInstructions, buildToolDefs } from "../src/contract.mjs";
import { executeTool, initMcpRuntime } from "../src/server.mjs";
import { MemoryStore } from "../src/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, "..", "src", "server.mjs");

function startServer(env) {
  const child = spawn(process.execPath, [SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  const notifications = [];
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else {
      notifications.push(msg);
    }
  });
  let nextId = 1;
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };
  const close = () =>
    new Promise((resolve) => {
      child.once("exit", resolve);
      child.stdin.end();
      setTimeout(() => {
        child.kill();
        resolve();
      }, 3000).unref();
    });
  return { child, request, notify, close, notifications };
}

describe("MCP stdio server end-to-end", () => {
  let home;
  let projectDir;
  let srv;

  before(async () => {
    home = mkdtempSync(path.join(os.tmpdir(), "ocmem-mcp-home-"));
    projectDir = mkdtempSync(path.join(os.tmpdir(), "ocmem-mcp-proj-"));
    srv = startServer({
      OPENCODE_MEMORY_HOME: home,
      OPENCODE_MEMORY_PROJECT: projectDir,
      OPENCODE_MEMORY_DEBUG: "",
    });
  });

  after(async () => {
    if (srv) await srv.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("handles initialize and advertises instructions + capabilities", async () => {
    const res = await srv.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    assert.equal(res.jsonrpc, "2.0");
    assert.equal(res.result.protocolVersion, "2025-06-18");
    assert.equal(res.result.serverInfo.name, "opencode-memory");
    assert.equal(res.result.capabilities.tools.listChanged, false);
    assert.match(res.result.instructions, /persistent memory system/i);
    assert.doesNotMatch(res.result.instructions, /<memory_overview>/);
    srv.notify("notifications/initialized", {});
    const pong = await srv.request("ping", {});
    assert.deepEqual(pong.result, {});
  });

  it("lists the four memory tools with simple schemas", async () => {
    const res = await srv.request("tools/list", {});
    const names = res.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["delete_memory", "get_memory", "save_memory", "search_memory"]);
    const searchSchema = res.result.tools.find((t) => t.name === "search_memory");
    assert.match(searchSchema.description, /Search by topic/);
    const save = res.result.tools.find((t) => t.name === "save_memory");
    assert.equal(save.inputSchema.properties.action, undefined);
    assert.equal(save.inputSchema.properties.category, undefined);
    assert.equal(save.inputSchema.properties.append, undefined);
    assert.equal(save.inputSchema.properties.usage_scenario, undefined);
    assert.deepEqual(save.inputSchema.properties.scope.enum, ["global", "project"]);
    assert.deepEqual(save.inputSchema.properties.source.enum, ["user", "auto"]);
    assert.equal(save.annotations, undefined);
    assert.equal(save.inputSchema.anyOf, undefined);
    assert.match(save.description, /title\+content/);
    const del = res.result.tools.find((t) => t.name === "delete_memory");
    assert.deepEqual(del.inputSchema.required, ["id"]);
    assert.deepEqual(Object.keys(del.inputSchema.properties), ["id"]);
    const search = res.result.tools.find((t) => t.name === "search_memory");
    assert.deepEqual(Object.keys(search.inputSchema.properties), ["query"]);
  });

  it("creates, searches, fetches, updates and deletes through tools/call", async () => {
    const create = await srv.request("tools/call", {
      name: "save_memory",
      arguments: {
        title: "项目的记忆系统方案",
        content: "记忆存于本地 SQLite，FTS5 做全文检索。",
        keywords: "SQLite, FTS5, 记忆系统",
        scope: "project",
        source: "user",
      },
    });
    assert.equal(create.result.isError, undefined);
    const createText = create.result.content[0].text;
    assert.match(createText, /created memory id=mem_/);
    const id = /id=(mem_[0-9a-f]+)/.exec(createText)[1];

    const search = await srv.request("tools/call", {
      name: "search_memory",
      arguments: { query: "记忆系统把数据存在哪里？" },
    });
    assert.equal(search.result.isError, undefined);
    const st = search.result.content[0].text;
    assert.match(st, /项目的记忆系统方案/);
    assert.match(st, /SQLite/);

    const get = await srv.request("tools/call", {
      name: "get_memory",
      arguments: { titles: ["项目的记忆系统方案"] },
    });
    const gt = get.result.content[0].text;
    assert.match(gt, new RegExp(`id: ${id}`));
    assert.match(gt, /FTS5 做全文检索/);

    const miss = await srv.request("tools/call", {
      name: "get_memory",
      arguments: { titles: ["不存在的标题"] },
    });
    assert.equal(miss.result.isError, undefined);
    assert.match(miss.result.content[0].text, /<error>No memory found/);

    // Duplicate title -> isError with guidance to update by id.
    const dup = await srv.request("tools/call", {
      name: "save_memory",
      arguments: { title: "项目的记忆系统方案", content: "dup", keywords: "x" },
    });
    assert.equal(dup.result.isError, true);
    assert.match(dup.result.content[0].text, /already exists/);

    // Update by id without repeating title/keywords.
    const upd = await srv.request("tools/call", {
      name: "save_memory",
      arguments: { id, content: "更新：SQLite WAL + FTS5。", source: "user" },
    });
    assert.equal(upd.result.isError, undefined);
    assert.match(upd.result.content[0].text, /updated memory/);
    const get2 = await srv.request("tools/call", {
      name: "get_memory",
      arguments: { titles: ["项目的记忆系统方案"] },
    });
    assert.match(get2.result.content[0].text, /SQLite WAL \+ FTS5/);

    const del = await srv.request("tools/call", {
      name: "delete_memory",
      arguments: { id },
    });
    assert.equal(del.result.isError, undefined);
    assert.match(del.result.content[0].text, /deleted memory/);
  });

  it("returns JSON-RPC errors for unknown methods and bad requests", async () => {
    const res = await srv.request("does/not/exist", {});
    assert.equal(res.error.code, -32601);
    const bad = await srv.request("tools/call", { name: "Nope", arguments: {} });
    assert.equal(bad.result.isError, true);
  });
});

describe("fixed prompt budget", () => {
  it("keeps instructions + tool schemas compact", () => {
    const instructions = buildInstructions();
    const tools = buildToolDefs().map((t) => JSON.stringify(t)).join("");
    const total = instructions.length + tools.length;
    assert.ok(total < 1100, `fixed memory prompt grew to ${total} chars`);
  });
});

describe("executeTool in-process", () => {
  it("records MCP call telemetry for the management web", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ocmem-tool-runtime-"));
    const store = new MemoryStore({ home, projectDir: home, env: {} });
    try {
      initMcpRuntime(store);
      store.createMemory({ title: "运行时测试", content: "记录工具调用。", scope: "global", keywords: "运行时" });
      const ok = await executeTool(store, "search_memory", { query: "运行时" });
      assert.equal(ok.isError, undefined);
      const bad = await executeTool(store, "get_memory", { titles: "not-an-array" });
      assert.equal(bad.isError, true);
      const runtime = store.getRuntime("mcp");
      assert.ok(runtime.startedAt);
      assert.equal(runtime.calls.total, 2);
      assert.equal(runtime.calls.byTool.search_memory, 1);
      assert.equal(runtime.calls.byTool.get_memory, 1);
      assert.equal(runtime.lastTool, "get_memory");
      assert.equal(runtime.errors, 1);
      assert.match(runtime.lastError, /titles/);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps legacy PascalCase tool names callable and normalizes telemetry", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ocmem-tool-alias-"));
    const store = new MemoryStore({ home, projectDir: home, env: {} });
    try {
      initMcpRuntime(store);
      const created = store.createMemory({
        title: "别名兼容",
        content: "旧工具名仍可调用。",
        scope: "global",
        keywords: "别名",
      });
      const viaOld = await executeTool(store, "GetMemory", { titles: ["别名兼容"] });
      assert.equal(viaOld.isError, undefined);
      assert.match(viaOld.content[0].text, /别名兼容/);
      const viaOldSearch = await executeTool(store, "SearchMemory", { query: "别名" });
      assert.equal(viaOldSearch.isError, undefined);
      const viaNew = await executeTool(store, "search_memory", { query: "别名" });
      assert.equal(viaNew.isError, undefined);

      const runtime = store.getRuntime("mcp");
      assert.equal(runtime.calls.byTool.get_memory, 1);
      assert.equal(runtime.calls.byTool.search_memory, 2);
      assert.equal(runtime.calls.byTool.GetMemory, undefined);
      assert.equal(runtime.calls.byTool.SearchMemory, undefined);
      assert.equal(runtime.lastTool, "search_memory");

      // Both spellings feed the same usage counters, including search hits.
      const usage = store.getMemoryUsage().get(created.id);
      assert.equal(usage.retrievedCount, 3);
      assert.equal(usage.searchHitCount, 2);
      assert.equal(store.listRecentSearches(5).length, 2);

      const unknown = await executeTool(store, "memory.search_memory", { query: "x" });
      assert.equal(unknown.isError, true);
      assert.match(unknown.content[0].text, /unknown memory tool/);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps cumulative MCP call telemetry after the server restarts", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ocmem-tool-restart-"));
    const store = new MemoryStore({ home, projectDir: home, env: {} });
    try {
      initMcpRuntime(store);
      store.createMemory({ title: "重启测试", content: "跨进程累计调用。", scope: "global", keywords: "重启" });
      await executeTool(store, "search_memory", { query: "重启" });
      const first = store.getRuntime("mcp");
      assert.equal(first.calls.total, 1);

      initMcpRuntime(store);
      const restarted = store.getRuntime("mcp");
      assert.equal(restarted.calls.total, 1);
      assert.equal(restarted.calls.byTool.search_memory, 1);
      assert.equal(restarted.lastTool, "search_memory");
      assert.equal(restarted.lastCallAt, first.lastCallAt);
      assert.notEqual(restarted.startedAt, null);

      await executeTool(store, "search_memory", { query: "重启" });
      const after = store.getRuntime("mcp");
      assert.equal(after.calls.total, 2);
      assert.equal(after.calls.byTool.search_memory, 2);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("records retrieval and search usage telemetry with the active session", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ocmem-tool-usage-"));
    const store = new MemoryStore({ home, projectDir: home, env: {} });
    try {
      initMcpRuntime(store);
      const created = store.createMemory({
        title: "部署检查清单",
        content: "发布前先备份，再停旧服务。",
        keywords: "部署, 发布",
        scope: "global",
      });
      store.recordActiveSession("ses_usage", store.projectKey);

      const got = await executeTool(store, "get_memory", { titles: ["部署检查清单"] });
      assert.equal(got.isError, undefined);
      let usage = store.getMemoryUsage().get(created.id);
      assert.equal(usage.retrievedCount, 1);
      assert.equal(usage.searchHitCount, 0);
      assert.equal(usage.retrievedSessions, 1);

      const searched = await executeTool(store, "search_memory", { query: "部署前备份" });
      assert.equal(searched.isError, undefined);
      usage = store.getMemoryUsage().get(created.id);
      assert.equal(usage.retrievedCount, 2, "search_memory returns the body, so it also counts as retrieval");
      assert.equal(usage.searchHitCount, 1);

      const zero = await executeTool(store, "search_memory", { query: "量子纠缠火箭发动机" });
      assert.equal(zero.isError, undefined);
      assert.equal(store.getMemoryUsage().get(created.id).retrievedCount, 2);

      const recent = store.listRecentSearches(5);
      assert.equal(recent.length, 2);
      assert.equal(recent[0].query, "量子纠缠火箭发动机");
      assert.equal(recent[0].hitCount, 0);
      assert.equal(recent[0].sessionId, "ses_usage");
      assert.equal(recent[1].hitCount, 1);
      assert.deepEqual(recent[1].memoryIds, [created.id]);

      const counters = store.getUsageCounters();
      assert.deepEqual(counters.sessions, { exposed: 0, retrieved: 1 });
      assert.deepEqual(counters.searches, { total: 2, zeroHit: 1 });

      // Failed calls and misses do not count as retrieval.
      await executeTool(store, "get_memory", { titles: ["不存在的标题"] });
      await executeTool(store, "get_memory", { titles: "not-an-array" });
      assert.equal(store.getMemoryUsage().get(created.id).retrievedCount, 2);
      assert.equal(store.listRecentSearches(5).length, 2);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("returns error text for invalid arguments", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ocmem-tool-home-"));
    const store = new MemoryStore({ home, projectDir: home, env: {} });
    try {
      const bad = await executeTool(store, "search_memory", { query: "" });
      assert.equal(bad.isError, true);
      assert.match(bad.content[0].text, /query is required/);
      const badTitles = await executeTool(store, "get_memory", { titles: "x" });
      assert.equal(badTitles.isError, true);
      const badSave = await executeTool(store, "save_memory", { title: "only title" });
      assert.equal(badSave.isError, true);
      assert.match(badSave.content[0].text, /content is required/);
      const badDel = await executeTool(store, "delete_memory", {});
      assert.equal(badDel.isError, true);
      assert.match(badDel.content[0].text, /id is required/);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
