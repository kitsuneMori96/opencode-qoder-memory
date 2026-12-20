#!/usr/bin/env node
// Small management / debugging CLI for opencode-qoder-memory.
// Usage: node src/cli.mjs <command> [args] [--project <dir>] [--mode coding]

import { existsSync } from "node:fs";
import path from "node:path";

import {
  buildInstructions,
  renderGetResult,
  renderOverview,
  renderSearchResult,
} from "./contract.mjs";
import { MemoryStore } from "./store.mjs";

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
  stats                         Show storage locations and counts
  overview                      Show the memory overview (as injected into the prompt)
  instructions                  Show the full MCP instructions text
  list                          List active memories (title, id, scope, category, source)
  search <query>                Search memories
  get <title> [title...]        Fetch memories by exact title
  add <title> <content> --category <code> [--keywords "a, b"] [--source user|auto]
  delete <id> [--source user|auto]
  short                         List recent short-term task summaries
  reindex                       Rebuild Markdown mirror indexes (and FTS if needed)

Global flags:
  --project <dir>               Project directory for the project scope (default: cwd / OPENCODE_MEMORY_PROJECT)
  --mode <coding|general|assistant>
  --home <dir>                  Memory home (default: ~/.local/share/opencode/memory)

Environment: OPENCODE_MEMORY_HOME, OPENCODE_MEMORY_PROJECT, OPENCODE_MEMORY_MODE,
OPENCODE_MEMORY_FILES, OPENCODE_MEMORY_DEBUG, OPENCODE_MEMORY_EMBEDDING_*.
`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (!command || flags.help || command === "help") {
    usage();
    return;
  }
  const store = new MemoryStore({
    home: typeof flags.home === "string" ? flags.home : undefined,
    projectDir: typeof flags.project === "string" ? flags.project : undefined,
    mode: typeof flags.mode === "string" ? flags.mode : undefined,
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
        console.log(buildInstructions(store));
        break;
      case "list": {
        const rows = store.db
          .prepare(
            `SELECT * FROM memories WHERE status='active'
               AND (scope_kind='global' OR (scope_kind='project' AND scope_key=?))
             ORDER BY scope_kind, category, updated_at DESC`,
          )
          .all(store.projectKey);
        for (const raw of rows) {
          const m = store.rowToMemory(raw);
          console.log(
            `${m.id}  [${m.scopeKind}]  ${m.category}  (${m.source})  ${m.title}  {${m.keywords.join(", ")}}`,
          );
        }
        if (rows.length === 0) console.log("(no memories)");
        break;
      }
      case "search": {
        const query = positional.slice(1).join(" ").trim();
        if (!query) throw new Error("search requires a query");
        const result = await store.searchMemory({
          query,
          keywords: typeof flags.keywords === "string" ? flags.keywords : undefined,
          since: typeof flags.since === "string" ? flags.since : undefined,
          until: typeof flags.until === "string" ? flags.until : undefined,
          limit: typeof flags.limit === "string" ? Number(flags.limit) : 5,
        });
        console.log(renderSearchResult(result));
        break;
      }
      case "get": {
        const titles = positional.slice(1);
        if (titles.length === 0) throw new Error("get requires at least one exact title");
        const result = store.getMemoriesByTitles(titles);
        console.log(renderGetResult(result, titles));
        break;
      }
      case "add": {
        const title = positional[1];
        const content = positional[2];
        if (!title || !content) throw new Error('add requires <title> <content> --category <code> [--keywords "a, b"]');
        const res = store.createMemory({
          title,
          content,
          keywords: typeof flags.keywords === "string" ? flags.keywords : title,
          usage_scenario: typeof flags.usage === "string" ? flags.usage : undefined,
          category: typeof flags.category === "string" ? flags.category : "others",
          source: flags.source === "user" ? "user" : "auto",
          scopeKind: typeof flags.scope === "string" ? flags.scope : undefined,
        });
        await store.tryEmbedMemory(res.id);
        console.log(`${res.message}\nid: ${res.id}`);
        break;
      }
      case "delete": {
        const id = positional[1];
        if (!id) throw new Error("delete requires <id>");
        const res = store.deleteMemory({ id, source: flags.source === "user" ? "user" : "auto" });
        console.log(`${res.message}\nid: ${res.id}`);
        break;
      }
      case "short": {
        for (const s of store.recentShortTerms(20)) {
          console.log(`${s.id}  ${s.eventTime}  ${s.title}\n    ${s.digest}`);
        }
        break;
      }
      case "reindex": {
        // Rebuild the FTS index from durable data and regenerate mirror files/indexes.
        store.db.exec(`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')`);
        store.db.exec(`INSERT INTO short_term_fts(short_term_fts) VALUES('rebuild')`);
        if (store.filesEnabled) {
          for (const raw of store.db.prepare(`SELECT * FROM memories WHERE status='active'`).all()) {
            store.mirrorUpsert(raw);
          }
          store.rebuildAllMirrorIndexes();
        }
        console.log("reindexed FTS and Markdown mirror");
        break;
      }
      case "path":
        console.log(store.home);
        break;
      default:
        if (existsSync(path.join(process.cwd(), command))) {
          // ignore accidental file argument
        }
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
