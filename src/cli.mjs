#!/usr/bin/env node
// Small management / debugging CLI for opencode-qoder-memory.
// Usage: node src/cli.mjs <command> [args] [--project <dir>]

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  buildInstructions,
  renderGetResult,
  renderOverview,
  renderSearchResult,
} from "./contract.mjs";
import { MemoryStore } from "./store.mjs";
import { startMemoryWebServer } from "./web.mjs";

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function usage() {
  console.log(`opencode-memory CLI

Commands:
  stats                              Show storage locations and counts
  overview                           Show the memory overview (as injected into the prompt)
  instructions                       Show the MCP instructions text
  list                               List memories (id, scope, source, title)
  search <query>                     Search memories
  get <title> [title...]             Fetch memories by exact title
  add <title> <content> [options]    Add a memory (--keywords "a, b" --scope global|project --source user|auto)
  delete <id>                        Delete a memory
  export [--out <dir>]               Export memories to Markdown files (on demand)
  reindex                            Rebuild the FTS index
  path                               Print the memory home directory
  web [--port 8788] [--host 127.0.0.1]  Start the local management web UI

Global flags:
  --project <dir>   Project directory for the project scope (default: cwd / OPENCODE_MEMORY_PROJECT)
  --home <dir>      Memory home (default: ~/.local/share/opencode/memory)

Environment: OPENCODE_MEMORY_HOME, OPENCODE_MEMORY_PROJECT, OPENCODE_MEMORY_PROJECT_KEY,
OPENCODE_MEMORY_OVERVIEW_LIMIT, OPENCODE_MEMORY_DEBUG.
`);
}

function safeFileName(title, id) {
  const base = String(title)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return `${base || "memory"}-${String(id).slice(-6)}.md`;
}

function exportMarkdown(store, outDir) {
  const dir = path.resolve(outDir || path.join(store.home, "export"));
  mkdirSync(dir, { recursive: true });
  const memories = store.listMemories();
  const index = ["# Memory export", ""];
  for (const scope of ["global", "project"]) {
    const items = memories.filter((m) => m.scope === scope);
    index.push(`## ${scope} (${items.length})`, "");
    if (items.length === 0) index.push("- (none)", "");
    for (const m of items) {
      const scopeDir = path.join(dir, scope);
      mkdirSync(scopeDir, { recursive: true });
      const file = path.join(scopeDir, safeFileName(m.title, m.id));
      const md = [
        "---",
        `id: ${m.id}`,
        `scope: ${m.scope}`,
        `source: ${m.source}`,
        `pinned: ${m.pinned}`,
        `keywords: ${m.keywords.join(", ")}`,
        `updated: ${m.updatedAt}`,
        "---",
        "",
        `# ${m.title}`,
        "",
        m.content,
        "",
      ].join("\n");
      writeFileSync(file, md, "utf8");
      index.push(`- ${m.title} (${m.id}) -> ${scope}/${path.basename(file)}`);
    }
    index.push("");
  }
  writeFileSync(path.join(dir, "MEMORY.md"), index.join("\n"), "utf8");
  return { dir, count: memories.length };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (!command || flags.help || command === "help") {
    usage();
    return;
  }
  if (command === "web") {
    const envPort = Number(process.env.OPENCODE_MEMORY_WEB_PORT);
    const handle = await startMemoryWebServer({
      home: typeof flags.home === "string" ? flags.home : undefined,
      projectDir: typeof flags.project === "string" ? flags.project : undefined,
      host:
        typeof flags.host === "string"
          ? flags.host
          : process.env.OPENCODE_MEMORY_WEB_HOST || "127.0.0.1",
      port:
        typeof flags.port === "string"
          ? Number(flags.port)
          : Number.isFinite(envPort) && envPort > 0
            ? envPort
            : 8788,
    });
    console.log(`opencode-memory web: ${handle.url}`);
    console.log(`project: ${handle.store.projectDir} (${handle.store.projectKey})`);
    console.log("Ctrl+C to stop");
    const stop = () => {
      handle.close().then(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }
  const store = new MemoryStore({
    home: typeof flags.home === "string" ? flags.home : undefined,
    projectDir: typeof flags.project === "string" ? flags.project : undefined,
  });
  try {
    switch (command) {
      case "stats":
        console.log(JSON.stringify(store.stats(), null, 2));
        break;
      case "overview":
        console.log(renderOverview(store, store.getOverview()));
        break;
      case "instructions":
        console.log(buildInstructions());
        break;
      case "list": {
        const rows = store.listMemories();
        for (const m of rows) {
          console.log(`${m.id}  [${m.scope}]  (${m.source})${m.pinned ? "  (pinned)" : ""}  ${m.title}`);
        }
        if (rows.length === 0) console.log("(no memories)");
        break;
      }
      case "search": {
        const query = positional.slice(1).join(" ").trim();
        if (!query) throw new Error("search requires a query");
        const result = await store.searchMemory({
          query,
          limit: typeof flags.limit === "string" ? Number(flags.limit) : 5,
        });
        console.log(renderSearchResult(result));
        break;
      }
      case "get": {
        const titles = positional.slice(1);
        if (titles.length === 0) throw new Error("get requires at least one exact title");
        console.log(renderGetResult(store.getMemoriesByTitles(titles), titles));
        break;
      }
      case "add": {
        const title = positional[1];
        const content = positional[2];
        if (!title || !content) throw new Error('add requires <title> <content> [--keywords "a, b"] [--scope global|project]');
        const res = store.createMemory({
          title,
          content,
          keywords: typeof flags.keywords === "string" ? flags.keywords : undefined,
          scope: typeof flags.scope === "string" ? flags.scope : undefined,
          source: flags.source === "user" ? "user" : "auto",
        });
        console.log(`${res.message}\nid: ${res.id}`);
        break;
      }
      case "delete": {
        const id = positional[1];
        if (!id) throw new Error("delete requires <id>");
        const res = store.deleteMemory({ id });
        console.log(`${res.message}\nid: ${res.id}`);
        break;
      }
      case "export": {
        const out = exportMarkdown(store, typeof flags.out === "string" ? flags.out : undefined);
        console.log(`exported ${out.count} memories to ${out.dir}`);
        break;
      }
      case "reindex": {
        store.db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
        console.log("reindexed FTS");
        break;
      }
      case "path":
        console.log(store.home);
        break;
      default:
        usage();
        process.exitCode = 2;
    }
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(`error: ${err?.message ?? err}`);
  process.exit(1);
});
