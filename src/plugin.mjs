// OpenCode V2 server plugin for opencode-qoder-memory.
// context hook: injects a stable memory overview into the system prompt.
// Memories are read on demand through the MCP tools; nothing is attached to
// user messages and there is no background reflection.

import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildOverviewBlock, renderOverview } from "./contract.mjs";
import { MemoryStore } from "./store.mjs";

function isDebugEnabled() {
  const raw = process.env.OPENCODE_MEMORY_DEBUG;
  return !!raw && !["0", "false", "off", "no"].includes(String(raw).trim().toLowerCase());
}

function debugFilePath() {
  if (process.env.OPENCODE_MEMORY_DEBUG_FILE) return process.env.OPENCODE_MEMORY_DEBUG_FILE;
  const home =
    process.env.OPENCODE_MEMORY_HOME || path.join(os.homedir(), ".local", "share", "opencode", "memory");
  return path.join(home, "debug.log");
}

function logDebug(...args) {
  try {
    const file = debugFilePath();
    mkdirSync(path.dirname(file), { recursive: true });
    const parts = args.map((a) => {
      if (typeof a === "string") return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    });
    appendFileSync(file, `${new Date().toISOString()} DEBUG ${parts.join(" ")}\n`, "utf8");
  } catch {
    // Debug logging must never break the plugin.
  }
}

function envFlag(name, defaultValue) {
  const raw = process.env[name];
  if (raw == null || raw === "") return defaultValue;
  return !["0", "false", "off", "no"].includes(String(raw).trim().toLowerCase());
}

function messageRole(message) {
  if (!message) return "";
  if (typeof message.role === "string") return message.role;
  if (message.type === "synthetic") return "user";
  if (typeof message.type === "string") return message.type;
  return "";
}

function messageText(message) {
  if (!message) return "";
  if (typeof message.text === "string" && message.text.trim()) return message.text;
  const parts = Array.isArray(message.content) ? message.content : [];
  const out = [];
  for (const part of parts) {
    if (typeof part === "string") out.push(part);
    else if (part && part.type === "text" && typeof part.text === "string" && part.text) out.push(part.text);
  }
  return out.join("\n");
}

function createRuntimeReporter(store, meta) {
  const data = {
    startedAt: new Date().toISOString(),
    pid: process.pid,
    ...meta,
    lastHookAt: null,
    lastInjectAt: null,
    lastOverviewVersion: null,
    hooks: 0,
    injections: 0,
    sessions: 0,
    errors: 0,
    lastError: null,
    lastErrorAt: null,
  };
  let lastFlushAt = 0;
  const flush = (force = false) => {
    const now = Date.now();
    if (!force && now - lastFlushAt < 15_000) return;
    lastFlushAt = now;
    try {
      store.recordRuntime?.("plugin", data);
    } catch {
      // Telemetry must never break injection.
    }
  };
  flush(true);
  return {
    touch() {
      data.hooks += 1;
      data.lastHookAt = new Date().toISOString();
      flush();
    },
    sessionStarted() {
      data.sessions += 1;
      flush();
    },
    injected(version) {
      data.injections += 1;
      data.lastInjectAt = new Date().toISOString();
      data.lastOverviewVersion = version == null ? null : String(version);
      flush(true);
    },
    error(err) {
      data.errors += 1;
      data.lastError = String(err?.message ?? err).slice(0, 500);
      data.lastErrorAt = new Date().toISOString();
      flush(true);
    },
    flush() {
      flush(true);
    },
  };
}

function findLastUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (messageRole(m) === "user") return { message: m, index: i };
  }
  return { message: null, index: -1 };
}

function systemContainsOverview(system, overviewText) {
  if (!overviewText) return false;
  const parts = Array.isArray(system) ? system : [];
  for (const part of parts) {
    if (typeof part?.text === "string" && part.text.includes(overviewText)) return true;
    const list = part?.metadata?.experimental?.instructions;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item?.text === "string" && item.text.includes(overviewText)) return true;
      }
    }
  }
  return false;
}

export default {
  id: "opencode-memory",
  async setup(ctx) {
    if (!envFlag("OPENCODE_MEMORY_ENABLED", true)) {
      return async () => {};
    }
    let store;
    try {
      const location = ctx.location ?? {};
      const project = location.project ?? {};
      store = new MemoryStore({
        projectDir: location.directory || project.directory || process.cwd(),
        projectCanonical: project.canonical || null,
        projectId: project.id || null,
      });
    } catch (err) {
      logDebug("failed to initialize store:", err?.message ?? err);
      return async () => {};
    }
    logDebug("plugin loaded", {
      project: store.projectDir,
      projectKey: store.projectKey,
      projectId: store.projectId ?? null,
      home: store.home,
    });
    const runtime = createRuntimeReporter(store, {
      projectDir: store.projectDir,
      projectKey: store.projectKey,
      projectId: store.projectId ?? null,
      home: store.home,
      injectEnabled: envFlag("OPENCODE_MEMORY_INJECT", true),
    });

    const sessions = new Map();
    const getSessionState = (sessionID) => {
      let st = sessions.get(sessionID);
      if (!st) {
        if (sessions.size >= 300) {
          const oldest = sessions.keys().next().value;
          if (oldest !== undefined) sessions.delete(oldest);
        }
        st = {
          systemText: null,
          overviewText: null,
          overviewVersion: null,
          overviewIds: [],
          turnKey: null,
        };
        sessions.set(sessionID, st);
        runtime.sessionStarted();
      }
      return st;
    };

    const cleanupFns = [];

    if (envFlag("OPENCODE_MEMORY_INJECT", true) && typeof ctx.session?.hook === "function") {
      try {
        const reg = await ctx.session.hook("context", async (event) => {
          try {
            if (!envFlag("OPENCODE_MEMORY_INJECT", true)) return;
            const sessionID = event.sessionID;
            if (!sessionID) return;
            runtime.touch();
            const usageEnabled = envFlag("OPENCODE_MEMORY_USAGE", true);
            if (usageEnabled) {
              // Track which session is currently active so MCP memory calls
              // (which do not carry a session id) can be attributed to it.
              try {
                store.recordActiveSession?.(sessionID);
              } catch {
                // Usage telemetry must never break injection.
              }
            }
            const messages = Array.isArray(event.messages) ? event.messages : [];
            const st = getSessionState(sessionID);
            const { message: lastUser, index: lastUserIndex } = findLastUserMessage(messages);
            const userText = messageText(lastUser).trim();
            const turnKey =
              lastUser == null
                ? null
                : `${lastUser.id ?? `${lastUserIndex}:${userText.length}:${userText.slice(0, 48)}`}`;
            const isNewUserTurn = turnKey != null && turnKey !== st.turnKey;
            if (isNewUserTurn) st.turnKey = turnKey;

            const overviewVersion = store.getOverviewVersion();
            if (st.systemText == null || (isNewUserTurn && st.overviewVersion !== overviewVersion)) {
              const overview = store.getOverview();
              const overviewText = renderOverview(store, overview);
              st.overviewText = overviewText;
              st.systemText = buildOverviewBlock(overviewText);
              st.overviewVersion = overviewVersion;
              st.overviewIds = [...overview.global, ...overview.project].map((m) => m.id).filter(Boolean);
            }

            const system = Array.isArray(event.system) ? event.system : null;
            if (system) {
              for (let i = system.length - 1; i >= 0; i -= 1) {
                if (system[i]?.metadata?.opencodeMemory === "system") system.splice(i, 1);
              }
              if (!systemContainsOverview(system, st.overviewText)) {
                system.push({
                  type: "text",
                  text: st.systemText,
                  metadata: { opencodeMemory: "system" },
                });
              }
              // Count every request whose system prompt carries the overview,
              // including cached/reused blocks on tool-loop steps and turns.
              runtime.injected(st.overviewVersion ?? overviewVersion);
              if (usageEnabled) {
                // Record one exposure per memory id whose title is in this
                // request's overview. Exposure is not retrieval.
                try {
                  store.recordMemoryUsage?.(st.overviewIds ?? [], {
                    kind: "exposed",
                    sessionId: sessionID,
                  });
                } catch {
                  // Usage telemetry must never break injection.
                }
              }
            }
          } catch (err) {
            runtime.error(err);
            if (isDebugEnabled()) logDebug("context hook failed", err?.message ?? err);
          }
        });
        cleanupFns.push(() => reg?.dispose?.());
      } catch (err) {
        logDebug("context hook registration failed", err?.message ?? err);
      }
    }

    if (typeof ctx.session?.hook === "function") {
      try {
        const reg = await ctx.session.hook("compaction", async (event) => {
          const st = sessions.get(event.sessionID);
          if (st) {
            st.systemText = null;
            st.overviewText = null;
            st.overviewVersion = null;
            st.overviewIds = [];
            st.turnKey = null;
          }
        });
        cleanupFns.push(() => reg?.dispose?.());
      } catch (err) {
        logDebug("compaction hook registration failed", err?.message ?? err);
      }
    }

    return async () => {
      for (const fn of cleanupFns) {
        try {
          await fn();
        } catch {
          // ignore
        }
      }
      sessions.clear();
      runtime.flush();
      store.close();
    };
  },
};
