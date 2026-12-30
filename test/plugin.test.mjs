import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import plugin from "../src/plugin.mjs";
import { MemoryStore } from "../src/store.mjs";

function createFakeCtx({ directory }) {
  const hooks = new Map();
  const ctx = {
    location: { directory, project: { directory } },
    options: {},
    session: {
      async hook(name, cb) {
        hooks.set(name, cb);
        return { dispose: async () => hooks.delete(name) };
      },
      async context() {
        return [];
      },
    },
  };
  return { ctx, hooks };
}

describe("OpenCode plugin: context injection", () => {
  let home;
  let projectDir;
  let envBackup;

  beforeEach(() => {
    envBackup = { ...process.env };
    home = mkdtempSync(path.join(os.tmpdir(), "ocmem-plugin-home-"));
    projectDir = mkdtempSync(path.join(os.tmpdir(), "ocmem-plugin-proj-"));
    process.env.OPENCODE_MEMORY_HOME = home;
    process.env.OPENCODE_MEMORY_PROJECT = projectDir;
    process.env.OPENCODE_MEMORY_DEBUG = "";
  });

  afterEach(() => {
    process.env = envBackup;
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  function seed() {
    const store = new MemoryStore({ home, projectDir, env: process.env });
    store.createMemory({
      title: "回答语言偏好",
      content: "用户希望所有回复使用简体中文，语气简洁。",
      keywords: "中文, 简洁",
      scope: "global",
      source: "user",
    });
    store.createMemory({
      title: "项目构建命令",
      content: "在项目根目录运行 npm test 执行单元测试。",
      keywords: "npm, 测试",
    });
    store.close();
  }

  it("injects a stable overview into the system prompt and leaves user messages untouched", async () => {
    seed();
    const { ctx, hooks } = createFakeCtx({ directory: projectDir });
    const cleanup = await plugin.setup(ctx);
    try {
      const onContext = hooks.get("context");
      assert.equal(typeof onContext, "function");

      const userMsg = (id, text) => ({ id, role: "user", content: [{ type: "text", text }] });
      const assistantMsg = (id, text) => ({ id, role: "assistant", content: [{ type: "text", text }] });

      const event1 = {
        sessionID: "ses_1",
        messages: [userMsg("m1", "以后回答请用中文，简洁一点")],
        system: [],
      };
      await onContext(event1);
      assert.equal(event1.system.length, 1);
      const text1 = event1.system[0].text;
      assert.match(text1, /^<memory_overview>\n/);
      assert.match(text1, /<\/memory_overview>$/);
      assert.match(text1, /Memory overview/);
      // Code Mode call syntax is carried in every injected overview so models
      // do not have to guess the `tools.memory.<name>` form.
      assert.match(text1, /await tools\.memory\.search_memory\(\{ query: "\.\.\." \}\)/);
      assert.match(text1, /await tools\.memory\.get_memory\(\{ titles: \["\.\.\."\] \}\)/);
      assert.match(text1, /await tools\.memory\.save_memory\(\{ \.\.\. \}\)/);
      assert.match(text1, /await tools\.memory\.delete_memory\(\{ id \}\)/);
      assert.doesNotMatch(text1, /(^|[^.\w])memory\.search_memory/);
      assert.match(text1, /回答语言偏好/);
      assert.match(text1, /项目构建命令/);
      assert.match(text1, /Global \(1\):/);
      assert.match(text1, /Project \(1\):/);
      assert.doesNotMatch(text1, /opencode_memory server/);
      assert.doesNotMatch(text1, /memory-curator/);
      // Nothing is appended to user messages.
      assert.equal(event1.messages[0].content.length, 1);
      assert.equal(event1.messages[0].content[0].text, "以后回答请用中文，简洁一点");

      // Same user message again (e.g. tool-loop step): byte-identical system block.
      const event2 = {
        sessionID: "ses_1",
        messages: [userMsg("m1", "以后回答请用中文，简洁一点")],
        system: [],
      };
      await onContext(event2);
      assert.equal(event2.system.length, 1);
      assert.equal(event2.system[0].text, text1);

      // A reused system array is not duplicated.
      const reusedSystem = [...event2.system];
      const event2b = {
        sessionID: "ses_1",
        messages: [userMsg("m1", "以后回答请用中文，简洁一点")],
        system: reusedSystem,
      };
      await onContext(event2b);
      assert.equal(event2b.system.length, 1);
      assert.equal(event2b.system[0].text, text1);

      // New user message: system stays byte-identical and user messages stay clean.
      const event3 = {
        sessionID: "ses_1",
        messages: [
          userMsg("m1", "以后回答请用中文，简洁一点"),
          assistantMsg("m2", "好的。"),
          userMsg("m3", "请帮我看看这个 CSS 对齐问题"),
        ],
        system: [],
      };
      await onContext(event3);
      assert.equal(event3.system.length, 1);
      assert.equal(event3.system[0].text, text1);
      assert.equal(event3.messages[2].content.length, 1);
      assert.equal(event3.messages[2].content[0].text, "请帮我看看这个 CSS 对齐问题");

      // A brand new session gets the overview again.
      const event4 = {
        sessionID: "ses_2",
        messages: [userMsg("m9", "你好，先介绍一下你自己")],
        system: [],
      };
      await onContext(event4);
      assert.equal(event4.system.length, 1);
      assert.match(event4.system[0].text, /<memory_overview>/);

      // If a memory is added during the session, the next user turn refreshes
      // the overview (and the system block changes only at that boundary).
      const store = new MemoryStore({ home, projectDir, env: process.env });
      store.createMemory({ title: "新增的自动记忆", content: "新写入的内容。", keywords: "新增" });
      store.close();
      const event5 = {
        sessionID: "ses_2",
        messages: [
          userMsg("m9", "你好，先介绍一下你自己"),
          assistantMsg("m10a", "你好。"),
          userMsg("m10", "下一个问题：随便聊聊天气"),
        ],
        system: [],
      };
      await onContext(event5);
      assert.equal(event5.system.length, 1);
      assert.match(event5.system[0].text, /<memory_overview>/);
      assert.match(event5.system[0].text, /新增的自动记忆/);
    } finally {
      await cleanup();
    }
  });

  it("does not inject content for a single generic title token", async () => {
    const store = new MemoryStore({ home, projectDir, env: process.env });
    store.createMemory({
      title: "opencode-qoder-memory 的注入与缓存策略（v2）",
      content: "固定提示词总量要被严格控制，旧版策略。",
      keywords: "opencode, memory, cache",
      scope: "global",
    });
    store.createMemory({
      title: "规范优先于已产出内容",
      content: "旧内容不应出现在无关对话里。",
      keywords: "规范, 内容",
      scope: "global",
    });
    store.close();
    const { ctx, hooks } = createFakeCtx({ directory: projectDir });
    const cleanup = await plugin.setup(ctx);
    try {
      const onContext = hooks.get("context");
      const event = {
        sessionID: "ses_generic",
        messages: [
          {
            id: "u1",
            role: "user",
            content: [{ type: "text", text: "现在对话还没开始的时候 固定会注入的是什么内容 如何优化" }],
          },
        ],
        system: [],
      };
      await onContext(event);
      assert.equal(event.system.length, 1);
      assert.equal(event.messages[0].content.length, 1);
      // The overview only lists titles; memory bodies are never auto-injected.
      assert.doesNotMatch(event.system[0].text, /固定提示词总量要被严格控制/);
      assert.doesNotMatch(event.system[0].text, /旧内容不应出现在无关对话里/);
    } finally {
      await cleanup();
    }
  });

  it("records overview exposure per request for usage analytics", async () => {
    seed();
    const { ctx, hooks } = createFakeCtx({ directory: projectDir });
    const cleanup = await plugin.setup(ctx);
    try {
      const onContext = hooks.get("context");
      const user = { id: "u1", role: "user", content: [{ type: "text", text: "今天做什么" }] };
      const event1 = { sessionID: "ses_usage", messages: [user], system: [] };
      await onContext(event1);
      assert.equal(event1.system.length, 1);

      // A tool-loop step / repeated request with the overview counts again.
      const event2 = { sessionID: "ses_usage", messages: [user], system: [] };
      await onContext(event2);
      // No system array means the overview was not attached to that request.
      const event3 = { sessionID: "ses_usage", messages: [user] };
      await onContext(event3);

      const store = new MemoryStore({ home, projectDir, env: process.env });
      try {
        const usage = store.getMemoryUsage();
        const rows = store.db.prepare("SELECT id, title FROM memories ORDER BY title").all();
        assert.equal(rows.length, 2);
        for (const row of rows) {
          const entry = usage.get(row.id);
          assert.ok(entry, `missing usage for ${row.title}`);
          assert.equal(entry.exposedCount, 2, "each request carrying the overview counts once");
          assert.equal(entry.retrievedCount, 0, "exposure must not be counted as retrieval");
          assert.equal(entry.exposedSessions, 1);
        }
        const sessions = store.db
          .prepare("SELECT kind, session_id, count FROM memory_usage_sessions ORDER BY kind, memory_id")
          .all();
        assert.ok(sessions.length >= 2);
        assert.ok(sessions.every((s) => s.kind === "exposed" && s.session_id === "ses_usage" && s.count === 2));
        assert.equal(store.getRecentActiveSession(store.projectKey), "ses_usage");
        const counters = store.getUsageCounters();
        assert.equal(counters.sessions.exposed, 1);
        assert.equal(counters.sessions.retrieved, 0);
      } finally {
        store.close();
      }
    } finally {
      await cleanup();
    }
  });

  it("records runtime telemetry for the management web", async () => {
    seed();
    const { ctx, hooks } = createFakeCtx({ directory: projectDir });
    const cleanup = await plugin.setup(ctx);
    try {
      const onContext = hooks.get("context");
      const user = { id: "u1", role: "user", content: [{ type: "text", text: "以后回答请用中文" }] };
      const event = { sessionID: "ses_runtime", messages: [user], system: [] };
      await onContext(event);
      assert.equal(event.system.length, 1);

      // Count each model request that carries the overview, not only overview rebuilds.
      const step = { sessionID: "ses_runtime", messages: [user], system: [] };
      await onContext(step);
      assert.equal(step.system.length, 1);

      // Reused system array that already has the block still counts as a carried injection,
      // but must not be duplicated.
      const reused = { sessionID: "ses_runtime", messages: [user], system: [...step.system] };
      await onContext(reused);
      assert.equal(reused.system.length, 1);

      // New turn with unchanged overview version still carries a cached overview.
      const turn2 = {
        sessionID: "ses_runtime",
        messages: [user, { id: "a1", role: "assistant", content: [{ type: "text", text: "好的" }] }],
        system: [],
      };
      await onContext(turn2);
      assert.equal(turn2.system.length, 1);

      // No system array means nothing was actually injected and must not be counted.
      await onContext({ sessionID: "ses_runtime", messages: [user] });

      // New session counts separately.
      const other = { sessionID: "ses_runtime_2", messages: [user], system: [] };
      await onContext(other);
      assert.equal(other.system.length, 1);

      const before = new MemoryStore({ home, projectDir, env: process.env });
      const during = before.getRuntime("plugin");
      assert.ok(during);
      assert.equal(during.injections, 5);
      assert.equal(during.sessions, 2);
      assert.equal(during.hooks, 6);
      assert.ok(during.lastHookAt);
      assert.ok(during.lastInjectAt);
      assert.equal(during.errors, 0);
      const version = before.getOverviewVersion();
      assert.equal(during.lastOverviewVersion, version);
      before.close();
    } finally {
      await cleanup();
    }
    const after = new MemoryStore({ home, projectDir, env: process.env });
    try {
      const runtime = after.getRuntime("plugin");
      assert.equal(runtime.projectDir, projectDir);
      assert.equal(runtime.projectKey, after.projectKey);
      assert.ok(runtime.startedAt);
      assert.equal(runtime.injections, 5);
    } finally {
      after.close();
    }
  });

  it("resets injected state on compaction", async () => {
    seed();
    const { ctx, hooks } = createFakeCtx({ directory: projectDir });
    const cleanup = await plugin.setup(ctx);
    try {
      const onContext = hooks.get("context");
      const onCompaction = hooks.get("compaction");
      const event = {
        sessionID: "ses_c",
        messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "以后回答请用中文，简洁一点" }] }],
        system: [],
      };
      await onContext(event);
      assert.equal(event.system.length, 1);
      await onCompaction({ sessionID: "ses_c" });
      const event2 = {
        sessionID: "ses_c",
        messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "以后回答请用中文，简洁一点" }] }],
        system: [],
      };
      await onContext(event2);
      assert.equal(event2.system.length, 1);
      assert.match(event2.system[0].text, /<memory_overview>/);
    } finally {
      await cleanup();
    }
  });
});
