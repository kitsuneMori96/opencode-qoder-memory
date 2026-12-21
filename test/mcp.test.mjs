import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import { buildInstructions, buildToolDefs } from "../src/contract.mjs";
import { executeTool, inferUpdateAction } from "../src/server.mjs";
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
      OPENCODE_MEMORY_MODE: "coding",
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
    assert.match(res.result.instructions, /UpdateMemory/);
    assert.match(res.result.instructions, /SearchMemory/);
    // Overview is owned by the plugin (fresh per session); MCP instructions
    // must not embed a snapshot that goes stale and duplicates it.
    assert.doesNotMatch(res.result.instructions, /<memory_overview>/);
    srv.notify("notifications/initialized", {});
    const pong = await srv.request("ping", {});
    assert.deepEqual(pong.result, {});
  });

  it("lists the three memory tools with schemas", async () => {
    const res = await srv.request("tools/list", {});
    const names = res.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["GetMemory", "SearchMemory", "UpdateMemory"]);
    const update = res.result.tools.find((t) => t.name === "UpdateMemory");
    assert.deepEqual(update.inputSchema.properties.action.enum, ["create", "update", "delete"]);
    assert.equal(update.inputSchema.required, undefined);
    assert.ok(Array.isArray(update.inputSchema.anyOf) && update.inputSchema.anyOf.length === 3);
    assert.ok(update.inputSchema.properties.category.enum.includes("communication_style"));
    assert.ok(update.inputSchema.properties.category.enum.includes("project_architecture"));
    assert.ok(update.inputSchema.properties.append);
    assert.match(update.description, /action can be omitted/);
  });

  it("creates, searches, fetches and deletes through tools/call", async () => {
    const create = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: {
        action: "create",
        title: "项目的记忆系统方案",
        content: "记忆存于本地 SQLite，Markdown 镜像位于 files 目录。",
        keywords: "SQLite, Markdown, 记忆系统",
        usage_scenario: ["讨论记忆存储架构时"],
        category: "project_architecture",
        source: "user",
      },
    });
    assert.equal(create.result.isError, undefined);
    const createText = create.result.content[0].text;
    assert.match(createText, /created long-term memory id=mem_/);
    const id = /id=(mem_[0-9a-f]+)/.exec(createText)[1];

    const search = await srv.request("tools/call", {
      name: "SearchMemory",
      arguments: { query: "记忆系统把数据存在哪里？" },
    });
    assert.equal(search.result.isError, undefined);
    const st = search.result.content[0].text;
    assert.match(st, /项目的记忆系统方案/);
    assert.match(st, /SQLite/);

    // Create return should not include content in list, but search does.
    const get = await srv.request("tools/call", {
      name: "GetMemory",
      arguments: { titles: ["项目的记忆系统方案"] },
    });
    const gt = get.result.content[0].text;
    assert.match(gt, new RegExp(`id: ${id}`));
    assert.match(gt, /Markdown 镜像位于 files 目录/);

    const miss = await srv.request("tools/call", {
      name: "GetMemory",
      arguments: { titles: ["不存在的标题"] },
    });
    assert.equal(miss.result.isError, undefined);
    assert.match(miss.result.content[0].text, /<error>No memory found/);

    // Duplicate title -> isError with guidance.
    const dup = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: {
        action: "create",
        title: "项目的记忆系统方案",
        content: "dup",
        keywords: "x",
        category: "project_architecture",
      },
    });
    assert.equal(dup.result.isError, true);
    assert.match(dup.result.content[0].text, /already exists/);

    // auto cannot update user memory.
    const blocked = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: { action: "update", id, source: "auto", content: "hack" },
    });
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /user-maintained/);

    // update with user source works, category is rejected.
    const upd = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: { action: "update", id, source: "user", content: "更新：SQLite WAL + FTS5。" },
    });
    assert.equal(upd.result.isError, undefined);
    assert.match(upd.result.content[0].text, /updated long-term memory/);

    const badCat = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: { action: "update", id, source: "user", category: "others" },
    });
    assert.equal(badCat.result.isError, true);
    assert.match(badCat.result.content[0].text, /immutable/);

    // delete
    const del = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: { action: "delete", id, source: "user" },
    });
    assert.equal(del.result.isError, undefined);
    assert.match(del.result.content[0].text, /deleted long-term memory/);
  });

  it("infers action, normalizes soft limits and supports append + inherited source", async () => {
    // No action, no keywords, no category -> inferred create, minimal required fields.
    const create = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: {
        title: "推断动作与追加测试",
        content: "第一段。",
        source: "user",
      },
    });
    assert.equal(create.result.isError, undefined);
    const createText = create.result.content[0].text;
    assert.match(createText, /created long-term memory id=mem_/);
    assert.match(createText, /derived from title/);
    const id = /id=(mem_[0-9a-f]+)/.exec(createText)[1];

    // No action, id + append -> inferred update; omitted source keeps user source.
    const append = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: { id, append: "第二段追加。" },
    });
    assert.equal(append.result.isError, undefined);
    const appendText = append.result.content[0].text;
    assert.match(appendText, /updated long-term memory/);
    assert.match(appendText, /source: user/);

    const get = await srv.request("tools/call", {
      name: "GetMemory",
      arguments: { titles: ["推断动作与追加测试"] },
    });
    assert.match(get.result.content[0].text, /第一段。\n\n第二段追加。/);

    // Oversized keywords are trimmed and reported instead of rejected.
    const soft = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: { id, keywords: "a,b,c,d,e,f", append: "第三段。" },
    });
    assert.equal(soft.result.isError, undefined);
    assert.match(soft.result.content[0].text, /keywords truncated to 5/);

    // A bare id without action is not silently treated as delete.
    const ambiguous = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: { id },
    });
    assert.equal(ambiguous.result.isError, true);
    assert.match(ambiguous.result.content[0].text, /cannot infer action/);

    // Explicit delete with omitted source works on user-maintained memory.
    const del = await srv.request("tools/call", {
      name: "UpdateMemory",
      arguments: { action: "delete", id },
    });
    assert.equal(del.result.isError, undefined);
    assert.match(del.result.content[0].text, /deleted long-term memory/);
  });

  it("returns JSON-RPC errors for unknown methods and bad JSON", async () => {
    const res = await srv.request("does/not/exist", {});
    assert.equal(res.error.code, -32601);
    // tools/call timeouts / unknown tool -> isError result
    const bad = await srv.request("tools/call", { name: "Nope", arguments: {} });
    assert.equal(bad.result.isError, true);
  });
});

describe("fixed prompt budget", () => {
  it("keeps instructions + tool schemas compact", () => {
    const instructions = buildInstructions({ mode: "coding" });
    const tools = buildToolDefs("coding").map((t) => JSON.stringify(t)).join("");
    const total = instructions.length + tools.length;
    assert.ok(total < 6500, `fixed memory prompt grew to ${total} chars`);
  });
});

describe("executeTool in-process", () => {
  it("returns error text for invalid arguments", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ocmem-tool-home-"));
    const store = new MemoryStore({ home, projectDir: home, env: { OPENCODE_MEMORY_FILES: "0" } });
    try {
      const bad = await executeTool(store, "SearchMemory", { query: "" });
      assert.equal(bad.isError, true);
      assert.match(bad.content[0].text, /query is required/);
      const badTitles = await executeTool(store, "GetMemory", { titles: "x" });
      assert.equal(badTitles.isError, true);

      assert.equal(inferUpdateAction({ title: "t", content: "c" }), "create");
      assert.equal(inferUpdateAction({ id: "mem_x", append: "more" }), "update");
      assert.equal(inferUpdateAction({ id: "mem_x", action: "delete" }), "delete");
      assert.throws(() => inferUpdateAction({ id: "mem_x" }), /cannot infer action/);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
