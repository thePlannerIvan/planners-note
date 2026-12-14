---
status: accepted
references: ./0001-pure-markdown-sidecar-anchoring-and-dirty-block-codec.md, ./0002-protocol-agnostic-kernel-dual-host-and-lease-presence-split.md, ./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md
---

# 单一所见即所得点选式修订、存疑核实清除与批注三态生命周期

在不改变旁路纯 Markdown 锚点契约的前提下，打通「标准 Markdown 旁路 ↔ ProseMirror 文档树」的双向语义映射，确立极简统一的人机审阅交互与界面基线：

1. **单一`修订建议（replace）`心智与直触点选裁决**：不引入「块级修订」二级概念，也不在旁路存储前端私有 AST；单字词、含行内格式片段、多级列表与多段改写均统一映射为所见即所得排版（句内左右并排、多行上下排开）。红色原文取消删除线、建议块不附加任何 `✓` / `×` 图标按钮——**点击整片红保留原文、点击整片绿采纳建议**（拖选复制自动防误触），采纳与驳回在同一次文档同步锁内原子提交正文与建议状态，并支持红绿对称的单步 `⌘Z` / `⇧⌘Z` 撤销重做。
2. **精确子选区锚定、诚实`审阅微条（Review Micro-bar）`与协议无关`存疑标记（flag）`闭环**：划词含行内格式时精确反投影回原始 Markdown 最小子串，无选区唤起批注时仅锚定光标所在的最小叶节点文本块；底部`审阅微条（Review Micro-bar）`仅统计已在正文成功映射的待决条目（极端失配项在右栏独立兜底），并支持勾选`存疑标记（flag）`回流对话跟进及经单一规范路径显式清除（剥离具体领域核查语义，见 [ADR-0004](./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md)）。
3. **`批注`三态闭环（`draft → submitted → handled`）与分级在飞保护**：统一划词与快捷键为唯一批注队列（退役独立的即时指令弹窗）；已派发但尚未认领（`pending`）时允许原地撤改，一旦认领（`claimed`，含本地 `wait` 唤醒即原子认领，见 [ADR-0004](./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md)）即锁定防竞态（并提供异常中断后的显式释放/取消安全阀），任务完结时原子流转为 `handled` 并收拢至右栏底部默认折叠的「已处理」分组（支持跳转定位、5 秒可撤销清理与撤回重编）。
4. **`Whisper-Tinted Rails` 界面与微点节制（`Dot Scarcity`）**：主画布采用通高纯白纸面配极微冷灰对称辅栏与 `1px` 发丝线定界，全面采用图标优先、零装饰色条与减重中文排版；朱红 `#E24B2B` 严格留作左上角唯一品牌印记色，状态微点仅在系统态被隐藏不可直视时出现。

## Considered Options

- **在旁路文件改存 ProseMirror JSON 节点或禁止跨列表/多段 `replace`（否决）**：前者将旁路协议锁死在特定前端框架上，破坏外部 CLI 互操作；后者无法表达真实写作中的列表重组与段落改写。
- **保留红色删除线、单条 `✓`/`×` 按钮以及批注与即时指令双入口（否决）**：删除线干扰原文阅读，重复按钮与双入口持续制造视觉噪音和选择摩擦。

## Consequences

- 日常自由写作、提案多轮共创与 `editor` 等外部`领域协议`完全合流至同一套无锚点所见即所得交互界面（程序化集成统一经由薄公开 ESM 接缝，见 [ADR-0004](./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md)）。
