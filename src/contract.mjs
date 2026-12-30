// Tool contract, system-prompt instructions and human-readable renderers.

export const SERVER_NAME = "memory";
export const SERVER_VERSION = "0.3.0";

export function buildToolDefs() {
  const getMemory = {
    name: "get_memory",
    description: "Read by exact title.",
    inputSchema: {
      type: "object",
      properties: { titles: { type: "array", items: { type: "string" } } },
      required: ["titles"],
    },
  };

  const searchMemory = {
    name: "search_memory",
    description: "Search by topic before tasks with prior context.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  };

  const saveMemory = {
    name: "save_memory",
    description: "Create (title+content), or update by id. pinned=always shown; scope default project, source default auto. No secrets/logs.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        keywords: { type: "string" },
        scope: { type: "string", enum: ["global", "project"] },
        source: { type: "string", enum: ["user", "auto"] },
        pinned: { type: "boolean" },
      },
    },
  };

  const deleteMemory = {
    name: "delete_memory",
    description: "Delete by id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  };

  return [getMemory, searchMemory, saveMemory, deleteMemory];
}

export function buildInstructions() {
  return "You have a persistent memory system: global = about the user, project = this workspace.";
}

export function renderOverview(store, overview) {
  const lines = [
    "Memory overview",
    'Call via Code Mode: await tools.memory.search_memory({ query: "..." }) | await tools.memory.get_memory({ titles: ["..."] }) | await tools.memory.save_memory({ ... }) | await tools.memory.delete_memory({ id })',
  ];
  const renderScope = (label, items, total) => {
    lines.push(`${label} (${items.length}${items.length < total ? `/${total}` : ""}):`);
    if (items.length === 0) {
      lines.push("- (none)");
      return;
    }
    for (const m of items) lines.push(`- ${m.title}`);
  };
  renderScope("Global", overview.global, overview.scopeCounts.global);
  renderScope("Project", overview.project, overview.scopeCounts.project);
  if (overview.tidy) {
    const parts = [];
    if (overview.tidy.hidden) {
      parts.push(
        `${overview.tidy.hidden} hidden (${overview.tidy.globalHidden} global, ${overview.tidy.projectHidden} project)`,
      );
    }
    if (overview.tidy.pinnedGlobal) parts.push(`${overview.tidy.pinnedGlobal} pinned global`);
    if (overview.tidy.pinnedProject) parts.push(`${overview.tidy.pinnedProject} pinned project`);
    lines.push("", `Note: ${parts.join(", ")}; spawn memory-curator subagent to tidy.`);
  }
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
    return `<error>No memory found for titles: ${queryTitles.map((t) => `"${t}"`).join(", ")}. A miss does not prove absence; use search_memory if unsure of the exact title.</error>`;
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
    return `No matching memories for "${result.query}". An empty result does not prove absence; try another phrasing or get_memory with exact titles.`;
  }
  const lines = [`Found ${result.memories.length} memories for "${result.query}":`];
  result.memories.forEach((m, i) => {
    lines.push("", renderMemoryDetail(m, i));
  });
  return lines.join("\n");
}

export function buildOverviewBlock(overviewText) {
  return `<memory_overview>\n${overviewText}\n</memory_overview>`;
}
