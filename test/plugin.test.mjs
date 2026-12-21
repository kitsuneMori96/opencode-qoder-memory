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
      assert.match(text1, /<memory_overview>/);
      assert.doesNotMatch(text1, /opencode_memory server/);
      assert.match(text1, /回答语言偏好/);
      assert.match(text1, /项目构建命令/);
      assert.match(text1, /Global \(1\):/);
      assert.match(text1, /Project \(1\):/);
      // Recall is attached to the user message, not to the system prompt.
      assert.doesNotMatch(text1, /<recalled_memories>/);
      assert.match(recallText(event1), /<recalled_memories>/);
      assert.match(recallText(event1), /用户希望所有回复使用简体中文/);
      // Recall text is truncated and capped at 2 memories.
      const recalledTitles = recallText(event1).match(/^### /gm) || [];
      assert.ok(recalledTitles.length <= 2);

      // Same user message again (e.g. tool-loop step): identical system block
      // and recall are present so the prompt prefix stays cached.
      const event2 = {
        sessionID: "ses_1",
        messages: [userMsg("m1", "以后回答请用中文，简洁一点")],
        system: [],
      };
      await onContext(event2);
      assert.equal(event2.system.length, 1);
      assert.equal(event2.system[0].text, text1);
      assert.match(recallText(event2), /用户希望所有回复使用简体中文/);

      // A reused message array already carrying our recall part is replaced,
      // never duplicated.
      const shared = userMsg("m1", "以后回答请用中文，简洁一点");
      const event2b = { sessionID: "ses_1", messages: [shared], system: [] };
      await onContext(event2b);
      const event2d = { sessionID: "ses_1", messages: [event2b.messages[0]], system: [] };
      await onContext(event2d);
      const finalMsg = event2d.messages[0];
      const partsAfter = finalMsg.content.filter((p) => p.type === "text");
      assert.equal(partsAfter.length, 2);
      assert.equal((recallText({ messages: [finalMsg] }).match(/<recalled_memories>/g) || []).length, 1);
      const reusedSystem = [...event2b.system];
      const event2c = {
        sessionID: "ses_1",
        messages: [userMsg("m1", "以后回答请用中文，简洁一点")],
        system: reusedSystem,
      };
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

      // A later turn matching the same memory re-injects it.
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

      // Content-only weak matches are not recalled; no block is attached.
      const eventIrrelevant = {
        sessionID: "ses_irrelevant",
        messages: [userMsg("mi1", "动态返回模型上下文的内容要怎么优化")],
        system: [],
      };
      await onContext(eventIrrelevant);
      assert.equal(eventIrrelevant.system.length, 1);
      assert.equal(eventIrrelevant.messages[0].content.length, 1);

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

  it("does not recall for a single generic title token", async () => {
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
    } finally {
      await cleanup();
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
