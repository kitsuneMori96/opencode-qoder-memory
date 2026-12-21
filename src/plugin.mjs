// OpenCode V2 server plugin for opencode-qoder-memory.
// context hook: injects a stable memory overview into the system prompt and
// attaches topic-relevant recalled memories to the current user turn.
// There is no background reflection; the model manages memory with the tools.

import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildContextBlock, buildRecallBlock, renderOverview } from "./contract.mjs";
import { MemoryStore } from "./store.mjs";
import { analyzeTokens } from "./text.mjs";

const RECALL_MARK = "<!-- opencode-memory:recall -->";
const RECALL_MAX_MEMORIES = 2;
const RECALL_PER_MEMORY = 600;
const RECALL_TOTAL_BUDGET = 1400;

function makeSnippet(content, query, maxChars) {
  const text = String(content ?? "").trim();
  if (text.length <= maxChars) return text;
  const lower = text.toLowerCase();
  let pos = -1;
  for (const token of analyzeTokens(query)) {
    if (token.length < 2) continue;
    const idx = lower.indexOf(token);
    if (idx >= 0 && (pos < 0 || idx < pos)) pos = idx;
  }
  const start = pos > maxChars * 0.3 ? Math.max(0, pos - Math.floor(maxChars * 0.25)) : 0;
  const end = Math.min(text.length, start + maxChars);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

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

function findLastUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (messageRole(m) === "user") return { message: m, index: i };
  }
  return { message: null, index: -1 };
}

const isRecallPart = (part) =>
  part?.type === "text" && typeof part.text === "string" && part.text.startsWith(RECALL_MARK);

// Attach transient recall text to the current turn's user message so the
// conversation prefix stays cacheable across tool-loop steps.
function attachToTurn(messages, lastUserIndex, text) {
  const marked = `${RECALL_MARK}\n${text}`;
  const msg = messages[lastUserIndex];
  if (msg && Array.isArray(msg.content)) {
    const base = msg.content.filter((part) => !isRecallPart(part));
    const next = { ...msg, content: [...base, { type: "text", text: marked }] };
    try {
      messages[lastUserIndex] = next;
      return true;
    } catch {
      // fall through
    }
    try {
      msg.content.length = 0;
      for (const part of base) msg.content.push(part);
      msg.content.push({ type: "text", text: marked });
      return true;
    } catch {
      // fall through
    }
  }
  try {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const parts = Array.isArray(messages[i]?.content) ? messages[i].content : [];
      if (parts.length > 0 && parts.every(isRecallPart)) messages.splice(i, 1);
    }
    messages.push({ role: "user", content: [{ type: "text", text: marked }] });
    return true;
  } catch {
    return false;
  }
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

const TRIVIAL_RE = /^(ok(ay)?|thanks?( you)?|好的?|嗯+|谢谢|继续|可以|行|yes|no|好|收到|明白了?)[!！。.?\s]*$/i;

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

    const sessions = new Map();
    const getSessionState = (sessionID) => {
      let st = sessions.get(sessionID);
      if (!st) {
        if (sessions.size >= 300) {
          const oldest = sessions.keys().next().value;
          if (oldest !== undefined) sessions.delete(oldest);
        }
        st = { systemText: null, overviewText: null, overviewVersion: null, turnKey: null, turnBlock: "" };
        sessions.set(sessionID, st);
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
            const messages = Array.isArray(event.messages) ? event.messages : [];
            const st = getSessionState(sessionID);
            const { message: lastUser, index: lastUserIndex } = findLastUserMessage(messages);
            const userText = messageText(lastUser).trim();
            const turnKey =
              lastUser == null
                ? null
                : `${lastUser.id ?? `${lastUserIndex}:${userText.length}:${userText.slice(0, 48)}`}`;
            const isNewUserTurn = turnKey != null && turnKey !== st.turnKey;

            if (isNewUserTurn) {
              st.turnKey = turnKey;
              st.turnBlock = "";
              if (userText.length >= 4 && !TRIVIAL_RE.test(userText)) {
                const result = await store.searchMemory({ query: userText, limit: 6, titleOnly: true });
                const selected = [];
                const seen = new Set();
                let chars = 0;
                for (const m of result.memories) {
                  if (seen.has(m.id)) continue;
                  const snippet = makeSnippet(m.content, userText, RECALL_PER_MEMORY);
                  const cost = snippet.length + 60;
                  if (selected.length > 0 && chars + cost > RECALL_TOTAL_BUDGET) break;
                  seen.add(m.id);
                  selected.push({ ...m, content: snippet });
                  chars += cost;
                  if (selected.length >= RECALL_MAX_MEMORIES) break;
                }
                if (selected.length > 0) {
                  st.turnBlock = buildRecallBlock(selected, { maxChars: RECALL_PER_MEMORY });
                }
              }
            }

            const overviewVersion = store.getOverviewVersion();
            if (st.systemText == null || (isNewUserTurn && st.overviewVersion !== overviewVersion)) {
              const overviewText = renderOverview(store, store.getOverview());
              st.overviewText = overviewText;
              st.systemText = buildContextBlock({ overviewText });
              st.overviewVersion = overviewVersion;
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
            }

            if (st.turnBlock && lastUserIndex >= 0) {
              attachToTurn(messages, lastUserIndex, st.turnBlock);
            }
          } catch (err) {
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
            st.turnKey = null;
            st.turnBlock = "";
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
      store.close();
    };
  },
};
