#!/usr/bin/env node
// MCP stdio server for opencode-qoder-memory.
// Speaks JSON-RPC 2.0 line-delimited messages over stdin/stdout.

import { realpathSync } from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

import {
  buildInstructions,
  buildToolDefs,
  renderGetResult,
  renderSearchResult,
  SERVER_VERSION,
} from "./contract.mjs";
import { MemoryError, MemoryStore } from "./store.mjs";

const DEFAULT_PROTOCOL = "2025-06-18";

function log(...args) {
  if (process.env.OPENCODE_MEMORY_DEBUG) console.error("[opencode-memory-mcp]", ...args);
}

function errorResult(message) {
  const text = message instanceof MemoryError ? message.message : "memory system unavailable, please retry later";
  if (!(message instanceof MemoryError)) log("unexpected tool error", message);
  return { content: [{ type: "text", text: `<error>${text}</error>` }], isError: true };
}

function okResult(text) {
  return { content: [{ type: "text", text }] };
}

const UPDATE_FIELDS = ["title", "content", "append", "keywords", "usage_scenario", "category", "scopeKind"];

/**
 * Resolve the effective UpdateMemory action. Explicit action always wins;
 * otherwise infer create (no id) or update (id plus any update field). Delete
 * must be explicit so a bare id can never delete a memory by accident.
 */
export function inferUpdateAction(input = {}) {
  const explicit = String(input.action ?? "").trim().toLowerCase();
  if (explicit) return explicit;
  const hasId = input.id != null && String(input.id).trim() !== "";
  if (!hasId) return "create";
  const hasUpdateField = UPDATE_FIELDS.some((field) => {
    const value = input[field];
    return value !== undefined && value !== null && value !== "";
  });
  if (hasUpdateField) return "update";
  throw new MemoryError(
    `cannot infer action for id=${input.id}: pass action="delete" to delete it, or include content/append/title/keywords to update it`,
  );
}

export async function executeTool(store, name, args = {}) {
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  try {
    store.refreshProjectIdentity?.();
    if (name === "GetMemory") {
      const titles = input.titles;
      if (!Array.isArray(titles)) throw new MemoryError("titles is required and must be an array of strings");
      const result = store.getMemoriesByTitles(titles);
      const text = renderGetResult(result, titles);
      return okResult(text);
    }
    if (name === "SearchMemory") {
      const result = await store.searchMemory({
        query: input.query,
        keywords: input.keywords,
        since: input.since,
        until: input.until,
      });
      return okResult(renderSearchResult(result));
    }
    if (name === "UpdateMemory") {
      const action = inferUpdateAction(input);
      if (action === "create") {
        if (input.id != null && String(input.id).trim() !== "") {
          throw new MemoryError("id is not accepted on create");
        }
        if (input.append != null) throw new MemoryError("append is only accepted on update");
        const res = store.createMemory(input);
        await store.tryEmbedMemory(res.id);
        return okResult(`${res.message}\nid: ${res.id}\nscopeKind: ${res.scopeKind}\ncategory: ${res.category}\nsource: ${res.source}`);
      }
      if (action === "update") {
        const res = store.updateMemory(input);
        await store.tryEmbedMemory(res.id);
        return okResult(`${res.message}\nid: ${res.id}\nscopeKind: ${res.scopeKind}\ncategory: ${res.category}\nsource: ${res.source}`);
      }
      if (action === "delete") {
        const res = store.deleteMemory(input);
        return okResult(`${res.message}\nid: ${res.id}`);
      }
      throw new MemoryError('action must be "create", "update" or "delete"');
    }
    throw new MemoryError(`unknown memory tool: ${String(name)}`);
  } catch (err) {
    if (err instanceof MemoryError) return errorResult(err);
    return errorResult(err);
  }
}

export function createMcpServer(store) {
  async function handle(msg) {
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;
    if (typeof method !== "string") {
      return isNotification ? null : { jsonrpc: "2.0", id, error: { code: -32600, message: "invalid request" } };
    }
    try {
      switch (method) {
        case "initialize": {
          store.refreshProjectIdentity?.();
          const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL;
          const result = {
            protocolVersion: requested,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "opencode-memory", title: "OpenCode Memory", version: SERVER_VERSION },
            instructions: buildInstructions(store),
          };
          return isNotification ? null : { jsonrpc: "2.0", id, result };
        }
        case "ping":
          return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
        case "tools/list":
          return isNotification ? null : { jsonrpc: "2.0", id, result: { tools: buildToolDefs(store.mode) } };
        case "tools/call": {
          const result = await executeTool(store, params?.name, params?.arguments);
          return isNotification ? null : { jsonrpc: "2.0", id, result };
        }
        case "resources/list":
          return isNotification ? null : { jsonrpc: "2.0", id, result: { resources: [] } };
        case "prompts/list":
          return isNotification ? null : { jsonrpc: "2.0", id, result: { prompts: [] } };
        default:
          if (method.startsWith("notifications/")) return null;
          return isNotification
            ? null
            : { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
      }
    } catch (err) {
      log("request failed", method, err);
      return isNotification
        ? null
        : { jsonrpc: "2.0", id, error: { code: -32603, message: "internal error" } };
    }
  }

  return { handle };
}

export function startStdioServer(store = new MemoryStore()) {
  const server = createMcpServer(store);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let pending = 0;
  let closing = false;
  const maybeExit = () => {
    if (closing && pending === 0) {
      try {
        store.close();
      } catch {
        // ignore
      }
      process.exit(0);
    }
  };
  rl.on("line", (line) => {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, "utf8") > 16 * 1024 * 1024) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "request too large" } })}\n`);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`);
      return;
    }
    pending += 1;
    server
      .handle(msg)
      .then((response) => {
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
      })
      .catch((err) => log("unhandled", err))
      .finally(() => {
        pending -= 1;
        maybeExit();
      });
  });
  const shutdown = () => {
    closing = true;
    rl.close();
    maybeExit();
  };
  rl.on("close", shutdown);
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdout.on("error", (err) => {
    log("stdout error", err?.message);
    process.exit(0);
  });
  return server;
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
  try {
    startStdioServer();
  } catch (err) {
    console.error("[opencode-memory-mcp] startup failed:", err?.message ?? err);
    process.exit(1);
  }
}
