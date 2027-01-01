# Note 技术说明

[返回使用指南](README.md)

## 核心机制与契约

- **旁路锚定（写盘严格定位 + 读取三层重定位）**：写盘期确定性定位并自动捕获完整锚点（零 `stale` 落盘，支持部分成功批处理与候选行号诊断）；后续人工改稿时基于 `blockHash + exact` → `prefix/suffix` 上下文窗口 → 章节模糊匹配动态重定位，旁路数据隔离保存在 `<doc-dir>/.planners-note/<bucket>/`，磁盘 `.md` 保持纯净文档。
- **统一协作队列与三路合并**：`queue.json`（`planners-note-queue/2`）单文件原子持久化批注抽屉与待办任务，支持主动投递后原对话按任务号认领、同一绑定备用监听与续接与 `--release` / `--cancel` 崩溃恢复安全阀；外部工具修改磁盘 `.md` 时基于共享 `blobs/` 对象池的 `baseline.json` 执行段落级三路合并，落盘前向 `history/` 归档快照（上限 50 份）。
- **单文档单活跃租约、按需图表加载与薄 ESM 接缝**：`lease.json` 绑定唯一活跃会话并与 `presence.json` 监听在线态解耦；DSH 侧栏首屏轻量，Mermaid 图表经只读 `mermaid_bundle` 命令通道按需加载；兄弟 Node Skill 统一经公开入口 `scripts/api.mjs` 集成。完整运行时契约见 [contracts/planners-note.md](contracts/planners-note.md)，术语表见 [GLOSSARY.md](GLOSSARY.md)。

## CLI 单入口（`scripts/planners-note.mjs`）

```bash
# 查看完整参数
node scripts/planners-note.mjs --help

# Codex 在可见内置浏览器打开首行返回的 URL。Antigravity 改用 --open
node scripts/planners-note.mjs open path/to/doc.md --no-open

# 生成 DSH 侧栏审阅面（review-surface/2.0.0）
node scripts/planners-note.mjs surface path/to/doc.md --json

# 仅限 active_delivery=false 且已确认同一会话时使用一次备用监听
node scripts/planners-note.mjs wait path/to/doc.md --session <id>

# 推送精简红绿修订（replace）、存疑标记（flag）或清除已处理存疑（--dismiss <flag-id>），不改磁盘 .md
node scripts/planners-note.mjs suggest path/to/doc.md --file suggestions.json

# 原对话按通知中的任务号领取。resumed=true 不重复处理
node scripts/planners-note.mjs tasks path/to/doc.md --claim <task-id> --session <id>

# 列出活跃任务（--all 查历史）
node scripts/planners-note.mjs tasks path/to/doc.md
```

## 目录结构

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

## 测试与构建

```bash
# 运行完整单元、契约与 Playwright 浏览器 E2E 套件（需全局或本地安装 playwright）
npm test

# 重新打包前端 ProseMirror bundle
node editor-src/build.mjs
```

## 兼容入口

已有逐页撰写流程可继续使用 [Bypage](https://github.com/thePlannerIvan/planners-bypage)。

## 编辑器实景

![批注与正文](assets/showcase/note-workbench.png)

## English Summary

Planners-note is a protocol-agnostic WYSIWYG Markdown collaborative editor built on ProseMirror/TipTap. It keeps `.md` files on disk 100% free of anchor comments while surfacing AI rewrites as click-to-accept red/green inline diffs, neutral yellow inline flags, and inline `Cmd+K` / selection annotations across both local browsers and DSH sidebars—backed by a unified atomic queue, lazy Mermaid loading, and a thin public ESM API seam.
