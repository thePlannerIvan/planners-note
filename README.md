[Planner’s Desk 总览](https://github.com/thePlannerIvan)　/　专项工具

# <img src="assets/planners-note.svg" width="32" height="32" alt="" /> Note

在 Note 里，改稿意见就写在原文旁边。选中一段话，告诉 AI 你想怎么改。修改建议会和原文对照显示，你可以逐处采纳，也可以保留原句。

[![选中一段写下批注，逐处决定是否采纳 AI 的修改。](https://demyth.info/skills/media/desk/planners-note.webp)](https://demyth.info/skills/#planners-note)

<details>
<summary>English · First example</summary>

Select a passage in Note and leave a comment about what you want to change. Compare the AI’s edits with the original in context and decide which changes to keep.

> Use planners-note. Open a note saying that a four-week pilot cut average pickup time from 12 to 7 minutes. Wait for my annotation, then suggest edits.

</details>

[观看演示](https://demyth.info/skills/#planners-note) · [Planner’s Desk](https://demyth.info/skills/)

## 安装

需要 Node.js 20 以上版本、浏览器和可写的 Markdown 文件。在项目目录打开支持 Skills 的 AI 工具，把这段话发给它。

> 请在当前项目依次安装 planners-review-core、planners-note，仓库均在 https://github.com/thePlannerIvan 下。完成后检查能否加载各自的 SKILL.md。

也可以在项目目录用终端安装。

```bash
npx skills add https://github.com/thePlannerIvan/planners-review-core --skill planners-review-core -y
npx skills add https://github.com/thePlannerIvan/planners-note --skill planners-note -y
```

## 试一次

> 请用 planners-note 新建并打开「试点.md」，正文写「在为期四周的试点期间，顾客从下单到取货所需的平均时间由原来的 12 分钟缩短到了 7 分钟。」等我提交批注后，只给修改建议。

选中整段，按 ⌘K，写「精简到一行，保留周期和数据。」按 ⌘Enter 提交。收到建议后，核对四周、下单到取货、平均用时从 12 分钟降至 7 分钟这几项。点绿色才会用建议替换原句。

## 写作与审阅

- **写作**　光标进入粗体、斜体、删除线或行内代码时，可以看到对应的 Markdown 符号。点顶部文件名可切换字体、纸宽和源码，点旁边的状态点可查保存进度和会话连接。
- **批注**　鼠标选词后稍停，浮条会出现。用键盘时，选词后按 ⌘K 即可批注。不选文字则批注当前段落或列表项。要批注整篇，点右栏的「＋」。
- **修订**　点红色保留原文，点绿色采纳改文。整句里加深的词标出差异，点任一处都决定整句。按 ⌘Z 可撤销上一次决定。
- **通读**　按住 ⌥P 临时查看采纳后的全文，松开回到原处。也可以点右下角的修订计数进入预览，按 Esc 退出。预览不会采纳建议。
- **存疑**　点问号勾选，再点「提交存疑」。可在右栏查看进度和已处理的依据。需要改文时仍由你决定是否采纳。资料不足的疑问会保留。

如果出现 ENOENT，请检查文件名与当前目录。提交后可在批注旁查看进度。“等待确认”表示尚无送达凭据。若长时间没有变化，请回到打开文稿的原对话核对该批任务，无需再次提交。

阿祖不看 TVC · [demyth.info](https://demyth.info)

[技术说明](TECHNICAL.md) · [使用规则](SKILL.md)

## 品牌边界、开源协议与商业合作

- **许可协议**：以 [AGPL-3.0-only](LICENSE) 发布，允许商业使用；若对外提供修改版或网络服务，须按协议公开对应源码。
- **署名与商标**：请保留 [NOTICE](NOTICE) 中的作者与来源信息；Skill 内部来源识别默认不写入最终客户交付物。修改或衍生版本请标注 fork 且不得暗示官方背书，详见 [TRADEMARK.md](TRADEMARK.md)。
- **商业支持**：企业协同编辑器定制、私有部署或闭源商业授权，请联系 `Lawyif@163.com` 或访问 [demyth.info](https://demyth.info)，详见 [COMMERCIAL.md](COMMERCIAL.md)。

## 相关项目

[Review Core](https://github.com/thePlannerIvan/planners-review-core) · [Editor](https://github.com/thePlannerIvan/editor) · [Proposal](https://github.com/thePlannerIvan/planners-proposal)
