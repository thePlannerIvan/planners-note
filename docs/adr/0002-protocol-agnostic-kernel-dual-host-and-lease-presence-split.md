---
status: accepted
references: ./0001-pure-markdown-sidecar-anchoring-and-dirty-block-codec.md, ./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md
---

# 协议无关协作内核、按需双宿主拓扑与「会话租约 / 监听在线态」解耦

`协作内核（Collaboration Kernel）`保持 **100% 协议无关**：彻底剥离特定商业幻灯片或提案体裁的内置模式、章节投影与编辑期结构拒存，编辑器只理解标准 Markdown 结构，所有提案主线、逐页正文与文章校对规则均作为外部`领域协议`独立演进并由各自`门禁（Gate）`校验。

运行时采取**零常驻守护进程的按需双宿主同源路由拓扑**：本地无插件模式采用单文档长连接 HTTP + SSE 实时推送（支持旁路与源文件变更监听，在无活跃连接与在途请求后优雅自动退出）；DSH 侧栏模式通过 `planners-review-core` 的 `review-backend/1` 清单与长驻 `worker_stdio` 工作进程接入，并声明旁路监听列表以驱动侧栏实时同步。两种模式共用同一套命令路由分发器，跨进程写盘使用「临时目录写入归属信息 + 原子重命名 + 随机凭证校验释放」的纯 Node 原子锁；Mermaid 重型渲染包的双宿主按需加载策略见 [ADR-0004](./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md)（已取代原 DSH 审阅面按需内联重建方案）。

为根治心跳续租引发的空闲期磁盘写入与重绘风暴，严格拆分**`会话租约（Session Lease）`**与**`监听在线态（Waiter Presence）`**：
- **`会话租约（Session Lease）`**只管对话归属与防串台——绑定后持续有效直至新会话主动接管（`superseded`），不设短时过期锁，本地 `open` 与后台 `wait` 对同一运行环境保持一致的会话自动识别与离线无归属任务收拢；
- **`监听在线态（Waiter Presence）`**独立表征后台 `wait` 进程是否在线（配合进程存活核验），仅用于连接状态展示与即时唤醒，空闲期零文件重写。

## Considered Options

- **在编辑器内核保留 `deck` / `storyline` 体裁投影或做成系统级常驻多目录守护进程（否决）**：前者把提案假设锁死在通用 Markdown 编辑器里，阻碍服务长文与日常笔记；后者大幅抬升后台进程运维与跨目录状态同步复杂度。
- **将防串台租约与 5 秒心跳合并在同一份租约文件中（否决）**：会导致空闲期持续触发磁盘写入与侧栏重载风暴，且一旦后台监听暂离就会锁死用户在浏览器中的正常编辑与离线提交。
- **在离线侧栏无条件内联数 MB 的 Mermaid 图表包（演进见 [ADR-0004](./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md)）**：初版为保轻量首屏引入的四层围栏扫描与自动重建协议已被 [ADR-0004](./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md) 的只读命令通道懒加载取代。

## Consequences

- `planners-proposal`、`planners-bypage` 与 `editor` 作为轻量外部`领域协议`复用同一编辑器内核，互不耦合。
- 监听离线只表示无法即时唤醒 Agent。编辑服务可用且租约有效时仍可保存和派发，持久化成功才能显示已排队。服务断连或保存失败时保留本地输入并提示重试，不显示已保存或已提交。重连后按租约读回原任务。新对话接管后旧端只读，禁止旧端写回及派发。
