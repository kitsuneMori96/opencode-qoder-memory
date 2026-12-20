import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import plugin from "../src/plugin.mjs";
import { MemoryStore } from "../src/store.mjs";

function createFakeCtx({ directory, onGenerate, contextMessages }) {
  const hooks = new Map();
  const controller = new AbortController();
  const queue = [];
  let wake = null;
  const events = {
    push(ev) {
      queue.push(ev);
      if (wake) {
        const w = wake;
        wake = null;
        w();
      }
    },
    end() {
      queue.push(null);
      if (wake) {
        const w = wake;
        wake = null;
        w();
      }
    },
  };
  const ctx = {
    location: { directory, project: { directory } },
    options: {},
    session: {
      async hook(name, cb) {
        hooks.set(name, cb);
        return { dispose: async () => hooks.delete(name) };
      },
      async context() {
        return contextMessages ? contextMessages() : [];
      },
    },
    event: {
      subscribe() {
        return {
          async *[Symbol.asyncIterator]() {
            while (true) {
              while (queue.length === 0) {
                await new Promise((resolve) => {
                  wake = resolve;
                });
              }
              const next = queue.shift();
              if (next === null || controller.signal.aborted) return;
              yield next;
            }
          },
        };
      },
    },
    model: {
      async default() {
        return { data: { providerID: "test", id: "test-model" } };
      },
    },
    experimental: {
      generate: {
        async text({ prompt, model }) {
          assert.equal(model.providerID, "test");
          assert.equal(model.id, "test-model");
          return { text: onGenerate ? onGenerate(prompt) : "{}" };
        },
      },
    },
  };
  return { ctx, hooks, events, controller };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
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
    process.env.OPENCODE_MEMORY_REFLECT = "0";
    process.env.OPENCODE_MEMORY_FILES = "1";
    delete process.env.OPENCODE_MEMORY_LLM_URL;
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
      usage_scenario: ["回复用户时"],
      category: "communication_style",
      source: "user",
    });
    store.createMemory({
      title: "项目构建命令",
      content: "在项目根目录运行 npm test 执行单元测试。",
      keywords: "npm, 测试",
      category: "project_engineering_configuration",
    });
    store.close();
  }

  it("keeps the system block stable and attaches per-turn recall to the user message", async () => {
    seed();
    const { ctx, hooks } = createFakeCtx({ directory: projectDir });
    const cleanup = await plugin.setup(ctx);
    try {
      const onContext = hooks.get("context");
      assert.equal(typeof onContext, "function");

      const userMsg = (id, text) => ({ id, role: "user", content: [{ type: "text", text }] });
      const assistantMsg = (id, text) => ({ id, role: "assistant", content: [{ type: "text", text }] });
      const recallText = (event) => {
        const last = event.messages[event.messages.length - 1];
        return last.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n");
      };

      const event1 = {
        sessionID: "ses_1",
        messages: [userMsg("m1", "以后回答请用中文，简洁一点")],
        system: [],
      };
      await onContext(event1);
      assert.equal(event1.system.length, 1);
      const text1 = event1.system[0].text;
      assert.match(text1, /<opencode_memory server="memory">/);
      assert.match(text1, /<memory_overview>/);
      assert.match(text1, /回答语言偏好/);
      assert.match(text1, /项目构建命令/);
      assert.match(text1, /memory MCP instructions/);
      assert.match(text1, /UpdateMemory/);
      assert.doesNotMatch(text1, /Memory is your persistent long-term context/);
      // Recall is attached to the user message, not to the system prompt.
      assert.doesNotMatch(text1, /<recalled_memories>/);
      assert.match(recallText(event1), /<recalled_memories>/);
      assert.match(recallText(event1), /用户希望所有回复使用简体中文/);

      // Same user message again (e.g. tool-loop step): the identical system
      // block and recall are present again so the prompt prefix stays cached.
      const event2 = {
        sessionID: "ses_1",
        messages: [userMsg("m1", "以后回答请用中文，简洁一点")],
        system: [],
      };
      await onContext(event2);
      assert.equal(event2.system.length, 1);
      assert.equal(event2.system[0].text, text1);
      assert.match(recallText(event2), /用户希望所有回复使用简体中文/);

      // Even if OpenCode hands back a message array that already carries our
      // injected part, it is replaced rather than appended again (no duplicate
      // recall blocks can accumulate).
      const shared = userMsg("m1", "以后回答请用中文，简洁一点");
      const event2b = { sessionID: "ses_1", messages: [shared], system: [] };
      await onContext(event2b);
      const event2d = { sessionID: "ses_1", messages: [event2b.messages[0]], system: [] };
      await onContext(event2d);
      const finalMsg = event2d.messages[0];
      const partsAfter = finalMsg.content.filter((p) => p.type === "text");
      assert.equal(partsAfter.length, 2); // original user text + one recall block
      assert.equal((recallText({ messages: [finalMsg] }).match(/<recalled_memories>/g) || []).length, 1);
      // System block is also idempotent if the same system array is reused.
      const reusedSystem = [...event2b.system];
      const event2c = { sessionID: "ses_1", messages: [userMsg("m1", "以后回答请用中文，简洁一点")], system: reusedSystem };
      await onContext(event2c);
      assert.equal(event2c.system.length, 1);
      assert.equal(event2c.system[0].text, text1);

      // New user message that matches nothing: system stays byte-identical and
      // no recall is attached.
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

      // A later turn matching the same memory re-injects it (recall is
      // transient per turn, never deduped away across turns).
      const event3b = {
        sessionID: "ses_1",
        messages: [
          userMsg("m1", "以后回答请用中文，简洁一点"),
          assistantMsg("m2", "好的。"),
          userMsg("m4", "回复用户时应该用什么语言和语气？"),
        ],
        system: [],
      };
      await onContext(event3b);
      assert.equal(event3b.system.length, 1);
      assert.equal(event3b.system[0].text, text1);
      assert.match(recallText(event3b), /用户希望所有回复使用简体中文/);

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
      // the overview (and the system block changes only at that turn boundary).
      const store = new MemoryStore({ home, projectDir, env: process.env });
      store.createMemory({
        title: "新增的自动记忆",
        content: "新写入的内容。",
        keywords: "新增",
        category: "workflow_experience",
      });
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
});

describe("OpenCode plugin: automatic reflection", () => {
  let home;
  let projectDir;
  let envBackup;

  beforeEach(() => {
    envBackup = { ...process.env };
    home = mkdtempSync(path.join(os.tmpdir(), "ocmem-plugin-home-"));
    projectDir = mkdtempSync(path.join(os.tmpdir(), "ocmem-plugin-proj-"));
    process.env.OPENCODE_MEMORY_HOME = home;
    process.env.OPENCODE_MEMORY_PROJECT = projectDir;
    process.env.OPENCODE_MEMORY_FILES = "0";
    process.env.OPENCODE_MEMORY_REFLECT = "1";
    process.env.OPENCODE_MEMORY_REFLECT_DEBOUNCE_MS = "20";
    process.env.OPENCODE_MEMORY_INJECT = "0";
    delete process.env.OPENCODE_MEMORY_LLM_URL;
  });

  afterEach(() => {
    process.env = envBackup;
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("reflects a finished turn into durable memories and a short-term summary", async () => {
    const messages = [
      { id: "u1", type: "user", text: "我们决定以后所有接口都用 camelCase 命名，这是团队约定。" },
      {
        id: "a1",
        type: "assistant",
        content: [
          { type: "text", text: "明白，我会在后续开发中遵循 camelCase 命名约定。" },
          { type: "tool", id: "t1", name: "read", state: { status: "completed", input: { path: "src/api.js" } } },
        ],
      },
    ];
    let prompts = 0;
    const { ctx, events } = createFakeCtx({
      directory: projectDir,
      contextMessages: () => messages,
      onGenerate: (prompt) => {
        prompts += 1;
        assert.match(prompt, /Conversation transcript/);
        assert.match(prompt, /camelCase/);
        return JSON.stringify({
          memories: [
            {
              action: "create",
              title: "API 命名使用 camelCase",
              content: "团队约定：所有接口字段与方法统一使用 camelCase 命名。",
              keywords: "camelCase, API, 命名",
              usage_scenario: ["设计或修改接口时"],
              category: "development_code_specification",
              source: "user",
            },
            {
              action: "create",
              title: "工具调用习惯",
              content: "修改文件前先读文件，不要凭猜测编辑。",
              category: "not_a_real_category",
              source: "auto",
            },
          ],
          summary: {
            title: "确认 API 命名约定",
            digest: "用户确认接口统一使用 camelCase 命名。",
            content: "用户明确约定所有接口使用 camelCase 命名；助手确认遵循。",
            keywords: "camelCase, 命名约定",
          },
        });
      },
    });
    const cleanup = await plugin.setup(ctx);
    try {
      events.push({ type: "session.execution.succeeded", location: { directory: projectDir }, data: { sessionID: "ses_r1" } });
      const done = await waitFor(() => prompts >= 1);
      assert.equal(done, true);

      const store = new MemoryStore({ home, projectDir, env: process.env });
      try {
        const ov = await waitFor(() => store.getOverview().total === 2);
        assert.equal(ov, true);
        const overview = store.getOverview();
        const all = [...overview.groups.global, ...overview.groups.project].flatMap(([, items]) => items);
        const camel = all.find((m) => m.title === "API 命名使用 camelCase");
        assert.ok(camel);
        assert.equal(camel.source, "user");
        assert.equal(camel.scopeKind, "project");
        // Invalid LLM category falls back to `others`; missing keywords use the title.
        const fallback = all.find((m) => m.title === "工具调用习惯");
        assert.ok(fallback);
        assert.equal(fallback.category, "others");
        assert.deepEqual(fallback.keywords, ["工具调用习惯"]);
        assert.equal(fallback.source, "auto");
        const stm = store.recentShortTerms(5);
        assert.equal(stm.length, 1);
        assert.equal(stm[0].title, "确认 API 命名约定");
        assert.equal(stm[0].sessionId, "ses_r1");
        const state = store.getReflectionState("ses_r1");
        assert.equal(state.last_message_id, "a1");
        assert.equal(state.turns, 1);
      } finally {
        store.close();
      }

      // Same transcript again -> transcript is empty, no second LLM call.
      events.push({ type: "session.execution.succeeded", location: { directory: projectDir }, data: { sessionID: "ses_r1" } });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(prompts, 1);
    } finally {
      events.end();
      await cleanup();
    }
  });

  it("ignores events from other directories", async () => {
    let prompts = 0;
    const { ctx, events } = createFakeCtx({
      directory: projectDir,
      contextMessages: () => [
        { id: "u1", type: "user", text: "我们应该把部署流程改为先跑 lint 再跑测试。" },
        { id: "a1", type: "assistant", content: [{ type: "text", text: "好的，已记录。" }] },
      ],
      onGenerate: () => {
        prompts += 1;
        return "{}";
      },
    });
    const cleanup = await plugin.setup(ctx);
    try {
      events.push({
        type: "session.execution.succeeded",
        location: { directory: path.join(projectDir, "other") },
        data: { sessionID: "ses_other" },
      });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(prompts, 0);
    } finally {
      events.end();
      await cleanup();
    }
  });
});
