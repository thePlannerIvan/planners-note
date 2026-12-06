# Planners-note

[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)
[![Backend](https://img.shields.io/badge/backend-planners--md%2F1-2F6F4F)](review-backend.json)

**100% 纯净无锚点的 Bear 浮纸 Markdown 人机协作编辑器：保留磁盘文件绝对纯净，将所有模型改写、即时指令与文章校对统一为可点选、可撤销的行内红绿修订（`replace`）与存疑标记（`flag`）。**

> 作者：阿祖不看 TVC（小红书同名）· [demyth.info](https://demyth.info) · [Lawyif@163.com](mailto:Lawyif@163.com)

---

## 核心特性

- **磁盘 100% 纯净无锚点**：绝不往 `.md` 原文插入私有注释，随时可直接提交版本控制或交付下游；基于旁路三层模糊锚定（`blockHash + exact` → `prefix/suffix` 上下文窗口 → 章节模糊匹配），前置增删数十行仍精准重定位。
- **人机协作双通道**：
  - **`Cmd+K` 即时指令**：选中文本或置于段落内按 `Cmd+K` 弹出单行指令框，回车直达当前对话并在选区原位回流建议。
  - **批注抽屉与整篇批注**：支持长文通读攒多条片段或整篇意见后打包提交，并保留任务与版本历史快照。
- **Opt-in 行内建议与可撤销事务**：`replace` 以红字删除线/绿字替换成对呈现（纯删除自动借邻字成对），悬停显示纯文字理由浮卡；未点选一律保留原文，点绿或顶栏「全部采纳」以本地事务写入缓冲区并完整进入 `Cmd+Z` 撤销栈。`flag` 以淡黄高亮呈现，勾选后一键派发联网查证。
- **Typora 级流畅写作**：单实例增量 CodeMirror 6、粘贴/拖图零弹窗自动落盘、表格格内 `Tab`/`Enter` 导航与 TSV/HTML 转换、代码块高亮与一键复制、`Cmd+F`/`Cmd+H` 查找替换及实时字数统计。
- **零运维双宿主**：DSH 侧栏通过 `planners-review-core` 懒加载长驻 Worker；本地浏览器采用 HTTP + SSE 实时推送与事件驱动 `wait` 唤醒，关页自动退出。

## 快速使用

```bash
# 查看完整参数
node scripts/planners-note.mjs --help

# 本地打开任意 Markdown 文档
node scripts/planners-note.mjs open path/to/doc.md --open

# 生成 DSH 侧栏审阅面
node scripts/planners-note.mjs surface path/to/doc.md --json

# 推送内联建议（不改磁盘 .md）
node scripts/planners-note.mjs suggest path/to/doc.md --file suggestions.json

# 读取或完结旁路任务
node scripts/planners-note.mjs tasks path/to/doc.md --take

# 校验同级 doc-assets/1 图资产清单
node scripts/planners-note.mjs validate-assets path/to/doc.md
```

运行时与旁路状态契约见 [contracts/planners-note.md](contracts/planners-note.md)。

## 测试与构建

```bash
# 运行完整单元、契约与 Playwright 浏览器 E2E 套件
NODE_PATH="$(npm root -g)" npm test

# 重新打包前端 CodeMirror 6 bundle（零常驻 node_modules）
node editor-src/build.mjs
```
