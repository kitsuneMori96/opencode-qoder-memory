// OpenCode V2 server plugin for opencode-qoder-memory.
// - context hook: injects the memory overview at session start / after changes
//   and recalls topic-relevant memories on each new user turn (with dedupe).
// - event stream: after a turn finishes (debounced), reflects on the new
//   conversation with an LLM and saves durable memories + a short-term summary.

import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildContextBlock, renderOverview } from "./contract.mjs";
import { categoryListText, isKnownCategory } from "./categories.mjs";
import { MemoryStore } from "./store.mjs";
import { oneLine, truncateUnits } from "./text.mjs";

const LOG_PREFIX = "[opencode-memory]";
const PENDING_KEY = Symbol.for("opencode-qoder-memory.pendingReflections");
const pendingReflections = (globalThis[PENDING_KEY] ??= new Map());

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

function writeDebugFile(level, args) {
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
    appendFileSync(file, `${new Date().toISOString()} ${level} ${parts.join(" ")}\n`, "utf8");
  } catch {
    // Debug logging must never break the plugin.
  }
}

function logDebug(...args) {
  if (isDebugEnabled()) writeDebugFile("DEBUG", args);
}

function logError(...args) {
  writeDebugFile("ERROR", args);
}

function envFlag(name, defaultValue) {
  const raw = process.env[name];
  if (raw == null || raw === "") return defaultValue;
  return !["0", "false", "off", "no"].includes(String(raw).trim().toLowerCase());
}

function normalizeDir(p) {
  return String(p ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

// The context hook receives model messages from @opencode/ai/effect
// (`{ role: "user"|"assistant"|"system"|"tool", content: Part[] }`), while
// session.context() returns stored Session messages
// (`{ type: "user"|"assistant"|..., text?, content? }`). Support both shapes.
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

function summarizeToolPart(part) {
  if (!part || part.type !== "tool") return "";
  const state = part.state ?? {};
  const status = state.status ?? "unknown";
  if (status === "completed" || status === "error") {
    let inputSummary = "";
    try {
      inputSummary = JSON.stringify(state.input ?? {}).slice(0, 220);
    } catch {
      inputSummary = "";
    }
    return `[tool:${part.name}] ${status} input=${inputSummary}`;
  }
  return "";
}

function buildTranscript(messages, sinceMessageId) {
  let start = 0;
  if (sinceMessageId) {
    const idx = messages.findIndex((m) => m?.id === sinceMessageId);
    if (idx >= 0) start = idx + 1;
  }
  const slice = messages.slice(start);
  const lines = [];
  let userChars = 0;
  let sawAssistant = false;
  for (const m of slice) {
    if (!m) continue;
    const role = messageRole(m);
    if (role === "user") {
      const text = oneLine(messageText(m));
      if (!text) continue;
      userChars += text.length;
      lines.push(`[USER]\n${text}`);
    } else if (role === "assistant") {
      sawAssistant = true;
      const text = messageText(m).trim();
      const tools = (Array.isArray(m.content) ? m.content : [])
        .filter((p) => p?.type === "tool")
        .map(summarizeToolPart)
        .filter(Boolean);
      const body = [text, ...tools].filter(Boolean).join("\n");
      if (body) lines.push(`[ASSISTANT]\n${body.slice(0, 4000)}`);
    } else if (m.type === "compaction" && m.status === "completed" && m.summary) {
      lines.push(`[COMPACTION SUMMARY]\n${String(m.summary).slice(0, 4000)}`);
    }
  }
  let transcript = lines.join("\n\n");
  if (transcript.length > 18000) transcript = `${transcript.slice(0, 3000)}\n\n...[truncated]...\n\n${transcript.slice(-15000)}`;
  const lastId = slice.length > 0 ? slice[slice.length - 1]?.id ?? null : null;
  return { transcript, lastId, userChars, sawAssistant, messageCount: slice.length };
}

function parseJsonLoose(text) {
  if (!text) return null;
  let s = String(text).trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(s);
  if (fence) s = fence[1].trim();
  try {
    return JSON.parse(s);
  } catch {
    const first = s.indexOf("{");
    const last = s.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(s.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callOpenAiCompatible(prompt) {
  const url = String(process.env.OPENCODE_MEMORY_LLM_URL ?? "").trim();
  if (!url) return null;
  const model = String(process.env.OPENCODE_MEMORY_LLM_MODEL ?? "").trim();
  if (!model) return null;
  const apiKey = String(process.env.OPENCODE_MEMORY_LLM_API_KEY ?? "").trim();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    const headers = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        temperature: 0.1,
        max_tokens: 1500,
        messages: [
          { role: "system", content: "You extract durable memory records. Reply with strict JSON only." },
          { role: "user", content: prompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.choices?.[0]?.message?.content ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function generateText(ctx, prompt) {
  // 1) Optional explicit OpenAI-compatible endpoint (e.g. LM Studio / Ollama / vLLM).
  if (String(process.env.OPENCODE_MEMORY_LLM_URL ?? "").trim()) {
    const text = await callOpenAiCompatible(prompt);
    if (text) return text;
  }
  // 2) OpenCode's own stateless generation using the selected/default model.
  const gen = ctx.experimental?.generate ?? ctx.generate;
  if (!gen?.text) return null;
  let modelRef = null;
  const explicit = String(process.env.OPENCODE_MEMORY_REFLECT_MODEL ?? "").trim();
  if (explicit) {
    const slash = explicit.indexOf("/");
    if (slash > 0) {
      modelRef = { providerID: explicit.slice(0, slash), id: explicit.slice(slash + 1) };
    }
  }
  if (!modelRef) {
    try {
      const dm = await ctx.model.default();
      const d = dm?.data ?? dm;
      if (d?.providerID && (d.id || d.modelID)) {
        modelRef = { providerID: d.providerID, id: d.id ?? d.modelID };
      }
    } catch (err) {
      logDebug("model.default failed", err?.message);
    }
  }
  if (!modelRef) return null;
  try {
    const res = await gen.text({ model: modelRef, prompt });
    if (typeof res === "string") return res;
    return res?.text ?? res?.data?.text ?? res?.content ?? null;
  } catch (err) {
    logDebug("generate.text failed", err?.message);
    return null;
  }
}

function buildReflectionPrompt(store, transcript) {
  const overview = store.getOverview({ maxTitles: 120, includeShortTerm: false });
  const existing = [];
  for (const scope of [overview.groups.global, overview.groups.project]) {
    for (const [, items] of scope) {
      for (const m of items) {
        existing.push(
          `- id=${m.id} | scope=${m.scopeKind} | category=${m.category} | source=${m.source} | title=${m.title} | keywords=${m.keywords.join(", ")}`,
        );
      }
    }
  }
  return [
    "You are the memory reflection module of a coding assistant (OpenCode). Analyze the conversation transcript and extract ONLY durable, reusable memories that will help in future sessions. Reply with strict JSON, no markdown fences, no commentary.",
    "",
    'JSON shape: {"memories":[{"action":"create"|"update","id":"optional existing id for update","title":"...","content":"...","append":"optional new text to append on update","keywords":"k1, k2","usage_scenario":["..."],"category":"...","scopeKind":"global"|"project","source":"user"|"auto"}],"summary":{"title":"...","digest":"...","content":"..."}|null}',
    "",
    "Rules:",
    "- Save: explicit or repeated user preferences/corrections/communication style; lasting decisions and their reasons; stable project facts (architecture, stack, environment, conventions); reusable workflow/diagnosis lessons; user's long-term goals.",
    "- Do NOT save: transient task details, obvious facts, things already covered by an existing memory (update that id instead), raw conversation logs, secrets, API keys, tokens, passwords, private identifiers, or speculative guesses.",
    "- source=\"user\" only when the user explicitly stated or confirmed the preference/decision/requirement; otherwise source=\"auto\" (always set source explicitly so user-maintained records stay protected).",
    "- For an update that only adds a new fact, use \"append\" instead of rewriting content; keep content for a full rewrite that preserves unaffected parts.",
    "- Scope rule: decide what the fact is ABOUT. If it describes the user as a person or their own equipment — identity, aliases/terminology and what words mean to them (e.g. \"go\" means their Surface Go laptop, which is slow), devices/environment they own, communication style, habits, long-term goals, general quality preferences — use a global user-profile category (user_information, user_habit, communication_style, user_goal, behavior_specification, ...) so it is shared across every project. If it is about this repository/project specifically — architecture, tech stack, build/test commands, project conventions, project-specific decisions — use a project category. A user's device, alias or performance constraint is global, not project.",
    "- Omit scopeKind unless needed; category defaults route user-profile/behavior categories to global and other categories to project.",
    "- Prefer few high-quality memories (0-4); if nothing durable happened return memories: [].",
    "- Update existing memory by id when the new information refines the same topic; use append for a new fact, or content for a full self-contained rewrite that preserves unaffected parts.",
    "- summary: a concise task summary of what was worked on, decisions made, files/changes and next steps (or null if trivial).",
    "",
    `Categories available in mode "${store.mode}":`,
    categoryListText(store.mode),
    "",
    "Existing memories (for update/dedupe):",
    existing.length ? existing.join("\n") : "(none)",
    "",
    "Conversation transcript:",
    transcript,
    "",
    "Return the JSON now.",
  ].join("\n");
}

async function applyReflection(store, sessionId, parsed) {
  const results = { created: 0, updated: 0, deleted: 0, summary: null, errors: [] };
  const memories = Array.isArray(parsed?.memories) ? parsed.memories.slice(0, 6) : [];
  for (const raw of memories) {
    if (!raw || typeof raw !== "object") continue;
    try {
      const source = raw.source === "user" ? "user" : "auto";
      const action = raw.action === "update" ? "update" : raw.action === "delete" ? "delete" : "create";
      if (action === "update" && raw.id) {
        const res = store.updateMemory({
          id: raw.id,
          source,
          title: raw.title,
          content: raw.content,
          append: raw.append,
          keywords: raw.keywords,
          usage_scenario: raw.usage_scenario,
        });
        await store.tryEmbedMemory(res.id);
        results.updated += 1;
      } else if (action === "delete" && raw.id) {
        store.deleteMemory({ id: raw.id, source });
        results.deleted += 1;
      } else {
        const title = String(raw.title ?? "").trim();
        if (!title || !String(raw.content ?? "").trim()) continue;
        const keywords = String(raw.keywords ?? "").trim() || title;
        const category =
          raw.category && isKnownCategory(raw.category, store.mode) ? raw.category : "others";
        const res = store.createMemory({
          title,
          content: raw.content,
          keywords,
          usage_scenario: raw.usage_scenario,
          category,
          source,
          // Explicit scope only accompanies confirmed user intent; auto notes
          // route by category (the store rejects scopeKind on source=auto).
          scopeKind: source === "user" ? raw.scopeKind : undefined,
        });
        await store.tryEmbedMemory(res.id);
        results.created += 1;
      }
    } catch (err) {
      results.errors.push(String(err?.message ?? err).slice(0, 200));
    }
  }
  const summary = parsed?.summary;
  if (summary && typeof summary === "object" && summary.title && summary.digest) {
    try {
      const res = store.createShortTerm({
        sessionId,
        title: truncateUnits(oneLine(summary.title), 24),
        digest: truncateUnits(oneLine(summary.digest), 50),
        content: String(summary.content ?? summary.digest ?? "").trim(),
        keywords: summary.keywords ?? "",
      });
      results.summary = res.id;
    } catch (err) {
      results.errors.push(String(err?.message ?? err).slice(0, 200));
    }
  }
  return results;
}

async function reflectSession(ctx, store, sessionId) {
  if (!envFlag("OPENCODE_MEMORY_REFLECT", true)) return;
  try {
    const res = await ctx.session.context({ sessionID: sessionId });
    const messages = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : null;
    if (!messages) return;
    const state = store.getReflectionState(sessionId);
    const { transcript, lastId, userChars, sawAssistant } = buildTranscript(messages, state?.last_message_id);
    if (!sawAssistant || userChars < 12 || transcript.length < 80) return;
    const prompt = buildReflectionPrompt(store, transcript);
    const text = await generateText(ctx, prompt);
    const parsed = parseJsonLoose(text);
    if (!parsed || typeof parsed !== "object") {
      logDebug("reflection skipped (no parseable JSON)", sessionId);
      return;
    }
    const results = await applyReflection(store, sessionId, parsed);
    store.recordReflection(sessionId, {
      lastMessageId: lastId,
      summaryTitle: parsed?.summary?.title ? truncateUnits(oneLine(parsed.summary.title), 24) : null,
    });
    if (process.env.OPENCODE_MEMORY_DEBUG || results.created || results.updated || results.deleted) {
      logDebug("reflection done", sessionId, JSON.stringify(results));
    }
  } catch (err) {
    logDebug("reflection failed", err?.message ?? err);
  }
}

function scheduleReflection(ctx, store, sessionId) {
  if (!envFlag("OPENCODE_MEMORY_REFLECT", true)) return;
  const ms = Number(process.env.OPENCODE_MEMORY_REFLECT_DEBOUNCE_MS ?? 20_000);
  const delay = Number.isFinite(ms) && ms >= 0 ? ms : 20_000;
  const existing = pendingReflections.get(sessionId);
  if (existing?.timer) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    pendingReflections.delete(sessionId);
    void reflectSession(ctx, store, sessionId);
  }, delay);
  timer.unref?.();
  pendingReflections.set(sessionId, { timer, store });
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
        mode: process.env.OPENCODE_MEMORY_MODE || "coding",
      });
    } catch (err) {
      logError("failed to initialize store:", err?.message ?? err);
      return async () => {};
    }
    logDebug("plugin loaded", {
      project: store.projectDir,
      projectKey: store.projectKey,
      projectId: store.projectId ?? null,
      home: store.home,
      mode: store.mode,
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
          // Stable system block (overview + short pointer) for this session;
          // refreshed only on a new user turn when the overview version
          // changes. It is pushed every request unless the assembled system
          // prompt already contains the identical overview text.
          systemText: null,
          overviewVersion: null,
          overviewText: null,
          // Last user turn key and the recall block computed for that turn.
          // The block is attached to the turn's user message on every request
          // in the turn (tool-loop continuations reuse it verbatim).
          turnKey: null,
          turnBlock: "",
          turnMemoryIds: [],
        };
        sessions.set(sessionID, st);
      }
      return st;
    };

    // Marker lets us recognise a previously injected recall part and strip it
    // before re-attaching. Even if OpenCode ever shares/reuses the outgoing
    // message array between requests, the recall block can never accumulate
    // into duplicated copies.
    const RECALL_MARK = "<!-- opencode-memory:recall -->";
    const isRecallPart = (part) =>
      part?.type === "text" && typeof part.text === "string" && part.text.startsWith(RECALL_MARK);

    // Attach transient text to the current turn's user message so the
    // conversation prefix (including this block) stays cacheable across
    // tool-loop steps, instead of mutating the system prompt every request.
    const attachToTurn = (messages, lastUserIndex, text) => {
      const marked = `${RECALL_MARK}\n${text}`;
      const msg = messages[lastUserIndex];
      if (msg && Array.isArray(msg.content)) {
        let existing = 0;
        const base = [];
        for (const part of msg.content) {
          if (isRecallPart(part)) existing += 1;
          else base.push(part);
        }
        const next = { ...msg, content: [...base, { type: "text", text: marked }] };
        try {
          messages[lastUserIndex] = next;
          return { attached: true, existing };
        } catch {
          // fall through to in-place / appended message
        }
        try {
          msg.content.length = 0;
          for (const part of base) msg.content.push(part);
          msg.content.push({ type: "text", text: marked });
          return { attached: true, existing };
        } catch {
          // fall through
        }
      }
      // Fallback: strip any earlier transient recall-only messages first.
      let stripped = 0;
      try {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          const parts = Array.isArray(m?.content) ? m.content : [];
          if (parts.length > 0 && parts.every(isRecallPart)) {
            messages.splice(i, 1);
            stripped += 1;
          }
        }
        messages.push({ role: "user", content: [{ type: "text", text: marked }] });
        return { attached: true, existing: stripped };
      } catch {
        return { attached: false, existing: stripped };
      }
    };

    // Guard against duplicate overview injection: if the already-assembled
    // system prompt (e.g. a reused event.system array or another plugin) still
    // contains this exact overview, do not push a second copy. Normally the
    // MCP instructions carry no overview, so the plugin's block is the single
    // fresh copy.
    const systemContainsOverview = (system, overviewText) => {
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
    };

    const cleanupFns = [];

    // ------------------------------------------------------------------
    // Context hook: intelligent recall injection + overview + write nudge
    // ------------------------------------------------------------------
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

            // Recall relevant memories once per user turn. The rendered block
            // is reused verbatim for every request in the turn (including
            // tool-loop continuations) so it never churns the prompt cache.
            if (isNewUserTurn) {
              st.turnKey = turnKey;
              st.turnBlock = "";
              st.turnMemoryIds = [];
              const trivial =
                /^(ok(ay)?|thanks?( you)?|好的?|嗯+|谢谢|继续|可以|行|yes|no|好|收到|明白了?)[!！。.?\s]*$/i.test(
                  userText,
                );
              if (userText.length >= 4 && !trivial) {
                const result = await store.searchMemory({ query: userText, limit: 6 });
                const selected = [];
                const seen = new Set();
                let recallChars = 0;
                const RECALL_TOTAL_BUDGET = 6000;
                const RECALL_PER_MEMORY = 2500;
                for (const item of result.longTerm) {
                  const m = item.memory ?? item;
                  if (seen.has(m.id)) continue;
                  const strongFts = item.matchedBy?.includes("fts");
                  const strongVec = (item.vecSim ?? 0) >= 0.35;
                  if (!strongFts && !strongVec) continue;
                  const cost = Math.min(String(m.content ?? "").length, RECALL_PER_MEMORY) + 220;
                  if (selected.length > 0 && recallChars + cost > RECALL_TOTAL_BUDGET) break;
                  seen.add(m.id);
                  selected.push(m);
                  recallChars += cost;
                  if (selected.length >= 4) break;
                }
                if (selected.length > 0) {
                  st.turnBlock = buildContextBlock({
                    mode: store.mode,
                    memories: selected,
                    includeOverview: false,
                    includeWriteGuidance: false,
                    note: "Relevant memories recalled for the current message (apply when relevant; ignore if not):",
                  });
                  st.turnMemoryIds = selected.map((m) => m.id);
                }
              }
            }

            // Stable system block: overview + guidance, pushed on EVERY request.
            // OpenCode rebuilds the system prompt for each model call, so the
            // exact same text must be present every time to keep the cached
            // prefix valid. It is refreshed only at the start of a new user
            // turn when memories changed (never mid tool loop).
            const overviewVersion = store.getOverviewVersion();
            let systemRefreshed = false;
            if (
              st.systemText == null ||
              (isNewUserTurn && st.overviewVersion !== overviewVersion)
            ) {
              const overviewText = renderOverview(store, store.getOverview());
              st.overviewText = overviewText;
              st.systemText = buildContextBlock({
                mode: store.mode,
                overviewText,
                includeOverview: true,
                includeWriteGuidance: false,
                note:
                  'Memory tools and principles are in the memory MCP instructions above. If the user says to remember / 记住 / 记下来, save it this turn with UpdateMemory (source="user"). This overview is kept current.',
              });
              st.overviewVersion = overviewVersion;
              systemRefreshed = true;
            }
            // Strip any copy of our own system part before deciding, so a
            // reused event.system can never accumulate duplicate blocks.
            for (let i = event.system.length - 1; i >= 0; i -= 1) {
              if (event.system[i]?.metadata?.opencodeMemory === "system") event.system.splice(i, 1);
            }
            const coveredByInstructions = systemContainsOverview(event.system, st.overviewText);
            if (!coveredByInstructions) {
              event.system.push({
                type: "text",
                text: st.systemText,
                metadata: { opencodeMemory: "system" },
              });
            }

            // Per-turn recall goes into the turn's user message (transient,
            // outgoing request only), not into the system prompt: this keeps
            // the system/tools prefix stable and lets the cached prefix include
            // the turn's user message across tool-loop steps.
            let attached = false;
            let existingRecallParts = 0;
            if (st.turnBlock && lastUserIndex >= 0) {
              const res = attachToTurn(messages, lastUserIndex, st.turnBlock);
              attached = res.attached;
              existingRecallParts = res.existing;
            }
            if (isNewUserTurn || systemRefreshed || existingRecallParts > 0) {
              logDebug("injected context", {
                sessionID,
                overview: systemRefreshed,
                systemPushed: !coveredByInstructions,
                memories: st.turnMemoryIds,
                systemChars: coveredByInstructions ? 0 : st.systemText.length,
                recallChars: st.turnBlock.length,
                attached,
                existingRecallParts,
              });
            }
          } catch (err) {
            logDebug("context hook failed", err?.message ?? err);
          }
        });
        cleanupFns.push(() => reg?.dispose?.());
      } catch (err) {
        logDebug("context hook registration failed", err?.message ?? err);
      }
    }

    // After compaction, re-inject the overview and allow memories to be recalled again.
    if (typeof ctx.session?.hook === "function") {
      try {
        const reg = await ctx.session.hook("compaction", async (event) => {
          const st = sessions.get(event.sessionID);
          if (st) {
            st.systemText = null;
            st.overviewVersion = null;
            st.turnKey = null;
            st.turnBlock = "";
            st.turnMemoryIds = [];
          }
        });
        cleanupFns.push(() => reg?.dispose?.());
      } catch (err) {
        logDebug("compaction hook registration failed", err?.message ?? err);
      }
    }

    // ------------------------------------------------------------------
    // Event stream: debounced reflection after each finished turn
    // ------------------------------------------------------------------
    const controller = new AbortController();
    if (typeof ctx.event?.subscribe === "function" && envFlag("OPENCODE_MEMORY_REFLECT", true)) {
      const myDir = normalizeDir(ctx.location?.directory);
      void (async () => {
        try {
          const stream = ctx.event.subscribe({
            types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
            signal: controller.signal,
          });
          for await (const ev of stream) {
            try {
              const evDir = normalizeDir(ev?.location?.directory ?? ev?.location?.project?.directory);
              if (myDir && evDir && myDir !== evDir) continue;
              const sessionID = ev?.data?.sessionID;
              if (!sessionID) continue;
              scheduleReflection(ctx, store, sessionID);
            } catch (err) {
              logDebug("event handling failed", err?.message ?? err);
            }
          }
        } catch (err) {
          if (!controller.signal.aborted) logDebug("event subscription ended", err?.message ?? err);
        }
      })();
    }

    return async () => {
      controller.abort();
      for (const fn of cleanupFns) {
        try {
          await fn();
        } catch {
          // ignore
        }
      }
      for (const [sessionId, item] of pendingReflections) {
        if (item?.store === store) {
          clearTimeout(item.timer);
          pendingReflections.delete(sessionId);
        }
      }
      sessions.clear();
      store.close();
    };
  },
};
