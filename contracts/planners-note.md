# `planners-note/1` 运行时与旁路状态契约

单源权威契约，由 `scripts/lib/router.mjs`、`scripts/planners-note.mjs`、`scripts/api.mjs`、`scripts/lib/server.mjs` 与 `review-backend.json` 共同落实，并由 `test/test_contract_sync.mjs` 保持双向同步校验。

## 1. 核心不变量（Invariants）

- **磁盘`纯净文档`**：原生 `.md` 严格保持标准 Markdown 语法，仅由人类通过本地编辑、同步或显式采纳修订写入；协作状态全部隔离在旁路目录，保持磁盘正文纯净。
- **协议无关**：`协作内核（Collaboration Kernel）`仅解析标准 Markdown（Frontmatter、围栏代码块、ATX 标题、列表、表格、引用、图片、参考链接定义），`领域协议`由外部业务 CLI 独立校验。
- **`会话租约（Session Lease）`与`监听在线态（Waiter Presence）`解耦**：
  - `lease.json` 绑定单文档唯一活跃 `session_id` + `bind_token`，绑定后持续有效直至新会话显式接管（无 5 秒伪 TTL），被接管旧会话记入 `lease-history.json`；
  - `presence.json` 独立记录 `wait` 在线态（仅上线/下线真实跃迁写盘并附 PID 存活兜底，与写权鉴权完全解耦；本地 HTTP 服务通过 `fs.watch` 感知变更并在 25 s SSE 保活与 `/api/lease`、`/api/doc` 读取时按需检测 PID 存活，闲置期零 250 ms 轮询）；
  - 离线无归属任务（`session_id: null`）在活跃会话调用 `wait` 或 `tasks --take` 时自动收拢认领，同时严格隔离归属其他会话的任务；本地 `wait` 唤醒时在写锁内直接原子流转 `pending → claimed`（`resumed: false`），启动阻塞前若已存在同会话未完结的 `claimed` 任务则立即浮现续接（`resumed: true`）；
  - 所有写操作在 `write.lock/`（先建含 `owner.json` 的临时目录再原子 `rename`，释放严格校验 `nonce`）互斥下先校验租约。
- **`三路合并`与有限`版本历史`**：外部修改磁盘 `.md` 时，基于 `baseline.json`（128 槽 CAS 索引）按段落执行三路合并，仅同一段落双方冲突或删改冲突时保留块边界并生成 `source: "external"` 的 `replace` 建议；基线不可考时拒绝静默覆盖并返回 `baseline_missing`（HTTP 409，附 `editor_summary` 与 `disk_summary`），供用户显式选择覆盖磁盘（`force: true`）、重新加载磁盘或保留对比（`compare: true`，保持磁盘不覆写并生成 `source: "external"` 逐段对比建议）；每次落盘写前向 `history/`（上限 50 份，纯规范 CAS 瘦元数据指向共享 `blobs/` 对象池）归档。

## 2. 旁路目录布局（`<doc-dir>/.planners-note/<bucket>/`）

`<bucket>` 为 `<slug>-<sha256(canonicalDocPath).slice(0, 6)>`：

| 路径 | 契约标识 | 职责 |
|---|---|---|
| `binding.json` | `planners-note-surface/1` | `{ contract, doc }`，将 `review-surface.json` 绑定到 `../../<doc>` |
| `review-surface.json` | `review-surface/2.0.0` | DSH 侧栏`审阅面（Review Surface）`声明（`command_backend: "planners-note/1"`，声明 `watch: ["suggestions.json", "queue.json", "lease.json", "head.json"]` 驱动侧栏实时同步） |
| `head.json` | `planners-note-head/1` | 旁路历史头节点（记录当前文档 SHA-256、递增序号与最近历史版本标识，随落盘保存、版本恢复及外部源文件变更联动刷新） |
| `index.html` | — | 轻量自包含所见即所得`编辑前端（Editor Frontend）`（按内容哈希跳过重复写入；Mermaid 引擎不内联，按需懒加载） |
| `baseline.json` | `planners-note-baseline/1` | 最多 128 份同步基线 SHA 索引（共享 `blobs/` 对象池），供三路合并使用 |
| `blobs/` | — | 写一次去重的内容寻址对象池（`blobs/<sha256>.md`），供 `baseline.json` 与 `history/` 共享 |
| `suggestions.json` | `planners-note-suggestions/1` | `审阅队列`（`replace` / `flag` 建议与`旁路锚定`信息） |
| `queue.json` | `planners-note-queue/2` | 统一旁路协作队列（单文件原子持久化 `notes` 批注抽屉与 `tasks` 待办任务：`notes` / `flag_verify`） |
| `lease.json` | `planners-note-lease/1` | 当前唯一活跃`会话租约（Session Lease）`归属凭证（持久有效直至被新会话接管，无过期 TTL） |
| `presence.json` | `planners-note-presence/1` | 独立的`监听在线态（Waiter Presence）`（仅 `wait` 上线/下线真实跃迁写盘，附 PID 存活兜底） |
| `lease-history.json` | `planners-note-lease/1` | 已失效（`superseded`）会话审计记录（上限 64 条） |
| `history/` | `planners-note-history/1` | 落盘前版本元数据索引目录（上限 50 份，纯规范 CAS 瘦元数据指向 `blobs/<sha256>.md`） |
| `write.lock/` | — | 纯 Node 原子目录互斥写锁（内含 `owner.json`） |

## 3. 命令后端与 CLI 分界（`command` 子命令 & `review-backend.json`）

- **模型侧 CLI 子命令**：`open`、`surface`、`wait`、`suggest`、`tasks` 归模型直接调用，用途与参数以 [SKILL.md](../SKILL.md) 与 `scripts/planners-note.mjs --help` 为唯一权威。
- **侧栏内部专用 `command` 子命令**：`node scripts/planners-note.mjs command (--command-json | --worker-stdio) [--browser] [--root <dir>]` 仅由 DSH 侧栏宿主经 `planners-review-core` `review-command.mjs` 调度，不向模型暴露。
- **`review-backend.json` 声明**：`backend_id: "planners-note/1"`、`worker_stdio: true`、`model_only_routes: ["claim", "complete", "suggest"]`（浏览器传 `--browser` 时在执行前即拒绝仅限模型路由）、`read_only_commands: { keys: ["route", "op"], values: ["open", "doc", "lease", "suggestions", "notes", "tasks", "history", "mermaid_bundle"] }`（与 `router.mjs` 全部非写路由及别名双向严格一致，保证宿主处于只读状态时仍可读取文档与按需加载图表）。

## 4. 薄公开 ESM 编程接缝（`scripts/api.mjs`）

供 `editor` 等兄弟 Node Skill 与集成测试导入的唯一稳定编程入口（严禁跨仓直接导入 `scripts/lib/*` 内部模块），与 CLI 保持 100% 同构语义、零导入副作用；`pushSuggestions` 与 `buildSurface` 在接口内自保落盘产物完整性与磁盘 `.md` 逐字节零污染，所有任务接口统一接受 `<doc.md>` 或 `<review-surface.json>`：

- **Markdown 与旁路锚定**：`parseDocument`、`maskInlineCodeSpans`、`captureAnchor`、`resolveAnchor`
- **审阅队列与建议**：`pushSuggestions`、`listSuggestions`、`dismissFlags`
- **统一协作队列与任务**：`listTasks`、`takeNextTask`、`claimTask`、`releaseTask`、`cancelTask`、`completeTask`
- **审阅面、会话与本地运行时**：`resolveAmbientSession`、`buildSurface`、`startServer`、`waitForTask`

## 5. 建议、按需 Mermaid、批注锁定与图片资产契约

- **`suggestion` 对象、写盘期严格定位与部分成功批处理**：存储记录包含 `id`、`kind`（`replace | flag`）、`source`（开放 1–64 位可打印非空标签，默认 `"agent"`，仅保留 `"external"` 为内核三路合并/对比冲突标识）、`anchor`（写盘自动捕获完整 `{ headingPath, exact, prefix, suffix, blockHash }`）、`replacement`（`replace` 为字符串，纯删除为空串；`flag` 为 `null`）、`reason`、`detail`（中性可选补充说明，默认空串）、`severity`（`high | medium | low | null`）、`status`（`pending | accepted | rejected | checked | dismissed | stale`）。`suggest` 仅接受规范输入（`--file <json>`、`--json-stdin` 或 `--dismiss <flag-id>`，缺参立即返回 `cli_args` 退出码 `2`；顶层为 `[...]` 或 `{ suggestions?: [...], dismiss?: [...] }`，条目使用扁平字段 `{ exact, replacement?, kind?, reason?, detail?, source?, severity?, nth?, prefix?, suffix?, headingPath?, id?, task_id? }` 及公开 ESM 偏移 `{ from, to }`）；写盘期严格确定性定位（绝不落盘 `stale`），在单次写锁内原子提交全部无歧义合法项与合法 `dismiss` 并内联 `resolved`、省略历史 `suggestions[]`，仅拒绝失配/歧义项并回传行号与最多 10 条候选上下文（全成退出 `0`、`status: "ok"`；部分提交退出 `3`、`status: "partial"`；全拒零写盘退出 `1`、`status: "rejected"`）；三阶模糊定位与 `stale` 兜底严格保留给后续人工改稿的读取期重定位。模型侧清除 `flag` 仅保留单一路径 `suggest --dismiss <flag-id>` / `{ dismiss: [...] }`（浏览器侧保留 `suggest_decide` `decision: "dismiss"` 与 `sync` `suggestion_ops`）。`sync` 支持向后兼容的可选 `suggestion_ops: [{ id, status }]` 在同一次文档写锁内原子完成 `.md` 写盘与建议状态更新（先校验租约与 `baseline_missing`）。前端在所见即所得文档树内映射不到某条建议时，在右栏显式提供后端按 Markdown 偏移直接应用（`suggest_decide` `apply: true`）或忽略兜底。
- **只读命令通道懒加载 Mermaid**：`surface` 始终生成轻量 `index.html`（不内联约 3.5 MiB 图表引擎），本地 HTTP 模式按需拉取 `/mermaid.bundle.js`；DSH 侧栏模式下无论原文既有图表、人类键入 `/mermaid` 还是 Agent 推入含 Mermaid 围栏的 `replace` 建议，前端均经只读无租约命令路由 `mermaid_bundle`（已注册进 `review-backend.json` `read_only_commands.values`，默认返回内存缓存的 `gzip-base64` 载荷稳居 `worker_stdio` 4 MiB 输出上限之内，并提供有界 `utf8-chunk` 回退）按需解压并通过 `blob:` 脚本单例执行，加载或出错后立即 `URL.revokeObjectURL`，无需重建 HTML 或重载侧栏。
- **`note` 分级生命周期联动与崩溃恢复安全阀**：`note_update` 支持原地修改 `draft`（以及关联任务尚处于 `pending` 的 `submitted`）批注正文与时间戳，保持原 ID 与列表顺序；`submitted` 批注在写锁内按统一队列 `queue.json` 关联任务状态分级保护——`pending` 时允许改写、撤回（`note_reopen`）或删除（`note_delete`）并单次原子写盘同步更新/剔除任务条目（空任务自动置为 `cancelled`），进入 `claimed`（含本地 `wait` 原子唤醒认领）后统一拒绝并返回 `note_locked`（HTTP 409）；异常中断时可通过 CLI `tasks --release <id>` / 租约校验路由 `task_release`（`/api/task/release`）将 `claimed` 释放回 `pending` 解锁批注，或经 `tasks --cancel <id>` / `task_cancel`（`/api/task/cancel`）取消 `pending`/`claimed` 任务并将关联 `submitted` 批注无损回退至 `draft`；`tasks` 默认仅返回活跃（`pending`/`claimed`）任务（历史终态需 `--all` 或 `--status`）；`tasks --complete` 完结 `kind: "notes"` 任务时，同一次原子写盘将关联 `task_id` 的 `submitted` 批注流转为 `handled` 并触发 `notes_updated`，此后可自由撤回重编或删除。
- **安全图片上传与服务**：前端贴图/拖图通过 `asset_upload` 或 `/api/assets/upload` 校验文件真实字节签名（magic bytes：PNG、JPEG、GIF、WebP、AVIF、SVG）后写入 `<doc-dir>/assets/<YYYYMMDD-HHmmss>-<4hex>.<ext>`（`source_path` 经规范路径与符号链接真实路径双重解析严格限域在 `<doc-dir>` 内，仅复用同目录合法图，越界一律 `403` / `asset_forbidden` 拒绝）；`/asset` 带缓存安全服务静态图片，附 `x-content-type-options: nosniff`，SVG 附 `sandbox; script-src 'none'` CSP 头。

## 6. 机器同步路由索引（由 `test/test_contract_sync.mjs` 门禁校验）

> 本节保留受 `test/test_contract_sync.mjs` 强制校验的协议符号表，实现细节以共享分发器 `scripts/lib/router.mjs` 及协议适配层 `scripts/planners-note.mjs`、`scripts/lib/server.mjs` 为准。

- **命令后端路由**：浏览器可用 `open`、`doc`、`lease`、`sync`、`suggestions`、`suggest_decide`、`decide`、`suggest_accept_all`、`accept_all`、`flags_verify`、`notes`、`note_add`、`note_update`、`note_delete`、`note_reopen`、`note_submit`、`tasks`、`task_release`、`task_cancel`、`history`、`restore`、`asset_upload`、`mermaid_bundle`；仅限模型 `claim`、`complete`、`suggest`。
- **本地 HTTP 路由**（写路由均校验同源、`application/json` 与活跃租约；`/asset` 仅放行白名单图片且 SVG 附 `sandbox; script-src 'none'`）：
  - 页面/资源/SSE：`/`、`/index.html`、`/asset`、`/api/events`（事件：`connected`、`file_changed`、`suggestions_updated`、`tasks_updated`、`lease_updated`、`notes_updated`）
  - 只读状态：`/api/doc`、`/api/lease`、`/api/suggestions`、`/api/notes`、`/api/tasks`、`/api/history`
  - 写操作：`/api/sync`、`/api/suggest/decide`、`/api/suggest/accept-all`、`/api/flags/verify`、`/api/note`、`/api/note/update`、`/api/note/delete`、`/api/note/reopen`、`/api/note/submit`、`/api/task/release`、`/api/task/cancel`、`/api/history/restore`、`/api/assets/upload`
