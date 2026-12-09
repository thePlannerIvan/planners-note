# `planners-note/1` 运行时与旁路状态契约

单源权威契约，由 `scripts/planners-note.mjs`、`scripts/lib/server.mjs` 与 `review-backend.json` 共同落实，并由 `test/test_contract_sync.mjs` 保持同步校验。

## 1. 核心不变量（Invariants）

- **磁盘`纯净文档`**：原生 `.md` 严格保持标准 Markdown 语法，仅由人类通过本地编辑、同步或显式采纳修订写入；协作状态全部隔离在旁路目录，不污染磁盘正文。
- **协议无关**：`协作内核（Collaboration Kernel）`只解析标准 Markdown（Frontmatter、围栏代码块、ATX 标题、列表、表格、引用、图片），不内嵌任何特定商业提案或体裁规则；`领域协议`由外部业务 CLI 负责校验。
- **单文档单活跃`会话租约（Session Lease）`**：`lease.json` 绑定唯一活跃 `session_id` + `bind_token`，新会话接管时将旧会话记入 `lease-history.json`；所有写操作在 `write.lock/`（`mkdirSync` + `owner.json`）互斥下先校验租约。
- **`三路合并`与有限`版本历史`**：外部修改磁盘 `.md` 时，基于 `baseline.json` 快照按段落执行三路合并，仅同一段落双方冲突时生成 `source: "external"` 的 `replace` 建议；每次落盘写前向 `history/` 归档（上限 50 份）。

## 2. 旁路目录布局（`<doc-dir>/.planners-note/<bucket>/`）

`<bucket>` 为 `<slug>-<sha256(canonicalDocPath).slice(0, 6)>`：

| 路径 | 契约标识 | 职责 |
|---|---|---|
| `binding.json` | `planners-note-surface/1` | `{ contract, doc }`，将 `review-surface.json` 绑定到 `../../<doc>` |
| `review-surface.json` | `review-surface/2.0.0` | DSH 侧栏`审阅面（Review Surface）`声明（`command_backend: "planners-note/1"`） |
| `index.html` | — | 自包含所见即所得`编辑前端（Editor Frontend）`（按内容哈希跳过重复写入） |
| `baseline.json` | `planners-note-baseline/1` | 最多 16 份同步基线快照，供三路合并使用 |
| `suggestions.json` | `planners-note-suggestions/1` | `审阅队列`（`replace` / `flag` 建议与`旁路锚定`信息） |
| `notes.json` | `planners-note-notes/1` | 批注抽屉记录（`draft` 待发 / `submitted` 已派发 / `handled` 已处理，支持撤回重编与删除） |
| `tasks.json` | `planners-note-tasks/1` | 统一待办任务队列（`notes` / `flag_verify`，协议层兼容 `cmdk`） |
| `lease.json` | `planners-note-lease/1` | 当前唯一活跃会话租约与 `waiter` 在线状态 |
| `lease-history.json` | `planners-note-lease/1` | 已失效（`superseded`）会话审计记录（上限 64 条） |
| `history/` | `planners-note-history/1` | 落盘前全文版本快照目录（上限 50 份） |
| `write.lock/` | — | 跨进程目录互斥写锁（内含 `owner.json`） |

## 3. 命令后端与 CLI 分界（`command` 子命令 & `review-backend.json`）

- **模型侧 CLI 子命令**：`open`、`surface`、`wait`、`suggest`、`tasks`、`validate-assets` 归模型直接调用，用途与参数以 [SKILL.md](../SKILL.md) 与 `scripts/planners-note.mjs --help` 为唯一权威，此处不重复缓存。
- **侧栏内部专用 `command` 子命令**：`node scripts/planners-note.mjs command (--command-json | --worker-stdio) [--browser] [--root <dir>]` 仅由 DSH 侧栏宿主经 `planners-review-core` `review-command.mjs` 调度，不向模型暴露。
- **`review-backend.json` 声明**：`backend_id: "planners-note/1"`、`worker_stdio: true`、`model_only_routes: ["claim", "complete", "suggest"]`（浏览器传 `--browser` 时在执行前即拒绝仅限模型路由）。

## 4. 建议与图片资产结构

- **`suggestion` 对象**：`id`、`kind`（`replace | flag`）、`source`（`agent | cmdk | editor | protocol | external`）、`anchor`（`{ headingPath, exact, prefix, suffix, blockHash }`）、`replacement`（`replace` 为字符串，纯删除为空串）、`reason`、`severity`（`high | medium | low | null`）、`verifyHint`、`status`（`pending | accepted | rejected | checked | stale`）。前端在所见即所得文档树内映射不到某条建议时，不将其计入底栏`审阅微条`，而在右栏显式提供后端按 Markdown 偏移直接应用（`suggest_decide` `apply: true`）或忽略兜底。
- **`note` 生命周期联动**：`tasks --complete` 完结 `kind: "notes"` 任务时，同步将关联 `task_id` 的 `submitted` 批注流转为 `handled` 并触发 `notes_updated`；`note_reopen` 可将 `submitted` 或 `handled` 批注重新拉回 `draft` 并解除旧 `task_id`。
- **上传与 `doc-assets/1`**：前端贴图/拖图通过 `asset_upload` 或 `/api/assets/upload` 校验文件真实字节签名（magic bytes）后写入 `<doc-dir>/assets/<YYYYMMDD-HHmmss>-<4hex>.<ext>`（同目录已有图直接复用原相对路径）；下游使用 `validate-assets` 核验 `doc-assets/1` 与正文图片、磁盘字节三边一致。

## 5. 机器同步路由索引（由 `test/test_contract_sync.mjs` 守卫）

> 本节仅保留受 `test/test_contract_sync.mjs` 强制校验的协议符号表，防止代码与契约静默漂移；实现细节以 `scripts/planners-note.mjs` 与 `scripts/lib/server.mjs` 为准。

- **命令后端路由**：浏览器可用 `open`、`doc`、`lease`、`heartbeat`、`sync`、`suggestions`、`suggest_decide`、`decide`、`suggest_accept_all`、`accept_all`、`cmdk`、`flags_verify`、`notes`、`note_add`、`note_delete`、`note_reopen`、`note_submit`、`tasks`、`history`、`restore`、`asset_upload`；仅限模型 `claim`、`complete`、`suggest`。
- **本地 HTTP 路由**（写路由均校验同源、`application/json` 与活跃租约；`/asset` 仅放行白名单图片且 SVG 附 `sandbox; script-src 'none'`）：
  - 页面/资源/SSE：`/`、`/index.html`、`/asset`、`/api/events`（事件：`connected`、`file_changed`、`suggestions_updated`、`tasks_updated`、`lease_updated`、`notes_updated`）
  - 只读状态：`/api/doc`、`/api/lease`、`/api/suggestions`、`/api/notes`、`/api/tasks`、`/api/history`
  - 写操作：`/api/lease/heartbeat`、`/api/sync`、`/api/suggest/decide`、`/api/suggest/accept-all`、`/api/cmdk`、`/api/flags/verify`、`/api/note`、`/api/note/delete`、`/api/note/reopen`、`/api/note/submit`、`/api/history/restore`、`/api/assets/upload`
