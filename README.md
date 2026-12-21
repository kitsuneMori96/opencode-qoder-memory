# opencode-qoder-memory

给 OpenCode 用的本地持久记忆系统，沿用 Qoder Memory 的工具契约与记忆分类，但**不依赖任何 Qoder 守护进程、远程服务或 LM Studio**：

- **MCP 服务**（`src/server.mjs`，stdio JSON-RPC）：提供 `GetMemory` / `SearchMemory` / `UpdateMemory` 三个工具，并把原则性读写规则作为 MCP `instructions` 注入系统提示（不含概览快照，概览由插件实时注入）。
- **OpenCode 插件**（`plugin/index.js` → `src/plugin.mjs`）：
  - `context` hook：每次请求推入字节级稳定的系统块（记忆概览，仅在新回合且记忆变化时刷新）；每轮把相关记忆正文作为临时内容贴在当轮 user 消息末尾，保持 prompt cache 命中，并保证同一份内容不会在上下文里重复累积。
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

### `UpdateMemory(...)`（`action` 可省略）

| 字段 | 说明 |
| --- | --- |
| `action` | 可选。省略时自动推断：无 `id` → `create`；有 `id` 且带 `content`/`append`/`title`/`keywords` 等 → `update`。只有 `id` 不猜删除，必须显式 `action="delete"` |
| `source` | `user` / `auto`。`create` 缺省 `auto`；`update`/`delete` 省略时保留原记录来源（`source=user` 记录不会因省略而降级）；显式 `source="auto"` 仍拒绝修改/删除 `source=user` 记录。自动反思始终显式传 `auto` |
| `id` | `update` / `delete` 必填；`update` 只接受长期记忆 id；`delete` 也接受短期摘要 id |
| `title` | `create` 必填，单行；超过 100 字符自动截断（同一 scope 内 active 标题唯一，大小写不敏感） |
| `content` | `create` 必填；`update` 时整体替换正文（≤20000 字符） |
| `append` | 可选，仅 `update`：把新文本作为新段落追加到现有正文，适合补充单条事实而不重写全文；与 `content` 同传时先替换再追加 |
| `keywords` | `create` 可省略（缺省从标题生成），逗号分隔；超过 5 个自动截断、超长自动截断，并在结果里报告 `adjusted:`；`update` 省略时保留原值 |
| `usage_scenario` | 可选字符串数组 0–3 条；超出自动截断 |
| `category` | `create` 可选：`enum` 为当前 mode 支持的类目，接受大小写/空格/连字符别名（如 `Project Architecture` → `project_architecture`）；缺省或无法识别时回退 `others` 并在结果里说明；**不可变**（`update` 传不同值仍报错） |
| `scopeKind` | `global` / `project`；默认按类目路由；仅显式用户意图时可与 `source=user` 同时传入；`update` 不能原地迁移 scope |

Schema 用 `anyOf` 表达三种形态的必填字段：`create` 至少 `title + content`，`update`/`delete` 至少 `id`（删除需显式 `action`）。软限制（`keywords`/`usage_scenario`/标题长度/类目别名）由服务端归一化而不是报错；硬错误仍返回 `isError: true` + `<error>...</error>`，包括：同名冲突（提示改用 update 及已有 id）、类目不可变、`scopeKind` 规则、显式 `source="auto"` 触碰 `source=user` 记录等。

### 类目（mode=`coding`）

- **user_profile**（默认写入 global）：`user_information`、`user_expertise`、`user_interest`、`user_habit`、`user_relationship`、`communication_style`、`user_goal`
- **specification**：`behavior_specification`（默认 global）、`process_specification`、`content_specification`、`format_specification`、`quality_specification`、`development_code_specification`、`development_architecture_specification`、`development_test_specification`、`task_assignment_specification`、`collaboration_specification`
- **fact**：`domain_knowledge`、`project_introduction`、`project_architecture`、`project_tech_stack`、`project_engineering_configuration`、`project_environment_configuration`、`executor_capability`
- **experience_lessons**：`tool_usage_experience`、`skill_usage_experience`、`diagnosis_experience`、`decision_experience`、`workflow_experience`
- **others**：`others`（兜底）

`general` / `assistant` mode 会屏蔽 `development_*` 等 coding/assistant 专属类目（`OPENCODE_MEMORY_MODE` 可切换）。

## 自动记忆与智能注入

### 1. 会话中的 AI 如何知道该读/写记忆

三处引导共同作用，措辞都是**原则性引导**而不是场景清单（避免限制模型判断），只保留一条硬触发：

1. MCP `instructions`（OpenCode 建立 MCP 连接时读取一次并注入系统提示）：只含稳定的原则性读写规则，**不内嵌概览**——概览会随记忆增删改变化，若写进 instructions 会过期，并与插件注入的新概览在系统提示里形成两份副本。
   - **读**：记忆是模型自己的长期上下文，不是外部数据库；当回答或行动可能取决于用户过去说过的偏好、习惯、环境、约定、术语或决定，而上下文里还没有相关记忆时，先看概览再按需 `GetMemory` / `SearchMemory`；概览标题只是线索，搜不到不代表不存在；不确定某个词是否有用户特定含义时先查。
   - **写**：用户明确说「记住 / 记下来 / 别忘了 / remember」时**当轮必须**用 `UpdateMemory` 写入（`source=user`）；其余情况靠原则引导——用户陈述长期有效的偏好、纠正、约束、决定及原因、可复用经验、稳定事实时，当轮主动写入，不等自动反思；拿不准是否值得长期保留时倾向先记；流水账、显而易见的事和密钥不记。关于「人」的事实（身份、别名/术语、设备/环境、习惯、长期目标）进 global，关于当前仓库的事实进 project。
2. 插件 `context` hook 注入的稳定系统块：实时概览目录 + 一句指向 MCP instructions 的提示（读写规则只在 MCP instructions 里出现一次，不重复）。
3. 插件自动反思（可选）：回合结束后由 LLM 从对话里补漏抽取候选长期记忆与短期任务摘要。

### 2. 注入策略与提示词缓存（`src/plugin.mjs` 的 `context` hook）

OpenCode 每次模型调用都会重新组装 `event.system` 与 `event.messages`，并默认在 tools、system 首尾和对话尾部放缓存断点。为了既让模型始终看得到记忆、又不破坏 prompt cache：

- **常驻系统块（稳定）**：每个会话维护一份 `<opencode_memory>` 系统块 = `<memory_overview>`（按 global/project + 分组列出标题、`[U]` 标记、keywords、usage_scenario、短期摘要 digest）+ 简短提示。**每次请求都推入完全相同的文本**（不是只推首轮）；只在**新用户回合开始时**若概览版本变化（有记忆增删改/短期摘要变化）才重建一次，工具循环中途绝不改动。这样 tools + system 前缀始终命中缓存。
- **防重复注入**：
  - 系统块带 `metadata.opencodeMemory = "system"` 标记，每次推入前先移除自己之前推入的副本，即使 OpenCode 复用同一个 `event.system` 数组也只会有一份；
  - 若组装好的 system 里已包含完全相同的概览文本则跳过推入（兜底其他来源的重复）；
  - 召回块以 `<!-- opencode-memory:recall -->` 标记开头，贴到 user 消息前先剥离旧标记块，保证同一条消息永远只有一份召回块；注入只作用于发往模型的临时消息，不写入会话持久历史（实测 `session.context()` 中无注入标记），所以不会跨回合累积。
- **按轮召回（贴在用户消息上）**：每个新用户回合用最新用户消息做混合检索（跳过「好的/谢谢/继续」等寒暄和过短文本），要求 FTS 命中或向量相似度 ≥ 0.35，最多 4 条（每条正文最多 3500 字符）。召回块作为临时文本追加到**该回合最后一条 user 消息**的 content 末尾（只影响本次发往模型的消息，不写入持久历史）：
  - 同一回合内多步工具调用复用同一份召回块，且它位于已缓存的对话前缀内，后续步骤能命中缓存；
  - 不把动态召回塞进 system，避免每次请求都让整个 system + 对话缓存失效；
  - 召回不做跨回合去重：临时注入不会留在下一回合的持久历史里，所以新回合重新按需召回。
- 会话压缩后（`compaction` hook）重置状态，下一次请求重新生成系统块并重新召回。
- 调试日志 `injected context` 记录 `overview`（系统块是否刷新）、`systemPushed`（是否真的推入系统块）、`memories`（本轮召回 id）、`systemChars`、`recallChars`、`attached`（是否成功贴到 user 消息）、`existingRecallParts`（剥离掉的旧召回块数量，正常恒为 0）。

### 3. 自动反思（事件订阅）

- 订阅 `session.execution.succeeded` / `session.execution.failed` / `session.execution.interrupted`，仅处理当前工作区目录的事件，按会话防抖（默认 20s，可用 `OPENCODE_MEMORY_REFLECT_DEBOUNCE_MS` 调整）。
- 回合结束后读取 `ctx.session.context({ sessionID })`，取上次反思位置之后的新消息（用户/助手文本、工具调用摘要、压缩摘要）组成 transcript（上限约 18000 字符，保留首尾）。
- 调用 LLM（优先 `OPENCODE_MEMORY_LLM_URL/MODEL` 指定的 OpenAI 兼容端点；否则用 `ctx.experimental.generate.text` + `ctx.model.default()`，或 `OPENCODE_MEMORY_REFLECT_MODEL=providerID/modelID` 指定模型），要求返回严格 JSON：
  - `memories[]`：`create` / `update` 候选（支持 `append` 局部追加；非法类目自动降级为 `others`，缺 keywords 时用标题兜底；`scopeKind` 仅在 `source=user` 时透传；始终显式传 `source` 以保留用户维护保护）；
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
- project scope key（按优先级）：
  1. `OPENCODE_MEMORY_PROJECT_KEY` / `options.projectKey` 显式覆盖；
  2. **OpenCode `project.id`**（插件从 `ctx.location.project.id` 取得，写成 `id:<project.id>`；同时把 `目录 → { projectId, gitRoot, remote }` 写入 `<home>/projects.json`，MCP server / CLI 按 cwd 或 `--project` 查映射得到同一 key；若映射在 store 打开后才出现，会在下一次工具调用前自动刷新）；
  3. **git 仓库根 + origin remote**（无映射时兜底：`git:<sha1(规范化 remote 或 gitRoot) 前16位>`，scp 与 https 写法的同一远端会归一化，同一仓库的不同克隆/子目录共享项目记忆）；
  4. 目录 `realpath`（解析 8.3 短路径/符号链接/相对路径，Windows 下小写）。
- SQLite 性能要点：FTS 触发器只在 `search_text` 变化时重建（touch 访问计数不再触发 FTS 写入）；检索只取 FTS top-60 + 向量 top-30 再按 id 取正文，不整表载入；概览只取轻量列并 `LIMIT`；访问计数用单条 `IN` UPDATE；删除在事务内完成；镜像写入不再每次扫目录/重写索引（仅改名或 usage 变化时更新 `MEMORY.md`）；常用语句预编译缓存。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `OPENCODE_MEMORY_HOME` | `~/.local/share/opencode/memory` | 存储根目录 |
| `OPENCODE_MEMORY_DATABASE_PATH` | `<home>/memory.db` | DB 路径覆盖 |
| `OPENCODE_MEMORY_PROJECT` | `process.cwd()`（插件用 `ctx.location.directory`） | project scope 对应目录 |
| `OPENCODE_MEMORY_PROJECT_KEY` | 空 | 直接指定 project scope key（调试/测试用） |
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

- `test/store.test.mjs`：分词/时间解析、scope 路由、标题唯一、`source=user`/类目不可变/scope 迁移保护、软限制自动归一化、`append` 追加、缺省 `source` 继承、精确标题读取、中英文 FTS 检索、短期摘要时间过滤、概览与 Markdown 镜像/索引、project key 归一化、`project.id` 映射跨进程共享与延迟刷新、git root + remote 兜底。
- `test/mcp.test.mjs`：真实子进程 stdio JSON-RPC 端到端（`initialize`/`ping`/`tools/list` 含 `anyOf` 与类目 `enum`/`tools/call`、省略 `action` 自动推断、追加更新、软限制归一化、显式删除、同名冲突、user 保护、类目不可变、未知方法 `-32601`）。
- `test/plugin.test.mjs`：用 OpenCode hook 真实消息形状（`role` + `content` parts）验证系统块跨请求字节级稳定、召回贴在 user 消息、新用户回合重新召回、新会话/概览刷新、自动反思写入长期记忆与短期摘要、非法类目/缺 keywords 兜底、跨目录事件忽略。

## 故障排查

- `opencode.log` 里 `failed to load plugin ... Plugin must export a default definition`：`plugins[].package` 指到了仓库根目录而不是 `plugin` 目录。
- 概览不刷新或没有召回：确认 MCP `mcp connected server=memory tools=3`；设置 `OPENCODE_MEMORY_DEBUG=1` 后看 `<home>/debug.log` 的 `injected context` 行（`overview`/`memories` 列表）。
- 自动反思无输出：默认模型不可用或输出不是 JSON 时会静默跳过；配置 `OPENCODE_MEMORY_LLM_URL`/`_MODEL`（以及需要时的 `_API_KEY`）或 `OPENCODE_MEMORY_REFLECT_MODEL` 后重试。
- 项目记忆在不同路径写法/移动后对不上：优先确认 `<home>/projects.json` 里有该目录映射（OpenCode 插件加载后自动写入）；在 git 仓库内会自动按仓库根 + origin remote 共享；极少数无法解析的映射盘路径会退回字面路径。
