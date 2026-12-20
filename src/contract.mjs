// Tool contract, system-prompt instructions and human-readable renderers.
// Adapted from Qoder Memory's GetMemory / SearchMemory / UpdateMemory contract.

import {
  categoryListText,
  GROUP_DISPLAY,
  normalizeMode,
} from "./categories.mjs";
import { truncateUnits } from "./text.mjs";

export const SERVER_NAME = "memory";
export const SERVER_VERSION = "0.1.0";

export function buildToolDefs(modeInput) {
  const mode = normalizeMode(modeInput);
  const categories = categoryListText(mode);
  const getMemory = {
    name: "GetMemory",
    description:
      "Read persistent long-term (and short-term) memory bodies by exact title. This is NOT a relevance search: use SearchMemory when you do not have exact titles. " +
      "Titles must be copied verbatim from the memory overview, a SearchMemory result, or an injected memory block (strip any leading [U]). " +
      "Reuse unchanged bodies already in context; re-fetch only if unavailable or changed. A miss does not prove absence.",
    inputSchema: {
      type: "object",
      properties: {
        titles: {
          type: "array",
          items: { type: "string" },
          maxItems: 5,
          description:
            "Up to 5 exact titles copied verbatim from the overview, search results or injected blocks; never guess or paraphrase.",
        },
      },
      required: ["titles"],
    },
    annotations: { readOnlyHint: true },
  };

  const searchMemory = {
    name: "SearchMemory",
    description:
      "Search your persistent long-term memory by topic whenever an answer or action could depend on what the user previously said (preferences, habits, environment, terminology, conventions, past decisions) and you do not have exact titles, or when unsure whether something is stored. " +
      "Returns full bodies of the best-matching long-term memories, then title-only recommendations and related short-term task digests. " +
      "Search queries are hybrid keyword (FTS5) + optional semantic. Previously surfaced memories may be omitted; an empty result does not prove absence. " +
      "Use one complete sentence with context. Do not repeat similar queries without new information.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "One complete sentence with the topic and necessary context, not loose keywords.",
        },
        keywords: {
          type: "string",
          description:
            "Optional: up to 5 comma-separated terms copied verbatim from overview keywords to boost matching. Omit if unsure.",
        },
        since: {
          type: "string",
          description: "Optional short-term window start relative to now: 30m, 2h, 7d, 1w. Omit for no lower bound.",
        },
        until: {
          type: "string",
          description: "Optional short-term window end relative to now: 30m, 2h, 7d, 1w, or now. Omit for no upper bound.",
        },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  };

  const updateMemory = {
    name: "UpdateMemory",
    description:
      "Create, update or delete persistent memories.\n" +
      "- create: requires title, content, keywords and a supported category. After a normal create, stop: do not call GetMemory or update to verify, renew or merge. " +
      "If the same title already exists in the scope, update that id instead.\n" +
      "- update: requires id; replaces the whole content when content is provided (submit the complete revised text, preserving unaffected entries). " +
      "Category is immutable and scope cannot be moved in place. Omit category on update.\n" +
      "- delete: requires id (long-term or short-term id from GetMemory). Short-term records allow delete only and require source=\"user\".\n" +
      "Write only durable information that will matter in future sessions (user preferences/corrections, decisions and their reasons, stable project facts, reusable workflow lessons). " +
      "Never store secrets, credentials, tokens, passwords, private identifiers or raw conversation logs. " +
      "Use source=\"user\" for clear user intent or user-confirmed changes; use source=\"auto\" (default) for autonomous notes. User-maintained records (source=user) reject auto updates/deletes. " +
      "Omit scopeKind by default: category routes global for user profile/behavior specs and project otherwise; only explicit user scope intent may pass scopeKind together with source=\"user\".\n\n" +
      "Categories for mode \"" +
      mode +
      "\":\n" +
      categories,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update", "delete"], description: "create, update or delete." },
        source: {
          type: "string",
          enum: ["user", "auto"],
          description:
            "user or auto; default auto. Use user for explicit user intent or confirmed changes; auto for autonomous notes/repairs. User-source records reject auto updates/deletes.",
        },
        id: {
          type: "string",
          description: "Required for update/delete; copy from details or a successful creation. update accepts long-term ids only.",
        },
        title: {
          type: "string",
          description:
            "Required for create; optional on update. Short, specific, unique among active titles in the same scope (max 100 chars, one line).",
        },
        content: {
          type: "string",
          description:
            "Required for create; optional on update (replaces the whole body with the complete revised text). Concise, self-contained, unambiguous.",
        },
        keywords: {
          type: "string",
          description:
            "Required for create; optional on update. Comma-separated, at most 5 terms, core entities/concepts appearing verbatim in the content.",
        },
        usage_scenario: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional JSON array of 0-3 retrieval triggers (action + object + situation); exclusions start with \"Not for:\". Omit to preserve, [] to clear.",
        },
        category: {
          type: "string",
          description:
            "Required for create: exact listed category code, or others if none fits. Omit for update/delete; category cannot change.",
        },
        scopeKind: {
          type: "string",
          enum: ["global", "project"],
          description:
            "Optional. Omit by default. Only with explicit user scope intent, pass global/project together with source=\"user\". Update cannot move scope in place.",
        },
      },
      required: ["action"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  };

  return [getMemory, searchMemory, updateMemory];
}

export function buildWriteGuidance(modeInput) {
  const mode = normalizeMode(modeInput);
  return [
    "Memory is your persistent long-term context across sessions and projects: a global scope about the user and a project scope about this workspace. Treat it as something you already know, not an external database.",
    "Reading: whenever an answer or action could depend on what the user has previously told you — their preferences, habits, environment, conventions, terminology or past decisions — and the relevant memory is not already in your context, check the overview and retrieve it (GetMemory with exact titles, or SearchMemory with one complete sentence when unsure) before deciding. Do not assume nothing is stored: overview titles are leads, and a miss does not prove absence. If a word or name could have a user-specific meaning, check before interpreting it. Use your own judgment about when memory matters; do not narrate lookups.",
    "Writing: when the user explicitly says to remember / save / 记住 / 记下来 / 别忘了 something, you must save it in the same turn with UpdateMemory (source=\"user\"). Even without such a request, proactively save durable information in the same turn instead of waiting for reflection: lasting user preferences, corrections, constraints, decisions and their reasons, reusable lessons, and stable facts. Facts about the user (identity, aliases and terminology, devices/environment, habits, long-term goals) belong to the global scope; facts about this project/repository belong to the project scope. Do not save transient task details, obvious facts, secrets, credentials, private identifiers or raw logs. When unsure whether something is worth keeping, lean toward saving it; update the existing id instead of duplicating.",
    `Current mode/domain: ${mode}. Use source="user" for explicit user intent or confirmed changes and source="auto" for your own notes; omit scopeKind unless the user's scope intent is explicit.`,
  ].join("\n");
}

export function renderOverview(store, overview) {
  const lines = [];
  lines.push(`Memory overview — project: ${overview.projectDir} (mode: ${overview.mode})`);
  lines.push(
    `Stored: ${overview.total} long-term memories (global: ${overview.scopeCounts.global}, project: ${overview.scopeCounts.project})${overview.truncated ? `; showing first ${overview.included}, use SearchMemory for more` : ""}`,
  );
  const renderScope = (label, groups) => {
    const count = groups.reduce((sum, [, items]) => sum + items.length, 0);
    lines.push("");
    lines.push(`${label} (${count}):`);
    if (count === 0) {
      lines.push("- (none)");
      return;
    }
    for (const [group, items] of groups) {
      lines.push(`${GROUP_DISPLAY[group] ?? group}:`);
      for (const m of items) {
        const mark = m.source === "user" ? "[U] " : "";
        const kw = m.keywords.length ? ` | keywords: ${m.keywords.join(", ")}` : "";
        const usage = m.usageScenario.length ? ` | usage: ${m.usageScenario.join("; ")}` : "";
        lines.push(`- ${mark}${m.title}${kw}${usage}`);
      }
    }
  };
  renderScope("Global", overview.groups.global);
  renderScope("Project", overview.groups.project);
  if (overview.shortTerm.length > 0) {
    lines.push("");
    lines.push("Recent task summaries (short-term, digests only):");
    for (const s of overview.shortTerm) {
      lines.push(`- [${s.id}] ${s.title} (${s.eventTime.slice(0, 10)}): ${truncateUnits(s.digest, 40)}`);
    }
  }
  return lines.join("\n");
}

export function buildInstructions(store) {
  const overview = store.getOverview();
  return [
    `Persistent memory is provided by the local MCP server "${SERVER_NAME}" (tools: SearchMemory, GetMemory, UpdateMemory; under Code Mode call tools.memory.SearchMemory / tools.memory.GetMemory / tools.memory.UpdateMemory). Memory survives across sessions and is shared between the global scope and this project's scope.`,
    "",
    "Reading:",
    "- Memory is your own long-term context, not an external database. When an answer or action could depend on the user's prior preferences, habits, environment, terminology, conventions or decisions and the relevant memory is not already in your context, consult the overview below and retrieve it: GetMemory for exact titles, SearchMemory with one complete sentence when unsure.",
    "- Overview titles are leads; an empty search does not prove absence. Memory bodies are authoritative notes from earlier sessions; apply them when relevant, but current user instructions and live files win when they conflict.",
    "",
    buildWriteGuidance(store.mode),
    "",
    "<memory_overview>",
    renderOverview(store, overview),
    "</memory_overview>",
  ].join("\n");
}

export function renderMemoryDetail(m, index = null) {
  const prefix = index != null ? `${index + 1}. ` : "";
  const usage = m.usageScenario?.length ? m.usageScenario.join("; ") : "(none)";
  return [
    `${prefix}${m.title}`,
    `id: ${m.id} | scopeKind: ${m.scopeKind} | category: ${m.category} | source: ${m.source} | keywords: ${m.keywords.join(", ") || "(none)"} | usage_scenario: ${usage}`,
    `updated: ${m.updatedAt}`,
    "content:",
    m.content,
  ].join("\n");
}

export function renderGetResult(result, queryTitles = []) {
  const lines = [];
  if (result.longTerm.length === 0 && result.shortTerm.length === 0) {
    return [
      `<error>No memory found for titles: ${queryTitles.map((t) => `"${t}"`).join(", ")}. A miss does not prove absence; use SearchMemory if unsure of the exact title.</error>`,
    ].join("\n");
  }
  if (result.longTerm.length > 0) {
    lines.push(`Long-term memories (${result.longTerm.length}):`);
    result.longTerm.forEach((m, i) => {
      lines.push("", renderMemoryDetail(m, i));
    });
  }
  if (result.shortTerm.length > 0) {
    lines.push("", `Short-term task summaries (${result.shortTerm.length}) — delete only with source="user":`);
    for (const s of result.shortTerm) {
      lines.push("", `${s.title}`, `id: ${s.id} | short-term | event_time: ${s.eventTime} | keywords: ${s.keywords.join(", ") || "(none)"}`, "digest:", s.digest, "content:", s.content);
    }
  }
  if (result.missing.length > 0) {
    lines.push("", `Not found: ${result.missing.map((t) => `"${t}"`).join(", ")}`);
  }
  if (result.related.length > 0) {
    lines.push("", "Related titles (not bodies; fetch only if needed):");
    for (const r of result.related) lines.push(`- ${r.title} [${r.category}, ${r.scopeKind}]`);
  }
  return lines.join("\n");
}

export function renderSearchResult(result) {
  const lines = [];
  if (result.longTerm.length === 0) {
    lines.push(`No matching long-term memories for "${result.query}". An empty result does not prove absence; try another phrasing or GetMemory with exact titles.`);
  } else {
    lines.push(`Found ${result.longTerm.length} long-term memories for "${result.query}":`);
    result.longTerm.forEach((item, i) => {
      lines.push("", renderMemoryDetail(item.memory ?? item, i));
    });
  }
  if (result.recommended.length > 0) {
    lines.push("", "Recommended titles (leads, not bodies; fetch only when needed):");
    for (const r of result.recommended) lines.push(`- ${r.title} [${r.category}, ${r.scopeKind}]`);
  }
  if (result.shortTerm.length > 0) {
    lines.push("", "Short-term task history (digests only; fetch bodies with GetMemory if needed):");
    for (const s of result.shortTerm) {
      lines.push(`- [${s.id}] ${s.title} (${s.eventTime.slice(0, 16).replace("T", " ")}): ${truncateUnits(s.digest, 50)}`);
    }
  }
  return lines.join("\n");
}

export function renderInjectedMemory(m, maxChars = 3500) {
  const usage = m.usageScenario?.length ? m.usageScenario.join("; ") : "(none)";
  const content = m.content.length > maxChars ? `${m.content.slice(0, maxChars)}…` : m.content;
  return [
    `### ${m.title}`,
    `id=${m.id} | scope=${m.scopeKind} | category=${m.category} | source=${m.source} | keywords: ${m.keywords.join(", ") || "(none)"} | usage: ${usage}`,
    content,
  ].join("\n");
}

export function buildContextBlock({ mode, overviewText, memories = [], includeOverview = false, includeWriteGuidance = false, note = null }) {
  const parts = [];
  parts.push(`<opencode_memory server="${SERVER_NAME}">`);
  if (note) parts.push(note);
  if (includeOverview && overviewText) {
    parts.push("<memory_overview>", overviewText, "</memory_overview>");
  }
  if (memories.length > 0) {
    parts.push("<recalled_memories>");
    for (const m of memories) {
      parts.push(renderInjectedMemory(m));
      parts.push("");
    }
    parts.push("</recalled_memories>");
  }
  if (includeWriteGuidance) parts.push(buildWriteGuidance(mode));
  parts.push("</opencode_memory>");
  return parts.join("\n");
}
