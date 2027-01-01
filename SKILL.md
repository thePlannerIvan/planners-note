---
name: planners-note
description: 所见即所得纯净 Markdown 人机协同编辑器（划词/⌘K 批注、行内红绿修订、淡黄存疑标记）。用于打开编辑 .md、挂载审阅侧栏、推送修订/存疑或承接审阅队列任务。
---

# Planners-note

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

独立、协议无关的通用所见即所得 Markdown 人机协作编辑器。
- 核对术语与命名边界 → 读 [GLOSSARY.md](GLOSSARY.md)
- 查阅旁路布局、路由表、三路合并冲突码、薄公开 ESM API（`scripts/api.mjs`）或 DSH 内部协议 → 读 [contracts/planners-note.md](contracts/planners-note.md)

## 目标与判据（OKR）

- **目标（Objective）**：让创作者在磁盘`纯净文档`中流畅写作，与 Agent 通过`旁路锚定`、统一`批注`队列、内联`修订建议（replace）`与`存疑标记（flag）`完成原子、零冲突协同。
- **可观察判据（Key Results）**：
  - 磁盘 `.md` 保持标准 Markdown `纯净文档`：AI 改写与存疑经 `suggest` 推入旁路`审阅队列`，待创作者点选采纳或直接编辑后由前端原子落盘。
  - 所有协作状态（锚点、批注与任务、CAS 基线与租约）隔离在 `<doc-dir>/.planners-note/` 旁路目录。
  - **边界**：`协作内核（Collaboration Kernel）`保持协议无关；提案主线、逐页文案、事实核查与中文三层校稿分别归属 `planners-proposal`、`planners-bypage`、`planners-fact-check` 与 `editor`。

## 工具（Tools）

`<P>` 为本 Skill 根目录，`scripts/planners-note.mjs` 为唯一 CLI 入口（兄弟 Node Skill 程序化集成统一经 `scripts/api.mjs`）；完整参数与 JSON 载荷格式以各子命令 `--help` 为唯一权威：

| 工具 | 用途与关键约定 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<P>/scripts/planners-note.mjs" open <doc.md> [--no-open\|--open]` | 后台启动单文档 HTTP + SSE 服务，使用桌面对话身份绑定持久会话租约 | Codex 用 `--no-open`，Antigravity 用 `--open` | 从首行 JSON 读取 `url`、`session_id`、`active_delivery`。URL 含编辑凭证，勿贴入公共记录 |
| `node "<P>/scripts/planners-note.mjs" surface <doc.md> --json` | 生成 DSH `审阅面（Review Surface）`与轻量自包含前端（Mermaid 图表按需加载） | 在 DSH 宿主环境挂入或刷新侧栏时 | 将返回的 `surface_path` 交给 `review_open({ surface })` |
| `node "<P>/scripts/planners-note.mjs" wait <doc.md> --session <id>` | 同绑定备用监听，维护`监听在线态（Waiter Presence）` | 仅限没有主动投递能力且能核对原会话时使用一次 | `event: "task"` 已原子认领，`resumed: true` 先核对既有成果。收到 `superseded` 即停止 |
| `node "<P>/scripts/planners-note.mjs" tasks <doc.md\|surface>` | 列活跃任务，`--all` 查历史，`--claim <id> --session <id>` 按批认领 | 收到原对话通知或中断重入时 | 核对任务号、会话、状态与最新范围。完成时 `--complete <id> --session <id>`，异常恢复用 `--release` 或 `--cancel` |
| `node "<P>/scripts/planners-note.mjs" suggest <doc.md>` | 用 `--file <json>` 或 `--json-stdin` 提交 `suggestions`、`dismiss`、`unresolved`。独立清除可用 `--dismiss <flag-id>`，不记录跟进结论 | 推送修订、标记疑问或交回存疑结果时 | 核对 `added[]`、`dismissed[]`、`flag_results[]` 和 `rejected[]`，完整载荷见 `suggest --help` |

## 执行路线（Playbook）

### 中途重入（Mid-stream resumption）

切入已有文档先运行 `tasks <doc.md|surface>` 查看活跃待办（默认仅返回 `pending` / `claimed`；需要历史记录加 `--all`），按现状直接续接：
- 本会话有 `claimed` 任务时，先核对回执和已有修订，仅续接确认中断且未完成的部分。
- 本会话有 `pending` 任务时，按通知中的任务号进入步骤 2。其他会话或无归属任务留待原作者确认，不能按列表顺序代领。
- 存在旧会话中断遗留的卡死 `claimed` 任务 → 先按步骤 4 核对整批范围并恢复；
- 已有 `review-surface.json` 且仅需挂入 DSH 侧栏 → 运行 `surface <doc.md> --json`（内容未变自动跳过重写）并交由 `review_open({ surface })`；
- 仅持有 `.md` 路径 → 从步骤 1 起步。

### 主线步骤

1. **按宿主环境打开编辑器并建立协同通道**
   - **DSH 侧栏**：运行 `surface <doc.md> --json`，将返回的 `surface_path` 交给 `review_open({ surface })`（Mermaid 图表按需加载）。
   - **Codex**　先推送必要的初始建议。后台运行 `open <doc.md> --no-open`，在原对话用可见内置浏览器打开回执 URL，核验目标文档与编辑状态。仅在显式启动时聚焦。侧栏全屏无法控制或验证时，说明可手动展开，不能把普通分栏算作全屏。内置浏览器不可用时给本地链接。
   - **Antigravity**　在原会话后台运行 `open <doc.md> --open`，确认浏览器显示目标文档。
   - **通道选择**　主动投递由同级 `planners-review-core` 提供。`active_delivery: true` 或已绑定 Dock 时无需 `wait`，启动回合可结束。只有主动能力缺失且可验证同一绑定时才启用单个备用监听。无可信身份仅保存，回原对话核对。
   - **完成判据**　文档可见，确认当前会话持有`会话租约（Session Lease）`及可用通道。遇到租约占用应回到原对话。只有作者明确要求交接时才给 `open` 或 `surface` 加 `--takeover`。交接不转移已提交的批次。
2. **接收唤醒并对齐待处理任务**
   - **原对话主动通知**　从通知引用读取本批 `submissionId`，用 `tasks <doc.md|surface> --claim <submissionId> --session <原会话 ID>` 原子认领。核对原会话、文档、任务号，按认领回执中的最新范围工作。已撤回、认领失败或 `resumed: true` 时停止重复处理。按通知回报处理进度。
   - **备用监听**　同一绑定的 `wait` 返回 `event: "task"` 即已完成 `pending → claimed`，直接使用该回执。主动请求状态不明时只查原批次与认领记录，不切换通道、不重发。
   - 依据任务中的原文片段、批注正文或 `flag` 附带的 `reason` / `detail` 与`旁路锚定`上下文定位目标原文并拟定处置方案；属于外部`领域协议`的任务（如校稿、提案或核查）按对应协议规程执行。
   - **完成判据**：目标任务已为 `claimed`，已核对每项对应的原文和依据。批注与存疑分开处理，不创建批注回复串。
3. **按作者能独立决定的范围提交建议并核对回执**
   - 先判断作者能否只接受其中一处。能独立裁决的改动分别提交最小的 `{ exact, replacement, reason }`。同段的「14 → 23」与「或许 → 一定」分两条。必须一起生效的改动合为一条，例如 `{"exact":"只要提前登记，就会有座位。","replacement":"即使提前登记，也未必有座位。"}`。点击任一差异片段都裁决整条。`reason` 只简述目的，不参与分组。
   - 从当前 Markdown 逐字提取 `exact`，保留无关句、标点、格式和其他锚点。重复文本用 `prefix`、`suffix`、从 0 起的 `nth` 或 `headingPath` 消歧。能定位但没有可靠替换时，提交 `{ kind: "flag", exact, reason, detail? }`。原文已变或位置不明时先重读，不猜改文。
   - 用 `suggest <doc.md> --json-stdin` 或 `--file <json>` 提交 `{ suggestions: [...] }`，逐项确认 `added[].resolved.status === "resolved"`。部分成功（退出码 3，`partial`）或全拒（退出码 1，`rejected`）时，保留成功回执，对照 `rejected[]` 的索引、错误码、`match_count` 和 `candidates[]` 的行号与上下文，**只修正并重试失败项**。
   - 处理 `flag_verify` 时，每项用任务的 `id` 作 `task_id`，条目的 `suggestion_id` 作 `flag_id`。通过 `suggest` 逐项记录结果。
     - **无需改文**　提交 `{ dismiss: [{ task_id, flag_id, reason }] }`，写明依据并清除。
     - **需要改文**　先在 `suggestions` 中提交带 `task_id`、`flag_id` 的 `replace`，原文须与标记相交。确认对应项定位成功后，取该项的 `added[].id` 作 `revision_id`，再**单独**提交 `{ dismiss: [{ task_id, flag_id, revision_id, reason }] }`。不得同批或提前清除。中断后复用已收回执，若回执丢失，用相同关联和相同修订找回原 ID。修订仍由作者裁决。
     - **依据不足或原文有变**　提交 `{ unresolved: [{ task_id, flag_id, reason }] }`，保留疑问，等待作者确认。
   - 核对每项 `flag_results[]` 中的关联和结果（`verified`、`revision` 或 `unresolved`），清除项另核对 `dismissed[]`。完成任务不会自动消标。
   - 若领取回执带有 `task.session_id`，用 `tasks <doc.md|surface> --complete <id> --session <领取时的会话 ID>` 完结任务，归属已变化时停止处理。无归属的旧任务仍可用 `--complete <id>` 完结。关联 `notes` 批注自动流转为 `handled`，迁入「已处理」。按通知要求回报本批成功或失败，并在原对话简述修改和保留的疑问。
   - **完成判据**　逐项回执已核对，无遗漏的拒绝项。提交建议和完结任务均不改写磁盘 `.md`。已领取的任务为 `completed`，结果已回复原对话。
4. **多轮持续协同、异常恢复与定稿交付**
   - 作者提交批注或派发已勾选的存疑时回到步骤 2。仅勾选不派发。若 `wait` 返回 `event: "superseded"`，说明新会话已接管`会话租约（Session Lease）`，立即停止旧会话监听并交出控制权。
   - 会话中断后，先核对 `claimed` 任务包含的全部条目。用 `tasks <doc.md|surface> --release <id>` 令整批回到待领取，或用 `--cancel <id>` 取消整批。取消后批注退回草稿，存疑保留原有勾选，不自动重发。作者只撤回部分待领取存疑时，以最新领取回执为准。
   - 作者明确确认定稿后，运行 `tasks <doc.md|surface>` 核验活跃待办清零，直接交付磁盘`纯净文档`。
   - **完成判据**：默认活跃 `tasks` 列表为空（`pending` 与 `claimed` 均为 0）；磁盘 `.md` 为创作者采纳并保存后的最新`纯净文档`。
