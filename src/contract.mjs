// Tool contract, system-prompt instructions and human-readable renderers.
// Adapted from Qoder Memory's GetMemory / SearchMemory / UpdateMemory contract.

import {
  categoryCodes,
  categoryListText,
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
      "Create, update or delete persistent memories. action can be omitted: no id => create; id + update fields => update; delete must be explicit (action=\"delete\").\n" +
      'Examples: create {"title":"...","content":"...","category":"project_architecture","source":"user"}; update {"id":"mem_...","append":"new fact"}; delete {"action":"delete","id":"mem_..."}.\n' +
      "- create: title and content required; keywords optional (derived from title if omitted), category optional (closest enum code, else others). After a normal create, stop: do not verify, renew or merge. If the same title already exists, update that id instead.\n" +
      "- update: id required; use append to add a new fact without rewriting, or content to replace the whole body (if both, content is replaced then append is added). Category is immutable and scope cannot move in place; omit category/scopeKind on update.\n" +
      "- delete: id required (long-term or short-term from GetMemory). Short-term records allow delete only; explicit source=\"auto\" cannot delete source=user records.\n" +
      "Write only durable information that will matter in future sessions; never store secrets, credentials, tokens, passwords, private identifiers or raw conversation logs.\n" +
      "source: user for explicit user intent or confirmed changes; auto for autonomous notes (default on create, and required by reflection). On update/delete omit source to keep the record's current source; explicit source=\"auto\" is rejected on user-maintained records.\n" +
      "scopeKind: omit by default; category routes user-profile/behavior specs to global and other categories to project. Only explicit user scope intent may pass scopeKind together with source=\"user\".\n" +
      "Limits are auto-normalized: keywords trimmed to 5, usage_scenario to 3, title to 100 chars; the result reports any adjustments.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "update", "delete"],
          description:
            "Optional. Omit when obvious: no id => create; id with content/append/title/keywords/etc. => update. Delete must be explicit: action=\"delete\" with id.",
        },
        source: {
          type: "string",
          enum: ["user", "auto"],
          description:
            "user or auto. On create default auto; on update/delete omit to keep the record's current source. Explicit auto cannot modify/delete source=user records.",
        },
        id: {
          type: "string",
          description: "Required for update/delete; copy from results or overview. update accepts long-term ids only.",
        },
        title: {
          type: "string",
          description: "Required on create; optional on update. Short, unique in scope, single line (max 100 chars; longer is truncated).",
        },
        content: {
          type: "string",
          description: "Required on create; on update replaces the whole body (prefer append for adding one fact). Concise, self-contained.",
        },
        append: {
          type: "string",
          description: "Update only: append this text as a new paragraph to the current body, avoiding a full rewrite. With content, content is replaced first.",
        },
        keywords: {
          type: "string",
          description: "Optional on create (derived from title if omitted). Comma-separated, auto-trimmed to 5 terms of 60 chars; omit on update to preserve.",
        },
        usage_scenario: {
          type: "array",
          items: { type: "string" },
          description: "Optional 0-3 retrieval triggers; extra items are trimmed. Omit on update to preserve, [] to clear.",
        },
        category: {
          type: "string",
          enum: categoryCodes(mode),
          description: "On create pick the closest code; omitted/unknown falls back to others. Omit on update/delete (category is immutable).",
        },
        scopeKind: {
          type: "string",
          enum: ["global", "project"],
          description: "Optional; omit by default. Only with explicit user scope intent, together with source=\"user\". Update cannot move scope in place.",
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

export function buildWriteGuidance(modeInput) {
  const mode = normalizeMode(modeInput);
  return [
    "Memory is your persistent long-term context across sessions and projects: a global scope about the user and a project scope about this workspace. Treat it as something you already know, not an external database.",
    "Reading: whenever an answer or action could depend on what the user has previously told you — their preferences, habits, environment, conventions, terminology or past decisions — and the relevant memory is not already in your context, check the overview and retrieve it (GetMemory with exact titles, or SearchMemory with one complete sentence when unsure) before deciding. Do not assume nothing is stored: overview titles are leads, and a miss does not prove absence. If a word or name could have a user-specific meaning, check before interpreting it. Use your own judgment about when memory matters; do not narrate lookups.",
    "Writing: when the user explicitly says to remember / save / 记住 / 记下来 / 别忘了 something, you must save it in the same turn with UpdateMemory (source=\"user\"). Even without such a request, proactively save durable information in the same turn instead of waiting for reflection: lasting user preferences, corrections, constraints, decisions and their reasons, reusable lessons, and stable facts. Facts about the user (identity, aliases and terminology, devices/environment, habits, long-term goals) belong to the global scope; facts about this project/repository belong to the project scope. Do not save transient task details, obvious facts, secrets, credentials, private identifiers or raw logs. When unsure whether something is worth keeping, lean toward saving it; update the existing id instead of duplicating, and prefer append when adding a fact to an existing memory.",
    `Current mode/domain: ${mode}. Use source="user" for explicit user intent or confirmed changes and source="auto" for your own notes; omit scopeKind unless the user's scope intent is explicit. UpdateMemory can infer create/update when action is omitted (delete always needs action="delete"); omitting source on update/delete keeps the record's current source, and explicit source="auto" cannot modify user-maintained records.`,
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
    `Persistent memory is provided by the local MCP server "${SERVER_NAME}" (tools: SearchMemory, GetMemory, UpdateMemory; under Code Mode call tools.memory.SearchMemory / tools.memory.GetMemory / tools.memory.UpdateMemory). Memory survives across sessions and is shared between the global scope and this project's scope.`,
    "",
    buildWriteGuidance(store.mode),
    "",
    "The memory overview is injected into context automatically when the OpenCode memory plugin is active; if you do not see one, call SearchMemory to discover stored memories.",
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
