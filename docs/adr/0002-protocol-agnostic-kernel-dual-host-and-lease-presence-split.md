---
status: accepted
references: ./0001-pure-markdown-sidecar-anchoring-and-dirty-block-codec.md, ./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md
---

# 协议无关协作内核、按需双宿主拓扑与「会话租约 / 监听在线态」解耦

`协作内核（Collaboration Kernel）`保持 **100% 协议无关**：彻底剥离特定商业幻灯片或提案体裁的内置模式、章节投影与编辑期结构拒存，编辑器只理解标准 Markdown 结构，所有提案主线、逐页正文与文章校对规则均作为外部`领域协议`独立演进并由各自`门禁（Gate）`校验。

运行时采取**零常驻守护进程的按需双宿主同源路由拓扑**：本地无插件模式采用单文档长连接 HTTP + SSE 实时推送（支持旁路与源文件变更监听，在无活跃连接与在途请求后优雅自动退出）；DSH 侧栏模式通过 `planners-review-core` 的 `review-backend/1` 清单与长驻 `worker_stdio` 工作进程接入，并声明旁路监听列表以驱动侧栏实时同步。两种模式共用同一套命令路由分发器，跨进程写盘使用「临时目录写入归属信息 + 原子重命名 + 随机凭证校验释放」的纯 Node 原子锁；Mermaid 重型渲染包的双宿主按需加载策略见 [ADR-0004](./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md)（已取代原 DSH 审阅面按需内联重建方案）。

为根治心跳续租引发的空闲期磁盘写入与重绘风暴，严格拆分**`会话租约（Session Lease）`**与**`监听在线态（Waiter Presence）`**：
- **会话租约**约束文档操作权。再次打开不自动接管，显式接管使旧端只读。已提交任务保持原绑定，无归属任务不得由后来者自动认领。
- **监听在线态**只表征备用等待者是否在线。原对话主动投递优先，缺少能力时才使用同绑定等待者。空闲期零文件重写。

## Considered Options

- **在编辑器内核保留 `deck` / `storyline` 体裁投影或做成系统级常驻多目录守护进程（否决）**：前者把提案假设锁死在通用 Markdown 编辑器里，阻碍服务长文与日常笔记；后者大幅抬升后台进程运维与跨目录状态同步复杂度。
- **将防串台租约与 5 秒心跳合并在同一份租约文件中（否决）**：会导致空闲期持续触发磁盘写入与侧栏重载风暴，且一旦后台监听暂离就会锁死用户在浏览器中的正常编辑与离线提交。
- **在离线侧栏无条件内联数 MB 的 Mermaid 图表包（演进见 [ADR-0004](./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md)）**：初版为保轻量首屏引入的四层围栏扫描与自动重建协议已被 [ADR-0004](./0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md) 的只读命令通道懒加载取代。

## Consequences

- `planners-proposal`、`planners-bypage` 与 `editor` 作为轻量外部`领域协议`复用同一编辑器内核，互不耦合。
- 监听离线不妨碍主动投递。编辑服务正常且持有租约时可保存和派发。持久化只证明已提交，队列确证后才能显示排队中。断连时保留输入，重连按原绑定和批次对账。旧端失去租约后禁止写回及派发。
