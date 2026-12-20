# opencode-qoder-memory

给 OpenCode 用的本地持久记忆系统，沿用 Qoder Memory 的工具契约与记忆分类，但**不依赖任何 Qoder 守护进程、远程服务或 LM Studio**：

- **MCP 服务**（`src/server.mjs`，stdio JSON-RPC）：提供 `GetMemory` / `SearchMemory` / `UpdateMemory` 三个工具，并把「记忆概览 + 读写规则」作为 MCP `instructions` 注入系统提示。
- **OpenCode 插件**（`plugin/index.js` → `src/plugin.mjs`）：
  - `context` hook：会话首轮（及压缩后、记忆变化后的新一轮）注入概览目录与写入规则；每轮根据最新用户消息检索相关记忆正文并去重注入（`<opencode_memory>` 块）。
  - 事件订阅：每回合结束（防抖后）读取会话记录，用可选 LLM 做一次反思，自动沉淀长期记忆并生成短期任务摘要。
- **存储**：SQLite（`node:sqlite`，WAL + FTS5）为唯一事实源，Markdown 文件镜像（每条记忆一个 `.md` + `MEMORY.md` 索引）方便人直接浏览。
- **检索**：中文双字切分 + 英文词切分的 FTS5（bm25 排序）；可选 OpenAI 兼容 embeddings 做混合检索，失败自动降级为纯 FTS5。

零运行时依赖（仅 Node 内置模块），ESM。Node ≥ 22.16（开发环境 Node 24 / Bun 1.4 均可）。

## 目录结构

```
src/
  categories.mjs   类目表（user_profile / specification / fact / experience_lessons / others）
  text.mjs         CJK 双字切分、查询构造、相对时间解析（30m/2h/7d/1w/now）
  embeddings.mjs   可选 OpenAI 兼容 embeddings（超时/失败返回 null）
  store.mjs        SQLite schema、CRUD、保护规则、FTS+向量检索、Markdown 镜像
  contract.mjs     工具 JSON Schema、instructions、概览/结果渲染、注入块渲染
  server.mjs       MCP stdio 服务（initialize / ping / tools/list / tools/call）
  plugin.mjs       OpenCode V2 插件（注入 + 自动反思）
  cli.mjs          本地管理/调试 CLI
plugin/index.js    OpenCode 插件目录入口（re-export src/plugin.mjs）
test/              node:test 测试（store / MCP stdio 端到端 / plugin）
```

## 安装与注册

无需构建，克隆/放置到任意目录后直接注册（示例路径 `D:/Download/Code/Opencode-qoderMemory`）。

`~/.config/opencode/opencode.jsonc`：

```jsonc
{
  "mcp": {
    "servers": {
      "memory": {
        "type": "local",
        "command": ["node", "D:/Download/Code/Opencode-qoderMemory/src/server.mjs"],
        "environment": {
          "OPENCODE_MEMORY_HOME": "C:/Users/<you>/.local/share/opencode/memory"
        }
      }
    }
  },
  "plugins": [
    {
      "package": "D:/Download/Code/Opencode-qoderMemory/plugin",
      "options": {}
    }
  ]
}
```

说明：

- MCP server 名 `memory`，工具在普通模式下是 `memory_GetMemory` 等；本机 OpenCode 默认 Code Mode，实际调用为 `tools.memory.GetMemory` / `tools.memory.SearchMemory` / `tools.memory.UpdateMemory`。
- 插件必须指向 `plugin` 目录（或 `plugin/index.js`），不要指向仓库根目录——根 `package.json` 的 `exports` 里 `./mcp` 是 MCP 入口，不是插件入口。
- 本地 server 默认以当前工作区目录为 `cwd` 启动，project scope 即当前工作区；`cwd`/`pool` 可按 OpenCode 文档调整。
- 修改配置后 OpenCode 服务会热重载；`~/.local/share/opencode/log/opencode.log` 里应出现 `mcp connected server=memory tools=3` 和 `loading plugin ... plugin/index.js`。

## 工具契约

### `SearchMemory(query, keywords?, since?, until?)`

- `query`：一句完整的话（主题 + 必要上下文），不要只给零散关键词。
- `keywords`：可选，最多 5 个逗号分隔词，命中正文/标题/关键词/使用场景时加分。
- `since` / `until`：仅过滤短期任务摘要的时间窗，格式 `30m` / `2h` / `7d` / `1w` / `now`。
- 返回：最相关的长期记忆**正文**（含 `id`、scope、category、source、keywords、usage_scenario）、后续候选标题、匹配的短期任务摘要（仅 digest）。

### `GetMemory(titles)`

- 按**精确标题**（大小写不敏感，最多 5 个）读取正文，可同时命中长期记忆和短期摘要。
- 标题必须逐字来自概览、搜索结果或注入块（去掉 `[U]` 前缀）；不要臆造或改写。
- 未命中会返回 `<error>No memory found ...</error>` 文本（不是 `isError`），因为未命中不代表不存在，可改用 `SearchMemory`。

### `UpdateMemory(action, ...)`

| 字段 | 说明 |
| --- | --- |
| `action` | `create` / `update` / `delete` |
| `source` | `user` / `auto`（默认 `auto`）。`source=user` 的记录拒绝被 `auto` 修改或删除；用 `user` 更新 `auto` 记录会把它提升为 `user` |
| `id` | `update` / `delete` 必填；`update` 只接受长期记忆 id；`delete` 也接受短期摘要 id（且必须 `source=user`） |
| `title` | `create` 必填，单行 ≤100 字符，同一 scope 内 active 标题唯一（大小写不敏感） |
| `content` | `create` 必填；`update` 时整体替换正文（≤20000 字符） |
| `keywords` | `create` 必填，逗号分隔 ≤5 个，每个 ≤60 字符 |
| `usage_scenario` | 可选字符串数组 0–3 条（触发场景，排除项以 `Not for:` 开头） |
| `category` | `create` 必填且必须是当前 mode 支持的类目；**不可变**（`update` 传不同值会报错，省略即可） |
| `scopeKind` | `global` / `project`；默认按类目路由；仅显式用户意图时可与 `source=user` 同时传入；`update` 不能原地迁移 scope |

错误以 MCP 工具结果 `isError: true` + `<error>...</error>` 文本返回，包括：同名冲突（提示改用 update 及已有 id）、类目非法/不可变、`scopeKind` 规则、`source=user` 保护、短期摘要只允许 `source=user` 删除等。

### 类目（mode=`coding`）

- **user_profile**（默认写入 global）：`user_information`、`user_expertise`、`user_interest`、`user_habit`、`user_relationship`、`communication_style`、`user_goal`
- **specification**：`behavior_specification`（默认 global）、`process_specification`、`content_specification`、`format_specification`、`quality_specification`、`development_code_specification`、`development_architecture_specification`、`development_test_specification`、`task_assignment_specification`、`collaboration_specification`
- **fact**：`domain_knowledge`、`project_introduction`、`project_architecture`、`project_tech_stack`、`project_engineering_configuration`、`project_environment_configuration`、`executor_capability`
- **experience_lessons**：`tool_usage_experience`、`skill_usage_experience`、`diagnosis_experience`、`decision_experience`、`workflow_experience`
- **others**：`others`（兜底）

`general` / `assistant` mode 会屏蔽 `development_*` 等 coding/assistant 专属类目（`OPENCODE_MEMORY_MODE` 可切换）。

## 自动记忆与智能注入

### 1. 会话中的 AI 如何知道该写记忆

三处引导共同作用：

1. MCP `instructions`（每次 `initialize` 时生成，OpenCode 注入系统提示）：概览目录 + 读写规则 + 写记忆规则（用户陈述长期偏好/纠正/决策/项目事实/工作流经验时，当轮用 `UpdateMemory` 保存；`source=user` 用于明确用户意图或确认的修改；禁止保存密钥、令牌、密码、私人标识和原始对话日志；创建后不要回读验证）。
2. 插件 `context` hook 注入的 `<opencode_memory>` 块同样附带写记忆规则（首轮、概览刷新时）。
3. 插件自动反思（可选）：回合结束后由 LLM 从对话里抽取候选长期记忆与短期任务摘要，直接写入存储。

### 2. 注入策略（`src/plugin.mjs` 的 `context` hook）

- 每个会话首次请求：注入 `<memory_overview>`（按 global/project + 分组列出标题、`[U]` 标记、keywords、usage_scenario）+ 写记忆规则。
- 之后每个**新的用户回合**：
  - 用最新用户消息做混合检索（跳过「好的/谢谢/继续」等寒暄和过短文本）；
  - 只注入**尚未注入过或已更新**的记忆（按 `id → updatedAt` 去重，每轮最多 4 条，每条正文最多 3500 字符），要求 FTS 命中或向量相似度 ≥ 0.35；
  - 若存储概览版本变化（本轮期间有记忆新增/更新/删除/短期摘要变化），顺带刷新概览。
- 同一回合内的多步工具调用（用户消息不变）不会重复注入。
- 会话压缩后（`compaction` hook）重置状态，下一次请求重新注入概览并允许重新召回。
- 注入内容位于 `event.system`（每次模型请求的系统提示），不修改持久会话历史。

### 3. 自动反思（事件订阅）

- 订阅 `session.execution.succeeded` / `session.execution.failed` / `session.execution.interrupted`，仅处理当前工作区目录的事件，按会话防抖（默认 20s，可用 `OPENCODE_MEMORY_REFLECT_DEBOUNCE_MS` 调整）。
- 回合结束后读取 `ctx.session.context({ sessionID })`，取上次反思位置之后的新消息（用户/助手文本、工具调用摘要、压缩摘要）组成 transcript（上限约 18000 字符，保留首尾）。
- 调用 LLM（优先 `OPENCODE_MEMORY_LLM_URL/MODEL` 指定的 OpenAI 兼容端点；否则用 `ctx.experimental.generate.text` + `ctx.model.default()`，或 `OPENCODE_MEMORY_REFLECT_MODEL=providerID/modelID` 指定模型），要求返回严格 JSON：
  - `memories[]`：`create` / `update` 候选（非法类目自动降级为 `others`，缺 keywords 时用标题兜底；`scopeKind` 仅在 `source=user` 时透传）；
  - `summary`：本轮任务摘要，写入 `short_term_memories`（在概览与搜索里以 digest 形式出现）。
- 失败/不可用/输出不可解析时静默跳过，不影响正常对话；`session_reflections` 记录每个会话最后反思到的消息 id，避免重复处理同一段对话。
- `OPENCODE_MEMORY_REFLECT=0` 可完全关闭自动反思（插件仍会做注入）。

## 存储

- 默认根目录：`~/.local/share/opencode/memory`（`OPENCODE_MEMORY_HOME` 覆盖；Windows 即 `C:\Users\<you>\.local\share\opencode\memory`）。
- `memory.db`：SQLite（WAL），表：
  - `memories` + `memories_fts`（FTS5 外部内容表，触发器同步）
  - `short_term_memories` + `short_term_fts`
  - `memory_vectors`（可选 embedding，Float32 BLOB，暴力 cosine，不依赖 sqlite-vec）
  - `session_reflections`、`kv`
- `files/global/MEMORY.md`、`files/global/<slug>-<id>.md`：全局记忆镜像与索引。
- `files/projects/<项目名>-<sha1前8位>/MEMORY.md` 与 `<slug>-<id>.md`：各项目记忆镜像与索引。DB 是事实源，镜像为 best-effort（`OPENCODE_MEMORY_FILES=0` 可关闭）。
- project scope key：`normalizeProjectKey(dir)`，对目录做 `realpath`（解析 8.3 短路径/符号链接/相对路径）后统一斜杠并在 Windows 下小写；`OPENCODE_MEMORY_PROJECT` 可覆盖 project scope 对应的目录（CLI 调试时有用）。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `OPENCODE_MEMORY_HOME` | `~/.local/share/opencode/memory` | 存储根目录 |
| `OPENCODE_MEMORY_DATABASE_PATH` | `<home>/memory.db` | DB 路径覆盖 |
| `OPENCODE_MEMORY_PROJECT` | `process.cwd()`（插件用 `ctx.location.directory`） | project scope 对应目录 |
| `OPENCODE_MEMORY_MODE` | `coding` | `coding` / `general` / `assistant` |
| `OPENCODE_MEMORY_FILES` | `1` | `0/false/off` 关闭 Markdown 镜像 |
| `OPENCODE_MEMORY_OVERVIEW_LIMIT` | `50` | 概览最多列出的长期记忆条数 |
| `OPENCODE_MEMORY_DEBUG` | 关 | 插件把调试日志写入 `<home>/debug.log`（`OPENCODE_MEMORY_DEBUG_FILE` 可改路径） |
| `OPENCODE_MEMORY_INJECT` | `1` | 插件是否注入上下文 |
| `OPENCODE_MEMORY_REFLECT` | `1` | 插件是否自动反思 |
| `OPENCODE_MEMORY_REFLECT_DEBOUNCE_MS` | `20000` | 反思防抖 |
| `OPENCODE_MEMORY_REFLECT_MODEL` | 默认模型 | `providerID/modelID`，反思用模型 |
| `OPENCODE_MEMORY_LLM_URL` / `_MODEL` / `_API_KEY` | 空 | 可选 OpenAI 兼容 chat completions 端点（如本地 Ollama/vLLM/LM Studio），优先于 OpenCode 内置生成 |
| `OPENCODE_MEMORY_EMBEDDING_URL` / `_MODEL` / `_API_KEY` / `_TIMEOUT` | 空 | 可选 OpenAI 兼容 embeddings；未配置时纯 FTS5 |

## CLI

```bash
node src/cli.mjs stats
node src/cli.mjs overview [--project <dir>]
node src/cli.mjs instructions
node src/cli.mjs list
node src/cli.mjs search "部署时必须先关闭哪个服务" [--since 7d] [--keywords "部署, 服务"]
node src/cli.mjs get "部署注意事项"
node src/cli.mjs add "标题" "正文" --category project_environment_configuration --keywords "部署, 发布" --usage "部署时" --source user [--scope global]
node src/cli.mjs delete <id> --source user
node src/cli.mjs short
node src/cli.mjs reindex
```

## 测试

```bash
npm test
```

- `test/store.test.mjs`：分词/时间解析、scope 路由、标题唯一、`source=user`/类目不可变/scope 迁移保护、字段校验、精确标题读取、中英文 FTS 检索、短期摘要时间过滤、概览与 Markdown 镜像/索引、project key 归一化。
- `test/mcp.test.mjs`：真实子进程 stdio JSON-RPC 端到端（`initialize`/`ping`/`tools/list`/`tools/call`、同名冲突、user 保护、类目不可变、删除、未知方法 `-32601`）。
- `test/plugin.test.mjs`：用 OpenCode hook 真实消息形状（`role` + `content` parts）验证首轮注入、去重、新会话/概览刷新、自动反思写入长期记忆与短期摘要、非法类目/缺 keywords 兜底、跨目录事件忽略。

## 故障排查

- `opencode.log` 里 `failed to load plugin ... Plugin must export a default definition`：`plugins[].package` 指到了仓库根目录而不是 `plugin` 目录。
- 概览不刷新或没有召回：确认 MCP `mcp connected server=memory tools=3`；设置 `OPENCODE_MEMORY_DEBUG=1` 后看 `<home>/debug.log` 的 `injected context` 行（`overview`/`memories` 列表）。
- 自动反思无输出：默认模型不可用或输出不是 JSON 时会静默跳过；配置 `OPENCODE_MEMORY_LLM_URL`/`_MODEL`（以及需要时的 `_API_KEY`）或 `OPENCODE_MEMORY_REFLECT_MODEL` 后重试。
- 项目记忆在不同路径写法下对不上：v0.1 已用 `realpath` 归一化；极少数无法解析的映射盘路径会退回字面路径。
