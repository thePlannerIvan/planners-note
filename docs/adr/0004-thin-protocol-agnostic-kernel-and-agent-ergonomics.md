---
status: accepted
references: ./0001-pure-markdown-sidecar-anchoring-and-dirty-block-codec.md, ./0002-protocol-agnostic-kernel-dual-host-and-lease-presence-split.md, ./0003-wysiwyg-click-to-pick-revisions-and-note-lifecycle.md
---

# 薄内核协议无关净化、命令通道按需图表加载、Agent 易用性与旁路队列收口

随着 `Planners-note` 与提案主线、逐页正文、商业视觉画布及中文三层文章校对多轮协同演进，通用 Markdown 协作内核逐渐渗入局部下游协议、四层特判机制、历史兼容垫片与 Agent 调用摩擦：编辑器内混入了面向下游交接的 `validate-assets` / `doc-assets/1` 资产清单门禁；`存疑标记（flag）`被 `editor` 专属的「核查方向：」文案、`verifyHint` 字段、封闭来源枚举与手册中的联网核查规程绑定，且 `editor` 直接跨仓导入 5 个内部模块；DSH 侧栏的 Mermaid 按需内联蔓延为跨块扫描器、绑定状态、建议推入重建 HTML 与 Agent 重载仪式的四层泄漏；本地 `wait` 仅唤醒不认领迫使 Agent 额外执行 `tasks --take` 并留出待领窗口竞态；`suggest` 同时接受五种重叠输入形态、缺参静默阻塞 stdin、将写盘期失配或歧义锚点静默落盘为 `stale`、在 `added[]` 漏出 `resolved` 状态并默认回吐历史全量建议；四套重叠的 `flag` 清除方言并存；`notes` 与 `tasks` 分离在两份旁路文件中，外加约 240 行三代历史格式迁移垫片、已退役的 `heartbeat` 路由（与清单只读声明自相矛盾）、250 ms 轮询定时器与违背词表的 `#reviewDock` 选择器拖重了整个内核。

以下五项记录 v2.0 的架构决策。关于存疑跟进与批注的后续行为，参见 [ADR-0005](./0005-collaborative-writing-and-review.md)。

1. **彻底剥离 `validate-assets` 与 `doc-assets/1` 交接清单协议**：`Planners-note` 仅服务纯 Markdown 人机协同编辑与干净的双宿主集成，完整移除 `validate-assets` 子命令与 `doc-assets/1` 清单（含化石字段 `anchors: []` 与 `replaced_from_sha256`）校验；保留本编辑器自身的图片字节签名上传、目录内相对路径与符号链接包含性`守卫（Guard）`及安全静态服务（含 SVG 沙箱头）；同步协调移除下游 `planners-board` 入库时对 `planners-note validate-assets` 的机会式探测及 `planners-bypage` 评测中的对应依赖。
2. **净化`存疑标记（flag）`为协议无关非替换高亮原语，并暴露薄公开 ESM 编程接缝**：保留通用行内非替换高亮、勾选回流对话与单一规范清除路径（收敛四套重叠清除方言：模型侧统一归口 `suggest --dismiss` / `{ dismiss }`，彻底退役内联 `{ status: "dismissed" }`/`{ dismiss: true }` 项及 `tasks --complete --dismiss-flags`/`--dismiss`；浏览器交互裁决单走 `suggest_decide`）；剥离内核、前端与手册中的全部 `editor` 专属语义（移除硬编码「核查方向：」文案，将 `verifyHint` 泛化为通用可选补充说明 `detail`，将封闭来源枚举改为开放非空字符串标签且仅保留 `'external'` 为内核三路合并冲突标识，移除手册中的联网核查指引交回外部`领域协议`）；对外提供薄而稳定的公开 ESM 编程接缝，协调 `editor` 与 `planners-proposal` 评测从深层内部模块直连迁移至此唯一公开入口。
3. **用只读命令通道懒加载彻底消除四层 DSH Mermaid 泄漏**：从纯 Markdown 块扫描器中移除 Mermaid 围栏检测、从绑定文件移除 `mermaid_inlined`、从 `suggest` 移除重建侧栏 HTML 副作用与 `mermaid_upgraded: true` 回执、移除 `--mermaid` CLI 标志及全部 Agent 侧栏重载仪式。DSH `index.html` 默认保持轻量；无论人类键入 `/mermaid` 还是 Agent 推入含 Mermaid 围栏的`修订建议（replace）`，前端均经只读命令通道（在 `review-backend` 清单声明为只读、传输载荷经压缩或分片稳居命令输出上限之内）按需拉取图表引擎并通过 `blob:` URL 单例执行。经真实 DSH 侧栏 WebView 端到端实测验证；若宿主 Electron/WebView 的 CSP 明确阻断 `blob:` 脚本执行，则直接退回 DSH HTML 统一内联方案，绝不恢复四层检测与重建协议。
4. **全面升级 Agent 易用性（任务原子认领、精简 `suggest` 与部分成功批处理、精简回执与活跃任务视图）**：
   - **任务原子认领与崩溃恢复**。主动投递仅通知原对话，Agent 按批次认领。备用 `wait` 仅在绑定一致时持文档写锁，直接将目标任务从 `pending` 原子流转为 `claimed`（淘汰 `acked_by_waiter`），消除冗余 `tasks --take` 往返与待领窗口编辑竞态；保留崩溃/中断恢复能力——同会话重连自动浮现并续接自身未完结的 `claimed` 任务，并在 CLI（`--release` / `--cancel`）与编辑前端提供显式释放/取消安全阀，避免对话异常死亡永久锁死人工批注。
   - **精简 `suggest` 输入、写盘期零 `stale` 与部分成功批处理**：收敛为单一规范精简输入（`{ exact, replacement?, reason?, detail?, kind?, nth?, prefix?, suffix?, headingPath? }`，写盘时自动补全完整`旁路锚定`），退役五套重叠输入形态并修复缺参静默卡死 stdin；写盘期严格确定性解析，绝不把失配或歧义锚点落盘为 `stale`（右栏「原文已变动」兜底严格留给后续人工改稿引起的真实漂移）；批处理采用**部分成功语义**——同一批次中全部无歧义合法项原子提交，对无效输入、失配或歧义逐项拒绝并返回逐条结构化诊断（错误码、匹配次数、行号与候选上下文）及独立部分成功状态码，使 Agent 只需重试失败项。
   - **精简回执与活跃默认任务列表**：`suggest` 回执中每条 `added[]` 直接内联 `resolved` 状态与偏移区间（修复原有缺失缺陷），默认省略历史全量 `suggestions[]`；`tasks` 默认仅返回活跃（`pending` / `claimed`）任务，历史终态任务需显式传入 `--all` 或 `--status`。
5. **清零历史旁路包袱、合并统一旁路协作队列并拆解臃肿模块**：在保证磁盘 `.md` `纯净文档` 100% 零改动的前提下，针对当次退役格式，彻底删除约 240 行三代历史格式迁移代码、已退役的 `heartbeat` 路由与续租函数（消除清单 `read_only_commands` 与 `mutating: true` 自相矛盾）、`lease_expires_at` / `--ttl` 与旧 `cmdk` 即时指令路径（保留 ⌘K 创建批注）、`block.type === 'image'` 死判断、违背词表的 `#reviewDock`/`.review-dock` 选择器（统一更名为`审阅微条（Review Micro-bar）`语义）及 250 ms `setInterval` 在线轮询器；将分离的批注与任务文件合并为单一旁路协作队列存储（消除约 180 行跨文件外键同步与取消编排，同步精简侧栏 `watch` 清单）；沿清晰领域接缝拆解超大内核队列、CLI/宿主适配与前端控制器模块，同时完整守住所有既有确定性不变量。

## Considered Options

- **在 `suggest` 批量推送中采用整批原子拒绝（Whole-batch atomic reject）而非部分成功批处理（否决）**：当 Agent 单轮推送 15–20 条改写或校对建议、仅个别短语因重复出现存在歧义时，整批全拒会迫使模型重复生成并提交全部合法项，显著放大 token 消耗与重试往返；部分成功批处理在严守「写盘期零 `stale` 落盘」的前提下，原子提交全部无歧义合法项并仅向模型回传失败项的精确候选上下文，大幅降低重试成本。
- **DSH 侧栏无条件始终内联数 MB 的 Mermaid 引擎 vs 只读命令通道懒加载（默认否决无条件内联，仅保留为 CSP 阻断时的干净兜底）**：绝大多数纯文本文档不包含图表，命令通道懒加载同时兼顾了纯文本首屏轻量化与零跨层协议污染（无论人类键入 `/mermaid` 还是 Agent 推入建议均自动生效）；仅在真实 DSH Electron/WebView CSP 确认阻断 `blob:` 脚本时才退回统一内联，彻底杜绝回归四层检测与重载仪式。
- **彻底删除`存疑标记（flag）`原语而非将其净化为协议无关原语（否决）**：不附带替换文本的行内定位高亮、勾选回流与清除闭环是跨校稿、事实核查与方案审阅共享的通用基础能力；既往问题源自泄露进内核的 `editor` 专属文案与四套重叠清除方言，净化原语并暴露薄 ESM 接缝比逼迫各领域协议另造第二套前端界面更简洁内聚。
- **继续保留 `validate-assets`、分离式双队列文件与三代历史格式迁移垫片（否决）**：`doc-assets/1` 是下游提案与画布的交接契约（且 `planners-board` 与 `planners-bypage` 均已具备独立校验器），放在通用编辑器内只会放大跨仓耦合；旧格式迁移分支与双文件同步增加一致性风险。退役范围限于旧格式，现行批注、任务、存疑、建议与版本历史不能由 Markdown 重建。

## Consequences

- 协作内核保留通用任务、修订和存疑能力。具体核查规程由领域协议负责，Agent 可根据逐项回执只重试失败项。
- 跨仓协调边界清晰收敛：`editor` 迁移至公开 ESM 编程接缝并自行格式化领域文案（如核查方向）传入通用 `detail`；`planners-board` 移除对 `planners-note validate-assets` 的机会式探测；`planners-bypage` 清理对应 `validate-assets` 评测断言与文档引用；`planners-proposal` 同步精简 `wait`/`tasks`/`suggest` 规程并迁移评测导入至公开接缝。
- 旁路协作队列由双文件收口为单一队列存储，磁盘 `.md` 原文 100% 兼容且零迁移成本；旧格式迁移策略仅适用于当次格式切换。当前会话重连或新会话接管须读取已有持久记录，禁止清空并重建活跃队列。

### 与协作编辑器增强的关系

- 通用批次中合法的新增建议和显式清除可以分别成功。把存疑转成修订时，两者存在依赖。Agent 必须先确认对应修订已成功入队且定位有效，再单独清除原标记。不能从同一批次里其他项成功推断这一条成功。重试先核对已有结果。
- 当前任务列表只含活跃任务。「已处理」需要显式读取终态记录。批注完成可以归档，存疑消标仍走显式操作。旁路协作队列保存批注及其锚点、任务和派发时的上下文。审阅队列保存修订建议与存疑标记的锚点及当前状态。任务快照不能覆盖最新原文。
