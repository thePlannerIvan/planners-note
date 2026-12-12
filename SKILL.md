---
name: planners-note
description: 所见即所得纯净 Markdown 人机协同编辑器（划词/⌘K 批注、行内红绿修订、淡黄存疑标记）。用于打开编辑 .md、挂载审阅侧栏、推送修订/存疑或承接审阅队列任务。
---

# Planners-note

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

独立、协议无关的通用所见即所得 Markdown 人机协作编辑器。
- 核对术语与命名边界 → 读 [GLOSSARY.md](GLOSSARY.md)
- 查阅旁路布局、路由表、三路合并冲突码或 DSH 内部协议 → 读 [contracts/planners-note.md](contracts/planners-note.md)

## 目标与判据（OKR）

- **目标（Objective）**：让创作者在磁盘`纯净文档`中流畅写作，与 Agent 通过`旁路锚定`、`批注`队列、内联`修订建议（replace）`与`存疑标记（flag）`完成原子、零冲突协同。
- **可观察判据（Key Results）**：
  - 磁盘 `.md` 始终保持标准 Markdown `纯净文档`：所有 AI 改写与存疑经 `suggest` 推入旁路`审阅队列`，待创作者点选采纳或直接编辑后由前端原子落盘。
  - 所有协作状态（锚点、批注、任务、CAS 基线与租约）隔离在 `<doc-dir>/.planners-note/` 旁路目录。
  - **边界**：`协作内核（Collaboration Kernel）`保持协议无关；提案主线、逐页文案与中文三层校稿分别归属 `planners-proposal`、`planners-bypage` 与 `editor`。

## 工具（Tools）

`<P>` 为本 Skill 根目录，`scripts/planners-note.mjs` 为唯一 CLI 入口；完整参数与 JSON 字段以各子命令 `--help` 为唯一权威：

| 工具 | 用途与关键约定 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<P>/scripts/planners-note.mjs" open <doc.md> --session <id> --open` | 后台启动本地 HTTP + SSE 服务、绑定持久`会话租约`并打开浏览器 | 无 DSH 侧栏时在本地浏览器打开 `.md` | 读取 stdout JSON 的 `url` / `session_id`；保留同一 `--session <id>` 供 `wait` 与 `tasks --take` 复用 |
| `node "<P>/scripts/planners-note.mjs" surface <doc.md> --json` | 生成 DSH `审阅面`与自包含前端（默认省略 Mermaid，首次需图表预览时附 `--mermaid`） | 在 DSH 宿主环境挂入或刷新侧栏时 | 将返回的 `surface_path` 交给 `review_open({ surface })` |
| `node "<P>/scripts/planners-note.mjs" wait <doc.md> --session <id>` | 后台单次事件监听（维护监听在线态并自动收拢离线无归属任务） | 本地模式打开后及每轮完结任务继续协同时 | 收到 `event: "task"` 进入步骤 2；收到 `event: "superseded"` 立即停止监听并交出控制权 |
| `node "<P>/scripts/planners-note.mjs" tasks <doc.md\|surface>` | 列出、原子领取（`--take [--session <id>]` / `--claim <id>`）或完结（`--complete <id>`）任务 | 收到唤醒、中途重入或定稿清点待办时 | 消费 `notes` / `flag_verify` 任务与`旁路锚定`上下文；领取即锁定对应批注，完结自动迁入「已处理」 |
| `node "<P>/scripts/planners-note.mjs" suggest <doc.md>` | 向`审阅队列`推送 `replace` / `flag`，或用 `--dismiss <flag-id>` 清除已核实无误的存疑标记（JSON 结构见 `suggest --help`） | 生成改写、校对修订或存疑核查结论后 | 逐条核对 `added` / `dismissed` 与 `resolved.status === "resolved"`；DSH 图表升级按步骤 3 重载 |
| `node "<P>/scripts/planners-note.mjs" validate-assets <doc.md>` | 校验 `doc-assets/1` 图资产清单与正文图片、磁盘字节三边一致 | 下游交接或需核验配图指纹时 | 消费 JSON `valid` / `errors`（退出码 `0` 表示三边一致） |

## 执行路线（Playbook）

### 中途重入（Mid-stream resumption）

切入已有文档先运行 `tasks <doc.md|surface>` 检查待办并按宿主环境直接续接：
- 存在 `pending` 或 `claimed` 任务 → 直接进入步骤 2 领取并处理；
- 已有 `review-surface.json` 且仅需挂入 DSH 侧栏 → 运行 `surface <doc.md> --json`（内容未变自动跳过重写）并交由 `review_open({ surface })`；
- 仅持有 `.md` 路径 → 从步骤 1 起步。

### 主线步骤

1. **按宿主环境打开编辑器并建立协同通道**
   - **DSH 侧栏**：运行 `surface <doc.md> --json`（准备首次带图表预览时附 `--mermaid`），将返回的 `surface_path` 交给 `review_open({ surface })`。
   - **无插件本地浏览器**：**后台运行** `open <doc.md> --session <id> --open` 绑定持久`会话租约（Session Lease）`（管唯一归属权，绑定后持续有效直至新会话显式接管），再用**同一 `--session <id>`** **后台挂载** `wait <doc.md> --session <id>` 开启`监听在线态（Waiter Presence）`（仅表即时唤醒在线态，与作者保存解耦，上线自动收拢离线无归属任务）。若需带初始建议开稿，先执行 `suggest` 再打开。
   - **完成判据**：目标宿主已成功打开文档；当前会话已持有活跃`会话租约`；DSH 模式下 `review_open` 返回成功，本地模式下后台 `wait` 进程处于运行监听态。
2. **接收唤醒、原子领取任务并完成查证准备**
   - 收到 DSH 唤醒或后台 `wait` 返回 `event: "task"` 后，运行 `tasks <doc.md|surface> --take`（本地传 `--session <id>`；指定单条用 `--claim <id>`）领取 `notes` 或 `flag_verify` 任务（未认领 `pending` 批注作者仍可改撤删；一旦领取进入 `claimed` 即锁定为「处理中」直至完结）。
   - 依据任务中的 `anchor`（`headingPath` + `exact` + `prefix/suffix`）定位目标原文与作者诉求；若任务为 `flag_verify`，先经联网检索或一手来源完成核验，落定每条存疑推送 `replace` 修订或回复确认的处置结论。
   - **完成判据**：目标任务状态已为 `claimed`；任务内全部批注/存疑项均已匹配到原文上下文并明确改写方案；全部 `flag_verify` 项的一手核查结论已齐备。
3. **推送内联建议、核验锚点与 Mermaid 升级，并完结任务**
   - 按 `suggest --help` 结构组织 `replace` / `flag` JSON，运行 `suggest <doc.md> [--file <json> | --json-stdin] [--dismiss <flag-id>]` 推入`审阅队列`（对已核实无误的 `flag` 直接附 `--dismiss <flag-id>` 显式清除），保持磁盘 `.md` 原文逐字节不变。
   - 逐条核对回执的 `added[]` 与 `suggestions[]`：确认每条新增建议均为 `status: "pending"` 且 `resolved.status === "resolved"`；若有 `stale`，对照磁盘 `.md` 修正 `anchor` 后以同一 `id` 重推覆盖。
   - 若 DSH 回执包含 `mermaid_upgraded: true`（推送了含 Mermaid 围栏的建议并自动重建了含图表引擎的侧栏），立即调用 `review_open({ surface })` 重载一次侧栏。
   - 运行 `tasks <doc.md|surface> --complete <id>` 完结任务（关联 `notes` 批注自动流转为 `handled` 迁入「已处理」；`flag_verify` 任务也可附 `--dismiss-flags` 或 `--dismiss <flag-id>` 清除核实无误的存疑标记），简明同步改写要点；本地模式继续协同时，立即用同一 `--session <id>` 后台重新挂载 `wait <doc.md> --session <id>`。
   - **完成判据**：回执中 100% 新增建议锚点命中（0 意外 `stale`）；磁盘 `.md` 字节与推送前完全一致；DSH 返回 `mermaid_upgraded: true` 时已完成 `review_open` 重载；目标任务状态为 `completed`；本地续聊场景已重挂后台 `wait`。
4. **多轮持续协同与定稿交付**
   - 作者继续派发划词/`⌘K` `批注`或发起存疑查证时回到步骤 2；若 `wait` 返回 `event: "superseded"`，说明新会话已接管`会话租约`，立即结束旧会话监听并交出控制权。
   - 作者明确确认定稿后，运行 `tasks <doc.md|surface>` 核验剩余待办；若同级存在 `doc-assets/1` 清单则跑通 `validate-assets <doc.md>`；直接交付磁盘`纯净文档`。
   - **完成判据**：`tasks` 中 `pending` 与 `claimed` 数量均为 0；如存在 `doc-assets/1` 清单则 `validate-assets` 退出码为 0；磁盘 `.md` 为创作者采纳并保存后的最新`纯净文档`。
