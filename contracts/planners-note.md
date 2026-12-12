# `planners-note/1` 运行时与旁路状态契约

单源权威契约，由 `scripts/lib/router.mjs`、`scripts/planners-note.mjs`、`scripts/lib/server.mjs` 与 `review-backend.json` 共同落实，并由 `test/test_contract_sync.mjs` 保持同步校验。

## 1. 核心不变量（Invariants）

- **磁盘`纯净文档`**：原生 `.md` 严格保持标准 Markdown 语法，仅由人类通过本地编辑、同步或显式采纳修订写入；协作状态全部隔离在旁路目录，保持磁盘正文纯净。
- **协议无关**：`协作内核（Collaboration Kernel）`仅解析标准 Markdown（Frontmatter、围栏代码块、ATX 标题、列表、表格、引用、图片、参考链接定义），`领域协议`由外部业务 CLI 独立校验。
- **`会话租约（Session Lease）`与`监听在线态（Waiter Presence）`解耦**：
  - `lease.json` 绑定单文档唯一活跃 `session_id` + `bind_token`，绑定后持续有效直至新会话显式接管（无 5 秒伪 TTL），被接管旧会话记入 `lease-history.json`；
  - `presence.json` 独立记录 `wait` 在线态（仅上线/下线真实跃迁写盘并附 PID 存活兜底，与写权鉴权完全解耦；`heartbeat` 路由在归属与在线态未变时零磁盘写入、零事件广播）；
  - 离线无归属任务（`session_id: null`）在活跃会话调用 `wait` 或 `tasks --take` 时自动收拢认领，同时严格隔离归属其他会话的任务；
  - 所有写操作在 `write.lock/`（先建含 `owner.json` 的临时目录再原子 `rename`，释放严格校验 `nonce`）互斥下先校验租约。
- **`三路合并`与有限`版本历史`**：外部修改磁盘 `.md` 时，基于 `baseline.json`（128 槽 CAS 索引）按段落执行三路合并，仅同一段落双方冲突或删改冲突时保留块边界并生成 `source: "external"` 的 `replace` 建议；基线不可考时拒绝静默覆盖并返回 `baseline_missing`（HTTP 409，附 `editor_summary` 与 `disk_summary`），供用户显式选择覆盖磁盘（`force: true`）、重新加载磁盘或保留对比（`compare: true`，保持磁盘不覆写并生成 `source: "external"` 逐段对比建议）；每次落盘写前向 `history/`（上限 50 份，与基线共享 `blobs/` 对象池，下次写入自动将旧版内联历史迁移至 CAS）归档。

## 2. 旁路目录布局（`<doc-dir>/.planners-note/<bucket>/`）

`<bucket>` 为 `<slug>-<sha256(canonicalDocPath).slice(0, 6)>`：

| 路径 | 契约标识 | 职责 |
|---|---|---|
| `binding.json` | `planners-note-surface/1` | `{ contract, doc, mermaid_inlined }`，将 `review-surface.json` 绑定到 `../../<doc>` 并标记审阅面是否已内联 Mermaid 引擎 |
| `review-surface.json` | `review-surface/2.0.0` | DSH 侧栏`审阅面（Review Surface）`声明（`command_backend: "planners-note/1"`，声明 `watch: ["suggestions.json", "tasks.json", "notes.json", "lease.json", "head.json"]` 驱动侧栏实时同步） |
| `head.json` | `planners-note-head/1` | 旁路历史头节点（记录当前文档 SHA-256、递增序号与最近历史版本标识，随落盘保存、版本恢复及外部源文件变更联动刷新） |
| `index.html` | — | 自包含所见即所得`编辑前端（Editor Frontend）`（按内容哈希跳过重复写入；通过 `<meta name="planners-note-mermaid" content="inlined\|omitted">` 声明 Mermaid 打包态） |
| `baseline.json` | `planners-note-baseline/1` | 最多 128 份同步基线 SHA 索引（共享 `blobs/` 对象池），供三路合并使用 |
| `blobs/` | — | 写一次去重的内容寻址对象池（`blobs/<sha256>.md`），供 `baseline.json` 与 `history/` 共享 |
| `suggestions.json` | `planners-note-suggestions/1` | `审阅队列`（`replace` / `flag` 建议与`旁路锚定`信息） |
| `notes.json` | `planners-note-notes/1` | 批注抽屉记录（`draft` 待发 / `submitted` 已派发 / `handled` 已处理，支持原地编辑、撤回重编与删除） |
| `tasks.json` | `planners-note-tasks/1` | 统一待办任务队列（`notes` / `flag_verify`；仅对历史队列既有 `kind: "cmdk"` 条目保留只读容错，对应写入路径已退役） |
| `lease.json` | `planners-note-lease/1` | 当前唯一活跃`会话租约（Session Lease）`归属凭证（持久有效直至被新会话接管，无过期 TTL） |
| `presence.json` | `planners-note-presence/1` | 独立的`监听在线态（Waiter Presence）`（仅 `wait` 上线/下线真实跃迁写盘，附 PID 存活兜底） |
| `lease-history.json` | `planners-note-lease/1` | 已失效（`superseded`）会话审计记录（上限 64 条） |
| `history/` | `planners-note-history/1` | 落盘前版本元数据索引目录（上限 50 份，指向 `blobs/`，无感兼容旧内联文件） |
| `write.lock/` | — | 纯 Node 原子目录互斥写锁（内含 `owner.json`） |

## 3. 命令后端与 CLI 分界（`command` 子命令 & `review-backend.json`）

- **模型侧 CLI 子命令**：`open`、`surface`、`wait`、`suggest`、`tasks`、`validate-assets` 归模型直接调用，用途与参数以 [SKILL.md](../SKILL.md) 与 `scripts/planners-note.mjs --help` 为唯一权威。
- **侧栏内部专用 `command` 子命令**：`node scripts/planners-note.mjs command (--command-json | --worker-stdio) [--browser] [--root <dir>]` 仅由 DSH 侧栏宿主经 `planners-review-core` `review-command.mjs` 调度，不向模型暴露。
- **`review-backend.json` 声明**：`backend_id: "planners-note/1"`、`worker_stdio: true`、`model_only_routes: ["claim", "complete", "suggest"]`（浏览器传 `--browser` 时在执行前即拒绝仅限模型路由）。

## 4. 建议、按需 Mermaid、批注锁定与图片资产契约

- **`suggestion` 对象与原子落盘**：`id`、`kind`（`replace | flag`）、`source`（`agent | editor | protocol | external`）、`anchor`（`{ headingPath, exact, prefix, suffix, blockHash }`）、`replacement`（`replace` 为字符串，纯删除为空串）、`reason`、`severity`（`high | medium | low | null`）、`verifyHint`、`status`（`pending | accepted | rejected | checked | dismissed | stale`）。已核实无误的 `flag` 支持经 `suggest --dismiss <flag-id>`、`tasks --complete <id> --dismiss-flags` 或 `suggest_decide` `decision: "dismiss"` 流转为 `dismissed` 终态并立即熄灭正文高亮。`sync` 支持向后兼容的可选 `suggestion_ops: [{ id, status }]` 在同一次文档写锁内原子完成 `.md` 写盘与建议状态更新（先校验租约与 `baseline_missing`）。前端在所见即所得文档树内映射不到某条建议时，在右栏显式提供后端按 Markdown 偏移直接应用（`suggest_decide` `apply: true`）或忽略兜底。
- **按需 Mermaid 升级回执**：`surface` 默认仅在文档正文或待处理建议含 Mermaid 围栏（或显式传 `--mermaid`）时内联图表引擎；当 `suggest` 向已存在的非 Mermaid DSH 审阅面推入含 Mermaid 围栏的 `replace` 建议时，自动以 `includeMermaid: true` 重建审阅面并在回执附带 `mermaid_upgraded: true`，指示模型立即调用 `review_open` 重载侧栏。
- **`note` 分级生命周期联动**：`note_update` 支持原地修改 `draft`（以及关联任务尚处于 `pending` 的 `submitted`）批注正文与时间戳，保持原 ID 与列表顺序；`submitted` 批注在写锁内按关联 `tasks.json` 状态分级保护——`pending` 时允许改写、撤回（`note_reopen`）或删除（`note_delete`）并同步更新/剔除任务条目（空任务自动置为 `cancelled`），进入 `claimed` 后统一拒绝并返回 `note_locked`（HTTP 409）；`tasks --complete` 完结 `kind: "notes"` 任务时，同步将关联 `task_id` 的 `submitted` 批注流转为 `handled` 并触发 `notes_updated`，此后可自由撤回重编或删除。
- **上传与 `doc-assets/1`**：前端贴图/拖图通过 `asset_upload` 或 `/api/assets/upload` 校验文件真实字节签名（magic bytes）后写入 `<doc-dir>/assets/<YYYYMMDD-HHmmss>-<4hex>.<ext>`（`source_path` 经规范路径与符号链接真实路径双重解析严格限域在 `<doc-dir>` 内，仅复用同目录合法图，越界一律 `403` / `asset_forbidden` 拒绝）；下游使用 `validate-assets` 核验 `doc-assets/1` 与正文图片、磁盘字节三边一致。

## 5. 机器同步路由索引（由 `test/test_contract_sync.mjs` 门禁校验）

> 本节保留受 `test/test_contract_sync.mjs` 强制校验的协议符号表，实现细节以共享分发器 `scripts/lib/router.mjs` 及协议适配层 `scripts/planners-note.mjs`、`scripts/lib/server.mjs` 为准。

- **命令后端路由**：浏览器可用 `open`、`doc`、`lease`、`heartbeat`、`sync`、`suggestions`、`suggest_decide`、`decide`、`suggest_accept_all`、`accept_all`、`flags_verify`、`notes`、`note_add`、`note_update`、`note_delete`、`note_reopen`、`note_submit`、`tasks`、`history`、`restore`、`asset_upload`；仅限模型 `claim`、`complete`、`suggest`。
- **本地 HTTP 路由**（写路由均校验同源、`application/json` 与活跃租约；`/asset` 仅放行白名单图片且 SVG 附 `sandbox; script-src 'none'`）：
  - 页面/资源/SSE：`/`、`/index.html`、`/asset`、`/api/events`（事件：`connected`、`file_changed`、`suggestions_updated`、`tasks_updated`、`lease_updated`、`notes_updated`）
  - 只读状态：`/api/doc`、`/api/lease`、`/api/suggestions`、`/api/notes`、`/api/tasks`、`/api/history`
  - 写操作：`/api/lease/heartbeat`、`/api/sync`、`/api/suggest/decide`、`/api/suggest/accept-all`、`/api/flags/verify`、`/api/note`、`/api/note/update`、`/api/note/delete`、`/api/note/reopen`、`/api/note/submit`、`/api/history/restore`、`/api/assets/upload`
