---
name: planners-note
description: 用纯净无锚点 Markdown 编辑器打开任意文档进行人机协同改稿与实时审阅（支持 Cmd+K 即时指令、行内红绿修订建议与淡黄存疑标记）。当需要以实时预览编辑 Markdown、挂入 DSH 审阅侧栏、派发或处理文本修订任务时使用。
---

# Planners-note

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

独立、协议无关的通用所见即所得 Markdown 人机协作编辑器。术语与核心裁决见 [GLOSSARY.md](GLOSSARY.md)，运行时契约见 [contracts/planners-note.md](contracts/planners-note.md)。

## 目标与判据（OKR）

- **目标（Objective）**：让创作者在磁盘`纯净文档`中流畅写作，并与对话中的 Agent 通过`旁路锚定`、内联`修订建议（replace）`、`存疑标记（flag）`、`Cmd+K` 即时指令与`批注`抽屉完成零冲突协同。
- **可观察判据（Key Results）**：
  - 磁盘 `.md` 始终保持标准 Markdown `纯净文档`状态，不写入私有注释锚点，也不由模型直接覆写正文。
  - 所有来自 `Cmd+K`、批注抽屉与`领域协议`的改写统一经 `suggest` 推入`审阅队列`，待创作者逐条点选或一键全部采纳后写入本地`纯净文档`。
  - **边界**：`协作内核（Collaboration Kernel）`保持协议无关；商业提案结构、逐页文案口径与中文三层校稿分别归属 `planners-proposal`、`planners-bypage` 与 `editor`。

## 工具（Tools）

`<P>` 为本 Skill 根目录，`scripts/planners-note.mjs` 为统一 CLI 入口，具体命令行参数以 `--help` 为权威。

| 工具 | 用途与输入 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<P>/scripts/planners-note.mjs" open <doc.md>` | 启动本地 HTTP + SSE 编辑器服务并绑定可选`会话租约（Session Lease）` | 无 DSH 侧栏时在本地浏览器打开任意 `.md` | 从 stdout JSON 读取 `url` / `port` / `session_id`，标签页关闭后自动退出 |
| `node "<P>/scripts/planners-note.mjs" surface <doc.md>` | 生成 DSH 侧栏`审阅面（Review Surface）`与自包含`编辑前端（Editor Frontend）`入口 | 在 DSH 宿主环境挂入侧栏时 | 将生成的 `review-surface.json` 路径交给 `review_open` |
| `node "<P>/scripts/planners-note.mjs" wait <doc.md>` | 通过本地`唤醒通道（Wake Channel）`事件驱动监听任务到达或会话接管 | 本地模式等待用户派发 `Cmd+K` / 批注 / 存疑查证时 | 收到 `event: task` 后处理任务；收到 `event: superseded` 时停止监听并交出控制权 |
| `node "<P>/scripts/planners-note.mjs" tasks <doc.md\|surface>` | 列出、领取或完结旁路待办任务 | 收到唤醒或重入检查待办任务时 | 读取 `kind`（`cmdk` / `notes` / `flag_verify`）与`旁路锚定`上下文，完成后标为 `completed` |
| `node "<P>/scripts/planners-note.mjs" suggest <doc.md>` | 向`审阅队列`推送`修订建议（replace）`或`存疑标记（flag）` | 生成改写、校对修订或存疑查证结果后 | 确认返回的 `added` 与重定位状态，由页面实时推送给创作者点选 |
| `node "<P>/scripts/planners-note.mjs" validate-assets <doc.md>` | 校验 `doc-assets/1` 图资产清单与正文、磁盘一致 | 下游交接或需核验图资产指纹时 | 消费 JSON `valid` / `errors`（退出码 `0` 表示三边一致） |
| `node "<P>/scripts/planners-note.mjs" command` | 执行`命令后端（Command Backend）`请求或常驻 stdio worker | DSH 侧栏宿主的 `review_command` 通道调用 | 仅作为侧栏通信接口使用，模型侧调用 `tasks` 与 `suggest` |

## 执行路线（Playbook）

### 中途重入（Mid-stream resumption）

切入已有文档前先查看 `<doc-dir>/.planners-note/` 与当前宿主环境，直接从对应阶段续接：
- 已有 `pending` 或 `claimed` 任务（`tasks` 非空）→ 直接进入步骤 2 领取并处理；
- 已有 `review-surface.json` 且仅需在 DSH 打开 → 复用或刷新 `surface` 后继续；
- 仅给出`纯净文档` `.md` 路径 → 从步骤 1 起步。

### 主线步骤

1. **按宿主环境打开编辑器**
   - DSH 环境运行 `surface` 生成 `review-surface.json` 并交由 `review_open` 打开；本地环境使用 `open` 启动服务并配合 `wait` 监听回流。
   - **完成判据**：编辑器可用且`会话租约（Session Lease）`成功绑定当前文档；若需先推送初始建议，直接调用 `suggest` 后再打开页面。
2. **监听与领取任务**
   - 通过 DSH 唤醒通知或 `wait` 回执获知新任务后，运行 `tasks --take`（或 `--claim <id>`）领取高优先级 `cmdk`、批量 `notes` 或 `flag_verify` 任务，依据 `anchor`（`headingPath` + `exact` + `prefix/suffix`）定位目标语义。
   - **完成判据**：任务状态进入 `claimed`，目标上下文与用户意图明确；遇到 `flag_verify` 时先用联网检索或一手资料核实，再决定推送修正建议或给出确认无误的答复。
3. **推送内联建议并完结任务**
   - 将改写整理为标准 `replace`（提供精确 `anchor` 与 `replacement`、`reason`）或 `flag`（提供 `reason` 与 `verifyHint`）JSON，通过 `suggest` 推入`审阅队列`；随后运行 `tasks --complete <id>` 结束本次任务并简明告知用户。
   - **完成判据**：建议已落入`审阅队列`（SSE / 侧栏自动刷新呈现红绿对照或淡黄标记），原磁盘 `.md` 保持字节不变，任务状态已置为 `completed`。
4. **持续协同与收尾**
   - 若作者继续在界面发出 `Cmd+K`、批注或二次查证，回到步骤 2 承接；若作者明确指示定稿，确认无 `pending`/`claimed` 任务即可直接交付磁盘`纯净文档`。
   - **完成判据**：所有待办任务已完结，磁盘 `.md` 为创作者采纳并保存后的最新`纯净文档`。
