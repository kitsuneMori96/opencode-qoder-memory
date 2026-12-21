// Tool contract, system-prompt instructions and human-readable renderers.

export const SERVER_NAME = "memory";
export const SERVER_VERSION = "0.3.0";

export function buildToolDefs() {
  const getMemory = {
    name: "GetMemory",
    description: "Read memories by exact title.",
    inputSchema: {
      type: "object",
      properties: {
        titles: { type: "array", items: { type: "string" }, maxItems: 5 },
      },
      required: ["titles"],
    },
    annotations: { readOnlyHint: true },
  };

  const searchMemory = {
    name: "SearchMemory",
    description: "Search memories by topic (one sentence).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  };

  const saveMemory = {
    name: "SaveMemory",
    description: "Create a memory, or update one by id. Never store secrets or logs.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        keywords: { type: "string", description: "Comma-separated." },
        scope: { type: "string", enum: ["global", "project"], description: "Default project." },
        source: { type: "string", enum: ["user", "auto"], description: "Default auto." },
      },
      anyOf: [{ required: ["title", "content"] }, { required: ["id"] }],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  };

  const deleteMemory = {
    name: "DeleteMemory",
    description: "Delete a memory by id.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  };

  return [getMemory, searchMemory, saveMemory, deleteMemory];
}

export function buildInstructions() {
  return "You have a persistent memory system: global = about the user, project = this workspace.";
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
