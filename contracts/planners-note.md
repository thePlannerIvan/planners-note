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
| `notes.json` | `planners-note-notes/1` | 批注抽屉草稿、已提交及重开记录 |
| `tasks.json` | `planners-note-tasks/1` | 统一待办任务队列（`cmdk` / `notes` / `flag_verify`） |
| `lease.json` | `planners-note-lease/1` | 当前唯一活跃会话租约与 `waiter` 在线状态 |
| `lease-history.json` | `planners-note-lease/1` | 已失效（`superseded`）会话审计记录（上限 64 条） |
| `history/` | `planners-note-history/1` | 落盘前全文版本快照目录（上限 50 份） |
| `write.lock/` | — | 跨进程目录互斥写锁（内含 `owner.json`） |

## 3. CLI 统一入口（`scripts/planners-note.mjs`）

| 子命令 | 用途 |
|---|---|
| `open` | 启动本地 HTTP + SSE 编辑服务（标签页断连宽限后自动退出） |
| `surface` | 生成 `.planners-note/<bucket>/` 下的 `review-surface.json`、`binding.json` 与 `index.html` |
| `wait` | 事件驱动等待任务到达或租约被接管（`fs.watch` + 5s 兜底） |
| `suggest` | 向 `suggestions.json` 推送 `replace` / `flag` 建议（不改磁盘 `.md`） |
| `tasks` | 列出、领取（`--take` / `--claim`）或完结（`--complete`）`tasks.json` 任务 |
| `validate-assets` | 校验同级 `doc-assets/1` 清单（`<doc>.assets.json`）与正文图片、磁盘字节一致性 |
| `command` | 实现 `review-backend/1` 后端执行（`--command-json` 或常驻 `--worker-stdio` NDJSON） |

## 4. 命令后端与模型隔离（`review-backend.json`）

`review-backend.json` 声明 `backend_id: "planners-note/1"`、`worker_stdio: true` 与 `model_only_routes: ["claim", "complete", "suggest"]`。

- **浏览器可用路由**：`open`、`doc`、`lease`、`heartbeat`、`sync`、`suggestions`、`suggest_decide`、`decide`、`suggest_accept_all`、`accept_all`、`cmdk`、`flags_verify`、`notes`、`note_add`、`note_delete`、`note_reopen`、`note_submit`、`tasks`、`history`、`restore`、`asset_upload`。
- **仅限模型路由（`--browser` 拒绝）**：`claim`、`complete`、`suggest`。

## 5. 本地 HTTP + SSE 路由（`scripts/lib/server.mjs`）

- **页面与静态资源**：`GET /`、`GET /index.html`、外壳静态资源（`*.js` / `*.css` / `*.svg`）及图片资源 `GET /asset`（`?path=...`，仅白名单图片 MIME，SVG 附加 `Content-Security-Policy: sandbox; script-src 'none'`）。
- **实时事件流**：`GET /api/events` 推送 `connected`、`file_changed`、`suggestions_updated`、`tasks_updated`、`lease_updated`、`notes_updated`。
- **文档与状态**：`GET /api/doc`、`GET /api/lease`、`GET /api/suggestions`、`GET /api/notes`、`GET /api/tasks`、`GET /api/history`。
- **写操作（全部校验同源、`application/json` 与活跃租约）**：`POST /api/lease/heartbeat`、`POST /api/sync`、`POST /api/suggest/decide`、`POST /api/suggest/accept-all`、`POST /api/cmdk`、`POST /api/flags/verify`、`POST /api/note`、`POST /api/note/delete`、`POST /api/note/reopen`、`POST /api/note/submit`、`POST /api/history/restore`、`POST /api/assets/upload`。

## 6. 建议与图片资产结构

- **`suggestion` 对象**：`id`、`kind`（`replace | flag`）、`source`（`agent | cmdk | editor | protocol | external`）、`anchor`（`{ headingPath, exact, prefix, suffix, blockHash }`）、`replacement`（`replace` 为字符串，纯删除为空串）、`reason`、`severity`（`high | medium | low | null`）、`verifyHint`、`status`（`pending | accepted | rejected | checked | stale`）。
- **上传与 `doc-assets/1`**：前端贴图/拖图通过 `asset_upload` 或 `/api/assets/upload` 校验文件真实字节签名（magic bytes）后写入 `<doc-dir>/assets/<YYYYMMDD-HHmmss>-<4hex>.<ext>`（同目录已有图直接复用原相对路径）；下游使用 `validate-assets` 核验 `doc-assets/1` 与正文图片、磁盘字节三边一致。
