// Tool contract, system-prompt instructions and human-readable renderers.
// Adapted from Qoder Memory's GetMemory / SearchMemory / UpdateMemory contract.

import {
  categoryCodes,
  GROUP_DISPLAY,
  normalizeMode,
} from "./categories.mjs";
import { truncateUnits } from "./text.mjs";

export const SERVER_NAME = "memory";
export const SERVER_VERSION = "0.1.0";

export function buildToolDefs(modeInput) {
  const mode = normalizeMode(modeInput);
  const getMemory = {
    name: "GetMemory",
    description:
      "Read full memory bodies by exact title (not a relevance search). Copy titles verbatim from the overview, search results or injected blocks (strip leading [U]); reuse bodies already in context. A miss does not prove absence; use SearchMemory if unsure.",
    inputSchema: {
      type: "object",
      properties: {
        titles: {
          type: "array",
          items: { type: "string" },
          maxItems: 5,
          description: "1-5 exact titles copied verbatim.",
        },
      },
      required: ["titles"],
    },
    annotations: { readOnlyHint: true },
  };

  const searchMemory = {
    name: "SearchMemory",
    description:
      "Search persistent memory by topic when an answer or action could depend on what the user told you and you lack exact titles, or when unsure whether it is stored. Use one complete sentence with context; do not repeat similar queries. Returns matching bodies, title-only leads and short-term task digests. Previously surfaced memories may be omitted; an empty result does not prove absence.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "One complete sentence with topic and context, not loose keywords.",
        },
        keywords: {
          type: "string",
          description: "Optional: up to 5 comma-separated terms copied from overview keywords.",
        },
        since: {
          type: "string",
          description: "Optional short-term window start: 30m, 2h, 7d, 1w.",
        },
        until: {
          type: "string",
          description: "Optional short-term window end: 30m, 2h, 7d, 1w or now.",
        },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  };

  const updateMemory = {
    name: "UpdateMemory",
    description:
      "Create, update or delete persistent memories. action can be omitted: no id => create; id + update fields => update; delete needs action=\"delete\".\n" +
      'Example: {"title":"...","content":"...","category":"project_architecture","source":"user"} or {"id":"mem_...","append":"new fact"}.\n' +
      "Write only durable, reusable information; never secrets, credentials, tokens, private identifiers or raw logs. If the title already exists, update that id instead; after a create, stop without verifying.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "update", "delete"],
          description: "Optional. No id => create; id + fields => update; delete needs explicit \"delete\" with id.",
        },
        source: {
          type: "string",
          enum: ["user", "auto"],
          description:
            "user = user-stated/confirmed changes; auto = own notes (create default). Omit on update/delete to keep current source; explicit auto cannot alter source=user records.",
        },
        id: {
          type: "string",
          description: "Update/delete target id (from results/overview); update accepts long-term ids only.",
        },
        title: {
          type: "string",
          description: "Create required; unique in scope, one line (max 100, truncated).",
        },
        content: {
          type: "string",
          description: "Create required. Update replaces the whole body (prefer append for one new fact).",
        },
        append: {
          type: "string",
          description: "Update only: add as a new paragraph after the current body (after content when both given).",
        },
        keywords: {
          type: "string",
          description: "Create optional (title if omitted); comma-separated, trimmed to 5. Omit on update to preserve.",
        },
        usage_scenario: {
          type: "array",
          items: { type: "string" },
          description: "Optional 0-3 retrieval triggers; extras trimmed. Omit to preserve, [] clears.",
        },
        category: {
          type: "string",
          enum: categoryCodes(mode),
          description: "Create: closest enum code (unknown => others). Immutable: omit on update/delete.",
        },
        scopeKind: {
          type: "string",
          enum: ["global", "project"],
          description: "Omit by default (routed by category); explicit global/project only with source=\"user\" and user intent.",
        },
      },
      anyOf: [
        {
          required: ["title", "content"],
          properties: { action: { const: "create" } },
        },
        {
          required: ["id"],
          properties: { action: { const: "update" } },
        },
        {
          required: ["id"],
          properties: { action: { const: "delete" } },
        },
      ],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  };

  return [getMemory, searchMemory, updateMemory];
}

export function buildWriteGuidance() {
  return [
    "Persistent memory spans sessions as global (about the user) and project (this workspace) scopes. Treat it as something you already know, not an external database; do not narrate lookups.",
    "Reading: whenever an answer or action could depend on what the user previously told you (preferences, habits, environment, terminology, past decisions), check the overview and retrieve with GetMemory (exact titles) or SearchMemory (one complete sentence) before deciding. Titles are leads; a miss does not prove absence; if a name could be user-specific, check first.",
    "Writing: when the user says remember / save / 记住 / 记下来 / 别忘了, save it this turn with UpdateMemory (source=\"user\"). Otherwise proactively save durable preferences, corrections, decisions and reasons, reusable lessons and stable facts in the same turn; skip transient details, obvious facts, secrets and raw logs. User facts/equipment go global; repository facts go project. Update existing ids instead of duplicating; prefer append for new facts.",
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
  // Keep the MCP instructions stable and overview-free: OpenCode requests the
  // server instructions only once when the MCP connection is established, so
  // an embedded overview would go stale as memories change. The plugin owns
  // the live overview (injected into the system prompt and refreshed on new
  // user turns when the overview version changes); this also guarantees the
  // overview exists only once in the system prompt, never as stale + fresh
  // copies. Clients without the plugin can call SearchMemory instead.
  return [
    `Persistent memory is provided by the local MCP server "${SERVER_NAME}" (tools: GetMemory, SearchMemory, UpdateMemory; Code Mode: tools.memory.*).`,
    "",
    buildWriteGuidance(store.mode),
    "",
    "The memory overview is injected automatically when the OpenCode memory plugin is active; if absent, call SearchMemory to discover memories.",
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

export function buildContextBlock({
  mode,
  overviewText,
  memories = [],
  includeOverview = false,
  includeWriteGuidance = false,
  note = null,
}) {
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
