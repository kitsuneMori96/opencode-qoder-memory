// Tool contract, system-prompt instructions and human-readable renderers.

export const SERVER_NAME = "memory";
export const SERVER_VERSION = "0.3.0";

export function buildToolDefs() {
  const getMemory = {
    name: "GetMemory",
    description:
      "Read full memory bodies by exact title (from the overview, search results or injected blocks). A miss does not prove absence.",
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
      "Search persistent memory by topic when an answer may depend on what the user told you, or when unsure whether it is stored. An empty result does not prove absence.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "One complete sentence with topic and context.",
        },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  };

  const saveMemory = {
    name: "SaveMemory",
    description:
      'Create a memory, or update one by id. Never store secrets, tokens or raw logs.\nExample: {"title":"...","content":"...","scope":"project"} or {"id":"mem_...","content":"..."}.',
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Existing memory id to update. Omit to create.",
        },
        title: {
          type: "string",
          description: "Required on create; unique in scope, one line, max 100 chars.",
        },
        content: {
          type: "string",
          description: "Required on create; replaces the body on update.",
        },
        keywords: {
          type: "string",
          description: "Optional comma-separated keywords.",
        },
        scope: {
          type: "string",
          enum: ["global", "project"],
          description: "Create only. global = about the user; project = this workspace (default).",
        },
        source: {
          type: "string",
          enum: ["user", "auto"],
          description: "user = stated or confirmed by the user; auto = own notes (default).",
        },
      },
      anyOf: [{ required: ["title", "content"] }, { required: ["id"] }],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  };

  const deleteMemory = {
    name: "DeleteMemory",
    description:
      "Delete a memory by id. Use only when the user asks, or when the memory is clearly obsolete or contradicted.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Memory id to delete." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  };

  return [getMemory, searchMemory, saveMemory, deleteMemory];
}

export function buildWriteGuidance() {
  return [
    "Persistent memory spans sessions as global (about the user) and project (this workspace) scopes. Treat it as something you already know, not an external database; do not narrate lookups.",
    "Read: when an answer or action may depend on what the user previously told you (preferences, habits, environment, terminology, past decisions), check the overview and use GetMemory or SearchMemory before deciding. Titles are leads; a miss does not prove absence.",
    'Write: when the user says remember / save / 记住 / 记下来 / 别忘了, call SaveMemory this turn with source="user". Otherwise proactively save durable preferences, corrections, decisions and reasons, reusable lessons and stable facts; skip transient details, obvious facts, secrets and raw logs. User facts go global; repository facts go project. Prefer updating an existing id over duplicating. Delete only when the user asks or a memory is clearly outdated or contradicted.',
  ].join("\n");
}

export function buildInstructions() {
  return [
    `Persistent memory is provided by the local MCP server "${SERVER_NAME}" (tools: GetMemory, SearchMemory, SaveMemory, DeleteMemory; Code Mode: tools.memory.*).`,
    "",
    buildWriteGuidance(),
    "",
    "The memory overview is injected automatically when the OpenCode memory plugin is active; if absent, call SearchMemory to discover memories.",
  ].join("\n");
}

export function renderOverview(store, overview) {
  const lines = [];
  lines.push(`Memory overview — project: ${overview.projectDir}`);
  lines.push(
    `Stored: ${overview.total} memories (global: ${overview.scopeCounts.global}, project: ${overview.scopeCounts.project})${overview.truncated ? `; showing first ${overview.included}, use SearchMemory for more` : ""}`,
  );
  const renderScope = (label, items) => {
    lines.push("");
    lines.push(`${label} (${items.length}):`);
    if (items.length === 0) {
      lines.push("- (none)");
      return;
    }
    for (const m of items) lines.push(`- ${m.title}`);
  };
  renderScope("Global", overview.global);
  renderScope("Project", overview.project);
  return lines.join("\n");
}

export function renderMemoryDetail(m, index = null) {
  const prefix = index != null ? `${index + 1}. ` : "";
  return [
    `${prefix}${m.title}`,
    `id: ${m.id} | scope: ${m.scope} | source: ${m.source} | keywords: ${m.keywords.join(", ") || "(none)"}`,
    "content:",
    m.content,
  ].join("\n");
}

export function renderGetResult(result, queryTitles = []) {
  if (result.memories.length === 0) {
    return `<error>No memory found for titles: ${queryTitles.map((t) => `"${t}"`).join(", ")}. A miss does not prove absence; use SearchMemory if unsure of the exact title.</error>`;
  }
  const lines = [`Memories (${result.memories.length}):`];
  result.memories.forEach((m, i) => {
    lines.push("", renderMemoryDetail(m, i));
  });
  if (result.missing.length > 0) {
    lines.push("", `Not found: ${result.missing.map((t) => `"${t}"`).join(", ")}`);
  }
  return lines.join("\n");
}

export function renderSearchResult(result) {
  if (result.memories.length === 0) {
    return `No matching memories for "${result.query}". An empty result does not prove absence; try another phrasing or GetMemory with exact titles.`;
  }
  const lines = [`Found ${result.memories.length} memories for "${result.query}":`];
  result.memories.forEach((m, i) => {
    lines.push("", renderMemoryDetail(m, i));
  });
  return lines.join("\n");
}

export function renderInjectedMemory(m, maxChars = 1500) {
  const content = m.content.length > maxChars ? `${m.content.slice(0, maxChars)}…` : m.content;
  return [
    `### ${m.title}`,
    `id=${m.id} | scope=${m.scope} | source=${m.source} | keywords: ${m.keywords.join(", ") || "(none)"}`,
    content,
  ].join("\n");
}

export function buildContextBlock({
  overviewText = null,
  memories = [],
  note = null,
  maxMemoryChars = 1500,
}) {
  const parts = [`<opencode_memory server="${SERVER_NAME}">`];
  if (note) parts.push(note);
  if (overviewText) {
    parts.push("<memory_overview>", overviewText, "</memory_overview>");
  }
  if (memories.length > 0) {
    parts.push("<recalled_memories>");
    for (const m of memories) {
      parts.push(renderInjectedMemory(m, maxMemoryChars));
      parts.push("");
    }
    parts.push("</recalled_memories>");
  }
  parts.push("</opencode_memory>");
  return parts.join("\n");
}
