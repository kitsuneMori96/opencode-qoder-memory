# opencode-qoder-memory (v3 极简版)

给 OpenCode 用的本地持久记忆系统，核心离线可用、零运行时依赖（仅 Node 内置模块）：

- **MCP 服务**（`src/server.mjs`，stdio JSON-RPC）：提供 `get_memory` / `search_memory` / `save_memory` / `delete_memory` 四个工具（旧 PascalCase 名保留为兼容别名），并把简短读写原则作为 MCP `instructions` 注入。
- **OpenCode 插件**（`plugin/index.js` → `src/plugin.mjs`）：`context` hook 只注入一份紧凑、稳定的记忆概览（按 global/project 列标题）；不往 user 消息贴任何动态召回，正文由模型按需调用工具读取；不再有自动反思 LLM。
- **存储**：SQLite（`node:sqlite`，WAL + FTS5，中文双字切分）为唯一事实源；不自动写 Markdown 镜像，需要时用 CLI `export` 按需导出。
- **管理 Web**（`src/web.mjs` + `web/`）：本地浏览器管理台，可视化查看插件 / MCP 运行状态与记忆统计，并直接增删改、置顶记忆。

## 数据模型与工具

`memories` 表只保留：

`id / scope(global|project) / scope_key / title / content / keywords / source(user|auto) / pinned / search_text / created_at / updated_at`

`pinned=1` 表示「规则/偏好」类记忆，始终进入概览；参考资料保持 0。

`kv` 表仅存概览版本号。

- `get_memory(titles)`（Code Mode：`await tools.memory.get_memory({ titles })`）：按精确标题读取正文（大小写不敏感，1–5 个）。
- `search_memory(query)`（Code Mode：`await tools.memory.search_memory({ query })`）：一句完整的主题描述。查询先过滤问句虚词（`怎么/什么/如何/怎么办` 等）与孤立单字，避免「记忆怎么写」这类标题被问句误命中；FTS5 召回后，标题/关键词命中的记忆优先于仅正文命中；在相关度相同或接近时，历史使用热度（读取 × 3 + 搜索命中 × 2，不含仅暴露）作为有上限的加权参与排序，不会压过更相关的字段命中；仅当没有字段命中时才用正文结果，并按 bm25 归一化分数 + 使用热度排序，裁掉与最佳命中 bm25 分数差距过大的弱尾，避免把无关长正文塞进上下文；默认返回最多 3 条正文。
- `save_memory(id?, title, content, keywords?, scope?, source?, pinned?)`：无 `id` 创建，有 `id` 更新（部分字段更新）；`scope` 默认 `project`，仅创建时可设，创建后不可移动；`source` 默认 `auto`；`pinned=true` 表示始终出现在概览。
- `delete_memory(id)`：按 id 删除。提示词约束只在用户要求或记录明确过时/冲突时使用。

不再包含：类目体系、`usage_scenario`、短期摘要、`session_reflections`、embeddings / 向量检索、自动 Markdown 镜像、自动反思 LLM、`UpdateMemory` 的 `action/append` 分支、`source=user` 写入保护状态机。

## 目录结构

```
src/
  text.mjs         CJK 双字切分、查询构造
  store.mjs        SQLite schema、CRUD、FTS 检索、v2→v3 自动迁移、scope 解析
  contract.mjs     工具 JSON Schema、instructions、概览/结果/注入渲染
  server.mjs       MCP stdio 服务
  plugin.mjs       OpenCode V2 插件（常驻系统概览注入 + 运行状态上报）
  cli.mjs          本地管理/调试 CLI
  web.mjs          本地管理 Web HTTP 服务（仅 Node 内置模块）
web/               管理台静态页面（index.html / app.js / style.css，无外部依赖）
plugin/index.js    OpenCode 插件目录入口
test/              node:test 测试（store / MCP stdio / plugin / web）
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
- 四个工具 schema 合计约 0.95k 字符：去掉 annotations、`maxItems`、`anyOf` 与参数级 description，必要约束（按 id 更新、默认 scope/source、pinned）压进一句工具描述。
- 固定开销合计约 1.03k 字符（测试预算上限 1,100）；加上 `<memory_overview>` 系统块（默认预算 1,600 字符），对话起始固定注入约 2.6k 字符，且不随记忆数量无限增长。

## 注入策略（`src/plugin.mjs`）

- **常驻系统块（唯一注入）**：每次请求推入字节级稳定的 `<memory_overview>` 块，内含 `Memory overview` + 一行 Code Mode 精确调用示例（`tools.memory.search_memory` 等，避免模型写成 `memory.search_memory`）+ `Global (显示数/总数):` + `Project (...):` 标题列表。概览总预算默认 1,600 字符（`OPENCODE_MEMORY_OVERVIEW_BUDGET`），每 scope 条数上限默认 100；`pinned` 记忆（行为规则/偏好）永远列出且不占预算，其余参考类记忆按使用热度（读取 × 3 + 搜索命中 × 2，不含暴露；同分按更新时间）排序后填满预算，展示不下的由 `search_memory` 按需检索，`(显示数/总数)` 会提示还有未列出的条目。project scope 最多占预算的 35%，避免项目记忆挤掉全局规则。不带项目路径、正文、元信息或统计说明。仅在新用户回合且概览版本变化时重建，工具循环中途不变，保持 prompt cache 命中。
- **设计假设**：记忆标题写成自包含的规则/触发场景摘要（如「回复一律用中文」「改完代码即提交并推送」），因此完整标题列表本身就能让模型判断哪些规则当下适用、哪些主题需要进一步读取；正文只在模型调用 `get_memory`（精确标题）或 `search_memory`（主题检索）时进入上下文。
- **不改写消息**：不向 user/assistant 消息追加任何内容，不做按轮动态召回，避免无关旧记忆被塞进每轮上下文。
- **防重复**：系统块带 `metadata.opencodeMemory = "system"`，推入前先移除旧副本；若 system 已含相同概览则跳过。
- **压缩后**（`compaction` hook）重置会话注入状态。

## 整理子代理（memory-curator）

日常 MCP 的 `instructions`、工具 schema 与概览注入**不包含**整理提示词。整理提示词单独放在 `agents/memory-curator.md`，作为 OpenCode 的 global subagent 使用：

```bash
mkdir -p ~/.config/opencode/agents
cp agents/memory-curator.md ~/.config/opencode/agents/memory-curator.md
```

- 它是 `mode: subagent` 的独立代理，`description` 只说明用途，不承担触发逻辑。插件在后台检测到记忆库膨胀（概览隐藏条目合计 ≥ `OPENCODE_MEMORY_TIDY_HIDDEN` 默认 20，或 global / project 任一 scope 的 pinned > `OPENCODE_MEMORY_TIDY_PINNED` 默认 50）时，才会在 `<memory_overview>` 末尾追加一行 `Note: ...; spawn memory-curator subagent to tidy.` 发给主会话；日常概览中没有这条提示。global 与当前 project 的健康检查、整理标准相同。
- 子代理在干净的子会话中独立工作：用 CLI `list` / `export` 清点全量记忆（含 `pinned` 字段），用 MCP 工具读写；按「合并优先、删除谨慎、`source=user` 不削弱、核实后再改」的规则整理，并输出改动清单与待确认项。
- 禁止修改数据库文件、源码、配置与项目文件；每轮最多改动约 20 条。

## 管理 Web 与运行状态

```bash
# 推荐：包装脚本自动设置环境变量并以仓库目录作为 project scope
scripts\start-web.cmd
pwsh -File scripts/start-web.ps1
# 或手动指定
npm run web -- --project D:/Download/Code/Opencode-qoderMemory --port 8788
node src/cli.mjs web --project D:/Download/Code/Opencode-qoderMemory --port 8788
```

包装脚本默认设置（已有同名环境变量时不覆盖）：

| 变量 | 默认值 |
| --- | --- |
| `OPENCODE_MEMORY_HOME` | `%USERPROFILE%\.local\share\opencode\memory` |
| `OPENCODE_MEMORY_PROJECT` | 仓库根目录 |
| `OPENCODE_MEMORY_WEB_HOST` | `127.0.0.1` |
| `OPENCODE_MEMORY_WEB_PORT` | `8788` |

`scripts\start-web.cmd --port 9000` 或 `pwsh -File scripts/start-web.ps1 -Port 9000` 会覆盖默认端口（ps1 还支持 `-Project`、`-MemoryHome`、`-BindHost`）。直接把 `OPENCODE_MEMORY_WEB_PORT`、`OPENCODE_MEMORY_WEB_HOST`、`OPENCODE_MEMORY_PROJECT`、`OPENCODE_MEMORY_HOME` 设为系统/会话环境变量后，`node src/web.mjs` 与 `node src/cli.mjs web` 也会读取。

打开 `http://127.0.0.1:8788/`。默认只监听本机回环地址，管理台**无登录鉴权**，不要绑定到公网或不可信网络；写接口只接受 `application/json` 且校验同源 `Origin`。

**页面能做什么**

- **判断插件运行状态**：顶部三张状态卡——OpenCode 插件、MCP 服务、概览注入。
  - 插件：是否活跃（按最后 `context` hook 时间判断）、注入次数 / 会话数 / 错误数、最后注入的概览版本是否与数据库当前版本一致（不一致说明要等下一用户回合刷新，或插件未运行）。
  - MCP：启动时间、最后工具调用与工具名、各工具累计调用次数、错误与最近错误。
  - 概览：显示数 / 总数、未列出（被预算或条数上限隐藏）数量、pinned 分布、是否触发整理阈值。
- **统计**：记忆总数 / 全局与项目分布 / pinned / `user` 与 `auto` 来源 / 正文规模 / DB 大小 / 最近 7 天更新数 / 已读取记忆数与读取次数 / 只看未取与零命中搜索数。
- **切换项目**：顶部「项目」是带搜索的选择器，列出 OpenCode 项目库（`opencode.db` 的 `project` 表）中的全部项目，并合并 `projects.json` 与数据库中出现过的 project scope；显示项目名/目录、project 记忆条数、最近活动与归档标记，当前项目排最前，其次是有记忆的项目与最近活跃项目。支持输入名称/路径/ID 过滤、`↑↓` 移动、`Enter` 切换、`Esc` 关闭；选择后整个管理台切换到该项目的 project scope（筛选、统计、概览注入、新建记忆的默认 scope 都跟随），选择记录保存在浏览器 `localStorage`；也可在右侧「项目」标签页点击「切换到此项目」。
- **参与管理**：搜索与按 scope / source / pinned / 使用状态（已读取正文、只看未取、仅搜索命中、从未读取）筛选，按使用热度 / 最近更新 / 最近使用 / 读取次数 / 标题 / 正文长度排序；列表条目显示「常用 / 已读取 / 只看未取 / 仅搜索命中 / 未使用」徽标及暴露 / 读取 / 搜索命中次数；点击条目或「新建记忆」打开编辑抽屉，修改标题、关键词、正文、来源、置顶状态、scope，或删除记忆；Scope 是与顶部项目选择器同款的搜索选择器，列出 `global` 与全部 project，支持按名称/路径/ID 过滤、`↑↓`/`Enter`/`Esc`，可在 `global` 和任意项目之间移动（新建也可直接选目标；移动后立即更新归属与概览版本；目标 scope 已有同名记忆时会拒绝）。置顶/取消置顶即时生效并递增概览版本。
- **旁栏**：`注入概览` 查看实际注入的 `<memory_overview>` 原文；`记忆使用` 查看暴露→读取→搜索命中的漏斗、使用最多的记忆、只看未取、仅搜索命中（未进概览）、最近搜索记录与零命中查询；`运行状态` 查看 `runtime_status` 原始 JSON；`项目` 查看 `projects.json` 映射；`调试日志` 查看 `debug.log` 末尾。
- 页面每 15 秒自动刷新状态。

**运行状态如何记录**

记忆库新增 `runtime_status(component PRIMARY KEY, data JSON, updated_at)` 表（与 `memories` 同一个 SQLite，WAL 并发安全）：

- `plugin`：插件 `setup` 时写入启动记录；每次 `context` hook 更新 `lastHookAt` / `hooks`（最多每 15 秒落盘一次）；每次请求实际把概览挂入 `system`（含复用缓存与 tool-loop 重复请求）都会立即累加 `injections` 并更新 `lastInjectAt` / `lastOverviewVersion`，没有 `system` 数组时不计数；异常记 `errors` / `lastError`。
- `mcp`：stdio 服务启动时只刷新 `startedAt` / `pid`，调用计数与最后调用跨进程保留（新会话启动不会清零）；每次 `tools/call` 立即更新 `lastCallAt` / `lastTool` / `calls.byTool` / `errors`。
- 升级代码后需要 `opencode reload`（或重连 MCP）才会开始写入运行状态；在此之前管理台显示「未检测到上报」。

**记忆使用如何统计**（与 `memories` 同一个 SQLite）：

- `memory_usage` / `memory_usage_sessions`：按记忆聚合的 `exposed_count`（暴露）/ `retrieved_count`（读取正文）/ `search_hit_count`（其中 `search_memory` 命中）/ `last_used_at`，以及按会话去重的次数；`exposed_last_at` / `retrieved_last_at` 记录最近时间。`active_sessions` 由插件在 `context` hook 记录最近活跃会话，供不带 session id 的 MCP 工具调用归属（同项目优先，近似时间窗口）。
- `memory_search_log`：每次 `search_memory` 的查询、命中数与返回的记忆 id（含零命中），用于反推关键词缺口。
- **暴露**：插件在每次请求实际把概览挂入 `system` 时，按概览里的记忆 id 累加暴露；只看到标题不算使用。
- **读取**：MCP 的 `get_memory` / `search_memory` 成功返回正文时，按返回的记忆 id 累加读取；`search_memory` 同时累加搜索命中并写搜索日志。失败调用与空结果不计读取。
- 使用热度 = `读取 × 3 + 搜索命中 × 2`，仅用于搜索与概览排序；暴露不参与，避免「暴露越多越靠前」的自增强循环。`OPENCODE_MEMORY_USAGE=0` 可关闭插件侧的暴露与活跃会话记录。
- `/api/state` 额外返回 `usage.summary`（总暴露/读取/搜索命中、已读取记忆数、只看未取、从未暴露、仅搜索命中、从未读取、会话数、搜索次数与零命中数）、`usage.recentSearches`（最近 20 条搜索）、每条记忆的 `usage` 与 `usageScore`。
- 尚未实现：回答引用（标题/关键词/正文重合或 LLM 评审）检测、写入/删除生命周期时间线；当前口径只回答「模型有没有看到标题、有没有取回正文、搜索是否命中」。

**HTTP API**（供页面与脚本使用）：

所有接口都接受 `?project=<项目选择>`（也可用请求头 `X-Memory-Project`），值为 `id:<projectId>`、`projectId`、项目目录路径或 project scope key；省略时使用启动时的默认项目。未知项目返回 400。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 全量状态：统计、健康判断、运行时、项目列表、调试日志、全部可见记忆正文及 `usage` / 每条记忆的 `usage` |
| POST | `/api/memories` | 新建记忆（`title`/`content`/`keywords`/`scope`/`scopeKey`/`source`/`pinned`；`scope=project` 时默认当前项目，可用 `scopeKey` 指定任意项目） |
| PUT | `/api/memories/:id` | 更新选中项目可见的记忆（`title`/`content`/`keywords`/`scope`/`scopeKey`/`source`/`pinned`，部分字段；`scope=project` 时 `scopeKey` 可指定任意项目，缺省为当前项目） |
| DELETE | `/api/memories/:id` | 删除选中项目可见的记忆 |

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
| `OPENCODE_DB_PATH` | `<home>/../opencode.db` | OpenCode 项目库；管理 Web 读取 `project` 表列出全部项目 |
| `OPENCODE_MEMORY_PROJECT` | `process.cwd()`（插件用 `ctx.location.directory`） | project scope 对应目录 |
| `OPENCODE_MEMORY_PROJECT_KEY` | 空 | 直接指定 project scope key |
| `OPENCODE_MEMORY_OVERVIEW_LIMIT` | `100` | 每个 scope 概览最多列出的非 pinned 条数 |
| `OPENCODE_MEMORY_OVERVIEW_BUDGET` | `1600` | 概览标题的字符预算（pinned 条目不占预算） |
| `OPENCODE_MEMORY_TIDY_HIDDEN` | `20` | 隐藏条目达到该数量时在概览末尾提示整理 |
| `OPENCODE_MEMORY_TIDY_PINNED` | `50` | 任一 scope 的 pinned 超过该数量时在概览末尾提示整理 |
| `OPENCODE_MEMORY_DEBUG` | 关 | 插件把调试日志写入 `<home>/debug.log` |
| `OPENCODE_MEMORY_DEBUG_FILE` | `<home>/debug.log` | 调试日志路径 |
| `OPENCODE_MEMORY_WEB_HOST` | `127.0.0.1` | 管理 Web 监听地址 |
| `OPENCODE_MEMORY_WEB_PORT` | `8788` | 管理 Web 监听端口 |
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
node src/cli.mjs web [--project <dir>] [--port 8788] [--host 127.0.0.1]
```

## 测试

```bash
npm test
```

- `test/store.test.mjs`：分词、CRUD、scope 隔离、标题唯一、软限制、FTS 检索与字段优先排序、概览截断、v2→v3 迁移（备份/保留核心字段/删除旧表与旧列/旧镜像改名）、使用统计（暴露/读取/搜索/会话/零命中）、使用热度参与搜索与概览排序。
- `test/mcp.test.mjs`：真实子进程 stdio 端到端（`initialize`/`tools/list`/`tools/call`、未知方法 `-32601`）、固定提示预算、`executeTool` 错误参数、读取与搜索使用遥测及会话归属。
- `test/plugin.test.mjs`：概览系统块字节级稳定、不改写 user 消息、不自动注入正文、去重、概览刷新、压缩重置、插件运行状态上报、每次请求的概览暴露记录（不把暴露算作读取）。
- `test/web.test.mjs`：管理台静态资源、`/api/state` 快照与统计、记忆增删改与置顶、CSRF/错误请求拒绝、插件与 MCP 运行状态健康判断、记忆使用统计与最近搜索。
