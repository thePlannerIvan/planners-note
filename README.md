# <img src="assets/planners-note.svg" width="32" height="32" alt="" /> Planners-note

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-2563eb)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)
[![Backend](https://img.shields.io/badge/backend-planners--note%2F1-2F6F4F)](review-backend.json)

**给 AI 改稿加上“所见即所得 + 点选式红绿修订”的纯净 Markdown 编辑器：你的原文件保持 100% 干净不塞任何标记，改哪里、留哪里全由你点绿采纳或点红保留，支持划词内联批注与 `Cmd+K` 召唤修改。**

> [Planner’s Desk](https://demyth.info/skills/) · 作者：阿祖不看 TVC（小红书同名）· [demyth.info](https://demyth.info) · [Lawyif@163.com](mailto:Lawyif@163.com)

---

<p align="center">
  <a href="https://demyth.info/skills/#planners-note" title="点击观看 1080p 有声完整产品演示">
    <img src="https://demyth.info/skills/media/planners-note-preview-v1.webp?v=2" alt="Planners Note 产品交互演示：划词批注，与 AI 共写" width="100%" />
  </a>
</p>

<p align="center">
  <em>划词批注，与 AI 共写：自己写得顺，关键处叫 AI 精修 · <a href="https://demyth.info/skills/#planners-note">观看 1080p 有声完整演示 ↗</a></em>
</p>

<p align="center">
  <img src="assets/showcase/note-workbench.png" alt="Planners-note 实时协作编辑器实景" width="100%" />
</p>

## 一句话看懂：它帮你做什么

让 AI 帮你改一篇文章或提案时，传统做法只有两种折磨：要么 AI 直接把你的 `.md` 原文覆盖面目全非，要么往正文里塞满各种注释标签弄脏文件；你改完一轮，都不知道哪句是它擅自改的。

**Planners-note** 用一套极简微灰双栏的 ProseMirror 所见即所得编辑器把人机协作拉回直觉体验：

```text
任意纯净 .md 文件（文章 / 提案主线 / 逐页稿 / 笔记）
  → 1. 在浏览器或侧栏打开极简微灰双栏编辑器（左目录 + 中央纸面 + 右批注栏）
  → 2. 你像用常规编辑器一样直接改字，或划词浮条 / 按 Cmd+K 写下内联批注发给 AI
  → 3. AI 推送点选式红绿修订与淡黄存疑标记，不直接覆写你的原文
  → 4. 你点绿采纳（可 Cmd+Z 撤销）、点红保留或一键全部采纳；磁盘 .md 始终 100% 纯净无锚点
```

- **ProseMirror 所见即所得**：表格、代码块、Mermaid 图、折叠标题与粘贴自动存图开箱即用，告别源码满屏符号的阅读割裂感。
- **点选式红绿修订 + 淡黄存疑标记**：AI 建议以红底原文（无删除线）/ 绿底建议成对呈现（未点选一律保留原文），需进一步核对或跟进的片段以淡黄存疑标记高亮呈现，支持勾选回流对话跟进与显式消标。
- **划词浮条 / `Cmd+K` 内联批注**：选中任意句子通过划词浮条或 `Cmd+K` 记下修改意见（也支持整篇批注），按 `Cmd+Enter` 即可打包发回当前对话。

---

## 什么时候选我 vs 选别的 Skill

| 你的当下场景 | 用哪个 Skill | 分工 |
| --- | --- | --- |
| 想用所见即所得编辑器打开任意 `.md` 手改、划词批注或逐条点选 AI 修改建议 | **本 Skill (`planners-note`)** | 专注纯净文档编辑、内联批注与红绿修订呈现 |
| 要对写好的中文长文做字词标点、表达与事实存疑三层校对 | [`editor`](https://github.com/thePlannerIvan/editor) | `editor` 负责校稿判断并自动把结果推到本编辑器让你点选 |
| 要从零梳理商业提案主线或展开 PPT 逐页文案 | [`planners-proposal`](https://github.com/thePlannerIvan/planners-proposal) / [`planners-bypage`](https://github.com/thePlannerIvan/planners-bypage) | 负责提案结构与核查，最终同样在本编辑器里陪你改稿 |
| 要在任意现成 HTML 网页或报告上直接框选批注 | [`planners-review-core`](https://github.com/thePlannerIvan/planners-review-core) | 负责静态 HTML 网页的网页批注，本工具专注 `.md` 文档 |

---

## 30 秒上手与安装

### 方式一：通用 Agent 平台（Claude Code / Codex / Antigravity / Cursor，零插件本地浏览器即用）

**安装提示词（直接发给你的 Agent）**：

```text
请帮我安装 planners-note Skill 及它的配套审阅底座：使用 npx skills add 依次安装 https://github.com/thePlannerIvan/planners-review-core 和 https://github.com/thePlannerIvan/planners-note。
```

或自己手动在终端运行以下两条命令（需 Node.js 20+）：

```bash
npx skills add https://github.com/thePlannerIvan/planners-review-core --skill planners-review-core -y
npx skills add https://github.com/thePlannerIvan/planners-note --skill planners-note -y
```

### 方式二：DSH（DeepSeek Harness 桌面端）用户（可选增强：原生右侧栏体验）

如果你使用 DeepSeek Harness（DSH），可以通过一键安装器 [Planners Form](https://github.com/thePlannerIvan/planners-form) 在设置页勾选安装，并配合 [DSH Review Dock](https://github.com/thePlannerIvan/dsh-review-dock) 获得原生右侧栏审阅体验；没有 DSH 也不影响任何功能，所有审阅界面会自动在本地浏览器打开。

### 装完怎么对 AI 开口？（直接复制）

```text
用 $planners-note 打开我当前目录下的 draft.md，我想在网页里边看边划词批注，再由你给出红绿修订建议让我点选。
```

---

<details>
<summary>开发者说明：CLI、架构细节、目录结构与测试（普通用户可忽略）</summary>

### 核心机制与契约

- **旁路锚定（写盘严格定位 + 读取三层重定位）**：写盘期确定性定位并自动捕获完整锚点（零 `stale` 落盘，支持部分成功批处理与候选行号诊断）；后续人工改稿时基于 `blockHash + exact` → `prefix/suffix` 上下文窗口 → 章节模糊匹配动态重定位，旁路数据隔离保存在 `<doc-dir>/.planners-note/<bucket>/`，磁盘 `.md` 保持纯净文档。
- **统一协作队列与三路合并**：`queue.json`（`planners-note-queue/2`）单文件原子持久化批注抽屉与待办任务，支持本地 `wait` 原子唤醒认领、同会话续接与 `--release` / `--cancel` 崩溃恢复安全阀；外部工具修改磁盘 `.md` 时基于共享 `blobs/` 对象池的 `baseline.json` 执行段落级三路合并，落盘前向 `history/` 归档快照（上限 50 份）。
- **单文档单活跃租约、按需图表加载与薄 ESM 接缝**：`lease.json` 绑定唯一活跃会话并与 `presence.json` 监听在线态解耦；DSH 侧栏首屏轻量，Mermaid 图表经只读 `mermaid_bundle` 命令通道按需加载；兄弟 Node Skill 统一经公开入口 `scripts/api.mjs` 集成。完整运行时契约见 [contracts/planners-note.md](contracts/planners-note.md)，术语表见 [GLOSSARY.md](GLOSSARY.md)。

### CLI 单入口（`scripts/planners-note.mjs`）

```bash
# 查看完整参数
node scripts/planners-note.mjs --help

# 本地浏览器打开任意 Markdown 文档并绑定会话租约
node scripts/planners-note.mjs open path/to/doc.md --session <id> --open

# 生成 DSH 侧栏审阅面（review-surface/2.0.0）
node scripts/planners-note.mjs surface path/to/doc.md --json

# 本地事件驱动等待任务回流（唤醒即原子认领，同会话重启自动续接）
node scripts/planners-note.mjs wait path/to/doc.md --session <id>

# 推送精简红绿修订（replace）、存疑标记（flag）或清除已处理存疑（--dismiss <flag-id>），不改磁盘 .md
node scripts/planners-note.mjs suggest path/to/doc.md --file suggestions.json

# 列出活跃任务（--all 查历史）、DSH 领取（--take）、崩溃释放/取消（--release/--cancel）或完结（--complete）
node scripts/planners-note.mjs tasks path/to/doc.md
```

### 目录结构

```text
planners-note/
├── SKILL.md
├── GLOSSARY.md
├── review-backend.json       # planners-note/1 后端发现名片
├── contracts/                # planners-note/1 运行时与旁路契约
├── editor-src/               # TipTap / ProseMirror 前端源码与 esbuild 打包脚本
├── assets/                   # 自包含前端壳层（app-*.js）、ProseMirror 与按需 Mermaid 资源
├── scripts/
│   ├── planners-note.mjs     # CLI 唯一入口
│   ├── api.mjs               # 薄公开 ESM 编程接缝（供兄弟 Skill 调用）
│   └── lib/                  # 双宿主路由、服务器、租约、三路合并、旁路锚定与统一协作队列
└── test/                     # 单元、契约、性质与 Playwright 浏览器 E2E 测试
```

### 测试与构建

```bash
# 运行完整单元、契约与 Playwright 浏览器 E2E 套件（需全局或本地安装 playwright）
npm test

# 重新打包前端 ProseMirror bundle
node editor-src/build.mjs
```

</details>

---

## 品牌边界、开源协议与商业合作

- **许可协议**：以 [AGPL-3.0-only](LICENSE) 发布，允许商业使用；若对外提供修改版或网络服务，须按协议公开对应源码。
- **署名与商标**：请保留 [NOTICE](NOTICE) 中的作者与来源信息；Skill 内部来源识别默认不写入最终客户交付物。修改或衍生版本请标注 fork 且不得暗示官方背书，详见 [TRADEMARK.md](TRADEMARK.md)。
- **商业支持**：企业协同编辑器定制、私有部署或闭源商业授权，请联系 `Lawyif@163.com` 或访问 [demyth.info](https://demyth.info)，详见 [COMMERCIAL.md](COMMERCIAL.md)。

## 相关项目

- [Planners Review Core](https://github.com/thePlannerIvan/planners-review-core) —— 双宿主审阅接缝与静态 HTML 网页批注底座
- [Editor](https://github.com/thePlannerIvan/editor) —— 中文文章三层校对与风格记忆 Skill
- [Planners Proposal](https://github.com/thePlannerIvan/planners-proposal) —— 商业提案主线（Storyline）共创 Skill
- [Planners Bypage](https://github.com/thePlannerIvan/planners-bypage) —— PPT 逐页正文、内容示意图与事实核查门禁 Skill

## English Summary

Planners-note is a protocol-agnostic WYSIWYG Markdown collaborative editor built on ProseMirror/TipTap. It keeps `.md` files on disk 100% free of anchor comments while surfacing AI rewrites as click-to-accept red/green inline diffs, neutral yellow inline flags, and inline `Cmd+K` / selection annotations across both local browsers and DSH sidebars—backed by a unified atomic queue, lazy Mermaid loading, and a thin public ESM API seam.
