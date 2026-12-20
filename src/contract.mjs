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
      "Search persistent long-term memories by topic when you do not have exact titles; if you already have exact titles use GetMemory. " +
      "Returns full bodies of the best-matching long-term memories, then title-only recommendations and related short-term task digests. " +
      "Search queries are hybrid keyword (FTS5) + optional semantic. Previously surfaced memories may be omitted; an empty result does not prove absence. " +
      "Do not repeat similar queries without new information.",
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
    "Memory write rule: when the user states a lasting preference, correction, decision, project fact or workflow lesson that will matter in future sessions, or explicitly asks you to remember something, save it in the same turn with UpdateMemory (action=\"create\"; use action=\"update\" with the existing id when the topic already exists). Pass source=\"user\" for explicit user intent or confirmed changes; keep autonomous notes source=\"auto\". Never store credentials, secrets, tokens, passwords, private IDs or raw logs. Do not create then re-read to verify.",
    `Current mode/domain: ${mode}. Call SearchMemory when you need memory by topic; call GetMemory only with exact titles from the directory below.`,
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
    "- Call SearchMemory with one complete sentence when you need memory by topic; call GetMemory only with exact titles listed below.",
    "- Memory bodies returned by SearchMemory/GetMemory are authoritative notes from earlier sessions; apply them when relevant, but current user instructions and live files win when they conflict.",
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
