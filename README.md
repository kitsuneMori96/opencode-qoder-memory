# opencode-qoder-memory (v3 极简版)

给 OpenCode 用的本地持久记忆系统，核心离线可用、零运行时依赖（仅 Node 内置模块）：

- **MCP 服务**（`src/server.mjs`，stdio JSON-RPC）：提供 `GetMemory` / `SearchMemory` / `SaveMemory` / `DeleteMemory` 四个工具，并把简短读写原则作为 MCP `instructions` 注入。
- **OpenCode 插件**（`plugin/index.js` → `src/plugin.mjs`）：`context` hook 注入一份紧凑的记忆概览（按 global/project 列标题），并把每轮相关记忆贴在当前 user 消息末尾；不再有自动反思 LLM。
- **存储**：SQLite（`node:sqlite`，WAL + FTS5，中文双字切分）为唯一事实源；不自动写 Markdown 镜像，需要时用 CLI `export` 按需导出。

## 数据模型与工具

`memories` 表只保留：

`id / scope(global|project) / scope_key / title / content / keywords / source(user|auto) / search_text / created_at / updated_at`

`kv` 表仅存概览版本号。

- `GetMemory(titles)`：按精确标题读取正文（大小写不敏感，1–5 个）。
- `SearchMemory(query)`：一句完整的主题描述，FTS5 返回最多 5 条正文。
- `SaveMemory(id?, title, content, keywords?, scope?, source?)`：无 `id` 创建，有 `id` 更新（部分字段更新）；`scope` 默认 `project`，仅创建时可设，创建后不可移动；`source` 默认 `auto`。
- `DeleteMemory(id)`：按 id 删除。提示词约束只在用户要求或记录明确过时/冲突时使用。

不再包含：类目体系、`usage_scenario`、短期摘要、`session_reflections`、embeddings / 向量检索、自动 Markdown 镜像、自动反思 LLM、`UpdateMemory` 的 `action/append` 分支、`source=user` 写入保护状态机。

## 目录结构

```
src/
  text.mjs         CJK 双字切分、查询构造
  store.mjs        SQLite schema、CRUD、FTS 检索、v2→v3 自动迁移、scope 解析
  contract.mjs     工具 JSON Schema、instructions、概览/结果/注入渲染
  server.mjs       MCP stdio 服务
  plugin.mjs       OpenCode V2 插件（概览 + 按轮召回注入）
  cli.mjs          本地管理/调试 CLI
plugin/index.js    OpenCode 插件目录入口
test/              node:test 测试（store / MCP stdio / plugin）
```

## 安装与注册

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

- 插件必须指向 `plugin` 目录（或 `plugin/index.js`），不要指向仓库根目录。
- 修改配置或代码后执行 `opencode reload`（或让 OpenCode 热重载）；日志里应出现 `mcp connected server=memory tools=4`。

## 固定提示词

- `instructions` 仅一句（87 字符）：告知模型有持久记忆系统及其 global/project 划分，读写方式由工具描述自然表达。
- 四个工具 schema 合计约 1.24k 字符，参数描述只保留默认值等必要信息。
- 固定开销合计约 1.32k 字符（测试预算上限 1,400）。

## 注入策略（`src/plugin.mjs`）

- **常驻系统块**：每次请求推入字节级稳定的 `<memory_overview>` 块（无外层包裹），内含 `Memory overview` + `Global (显示数/总数):` + `Project (...):` 标题列表，默认每 scope 最多 20 条；不再带项目路径与冗长统计说明。仅在新用户回合且概览版本变化时重建，工具循环中途不变，保持 prompt cache 命中。
- **防重复**：系统块带 `metadata.opencodeMemory = "system"`，推入前先移除旧副本；若 system 已含相同概览则跳过。
- **按轮召回**：每个新用户回合用最新用户消息做标题/关键词限定检索（`titleOnly`，需共享至少 2 个词元，或单个词元覆盖标题 ≥20%，避免正文泛词与单个泛词误召回），最多取 2 条；每条只注入 `### 标题 [id]` + 围绕命中词的片段（截断到 600 字符），不再带 scope/source/keywords 元信息与外层包裹提示。以 `<!-- opencode-memory:recall -->` 标记贴到该回合最后一条 user 消息末尾（只作用于发往模型的临时消息，不写入持久历史）；同一回合复用，不跨回合累加。需要完整正文时模型会调用 `GetMemory`。
- **压缩后**（`compaction` hook）重置会话注入状态。

## 存储与迁移

- 默认根目录：`~/.local/share/opencode/memory`（`OPENCODE_MEMORY_HOME` 覆盖）。
- project scope key 优先级：
  1. `OPENCODE_MEMORY_PROJECT_KEY` 显式覆盖；
  2. OpenCode `project.id`（`id:<project.id>`，插件写 `<home>/projects.json` 目录映射，MCP/CLI 查映射并懒刷新）；
  3. git 仓库根 + origin remote（`git:<sha1前16位>`）；
  4. 目录 `realpath`。
- **v2 → v3 自动迁移**：首次用新版打开旧库时：
  1. 先用 `VACUUM INTO` 把旧库完整备份为 `<home>/memory.db.bak-v2-<时间>`；
  2. 只迁移 `status='active'` 的记忆，保留 `id/scope/scope_key/title/content/keywords/source/created_at/updated_at`；
  3. 删除旧字段 `category/usage_scenario/status/access_count` 等，删除旧表 `short_term_memories/short_term_fts/memory_vectors/session_reflections`；
  4. 旧 `files/` 镜像目录改名为 `files.bak-v2-<时间>` 留档，不再自动维护；
  5. 重建 FTS 索引与新 schema。迁移失败会回滚事务，旧库备份仍在。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `OPENCODE_MEMORY_HOME` | `~/.local/share/opencode/memory` | 存储根目录 |
| `OPENCODE_MEMORY_DATABASE_PATH` | `<home>/memory.db` | DB 路径覆盖 |
| `OPENCODE_MEMORY_PROJECT` | `process.cwd()`（插件用 `ctx.location.directory`） | project scope 对应目录 |
| `OPENCODE_MEMORY_PROJECT_KEY` | 空 | 直接指定 project scope key |
| `OPENCODE_MEMORY_OVERVIEW_LIMIT` | `20` | 每个 scope 概览最多列出的条数 |
| `OPENCODE_MEMORY_DEBUG` | 关 | 插件把调试日志写入 `<home>/debug.log` |
| `OPENCODE_MEMORY_DEBUG_FILE` | `<home>/debug.log` | 调试日志路径 |
| `OPENCODE_MEMORY_INJECT` | `1` | 插件是否注入上下文 |
| `OPENCODE_MEMORY_ENABLED` | `1` | 插件总开关 |

## CLI

```bash
node src/cli.mjs stats
node src/cli.mjs overview [--project <dir>]
node src/cli.mjs instructions
node src/cli.mjs list
node src/cli.mjs search "部署时必须先关闭哪个服务"
node src/cli.mjs get "部署注意事项"
node src/cli.mjs add "标题" "正文" --keywords "部署, 发布" --scope project --source user
node src/cli.mjs delete <id>
node src/cli.mjs export [--out <dir>]
node src/cli.mjs reindex
node src/cli.mjs path
```

## 测试

```bash
npm test
```

- `test/store.test.mjs`：分词、CRUD、scope 隔离、标题唯一、软限制、FTS 检索、概览截断、v2→v3 迁移（备份/保留核心字段/删除旧表与旧列/旧镜像改名）。
- `test/mcp.test.mjs`：真实子进程 stdio 端到端（`initialize`/`tools/list`/`tools/call`、未知方法 `-32601`）、固定提示预算、`executeTool` 错误参数。
- `test/plugin.test.mjs`：系统块字节级稳定、按轮召回贴在 user 消息、弱相关内容不召回、去重、概览刷新、压缩重置。
