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
| `node "<P>/scripts/planners-note.mjs" open <doc.md> --session <id> --open` | 后台启动本地 HTTP + SSE 服务、绑定持久`会话租约（Session Lease）`并打开浏览器 | 无 DSH 侧栏时在本地浏览器打开 `.md` | 读取 stdout JSON 的 `url` / `session_id`；保留同一 `--session <id>` 供 `wait` 复用 |
| `node "<P>/scripts/planners-note.mjs" surface <doc.md> --json` | 生成 DSH `审阅面（Review Surface）`与轻量自包含前端（Mermaid 图表按需加载） | 在 DSH 宿主环境挂入或刷新侧栏时 | 将返回的 `surface_path` 交给 `review_open({ surface })` |
| `node "<P>/scripts/planners-note.mjs" wait <doc.md> --session <id>` | 本地后台事件监听（维护`监听在线态（Waiter Presence）`）；启动即续接同会话未完结 `claimed` 任务（`resumed: true`），唤醒时原子认领 `pending → claimed` 并收拢离线无归属任务 | 本地模式打开后、同会话重启续接及每轮完结任务后 | 收到 `event: "task"` 直接处理已认领 `task`；收到 `event: "superseded"` 立即停止监听并交出控制权 |
| `node "<P>/scripts/planners-note.mjs" tasks <doc.md\|surface>` | 默认仅列活跃（`pending` / `claimed`）任务（历史终态加 `--all` 或 `--status`）；支持 DSH 领取（`--take [--session <id>]` / `--claim <id>`）、异常中断恢复（`--release <id>` / `--cancel <id>`）与完结（`--complete <id> [--session <id>]`） | DSH 唤醒、中途重入、解锁卡死任务或定稿清点待办时 | 消费 `notes` / `flag_verify` 任务上下文；`--complete` 完结任务并自动将关联批注流转为 `handled` |
| `node "<P>/scripts/planners-note.mjs" suggest <doc.md>` | 用 `--file <json>` 或 `--json-stdin` 提交 `suggestions`、`dismiss`、`unresolved`。独立清除可用 `--dismiss <flag-id>`，不记录跟进结论 | 推送修订、标记疑问或交回存疑结果时 | 核对 `added[]`、`dismissed[]`、`flag_results[]` 和 `rejected[]`，完整载荷见 `suggest --help` |

## 执行路线（Playbook）

### 中途重入（Mid-stream resumption）

切入已有文档先运行 `tasks <doc.md|surface>` 查看活跃待办（默认仅返回 `pending` / `claimed`；需要历史记录加 `--all`），按现状直接续接：
- 存在本会话未完结的 `claimed` 任务 → 本地运行 `wait <doc.md> --session <id>` 立即浮现续接（`resumed: true`），DSH 直接读取该任务进入步骤 2；
- 存在 `pending` 任务 → 进入步骤 2 领取并处理；
- 存在旧会话中断遗留的卡死 `claimed` 任务 → 先按步骤 4 核对整批范围并恢复；
- 已有 `review-surface.json` 且仅需挂入 DSH 侧栏 → 运行 `surface <doc.md> --json`（内容未变自动跳过重写）并交由 `review_open({ surface })`；
- 仅持有 `.md` 路径 → 从步骤 1 起步。

### 主线步骤

1. **按宿主环境打开编辑器并建立协同通道**
   - **DSH 侧栏**：运行 `surface <doc.md> --json`，将返回的 `surface_path` 交给 `review_open({ surface })`（Mermaid 图表按需加载）。
   - **本地浏览器**：**后台运行** `open <doc.md> --session <id> --open` 绑定持久`会话租约（Session Lease）`，再用**同一 `--session <id>`** **后台挂载** `wait <doc.md> --session <id>` 开启`监听在线态（Waiter Presence）`（与作者保存解耦；若同会话已有未完结 `claimed` 任务将立即返回 `resumed: true`）。需带初始建议开稿时，先执行 `suggest` 再打开。
   - **完成判据**：目标宿主已打开文档且当前会话持有活跃`会话租约（Session Lease）`；DSH 模式下 `review_open` 返回成功，本地模式下后台 `wait` 处于监听态。
2. **接收唤醒并对齐待处理任务**
   - **本地浏览器唤醒**：后台 `wait` 返回 `event: "task"` 时已原子完成 `pending → claimed` 认领（同时锁定关联批注防编辑竞态），直接消费回执中的 `task` 进入处理（本地模式跳过 `tasks --take`）。
   - **DSH 侧栏唤醒或手动接手**：运行 `tasks <doc.md|surface> --take`（或指定 `--claim <id>`）领取 `notes` 或 `flag_verify` 任务。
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
   - 若领取回执带有 `task.session_id`，用 `tasks <doc.md|surface> --complete <id> --session <领取时的会话 ID>` 完结任务，归属已变化时停止处理。无归属的旧任务仍可用 `--complete <id>` 完结。关联 `notes` 批注自动流转为 `handled`，迁入「已处理」。向作者简述改动及保留的疑问，本地继续协同时用同一会话重新后台挂载 `wait <doc.md> --session <id>`。
   - **完成判据**：逐项回执已核对，无遗漏的拒绝项。提交建议和完结任务均不改写磁盘 `.md`。已领取的任务为 `completed`，本地续聊已重挂后台 `wait`。
4. **多轮持续协同、异常恢复与定稿交付**
   - 作者提交批注或派发已勾选的存疑时回到步骤 2。仅勾选不派发。若 `wait` 返回 `event: "superseded"`，说明新会话已接管`会话租约（Session Lease）`，立即停止旧会话监听并交出控制权。
   - 会话中断后，先核对 `claimed` 任务包含的全部条目。用 `tasks <doc.md|surface> --release <id>` 令整批回到待领取，或用 `--cancel <id>` 取消整批。取消后批注退回草稿，存疑保留原有勾选，不自动重发。作者只撤回部分待领取存疑时，以最新领取回执为准。
   - 作者明确确认定稿后，运行 `tasks <doc.md|surface>` 核验活跃待办清零，直接交付磁盘`纯净文档`。
   - **完成判据**：默认活跃 `tasks` 列表为空（`pending` 与 `claimed` 均为 0）；磁盘 `.md` 为创作者采纳并保存后的最新`纯净文档`。
