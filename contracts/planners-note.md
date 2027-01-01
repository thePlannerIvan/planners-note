# `planners-note/1` 运行时与旁路状态契约

单源权威契约，由 `scripts/lib/router.mjs`、`scripts/planners-note.mjs`、`scripts/api.mjs`、`scripts/lib/server.mjs` 与 `review-backend.json` 共同落实，并由 `test/test_contract_sync.mjs` 保持双向同步校验。

## 1. 核心不变量（Invariants）

- **磁盘`纯净文档`**：原生 `.md` 严格保持标准 Markdown 语法，仅由人类通过本地编辑、同步或显式采纳修订写入；协作状态全部隔离在旁路目录，保持磁盘正文纯净。
- **协议无关**：`协作内核（Collaboration Kernel）`仅解析标准 Markdown（Frontmatter、围栏代码块、ATX 标题、列表、表格、引用、图片、参考链接定义），`领域协议`由外部业务 CLI 独立校验。
- **`会话租约（Session Lease）`与`监听在线态（Waiter Presence）`解耦**：
  - `lease.json` 绑定单文档唯一活跃 `session_id` + `bind_token`，绑定后持续有效直至新会话显式接管（无 5 秒伪 TTL），被接管旧会话记入 `lease-history.json`；
  - `presence.json` 独立记录 `wait` 在线态（仅上线/下线真实跃迁写盘并附 PID 存活兜底，与写权鉴权完全解耦；本地 HTTP 服务通过 `fs.watch` 感知变更并在 25 s SSE 保活与 `/api/lease`、`/api/doc` 读取时按需检测 PID 存活，闲置期零 250 ms 轮询）；
  - 原对话主动通知使用 `task.id` 作为 `submissionId`。任务写入时标明 `active_delivery: true`，仅原会话可按号认领与完结。主动批次永不进入备用监听或 `--take`。释放保留原绑定。会话交接只能由用户明确触发。
  - 同会话的备用 `wait` 在锁内认领 `pending → claimed`，重入返回 `resumed: true`。无归属任务（`session_id: null`）只允许明确核对后手动认领。
  - 桌面 CLI 从当前环境解析原会话，ESM 由调用方显式指定 `startServer({docPath, desktop: true})`。本地主动通道从已安装同级 Core 加载，由服务端保存提交快照并查询回执。Dock 从各请求的宿主信封绑定会话，通过桥传递任务号。认领后须以最新可处理条目为准，尊重待领取阶段的撤回。
  - `accepted-unverified` 显示等待确认，只有 `queued` 可显示已进入原对话队列。认领和完结以 Note 业务记录为准。恢复先查原批记录，不能从连接状态推断送达。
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

- **`suggestion` 对象、写盘期严格定位与部分成功批处理**：存储记录包含 `id`、`kind`（`replace | flag`）、`source`（开放 1–64 位可打印非空标签，默认 `"agent"`，仅保留 `"external"` 为内核三路合并/对比冲突标识）、`anchor`（写盘自动捕获完整 `{ headingPath, exact, prefix, suffix, blockHash }`）、`replacement`（`replace` 为字符串，纯删除为空串；`flag` 为 `null`）、`reason`、`detail`（中性可选补充说明，默认空串）、`severity`（`high | medium | low | null`）、`status`（`pending | accepted | rejected | checked | dismissed | stale`）。`suggest` 仅接受规范输入（`--file <json>`、`--json-stdin` 或 `--dismiss <flag-id>`，缺参立即返回 `cli_args` 退出码 `2`；顶层为 `[...]` 或 `{ suggestions?: [...], dismiss?: [...], unresolved?: [...] }`，条目使用扁平字段 `{ exact, replacement?, kind?, reason?, detail?, source?, severity?, nth?, prefix?, suffix?, headingPath?, id?, task_id?, flag_id? }` 及公开 ESM 偏移 `{ from, to }`）；写盘期严格确定性定位（绝不落盘 `stale`），在单次写锁内原子提交全部无歧义合法项与合法 `dismiss` 并内联 `resolved`、省略历史 `suggestions[]`，仅拒绝失配/歧义项并回传行号与最多 10 条候选上下文（全成退出 `0`、`status: "ok"`；部分提交退出 `3`、`status: "partial"`；全拒零写盘退出 `1`、`status: "rejected"`）；三阶模糊定位与 `stale` 兜底严格保留给后续人工改稿的读取期重定位。模型侧清除 `flag` 仅保留单一路径 `suggest --dismiss <flag-id>` / `{ dismiss: [...] }`（浏览器侧保留 `suggest_decide` `decision: "dismiss"` 与 `sync` `suggestion_ops`）。`sync` 支持向后兼容的可选 `suggestion_ops: [{ id, status }]` 在同一次文档写锁内原子完成 `.md` 写盘与建议状态更新（先校验租约与 `baseline_missing`）。前端在所见即所得文档树内映射不到某条建议时，在右栏显式提供后端按 Markdown 偏移直接应用（`suggest_decide` `apply: true`）或忽略兜底。
- **存疑跟进**。命令 `flags_verify` 与 HTTP `POST /api/flags/verify` 接受 `{ ids?: string[] }`。省略 `ids` 时按全部已勾选项处理。持有文档写锁时重验会话、标记类型、勾选状态、唯一原文位置和活跃任务。仅为新选项创建一个 `flag_verify` 并触发一次唤醒。成功回执保留 `ok`、`task`、`dispatch`，新增 `created` 和按请求顺序排列的 `results: [{ id, status, task_id?, code? }]`。状态为 `created`、`existing`、`duplicate` 或 `rejected`。前三者关联实际任务 ID，拒绝项附原因代码。仅命中活跃项时返回首个原任务、`created: false` 和 `dispatch.channel: "tasks"`。空选择、无效列表或全拒时返回 `flags_empty`，全拒的逐项原因见 `details.results`。完成或取消后，保留的已勾选项可再次提交。
- **作者清除与撤销**。浏览器用 `suggest_decide`（`POST /api/suggest/decide`）提交 `{ id, decision: "dismiss", expected_updated_at }`，版本取当前标记的 `updated_at`。5 秒内用 `decision: "reopen"` 和清除回执中的 `suggestion.updated_at` 作为新 `expected_updated_at` 撤销。重验租约、版本、活跃任务与唯一锚点后，恢复清除前的 `dismissed_from`（`pending` 或 `checked`），不派发。版本变化、超时或失配分别返回 `review_changed`、`undo_expired` 或 `suggestion_stale`。普通勾选、取消勾选和清除仍可不传版本。已清除的标记不能通过普通勾选或 `sync` 重新激活。活跃任务中的存疑禁止作者更改状态，返回 `flag_locked`。
- **通知恢复**。本地桌面服务的 `task_retry`（`POST /api/task/retry`）要求原会话租约和待领取任务的 `task_id`，仅在原号回执明确为 `undelivered` 时重试通知。状态未知时通过 `tasks` 查回执。侧栏使用审阅桥的同号恢复接口，不重放提交命令。
- **撤回与中断恢复**。`task_cancel`（`POST /api/task/cancel`）可带 `{ task_id, flag_ids: [...] }`，仅撤回该待领取任务中的所列存疑。空列表、跨任务或已领取时整次拒绝。仍有其他项则回执 `task.status` 保持 `pending`，最后一项撤回后为 `cancelled`。中断后可对整批使用 `task_release`（`POST /api/task/release`）退回待领取，或用不带 `flag_ids` 的 `task_cancel` 取消。二者可传当前 `claimed_at` 作为 `expected_claimed_at`，领取状态变化后返回 `task_state`。撤回与取消都保留存疑和勾选状态，不自动重发。
- **存疑结果**。领取 `flag_verify` 后，用任务 ID 和每项的 `suggestion_id` 分别填写 `task_id` 和 `flag_id`。通过 `suggest` 或 `pushSuggestions` 在完结前逐项提交，理由由领域协议提供。旧式 `dismiss: ["id"]` 仍可独立清除，不推断结论。
  - 无需改文时用 `dismiss: [{task_id, flag_id, reason}]` 记录依据并清除。依据不足或原文变化时用 `unresolved: [{task_id, flag_id, reason}]`，保留标记。完成任务本身不会消标。
  - 需要改写时，先向 `suggestions` 提交带 `task_id`、`flag_id` 的 `replace`，其原文须与存疑相交。确认该项 `added[].resolved.status` 为 `resolved` 后，再单独提交 `dismiss: [{task_id, flag_id, revision_id, reason}]`，其中 `revision_id` 取该修订的 `id`。同批不能提前清除。重试同一任务同一标记的相同修订会复用原 ID。已裁决、失配或关联不符时拒绝消标。
  - 成功回执与 `suggestions` 双宿主读取中的对应标记提供 `flag_results: [{task_id, flag_id, outcome, reason, revision_id?}]`，结果为 `verified`、`revision` 或 `unresolved`。重复结果只记一次，冲突项按既有部分成功规则进入 `rejected`。任务结果独立于批注。
- **只读命令通道懒加载 Mermaid**：`surface` 始终生成轻量 `index.html`（不内联约 3.5 MiB 图表引擎），本地 HTTP 模式按需拉取 `/mermaid.bundle.js`；DSH 侧栏模式下无论原文既有图表、人类键入 `/mermaid` 还是 Agent 推入含 Mermaid 围栏的 `replace` 建议，前端均经只读无租约命令路由 `mermaid_bundle`（已注册进 `review-backend.json` `read_only_commands.values`，默认返回内存缓存的 `gzip-base64` 载荷稳居 `worker_stdio` 4 MiB 输出上限之内，并提供有界 `utf8-chunk` 回退）按需解压并通过 `blob:` 脚本单例执行，加载或出错后立即 `URL.revokeObjectURL`，无需重建 HTML 或重载侧栏。
- **`note` 分级生命周期联动与崩溃恢复安全阀**：`note_update` 支持原地修改 `draft`（以及关联任务尚处于 `pending` 的 `submitted`）批注正文与时间戳，保持原 ID 与列表顺序；`submitted` 批注在写锁内按统一队列 `queue.json` 关联任务状态分级保护——`pending` 时允许改写、撤回（`note_reopen`）或删除（`note_delete`）并单次原子写盘同步更新/剔除任务条目（空任务自动置为 `cancelled`），进入 `claimed`（含本地 `wait` 原子唤醒认领）后统一拒绝并返回 `note_locked`（HTTP 409）；异常中断时可通过 CLI `tasks --release <id>` / 租约校验路由 `task_release`（`/api/task/release`）将 `claimed` 释放回 `pending` 解锁批注，或经 `tasks --cancel <id>` / `task_cancel`（`/api/task/cancel`）取消 `pending`/`claimed` 任务并将关联 `submitted` 批注无损回退至 `draft`；`tasks` 默认仅返回活跃（`pending`/`claimed`）任务（历史终态需 `--all` 或 `--status`）；`tasks --complete` 完结 `kind: "notes"` 任务时，同一次原子写盘将关联 `task_id` 的 `submitted` 批注流转为 `handled` 并触发 `notes_updated`，此后可自由撤回重编或删除。
- **安全图片上传与服务**：前端贴图/拖图通过 `asset_upload` 或 `/api/assets/upload` 校验文件真实字节签名（magic bytes：PNG、JPEG、GIF、WebP、AVIF、SVG）后写入 `<doc-dir>/assets/<YYYYMMDD-HHmmss>-<4hex>.<ext>`（`source_path` 经规范路径与符号链接真实路径双重解析严格限域在 `<doc-dir>` 内，仅复用同目录合法图，越界一律 `403` / `asset_forbidden` 拒绝）；`/asset` 带缓存安全服务静态图片，附 `x-content-type-options: nosniff`，SVG 附 `sandbox; script-src 'none'` CSP 头。

## 6. 机器同步路由索引（由 `test/test_contract_sync.mjs` 门禁校验）

> 本节保留受 `test/test_contract_sync.mjs` 强制校验的协议符号表，实现细节以共享分发器 `scripts/lib/router.mjs` 及协议适配层 `scripts/planners-note.mjs`、`scripts/lib/server.mjs` 为准。

- **草稿重试**　两种宿主的 `note_add` 可传 `draft_key`（32 位小写十六进制串）。同一份草稿在回执丢失时复用此键。已保存且范围、锚点、文字一致时返回已有批注与 `replayed: true`，内容不同返回 `note_changed`。独立新建的同文批注分别生成新键，旧客户端可省略此字段。
- **命令后端路由**：浏览器可用 `open`、`doc`、`lease`、`sync`、`suggestions`、`suggest_decide`、`decide`、`suggest_accept_all`、`accept_all`、`flags_verify`、`notes`、`note_add`、`note_update`、`note_delete`、`note_reopen`、`note_submit`、`tasks`、`task_release`、`task_cancel`、`history`、`restore`、`asset_upload`、`mermaid_bundle`；仅限桌面服务 `task_retry`；仅限模型 `claim`、`complete`、`suggest`。
- **本地 HTTP 路由**（写路由均校验同源、`application/json` 与活跃租约；`/asset` 仅放行白名单图片且 SVG 附 `sandbox; script-src 'none'`）：
  - 页面/资源/SSE：`/`、`/index.html`、`/asset`、`/api/events`（事件：`connected`、`file_changed`、`suggestions_updated`、`tasks_updated`、`lease_updated`、`notes_updated`）
  - 只读状态：`/api/doc`、`/api/lease`、`/api/suggestions`、`/api/notes`、`/api/tasks`、`/api/history`
  - 写操作：`/api/sync`、`/api/suggest/decide`、`/api/suggest/accept-all`、`/api/flags/verify`、`/api/note`、`/api/note/update`、`/api/note/delete`、`/api/note/reopen`、`/api/note/submit`、`/api/task/retry`、`/api/task/release`、`/api/task/cancel`、`/api/history/restore`、`/api/assets/upload`

对重复原文，提交时可用 `nth` 指定第几处（从 0 起）。仅在原稿未变时沿用原始位置。正文变化后，须用可靠上下文重新定位。位置不明时保留待核对项，不能把剩余的同文自动当作原目标。已派发的存疑在待领取或认领期间，使用相同 ID 覆盖会返回 `flag_locked`。

浏览器单条采纳、保留与批量采纳在相应 `suggestion_ops` 条目附带可选 `expected_updated_at`。右栏对未映射修订执行单条原文操作时也传入所见版本。锁内发现文档基线、修订版本或待决状态变化时整批返回 `review_changed`，不写入正文或建议。可保留对比或重载磁盘。旧请求仍支持仅传 `id` 和 `status`。
