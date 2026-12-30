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

function recordMcpCall(store, name, ok, errorMessage) {
  try {
    const prev = store.getRuntime?.("mcp") ?? {};
    const { component, updatedAt, ...data } = prev;
    const now = new Date().toISOString();
    const calls = {
      total: Number(data.calls?.total ?? 0),
      byTool: { ...(data.calls?.byTool ?? {}) },
    };
    calls.total += 1;
    const toolName = String(name || "(unknown)");
    calls.byTool[toolName] = Number(calls.byTool[toolName] ?? 0) + 1;
    store.recordRuntime?.("mcp", {
      ...data,
      startedAt: data.startedAt ?? now,
      pid: process.pid,
      lastCallAt: now,
      lastTool: toolName,
      calls,
      errors: Number(data.errors ?? 0) + (ok ? 0 : 1),
      lastError: ok ? data.lastError ?? null : String(errorMessage ?? "error").slice(0, 500),
      lastErrorAt: ok ? data.lastErrorAt ?? null : now,
    });
  } catch {
    // Telemetry must never break tool calls.
  }
}

function resolveUsageSession(store) {
  try {
    const env = store.env || process.env;
    const explicit = env.OPENCODE_MEMORY_SESSION_ID || env.OPENCODE_SESSION_ID;
    if (explicit) return String(explicit).trim();
    // MCP tool calls do not carry a session id; use the session the plugin
    // most recently injected the overview into (same project preferred).
    return store.getRecentActiveSession?.(store.projectKey) || null;
  } catch {
    return null;
  }
}

function recordMemoryRead(store, tool, memories, options = {}) {
  try {
    const sessionId = resolveUsageSession(store);
    const ids = (Array.isArray(memories) ? memories : []).map((m) => m?.id).filter(Boolean);
    if (ids.length > 0) {
      store.recordMemoryUsage?.(ids, { kind: "retrieved", tool, sessionId });
    }
    if (String(tool ?? "").toLowerCase().replace(/_/g, "") === "searchmemory") {
      // Log every search, including zero-hit ones, to surface vocabulary gaps.
      store.recordMemorySearch?.({
        query: options.query ?? "",
        memoryIds: ids,
        sessionId,
      });
    }
  } catch {
    // Usage telemetry must never break tool calls.
  }
}

export function initMcpRuntime(store) {
  try {
    // Keep the persisted totals across MCP process restarts so the management
    // web does not reset to "no tool calls yet" every time a session starts.
    const prev = store.getRuntime?.("mcp") ?? {};
    const calls = prev.calls && typeof prev.calls === "object" ? prev.calls : {};
    const byTool = calls.byTool && typeof calls.byTool === "object" ? calls.byTool : {};
    store.recordRuntime?.("mcp", {
      startedAt: new Date().toISOString(),
      pid: process.pid,
      lastCallAt: prev.lastCallAt ?? null,
      lastTool: prev.lastTool ?? null,
      calls: { total: Number(calls.total ?? 0), byTool: { ...byTool } },
      errors: Number(prev.errors ?? 0),
      lastError: prev.lastError ?? null,
      lastErrorAt: prev.lastErrorAt ?? null,
    });
  } catch {
    // ignore
  }
}

// Code Mode exposes MCP tools as `tools.<server>.<tool name>`, so the tool
// names are lowercase snake_case. The old PascalCase names remain callable as
// aliases for older prompts/clients and are normalized for telemetry.
const TOOL_ALIASES = new Map([
  ["get_memory", "get_memory"],
  ["search_memory", "search_memory"],
  ["save_memory", "save_memory"],
  ["delete_memory", "delete_memory"],
  ["GetMemory", "get_memory"],
  ["SearchMemory", "search_memory"],
  ["SaveMemory", "save_memory"],
  ["DeleteMemory", "delete_memory"],
]);

export function canonicalToolName(name) {
  return TOOL_ALIASES.get(String(name ?? "").trim()) || null;
}

export async function executeTool(store, name, args = {}) {
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const rawName = String(name ?? "");
  const tool = canonicalToolName(rawName);
  const recordedName = tool ?? rawName;
  const ok = (text) => {
    recordMcpCall(store, recordedName, true);
    return okResult(text);
  };
  try {
    store.refreshProjectIdentity?.();
    if (tool === "get_memory") {
      if (!Array.isArray(input.titles)) throw new MemoryError("titles is required and must be an array of strings");
      const result = store.getMemoriesByTitles(input.titles);
      recordMemoryRead(store, "get_memory", result.memories);
      return ok(renderGetResult(result, input.titles));
    }
    if (tool === "search_memory") {
      const result = await store.searchMemory({ query: input.query });
      recordMemoryRead(store, "search_memory", result.memories, { query: result.query });
      return ok(renderSearchResult(result));
    }
    if (tool === "save_memory") {
      const hasId = input.id != null && String(input.id).trim() !== "";
      const res = hasId ? store.updateMemory(input) : store.createMemory(input);
      return ok(`${res.message}\nid: ${res.id}`);
    }
    if (tool === "delete_memory") {
      const res = store.deleteMemory({ id: input.id });
      return ok(`${res.message}\nid: ${res.id}`);
    }
    throw new MemoryError(`unknown memory tool: ${rawName}`);
  } catch (err) {
    recordMcpCall(store, recordedName, false, err?.message ?? err);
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
            instructions: buildInstructions(),
          };
          return isNotification ? null : { jsonrpc: "2.0", id, result };
        }
        case "ping":
          return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
        case "tools/list":
          return isNotification ? null : { jsonrpc: "2.0", id, result: { tools: buildToolDefs() } };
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
  initMcpRuntime(store);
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
