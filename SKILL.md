---
name: planners-note
description: 所见即所得纯净 Markdown 人机协同编辑器，支持划词/⌘K 批注、行内红绿修订与淡黄存疑标记。用于预览编辑 .md、挂入审阅侧栏或处理文本修订任务。
---

# Planners-note

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

独立、协议无关的通用所见即所得 Markdown 人机协作编辑器。术语与核心裁决见 [GLOSSARY.md](GLOSSARY.md)，运行时契约与 DSH 侧栏内部协议见 [contracts/planners-note.md](contracts/planners-note.md)。

## 目标与判据（OKR）

- **目标（Objective）**：让创作者在磁盘`纯净文档`中流畅写作，并与对话中的 Agent 通过`旁路锚定`、统一的`批注`队列（划词与 `⌘K`）、内联`修订建议（replace）`与`存疑标记（flag）`完成零冲突协同。
- **可观察判据（Key Results）**：
  - 磁盘 `.md` 始终保持标准 Markdown `纯净文档`，不含私有注释锚点，也不由模型直接覆写正文。
  - 所有来自`批注`队列与`领域协议`的改写均落入`审阅队列`，待创作者逐条点选或一键采纳后由本地编辑写回磁盘。
  - **边界**：`协作内核（Collaboration Kernel）`保持协议无关；商业提案结构、逐页文案口径与中文三层校稿分别归属 `planners-proposal`、`planners-bypage` 与 `editor`。

## 工具（Tools）

`<P>` 为本 Skill 根目录，`scripts/planners-note.mjs` 为统一 CLI 入口，完整参数与输入 JSON 结构以各子命令 `--help` 为权威：

| 工具 | 用途与输入 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<P>/scripts/planners-note.mjs" open <doc.md> --session <id> --open` | 启动本地 HTTP + SSE 编辑服务、绑定`会话租约（Session Lease）`并自动打开浏览器（长驻服务，须后台运行） | 无 DSH 侧栏时在本地浏览器打开 `.md` | 从 stdout JSON 读取 `url` / `port` / `session_id`；保留同一 `--session <id>` 供 `wait` 复用 |
| `node "<P>/scripts/planners-note.mjs" surface <doc.md> --json` | 生成 DSH 侧栏`审阅面（Review Surface）`与自包含`编辑前端（Editor Frontend）`入口 | 在 DSH 宿主环境挂入侧栏时 | 将返回的 `surface_path` 交给 `review_open({ surface })` |
| `node "<P>/scripts/planners-note.mjs" wait <doc.md> --session <id>` | 经本地`唤醒通道（Wake Channel）`单次事件驱动监听任务到达或租约接管（须后台运行） | 本地模式打开后及每轮完结任务继续协同时 | 收到 `event: "task"` 后处理任务；收到 `event: "superseded"` 时停止监听并交出控制权 |
| `node "<P>/scripts/planners-note.mjs" tasks <doc.md\|surface>` | 列出、原子领取（`--take` / `--claim <id>`）或完结（`--complete <id>`）旁路待办任务 | 收到唤醒、中途重入或收尾清点待办时 | 读取任务 `kind`（`notes` / `flag_verify`，协议层兼容 `cmdk`）与`旁路锚定`上下文 |
| `node "<P>/scripts/planners-note.mjs" suggest <doc.md>` | 向`审阅队列`推送`修订建议（replace）`或`存疑标记（flag）`（JSON 结构见 `suggest --help`） | 生成改写、校对修订或存疑查证结论后 | 核对返回的 `added` 与 `suggestions[].resolved`，确认全部锚点命中、无意外 `stale` |
| `node "<P>/scripts/planners-note.mjs" validate-assets <doc.md>` | 校验 `doc-assets/1` 图资产清单与正文、磁盘字节三边一致 | 下游交接或需核验文档配图指纹时 | 消费 JSON `valid` / `errors`（退出码 `0` 表示三边一致） |

## 执行路线（Playbook）

### 中途重入（Mid-stream resumption）

切入已有文档前先查看 `<doc-dir>/.planners-note/` 与当前宿主环境，直接从对应阶段续接：
- 已有 `pending` 或 `claimed` 任务（`tasks` 非空）→ 直接进入步骤 2 领取并处理；
- 已有 `review-surface.json` 且仅需在 DSH 打开 → 复用或刷新 `surface` 后交由 `review_open`；
- 仅给出`纯净文档` `.md` 路径 → 从步骤 1 起步。

### 主线步骤

1. **按宿主环境打开编辑器**
   - **DSH 侧栏**：运行 `surface <doc.md> --json` 并将 `surface_path` 交由 `review_open({ surface })` 打开。
   - **无插件本地浏览器**：**后台运行** `open <doc.md> --session <id> --open`（必须带 `--open` 自动打开浏览器，并传 `--session <id>` 绑定租约使页面携带 `#session=` 凭证）；随后用**同一个 `--session <id>`** **后台挂载** `wait <doc.md> --session <id>`（同会话复用租约，避免顶掉浏览器标签页）。若需先推送初始建议，先运行 `suggest` 再打开页面。
   - **完成判据**：编辑器已在目标宿主打开、`会话租约（Session Lease）`成功绑定当前会话，且本地模式下后台 `wait` 已处于在线监听状态。
2. **监听、领取任务并完成查证准备**
   - 收到 DSH 唤醒通知或后台 `wait` 返回 `event: "task"` 后，运行 `tasks <doc.md|surface> --take`（或 `--claim <id>`）领取待办任务（统一`批注`队列 `notes` 或存疑查证 `flag_verify`，协议层兼容 `cmdk`），按 `anchor`（`headingPath` + `exact` + `prefix/suffix`）定位目标原文与用户意图。
   - 若任务为 `flag_verify`，在本步先通过联网检索或一手资料核实该存疑主张，明确应推送 `replace` 修正建议还是回复确认无误。
   - **完成判据**：任务状态已进入 `claimed`，目标原文上下文与用户意图明确；如为 `flag_verify`，外部或一手查证已完成且处置结论已落定。
3. **推送内联建议、核对锚点重定位并完结任务**
   - 按 `node "<P>/scripts/planners-note.mjs" suggest --help`（或 [contracts/planners-note.md](contracts/planners-note.md)）整理 `replace` / `flag` JSON，通过 `suggest <doc.md> [--file <json> | --json-stdin]` 推入`审阅队列`。
   - 核对 `suggest` 输出的 `added[]` 与 `suggestions[]` 重定位状态：确认每条新增建议均为 `status: "pending"`（`resolved.status === "resolved"`）；若出现 `stale`，对照磁盘当前 `.md` 修正 `anchor` 后以同一 `id` 重推覆盖。
   - 运行 `tasks <doc.md|surface> --complete <id>` 完结本次任务并简明告知用户；本地模式若继续多轮协作，**立即在后台重新挂载** `wait <doc.md> --session <id>`（`wait` 返回单次 `event: "task"` 后即退出并释放监听状态）。
   - **完成判据**：全部新增建议在 `suggest` 回执中锚点重定位成功（`status: "pending"`，无意外 `stale`）、原磁盘 `.md` 保持字节不变、任务状态已置为 `completed`，且本地续聊场景已重新挂载后台 `wait`。
4. **多轮持续协同与收尾**
   - 若作者继续在界面通过划词或 `⌘K` 派发`批注`或发起`存疑标记（flag）`查证，本地模式依赖每轮重挂的后台 `wait` 唤醒（收到 `event: "superseded"` 时停止监听并交出控制权），回到步骤 2 承接。
   - 若作者明确指示定稿，运行 `tasks <doc.md|surface>` 确认无未完结任务（若存在 `doc-assets/1` 清单则跑通 `validate-assets <doc.md>`），直接交付磁盘`纯净文档`。
   - **完成判据**：`tasks` 中零 `pending` / `claimed` 任务，磁盘 `.md` 为创作者采纳并保存后的最新`纯净文档`。
