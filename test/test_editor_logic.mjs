import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import {
  parseImageLine,
  scanMarkdownBlocks,
  wordCountOf,
} from '../scripts/lib/block-scanner.mjs';
import {
  formatMarkdownTable,
  htmlTableToMarkdownTable,
  nodeFingerprint,
  parseInlineMarkdownToPmNodes,
  parseMarkdownFragmentToPmNodes,
  parseMarkdownToPmDoc,
  parseTableBlock,
  serializeNodeToMarkdown,
  serializePmDocDirty,
  serializeSliceToMarkdown,
  splitRawBlocks,
  tsvToMarkdownTable,
} from '../editor-src/dirty-markdown.js';
import {
  buildBlockPosMap,
  buildDocPosMap,
  capturePmAnchor,
  computeHeadingSubtreeIndices,
  resolveAnchorInPm,
  resolveMinimalNoteRange,
} from '../editor-src/pm-anchor.js';
import {
  classifyReplaceSuggestion,
  computeCleanReplaceEdit,
  computeRichInlineDiff,
  computeSuggestionDisplay,
  formatSuggestionRationale,
} from '../editor-src/suggestions.js';
import {
  createAiSuggestionsPlugin,
  dispatchAcceptAllPmSuggestions,
  dispatchAcceptPmSuggestion,
  dispatchRejectPmSuggestion,
  getSuggestionResolutionSummary,
  suggestionsPluginKey,
} from '../editor-src/extensions/ai-suggestions.js';
import { resolveAnchor as resolveBackendAnchor } from '../scripts/lib/sidecar-anchor.mjs';

const editorReq = createRequire(new URL('../editor-src/package.json', import.meta.url));
const importEditorEsm = (pkg) => import(pathToFileURL(editorReq.resolve(pkg).replace(/\.cjs$/, '.js')).href);
const { Schema } = await importEditorEsm('@tiptap/pm/model');
const { EditorState, TextSelection } = await importEditorEsm('@tiptap/pm/state');
const { history, undo, redo } = await importEditorEsm('@tiptap/pm/history');

const TEST_PM_SCHEMA = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      group: 'block',
      content: 'inline*',
      attrs: { blockUid: { default: null } },
    },
    heading: {
      group: 'block',
      content: 'inline*',
      attrs: { level: { default: 1 }, blockUid: { default: null } },
    },
    blockquote: {
      group: 'block',
      content: 'block+',
      attrs: { blockUid: { default: null } },
    },
    callout: {
      group: 'block',
      content: 'block+',
      attrs: {
        calloutType: { default: 'note' },
        title: { default: '' },
        collapsible: { default: false },
        collapsed: { default: false },
        blockUid: { default: null },
      },
    },
    bulletList: {
      group: 'block',
      content: 'listItem+',
      attrs: { blockUid: { default: null } },
    },
    orderedList: {
      group: 'block',
      content: 'listItem+',
      attrs: { start: { default: 1 }, blockUid: { default: null } },
    },
    listItem: {
      content: 'paragraph block*',
    },
    taskList: {
      group: 'block',
      content: 'taskItem+',
      attrs: { blockUid: { default: null } },
    },
    taskItem: {
      content: 'paragraph block*',
      attrs: { checked: { default: false } },
    },
    codeBlock: {
      group: 'block',
      content: 'text*',
      marks: '',
      code: true,
      attrs: { language: { default: null }, blockUid: { default: null } },
    },
    table: {
      group: 'block',
      content: 'tableRow+',
      attrs: { blockUid: { default: null } },
    },
    tableRow: {
      content: '(tableCell | tableHeader)+',
    },
    tableHeader: {
      content: 'block+',
      attrs: {
        colspan: { default: 1 },
        rowspan: { default: 1 },
        colwidth: { default: null },
        textAlign: { default: null },
      },
    },
    tableCell: {
      content: 'block+',
      attrs: {
        colspan: { default: 1 },
        rowspan: { default: 1 },
        colwidth: { default: null },
        textAlign: { default: null },
      },
    },
    horizontalRule: {
      group: 'block',
      attrs: { blockUid: { default: null } },
    },
    docImage: {
      group: 'block',
      atom: true,
      attrs: {
        src: { default: '' },
        alt: { default: '' },
        title: { default: '' },
        blockUid: { default: null },
      },
    },
    frontmatter: {
      group: 'block',
      atom: true,
      attrs: { raw: { default: '' }, blockUid: { default: null } },
    },
    linkRefDef: {
      group: 'block',
      atom: true,
      attrs: { raw: { default: '' }, blockUid: { default: null } },
    },
    hardBreak: {
      inline: true,
      group: 'inline',
      selectable: false,
    },
    text: { group: 'inline' },
  },
  marks: {
    bold: {},
    italic: {},
    strike: {},
    code: {},
    link: {
      attrs: {
        href: { default: '' },
        target: { default: '_blank' },
        rel: { default: 'noopener noreferrer nofollow' },
        title: { default: null },
      },
    },
  },
});

function pmDocFromMd(md) {
  const { doc } = parseMarkdownToPmDoc(md);
  return TEST_PM_SCHEMA.nodeFromJSON(doc);
}

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUNDLE_PATH = join(ROOT, 'assets', 'editor.bundle.js');

function loadEditorBundle() {
  const code = readFileSync(BUNDLE_PATH, 'utf8');
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    WeakSet,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox.DocMdEditor;
}

test('scanMarkdownBlocks handles fences, headings, compact lists, tables, blockquotes, and images', () => {
  const md = [
    '# Title',
    '',
    '- item 1',
    '- item 2',
    '',
    '```js',
    '# not a heading',
    'const x = 1;',
    '```',
    '',
    '| A | B |',
    '| --- | :--- |',
    '| **bold** | `code` |',
    '',
    '![shot](assets/20261202-101010-abcd.png)',
  ].join('\n');

  const blocks = scanMarkdownBlocks(md);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['heading', 'list', 'code', 'table', 'paragraph'],
  );
  assert.equal(blocks[4].isImage, true);
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[0].text, 'Title');
  const parsedTable = parseTableBlock(blocks[3].raw);
  assert.equal(parsedTable.header.length, 2);
  assert.deepEqual(parsedTable.align, [null, 'left']);
  assert.deepEqual(parseImageLine(blocks[4].raw), {
    alt: 'shot',
    path: 'assets/20261202-101010-abcd.png',
    title: '',
  });
});

test('tsvToMarkdownTable and htmlTableToMarkdownTable convert spreadsheet/web tables cleanly', () => {
  const tsv = '指标\tQ1\tQ2\nGMV\t100万\t145万\n留存率\t42%\t48%';
  const mdFromTsv = tsvToMarkdownTable(tsv);
  assert.ok(mdFromTsv);
  const parsedTsv = parseTableBlock(mdFromTsv);
  assert.deepEqual(parsedTsv.header, ['指标', 'Q1', 'Q2']);
  assert.deepEqual(parsedTsv.rows, [
    ['GMV', '100万', '145万'],
    ['留存率', '42%', '48%'],
  ]);

  const html = '<table><thead><tr><th>Name</th><th>Role</th></tr></thead><tbody><tr><td>Alice</td><td>PM</td></tr><tr><td>Bob</td><td>Eng</td></tr></tbody></table>';
  const mdFromHtml = htmlTableToMarkdownTable(html);
  assert.ok(mdFromHtml);
  const parsedHtml = parseTableBlock(mdFromHtml);
  assert.deepEqual(parsedHtml.header, ['Name', 'Role']);
  assert.deepEqual(parsedHtml.rows, [
    ['Alice', 'PM'],
    ['Bob', 'Eng'],
  ]);

  assert.equal(tsvToMarkdownTable('single line without tabs'), null);
  assert.equal(formatMarkdownTable([['A', 'B'], ['1', '2']]), '| A | B |\n| --- | --- |\n| 1 | 2 |');
});

test('dirty-block serializer round-trips complex unmodified Markdown 100% byte-for-byte', () => {
  const complexDoc = [
    '---',
    'title: "Byte Fidelity Spec"',
    'author: Ivan',
    '---',
    '',
    '# 主标题   ',
    '',
    'First paragraph with **bold**, *italic*, ~~strike~~, `code`, and [link](https://demyth.info).',
    '',
    '* Bullet using asterisk',
    '  * Nested asterisk item',
    '* Second bullet',
    '',
    '1. First ordered',
    '2. Second ordered',
    '',
    '- [ ] Unchecked task',
    '- [x] Checked task',
    '',
    '| Col A   | Col B     | Col C |',
    '| :---    | :-------: | ----: |',
    '| left    | **mid**   | `123` |',
    '',
    '> [!warning]- Careful note',
    '> Line 1 inside callout',
    '> Line 2 inside callout',
    '',
    '> Plain quote line 1',
    '>',
    '> Plain quote line 2',
    '',
    '~~~python',
    'def hello():',
    '    return "world"',
    '~~~',
    '',
    '```mermaid',
    'flowchart LR',
    '  A --> B',
    '```',
    '',
    '![diagram](assets/20261203-101010-1a2b.png)',
    '',
    '---',
    '',
    'Tail paragraph.',
    '',
  ].join('\n');

  const { doc, snapshotStore } = parseMarkdownToPmDoc(complexDoc);
  const roundTrip = serializePmDocDirty(doc, snapshotStore);
  assert.equal(roundTrip, complexDoc);
});

test('dirty-block serializer rewrites ONLY edited/inserted blocks while keeping untouched blocks verbatim', () => {
  const original = [
    '---',
    'project: Alpha',
    '---',
    '',
    '# Section One',
    '',
    'Paragraph to edit here.',
    '',
    '* Asterisk bullet 1',
    '* Asterisk bullet 2',
    '',
    '| Custom   | Widths    |',
    '| :------- | --------: |',
    '| keep     | formatting |',
    '',
    '~~~bash',
    'echo "untouched fence style"',
    '~~~',
    '',
  ].join('\n');

  const { doc, snapshotStore } = parseMarkdownToPmDoc(original);

  // Modify only the paragraph "Paragraph to edit here."
  const paraNode = doc.content.find((n) => n.type === 'paragraph');
  assert.ok(paraNode);
  paraNode.content = [{ type: 'text', text: 'Updated paragraph text.' }];

  // Insert a new heading + paragraph after the edited paragraph
  const idx = doc.content.indexOf(paraNode);
  doc.content.splice(
    idx + 1,
    0,
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Inserted Heading' }] },
  );

  const output = serializePmDocDirty(doc, snapshotStore);
  assert.ok(output.includes('Updated paragraph text.\n\n## Inserted Heading'));
  assert.equal(output.includes('Paragraph to edit here.'), false);

  // Untouched blocks MUST retain their non-canonical formatting byte-for-byte!
  assert.ok(output.includes('---\nproject: Alpha\n---'));
  assert.ok(output.includes('* Asterisk bullet 1\n* Asterisk bullet 2'));
  assert.ok(output.includes('| Custom   | Widths    |\n| :------- | --------: |\n| keep     | formatting |'));
  assert.ok(output.includes('~~~bash\necho "untouched fence style"\n~~~'));
});

test('dirty-block serializer handles node deletion, reordering, empty docs, and clipboard slice serialization', () => {
  const md = '# A\n\nBody A.\n\n# B\n\nBody B.\n';
  const { doc, snapshotStore } = parseMarkdownToPmDoc(md);
  // Swap # A + Body A after # B + Body B
  const aHead = doc.content[0];
  const aBody = doc.content[1];
  const bHead = doc.content[2];
  const bBody = doc.content[3];
  doc.content = [bHead, bBody, aHead, aBody];

  const reordered = serializePmDocDirty(doc, snapshotStore);
  assert.equal(reordered, '# B\n\nBody B.\n\n# A\n\nBody A.\n');

  const emptyParsed = parseMarkdownToPmDoc('');
  assert.equal(serializePmDocDirty(emptyParsed.doc, emptyParsed.snapshotStore), '');

  const fragNodes = parseMarkdownFragmentToPmNodes('## Sub\n\n- [x] Done');
  assert.equal(fragNodes[0].type, 'heading');
  assert.equal(fragNodes[1].type, 'taskList');
  assert.equal(serializeSliceToMarkdown(fragNodes), '## Sub\n\n- [x] Done');
  assert.equal(serializeNodeToMarkdown({ type: 'horizontalRule' }), '---');
  assert.equal(nodeFingerprint({ type: 'paragraph', attrs: { blockUid: 'x' }, content: [{ type: 'text', text: 'hi' }] }),
    nodeFingerprint({ type: 'paragraph', attrs: { blockUid: 'y' }, content: [{ type: 'text', text: 'hi' }] }));
  assert.equal(splitRawBlocks(md).blocks.length, 4);
});

test('offline editor bundle loads cleanly in sandbox and exposes TipTap + dirty serializer', () => {
  const bundle = loadEditorBundle();
  assert.equal(typeof bundle.Editor, 'function');
  assert.equal(typeof bundle.parseMarkdownToPmDoc, 'function');
  assert.equal(typeof bundle.serializePmDocDirty, 'function');
  const { doc, snapshotStore } = bundle.parseMarkdownToPmDoc('# Bundle Test\n\nOK.\n');
  assert.equal(bundle.serializePmDocDirty(doc, snapshotStore), '# Bundle Test\n\nOK.\n');
});

test('wordCountOf and computeHeadingSubtreeIndices work accurately', () => {
  const doc = [
    '# H1',
    '',
    'Intro text 中文测试.',
    '',
    '## H2 A',
    '',
    'Body A.',
  ].join('\n');

  const pmDoc = pmDocFromMd(doc);
  const h2AIdx = 2;
  const range = computeHeadingSubtreeIndices(pmDoc, h2AIdx);
  assert.equal(range.startIdx, 2);
  assert.equal(range.endIdx, 3);
  assert.ok(range.pmTo > range.pmFrom);

  const wc = wordCountOf(doc);
  assert.equal(wc.cjk, 4);
  assert.ok(wc.words > 4);
});

test('computeSuggestionDisplay borrows adjacent chars for pure deletion/insertion and computeCleanReplaceEdit cleans whitespace/punctuation', () => {
  const cn = '能够平静的表达，但发出去朋友说，对抗岁月的具体的“抗皱”，Estée Lauder的 “Every”。';
  const f1 = cn.indexOf('能够平静的表达');
  const d1 = computeSuggestionDisplay(cn, f1, f1 + '能够平静的表达'.length, '能够平静地表达');
  assert.equal(d1.delText, '的');
  assert.equal(d1.insText, '地');

  const f2 = cn.indexOf('但发出去朋友说');
  const d2 = computeSuggestionDisplay(cn, f2, f2 + '但发出去朋友说'.length, '但发出去，朋友说');
  assert.equal(d2.delText, '去');
  assert.equal(d2.insText, '去，');

  const f3 = cn.indexOf('Estée Lauder的 “Every');
  const d3 = computeSuggestionDisplay(cn, f3, f3 + 'Estée Lauder的 “Every'.length, 'Estée Lauder的“Every');
  assert.equal(d3.delText, '的 “');
  assert.equal(d3.insText, '的“');

  const f4 = cn.indexOf('具体的');
  const d4 = computeSuggestionDisplay(cn, f4, f4 + '具体的'.length, '');
  assert.equal(d4.delText, '的具体的');
  assert.equal(d4.insText, '的');

  const en = 'Hello redundant world.';
  const eFrom = en.indexOf('redundant');
  const edit = computeCleanReplaceEdit(en, eFrom, eFrom + 'redundant'.length, '');
  assert.equal(en.slice(0, edit.from) + edit.insert + en.slice(edit.to), 'Hello world.');

  const pDoc = '先看这里，多余，再看那里。';
  const pWordFrom = pDoc.indexOf('多余');
  const pEdit = computeCleanReplaceEdit(pDoc, pWordFrom, pWordFrom + '多余'.length, '');
  assert.equal(pDoc.slice(0, pEdit.from) + pEdit.insert + pDoc.slice(pEdit.to), '先看这里，再看那里。');
});

test('buildBlockPosMap toPmRange stays within sub-block boundaries and scanMarkdownBlocks matches splitRawBlocks', () => {
  // Mock PM bulletList with 2 listItems:
  // bulletList(start=0, size=24) -> listItem1(rel=0 -> abs=1, size=11) -> paragraph(abs=2, size=9) -> text "First" (abs=3..8)
  // listItem2(rel=11 -> abs=12, size=12) -> paragraph(abs=13, size=10) -> text "Second" (abs=14..20)
  const makeLeafText = (text) => ({ isText: true, isLeaf: true, isBlock: false, type: { name: 'text' }, text, nodeSize: text.length, forEach() {} });
  const makeContainer = (name, isBlock, nodeSize, children) => ({
    isText: false,
    isLeaf: false,
    isAtom: false,
    isBlock,
    type: { name },
    nodeSize,
    forEach(cb) {
      let off = 0;
      for (const ch of children) {
        cb(ch, off);
        off += ch.nodeSize;
      }
    },
  });
  const bulletList = makeContainer('bulletList', true, 25, [
    makeContainer('listItem', true, 11, [makeContainer('paragraph', true, 9, [makeLeafText('First')])]),
    makeContainer('listItem', true, 12, [makeContainer('paragraph', true, 10, [makeLeafText('Second')])]),
  ]);

  const map = buildBlockPosMap(bulletList, 0);
  assert.equal(map.text, 'First\nSecond');
  // Match ending at last char of item 1 MUST NOT cross `</p></li><li><p>` (must equal 3 + 5 = 8, NOT 12!)
  assert.deepEqual(map.toPmRange(0, 5), { pmFrom: 3, pmTo: 8 });
  // Match at start of item 2 MUST start at 14 and end at 20
  assert.deepEqual(map.toPmRange(6, 12), { pmFrom: 14, pmTo: 20 });

  const sample = '# Heading\n\n> [!tip] Note\n> Body\n\n- A\n- B\n';
  assert.equal(scanMarkdownBlocks(sample, { allowFrontmatter: true, detectCallout: true }).length, splitRawBlocks(sample).blocks.length);
});

test('resolveAnchorInPm resolves all 3 real suggestions and 4 real notes from Shokz/Fotile repro shape with accurate structural metadata', () => {
  const reproDocMd = [
    '# 面试案例分享｜韶音 × 方太洗碗机（One-Page 上屏文案）',
    '',
    '> 交付口径：有人讲（现场面试分享，视听解耦）  ',
    '> 目标对象：庞伯特市场部负责人',
    '',
    '---',
    '',
    '## Page 1｜韶音 Shokz',
    '',
    '### 主标题',
    '',
    '**韶音跳出骨传导品类，用运动场景硬核破圈**',
    '',
    '### 左侧主视觉 · 数据拐点图',
    '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容（韶音品牌人群近 60 天小红书兴趣分布）',
    '- **补充锚点**：骨传导市占 `59%` 但蓝牙耳机大盘排 `#15`；耳机人群渗透率 `70.84%` 触顶，运动人群仅 `35.86%`',
    '- **图表结论**：品牌资产长在运动场景，增长必须放弃耳机红海硬拼，确立**运动赛道打认知、耳机赛道促决策**主线。',
    '',
    '### 右侧上 · 代言人全链路流量工程（2024 李现官宣）',
    '- **硬广造入口**：开屏首击扩漏斗，信息流定向明星粉丝与品牌人群交集二次追打',
    '- **搜索全承接**：品牌专区同步上线四组关键词包，截住官宣外溢搜索沉淀品牌资产',
    '- **互动转兴趣**：定制惊喜礼盒与隐藏词机制，推动粉丝从围观明星走向产品种草',
    '- **场景分 SKU**：以「把运动当做习惯」替代纯明星站台，跑步骑行落 OpenRun、轻运动落 OpenFit、水上落 OpenSwim',
    '',
    '### 右侧下 · 实投监测与动态纠偏（24H1 复盘 → 25 迭代）',
    '- **场景词效率领跑**：跑步场景词单次转化 `¥19.42`，远优于开放式产品词 `¥104.35`',
    '',
    '---',
    '',
    '## Page 2｜方太洗碗机 Fotile',
    '',
    '### 主标题',
    '',
    '**方太按搜索旅程重构预算与产品线，在低渗透高客单赛道跑通种收闭环**',
    '',
    '### 左侧主视觉 · 三阶搜索漏斗与预算模型',
    '',
    '- **业务病灶**：品类渗透率仅 `3%`，嵌入式占大盘 `73%–77%`，但用户强绑定方太等于水槽；商业笔记均阅领先竞品却总搜索落后，高客单缺素人安全感',
    '- **三阶漏斗拆预算**（聚光后台数据反推）：',
    '  - **品类搜索**（占 `58%` ➔ 投 `60%` 预算）：洗碗机有必要吗，做大入口与品类教育',
    '  - **品牌搜索**（占 `32%` ➔ 投 `30%` 预算）：方太与西门子对比，扭转单一水槽心智',
    '  - **型号搜索**（占 `10%` ➔ 投 `10%` 预算）：V6 / Y1 型号深测，完成临门一脚收口',
    '- **图表结论**：放弃按产品平分预算，以搜索控比 `142.46%` 倒推目标搜索与成本红线，预算向 `70%` 嵌入式主战场倾斜。',
    '',
    '### 右侧上 · 五线分战场与硬参数转译',
    '- **五款机型切独立战场**：Y 槽（动线美学）',
    '',
  ].join('\n');

  const pmDoc = pmDocFromMd(reproDocMd);

  const suggestions = [
    {
      id: 's_shokz_denom_fix',
      anchor: {
        headingPath: ['面试案例分享｜韶音 × 方太洗碗机（One-Page 上屏文案）', 'Page 1｜韶音 Shokz', '左侧主视觉 · 数据拐点图'],
        exact: '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容（韶音品牌人群近 60 天小红书兴趣分布）\n- **补充锚点**：骨传导市占 `59%` 但蓝牙耳机大盘排 `#15`；耳机人群渗透率 `70.84%` 触顶，运动人群仅 `35.86%`\n- **图表结论**：品牌资产长在运动场景，增长必须放弃耳机红海硬拼，确立**运动赛道打认知、耳机赛道促决策**主线。',
        prefix: '主标题\n\n**韶音跳出骨传导品类，用运动场景硬核破圈**\n\n### 左侧主视觉 · 数据拐点图\n',
        suffix: '\n\n### 右侧上 · 代言人全链路流量工程（2024 李现官宣）\n- **硬广造入口**：开屏',
      },
    },
    {
      id: 's_shokz_lixian_persona',
      anchor: {
        headingPath: ['面试案例分享｜韶音 × 方太洗碗机（One-Page 上屏文案）', 'Page 1｜韶音 Shokz', '右侧上 · 代言人全链路流量工程（2024 李现官宣）'],
        exact: '- **硬广造入口**：开屏首击扩漏斗，信息流定向明星粉丝与品牌人群交集二次追打\n- **搜索全承接**：品牌专区同步上线四组关键词包，截住官宣外溢搜索沉淀品牌资产\n- **互动转兴趣**：定制惊喜礼盒与隐藏词机制，推动粉丝从围观明星走向产品种草\n- **场景分 SKU**：以「把运动当做习惯」替代纯明星站台，跑步骑行落 OpenRun、轻运动落 OpenFit、水上落 OpenSwim',
        prefix: '知、耳机赛道促决策**主线。\n\n### 右侧上 · 代言人全链路流量工程（2024 李现官宣）\n',
        suffix: '\n\n### 右侧下 · 实投监测与动态纠偏（24H1 复盘 → 25 迭代）\n- **场景词效率',
      },
    },
    {
      id: 's_fotile_search_ratio_fix',
      anchor: {
        headingPath: ['面试案例分享｜韶音 × 方太洗碗机（One-Page 上屏文案）', 'Page 2｜方太洗碗机 Fotile', '左侧主视觉 · 三阶搜索漏斗与预算模型'],
        exact: '- **业务病灶**：品类渗透率仅 `3%`，嵌入式占大盘 `73%–77%`，但用户强绑定方太等于水槽；商业笔记均阅领先竞品却总搜索落后，高客单缺素人安全感\n- **三阶漏斗拆预算**（聚光后台数据反推）：\n  - **品类搜索**（占 `58%` ➔ 投 `60%` 预算）：洗碗机有必要吗，做大入口与品类教育\n  - **品牌搜索**（占 `32%` ➔ 投 `30%` 预算）：方太与西门子对比，扭转单一水槽心智\n  - **型号搜索**（占 `10%` ➔ 投 `10%` 预算）：V6 / Y1 型号深测，完成临门一脚收口',
        prefix: '产品线，在低渗透高客单赛道跑通种收闭环**\n\n### 左侧主视觉 · 三阶搜索漏斗与预算模型\n\n',
        suffix: '\n\n### 右侧上 · 五线分战场与硬参数转译\n- **五款机型切独立战场**：Y 槽（动线美学',
      },
    },
  ];

  const notes = [
    { id: 'n_1', anchor: suggestions[0].anchor },
    { id: 'n_2', anchor: suggestions[1].anchor },
    {
      id: 'n_3',
      anchor: {
        headingPath: ['面试案例分享｜韶音 × 方太洗碗机（One-Page 上屏文案）', 'Page 2｜方太洗碗机 Fotile', '左侧主视觉 · 三阶搜索漏斗与预算模型'],
        exact: `${suggestions[2].anchor.exact}\n- **图表结论**：放弃按产品平分预算，以搜索控比 \`142.46%\` 倒推目标搜索与成本红线，预算向 \`70%\` 嵌入式主战场倾斜。`,
        prefix: '与产品线，在低渗透高客单赛道跑通种收闭环**\n\n### 左侧主视觉 · 三阶搜索漏斗与预算模型\n',
        suffix: '\n\n### 右侧上 · 五线分战场与硬参数转译\n- **五款机型切独立战场**：Y 槽（动线美学',
      },
    },
    {
      id: 'n_4',
      anchor: {
        headingPath: ['面试案例分享｜韶音 × 方太洗碗机（One-Page 上屏文案）', 'Page 2｜方太洗碗机 Fotile', '左侧主视觉 · 三阶搜索漏斗与预算模型'],
        exact: `${suggestions[2].anchor.exact}\n- **图表结论**：放弃按产品平分预算，以搜索控比 \`142.46%\` 倒推目标搜索与成本红线，预算向 \`70%\` 嵌入式主战场倾斜。`,
        prefix: '与产品线，在低渗透高客单赛道跑通种收闭环**\n\n### 左侧主视觉 · 三阶搜索漏斗与预算模型\n',
        suffix: '\n\n### 右侧上 · 五线分战场与硬参数转译\n- **五款机型切独立战场**：Y 槽（动线美学',
      },
    },
  ];

  // Suggestion 1: whole 3-item Shokz bulletList
  const h1 = resolveAnchorInPm(pmDoc, suggestions[0]);
  assert.ok(h1, 's_shokz_denom_fix must resolve');
  assert.equal(h1.rawExact, suggestions[0].anchor.exact);
  assert.equal(h1.spansMultipleTextblocks, true);
  assert.equal(h1.startBlockIndex, h1.endBlockIndex);
  assert.equal(h1.coversFullTopBlocks, true);
  assert.equal(pmDoc.child(h1.startBlockIndex).type.name, 'bulletList');
  assert.equal(h1.topBlockPmTo - h1.topBlockPmFrom, pmDoc.child(h1.startBlockIndex).nodeSize);
  assert.ok(h1.listItemRange);
  assert.equal(h1.listItemRange.coversWholeList, true);
  assert.equal(h1.listItemRange.startItemIndex, 0);
  assert.equal(h1.listItemRange.endItemIndex, 2);
  assert.ok(pmDoc.textBetween(h1.pmFrom, h1.pmTo, '\n').startsWith('焦点对照数字：64.27%'));
  assert.ok(pmDoc.textBetween(h1.pmFrom, h1.pmTo, '\n').endsWith('运动赛道打认知、耳机赛道促决策主线。'));
  assert.deepEqual(h1.map.toPmRange(h1.charFrom, h1.charTo), { pmFrom: h1.pmFrom, pmTo: h1.pmTo });

  // Suggestion 2: whole 4-item Lixian bulletList
  const h2 = resolveAnchorInPm(pmDoc, suggestions[1]);
  assert.ok(h2, 's_shokz_lixian_persona must resolve');
  assert.equal(h2.spansMultipleTextblocks, true);
  assert.equal(h2.coversFullTopBlocks, true);
  assert.equal(h2.listItemRange?.coversWholeList, true);
  assert.equal(h2.listItemRange?.startItemIndex, 0);
  assert.equal(h2.listItemRange?.endItemIndex, 3);
  assert.ok(pmDoc.textBetween(h2.pmFrom, h2.pmTo, '\n').startsWith('硬广造入口：'));
  assert.ok(pmDoc.textBetween(h2.pmFrom, h2.pmTo, '\n').endsWith('水上落 OpenSwim'));

  // Suggestion 3: partial Fotile bulletList (first 2 items including 3 nested sub-items, NOT 3rd item!)
  const h3 = resolveAnchorInPm(pmDoc, suggestions[2]);
  assert.ok(h3, 's_fotile_search_ratio_fix must resolve');
  assert.equal(h3.spansMultipleTextblocks, true);
  assert.equal(h3.startBlockIndex, h3.endBlockIndex);
  assert.equal(h3.coversFullTopBlocks, false);
  assert.ok(h3.listItemRange);
  assert.equal(h3.listItemRange.coversWholeList, false);
  assert.equal(h3.listItemRange.startItemIndex, 0);
  assert.equal(h3.listItemRange.endItemIndex, 1);
  assert.equal(pmDoc.nodeAt(h3.listItemRange.pmFrom)?.type.name, 'listItem');
  const h3Text = pmDoc.textBetween(h3.pmFrom, h3.pmTo, '\n');
  assert.ok(h3Text.startsWith('业务病灶：品类渗透率仅 3%'));
  assert.ok(h3Text.includes('品类搜索（占 58% ➔ 投 60% 预算）'));
  assert.ok(h3Text.endsWith('完成临门一脚收口'));
  assert.equal(h3Text.includes('图表结论'), false);

  // All 4 real notes resolve cleanly (notes 3 & 4 cover the entire 3-item Fotile bulletList including nested sub-items)
  for (const n of notes) {
    const nh = resolveAnchorInPm(pmDoc, n);
    assert.ok(nh, `Note ${n.id} must resolve`);
    assert.equal(nh.spansMultipleTextblocks, true);
    assert.equal(nh.coversFullTopBlocks, true);
    assert.equal(nh.listItemRange?.coversWholeList, true);
  }
});

test('resolveAnchorInPm handles ordered/task lists, quotes, callouts, headings, tables, fences, cross-block spans & disambiguation', () => {
  const md = [
    '# Summary',
    '',
    'This paragraph mentions Summary as plain prose.',
    '',
    '1. First **ordered** item',
    '2. Second `ordered` item',
    '',
    '- [ ] Unchecked *task*',
    '- [x] Checked ~~task~~',
    '',
    '> Quote line 1',
    '>',
    '> Quote line 2',
    '',
    '> [!note] 提示卡片',
    '> 这里是 **卡片正文** 内容',
    '',
    '| Col A | Col B |',
    '| :--- | ---: |',
    '| left | **mid** `123` |',
    '',
    '```js',
    'const x = a ** b;',
    'console.log(x);',
    '```',
    '',
    '## Duplicate Section A',
    '',
    '- Repeated bullet 1',
    '- Repeated bullet 2',
    '',
    '## Duplicate Section B',
    '',
    '- Repeated bullet 1',
    '- Repeated bullet 2',
    '',
    'Parent list with deep nesting:',
    '',
    '- Outer item',
    '  - **Sub A** `10%`',
    '  - **Sub B** `20%`',
    '    - **Deep C** `30%`',
    '- Outer tail',
    '',
    'Para before HR.',
    '',
    '---',
    '',
    'Para after HR.',
    '',
  ].join('\n');

  const pmDoc = pmDocFromMd(md);

  // 1. Heading `# Summary` disambiguates to heading block, NOT paragraph mentioning `Summary`
  const hHead = resolveAnchorInPm(pmDoc, { anchor: { exact: '# Summary' } });
  assert.ok(hHead);
  assert.equal(pmDoc.child(hHead.startBlockIndex).type.name, 'heading');
  assert.equal(hHead.spansMultipleTextblocks, false);
  assert.equal(hHead.coversFullTopBlocks, true);
  assert.equal(hHead.listItemRange, null);

  // 2. Ordered list (partial & full)
  const hOrd = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '1. First **ordered** item\n2. Second `ordered` item' },
  });
  assert.ok(hOrd);
  assert.equal(hOrd.spansMultipleTextblocks, true);
  assert.equal(hOrd.coversFullTopBlocks, true);
  assert.equal(hOrd.listItemRange?.listType, 'orderedList');
  assert.equal(hOrd.listItemRange?.coversWholeList, true);

  // 3. Task list
  const hTask = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '- [ ] Unchecked *task*\n- [x] Checked ~~task~~' },
  });
  assert.ok(hTask);
  assert.equal(hTask.spansMultipleTextblocks, true);
  assert.equal(hTask.coversFullTopBlocks, true);
  assert.equal(hTask.listItemRange?.listType, 'taskList');
  assert.equal(hTask.listItemRange?.coversWholeList, true);

  // 4. Multi-paragraph blockquote
  const hQuote = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '> Quote line 1\n>\n> Quote line 2' },
  });
  assert.ok(hQuote);
  assert.equal(pmDoc.child(hQuote.startBlockIndex).type.name, 'blockquote');
  assert.equal(hQuote.spansMultipleTextblocks, true);
  assert.equal(hQuote.coversFullTopBlocks, true);

  // 5. Callout (with header line)
  const hCallout = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '> [!note] 提示卡片\n> 这里是 **卡片正文** 内容' },
  });
  assert.ok(hCallout);
  assert.equal(pmDoc.child(hCallout.startBlockIndex).type.name, 'callout');
  assert.equal(hCallout.spansMultipleTextblocks, false);
  assert.equal(hCallout.coversFullTopBlocks, true);
  assert.equal(pmDoc.textBetween(hCallout.pmFrom, hCallout.pmTo, '\n'), '这里是 卡片正文 内容');

  // 6. Full GFM table, single pipe row, and single formatted cell
  const hTableFull = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '| Col A | Col B |\n| :--- | ---: |\n| left | **mid** `123` |' },
  });
  assert.ok(hTableFull);
  assert.equal(pmDoc.child(hTableFull.startBlockIndex).type.name, 'table');
  assert.equal(hTableFull.spansMultipleTextblocks, true);
  assert.equal(hTableFull.coversFullTopBlocks, true);

  const hTableRow = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '| left | **mid** `123` |' },
  });
  assert.ok(hTableRow);
  assert.equal(pmDoc.child(hTableRow.startBlockIndex).type.name, 'table');
  assert.equal(hTableRow.spansMultipleTextblocks, true);
  assert.equal(hTableRow.coversFullTopBlocks, false);
  assert.equal(pmDoc.textBetween(hTableRow.pmFrom, hTableRow.pmTo, '\n'), 'left\nmid 123');

  const hTableCell = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '**mid** `123`' },
  });
  assert.ok(hTableCell);
  assert.equal(hTableCell.spansMultipleTextblocks, false);
  assert.equal(pmDoc.textBetween(hTableCell.pmFrom, hTableCell.pmTo, '\n'), 'mid 123');

  // 7. Fenced code block (with literal `**` preserved inside code!)
  const hCode = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '```js\nconst x = a ** b;\nconsole.log(x);\n```' },
  });
  assert.ok(hCode);
  assert.equal(pmDoc.child(hCode.startBlockIndex).type.name, 'codeBlock');
  assert.equal(hCode.coversFullTopBlocks, true);
  assert.equal(pmDoc.textBetween(hCode.pmFrom, hCode.pmTo, '\n'), 'const x = a ** b;\nconsole.log(x);');

  const hCodeInline = resolveAnchorInPm(pmDoc, {
    anchor: { exact: 'a ** b' },
  });
  assert.ok(hCodeInline);
  assert.equal(pmDoc.textBetween(hCodeInline.pmFrom, hCodeInline.pmTo, '\n'), 'a ** b');

  // 8. Disambiguation of identical bullet list under Duplicate Section B via headingPath / prefix
  const hDupB = resolveAnchorInPm(pmDoc, {
    anchor: {
      headingPath: ['Summary', 'Duplicate Section B'],
      exact: '- Repeated bullet 1\n- Repeated bullet 2',
      prefix: '## Duplicate Section B\n\n',
      suffix: '\n\nParent list',
    },
  });
  const hDupA = resolveAnchorInPm(pmDoc, {
    anchor: {
      headingPath: ['Summary', 'Duplicate Section A'],
      exact: '- Repeated bullet 1\n- Repeated bullet 2',
      prefix: '## Duplicate Section A\n\n',
      suffix: '\n\n## Duplicate Section B',
    },
  });
  assert.ok(hDupA && hDupB);
  assert.ok(hDupB.pmFrom > hDupA.pmTo, 'Duplicate Section B must resolve after Duplicate Section A');

  // 9. Nested sub-list only (including 4-space indented Deep C!) -> listItemRange covers ONLY nested list
  const hSubList = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '  - **Sub A** `10%`\n  - **Sub B** `20%`\n    - **Deep C** `30%`' },
  });
  assert.ok(hSubList);
  assert.equal(hSubList.spansMultipleTextblocks, true);
  assert.equal(hSubList.coversFullTopBlocks, false);
  assert.ok(hSubList.listItemRange);
  assert.equal(hSubList.listItemRange.coversWholeList, true);
  assert.equal(hSubList.listItemRange.startItemIndex, 0);
  assert.equal(hSubList.listItemRange.endItemIndex, 1);

  // 10. 4-space indented single deep sub-item ONLY (CommonMark would treat 4-space raw as code block!)
  const hDeepOnly = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '    - **Deep C** `30%`' },
  });
  assert.ok(hDeepOnly);
  assert.equal(hDeepOnly.spansMultipleTextblocks, false);
  assert.equal(pmDoc.textBetween(hDeepOnly.pmFrom, hDeepOnly.pmTo, '\n'), 'Deep C 30%');
  assert.equal(hDeepOnly.listItemRange?.coversWholeList, true);

  // 11. Cross-top-level-block match (Heading + BulletList)
  const hCross = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '## Duplicate Section A\n\n- Repeated bullet 1\n- Repeated bullet 2' },
  });
  assert.ok(hCross);
  assert.equal(hCross.spansMultipleTextblocks, true);
  assert.ok(hCross.endBlockIndex > hCross.startBlockIndex);
  assert.equal(hCross.coversFullTopBlocks, true);
  assert.equal(hCross.listItemRange, null);
  assert.deepEqual(hCross.map.toPmRange(hCross.charFrom, hCross.charTo), { pmFrom: hCross.pmFrom, pmTo: hCross.pmTo });

  // 12. Cross-top-level-block across horizontalRule (`Para before HR.\n\n---\n\nPara after HR.`)
  const hAcrossHr = resolveAnchorInPm(pmDoc, {
    anchor: { exact: 'Para before HR.\n\n---\n\nPara after HR.' },
  });
  assert.ok(hAcrossHr);
  assert.equal(hAcrossHr.spansMultipleTextblocks, true);
  assert.equal(hAcrossHr.endBlockIndex - hAcrossHr.startBlockIndex, 2);
  assert.equal(hAcrossHr.coversFullTopBlocks, true);

  // 13. Partial bold selection (`ordered** item`) resolves cleanly via unbalanced fallback
  const hPartialBold = resolveAnchorInPm(pmDoc, {
    anchor: { exact: 'ordered** item' },
  });
  assert.ok(hPartialBold);
  assert.equal(hPartialBold.spansMultipleTextblocks, false);
  assert.equal(pmDoc.textBetween(hPartialBold.pmFrom, hPartialBold.pmTo, '\n'), 'ordered item');
});

test('capturePmAnchor projects formatted selections to minimal raw Markdown substrings, disambiguates repeats, and never swallows parent lists/tables', () => {
  const md = [
    '# 案例分析',
    '',
    '### 左侧主视觉 · 数据拐点图',
    '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容（韶音品牌人群）',
    '- **补充锚点**：预算 `30%` 投品牌搜索，预算 `30%` 守水槽基本盘',
    '- **三阶搜索投放配比**（按旅程分配）：',
    '  - **品类搜索 `60%`**：卡位「洗碗机有必要吗」等 *斜体词* 与 ~~旧口径~~ 和 [官方链接](https://demyth.info)',
    '  - **品牌搜索 `30%`**：扭转单一认知',
    '',
    '* Untouched asterisk item with __underbold__ and _underitalic_',
    '* Second untouched asterisk item',
    '',
    '| Col A   | Col B     |',
    '| :---    | --------: |',
    '| **Bold**   | `code` |',
    '',
  ].join('\n');

  const pmDoc = pmDocFromMd(md);
  const pmState = EditorState.create({ doc: pmDoc });

  // Helper: find PM range of a plain text substring (nth occurrence, 0-based)
  const findPmRangeOf = (plainNeedle, occurrence = 0) => {
    const docTextMap = [];
    let acc = '';
    pmDoc.forEach((node, offset) => {
      const m = buildBlockPosMap(node, offset);
      if (m.text) {
        if (acc && !acc.endsWith('\n')) {
          acc += '\n';
          docTextMap.push(null);
        }
        for (let i = 0; i < m.text.length; i += 1) {
          acc += m.text[i];
          docTextMap.push({ map: m, idx: i });
        }
      }
    });
    let fromIdx = -1;
    let search = 0;
    for (let k = 0; k <= occurrence; k += 1) {
      fromIdx = acc.indexOf(plainNeedle, search);
      assert.notEqual(fromIdx, -1, `Plain needle "${plainNeedle}" occurrence ${k} not found`);
      search = fromIdx + 1;
    }
    const endIdx = fromIdx + plainNeedle.length - 1;
    const first = docTextMap[fromIdx];
    const last = docTextMap[endIdx];
    const { pmFrom } = first.map.toPmRange(first.idx, first.idx + 1);
    const { pmTo } = last.map.toPmRange(last.idx, last.idx + 1);
    return { pmFrom, pmTo };
  };

  // Helper asserting exact raw projection + backend Tier 1/2 + frontend PM round-trip
  const assertExactCapture = (plainNeedle, expectedExact, occurrence = 0) => {
    const { pmFrom, pmTo } = findPmRangeOf(plainNeedle, occurrence);
    const anchor = capturePmAnchor(pmState, pmFrom, pmTo, md);
    assert.equal(anchor.exact, expectedExact);
    assert.equal(md.slice(anchor.from, anchor.to), expectedExact, 'mdFrom..mdTo must slice exact substring');
    assert.equal(anchor.exact.includes('\n- **补充锚点**'), false, 'must NEVER swallow sibling list items');

    // Backend round-trip
    const backendHit = resolveBackendAnchor(md, anchor);
    assert.equal(backendHit.status, 'resolved');
    assert.equal(backendHit.from, anchor.from);
    assert.equal(backendHit.to, anchor.to);

    // Frontend PM round-trip
    const pmHit = resolveAnchorInPm(pmDoc, { anchor });
    assert.ok(pmHit, `Frontend must resolve captured anchor "${expectedExact}"`);
    assert.equal(pmHit.pmFrom, pmFrom);
    assert.equal(pmHit.pmTo, pmTo);
    return anchor;
  };

  // 1. Selecting inline code `64.27%`
  assertExactCapture('64.27%', '`64.27%`');

  // 2. Selecting bold + colon + inline code `焦点对照数字：64.27%`
  assertExactCapture('焦点对照数字：64.27%', '**焦点对照数字**：`64.27%`');

  // 3. Selecting nested code inside bold (`60%`) and full nested bold+code (`品类搜索 60%`)
  assertExactCapture('60%', '`60%`');
  assertExactCapture('品类搜索 60%', '**品类搜索 `60%`**');

  // 4. Selecting italic, strike, and link
  assertExactCapture('斜体词', '*斜体词*');
  assertExactCapture('旧口径', '~~旧口径~~');
  assertExactCapture('官方链接', '[官方链接](https://demyth.info)');

  // 5. Selecting interior substring inside bold (`对照` inside `**焦点对照数字**`) stays minimal
  assertExactCapture('对照', '对照');

  // 6. Disambiguating repeated `30%` inside the SAME bulletList by selection offset!
  const first30 = assertExactCapture('30%', '`30%`', 0);
  const second30 = assertExactCapture('30%', '`30%`', 1);
  assert.ok(second30.from > first30.to, 'Second 30% must capture the second occurrence offset');
  assert.ok(second30.suffix.includes('守水槽基本盘'));
  assert.ok(first30.suffix.includes('投品牌搜索'));

  // 7. Untouched non-canonical Markdown (`*` bullet + `__underbold__` + `_underitalic_`)
  assertExactCapture('underbold', '__underbold__');
  assertExactCapture('underitalic', '_underitalic_');
  assertExactCapture('underbold and underitalic', '__underbold__ and _underitalic_');

  // 8. Table cell with custom padding — never swallows whole table!
  assertExactCapture('Bold', '**Bold**');
  assertExactCapture('code', '`code`');

  // 9. Cross-item selection inside a bulletList projects to exact contiguous raw slice
  const crossSel = findPmRangeOf('韶音品牌人群）\n补充锚点');
  const crossAnchor = capturePmAnchor(pmState, crossSel.pmFrom, crossSel.pmTo, md);
  assert.equal(crossAnchor.exact, '韶音品牌人群）\n- **补充锚点**');
  assert.equal(md.slice(crossAnchor.from, crossAnchor.to), '韶音品牌人群）\n- **补充锚点**');

  // 10. Extreme fallback when fullMarkdown is completely mismatched: MUST NOT swallow entire bulletList!
  const selInList = findPmRangeOf('焦点对照数字：64.27%');
  const fallbackAnchor = capturePmAnchor(pmState, selInList.pmFrom, selInList.pmTo, '# Completely different doc\n');
  assert.equal(fallbackAnchor.exact.includes('补充锚点'), false, 'Fallback must never swallow sibling items of parent bulletList');
  assert.equal(fallbackAnchor.exact.includes('三阶搜索投放配比'), false);
});

test('resolveMinimalNoteRange anchors empty Cmd+K cursor to innermost textblock (leaf item, cell, quote para, heading, para) and never parent list/table', () => {
  const md = [
    '# Top Heading',
    '',
    'Plain **paragraph** line.',
    '',
    '- **Item One**：first `bullet`',
    '- **Parent Item**：has children',
    '  - **Nested Sub A**：`60%` traffic',
    '  - **Nested Sub B**：`40%` traffic',
    '',
    '1. Ordered **first**',
    '2. Ordered `second`',
    '',
    '- [ ] Task unchecked',
    '- [x] Task checked',
    '',
    '> Quote para 1',
    '>',
    '> Quote para 2',
    '',
    '> [!note] Callout Title',
    '> Callout body para',
    '',
    '| Header A | Header B |',
    '| --- | --- |',
    '| Cell **1** | Cell `2` |',
    '',
  ].join('\n');

  const pmDoc = pmDocFromMd(md);
  const docMap = buildDocPosMap(pmDoc);

  const findCursorPosAt = (needle) => {
    const idx = docMap.text.indexOf(needle);
    assert.notEqual(idx, -1, `Could not find cursor pos for "${needle}"`);
    return docMap.toPmRange(idx, idx + 1).pmFrom;
  };

  const captureAtEmptyCursor = (needle) => {
    const pos = findCursorPosAt(needle);
    const state = EditorState.create({
      doc: pmDoc,
      selection: TextSelection.create(pmDoc, pos, pos),
    });
    const range = resolveMinimalNoteRange(state);
    return capturePmAnchor(state, range.from, range.to, md);
  };

  // 1. Bullet item 1 -> ONLY item 1 (NOT item 2 or sub-items!)
  const aBullet = captureAtEmptyCursor('first');
  assert.equal(aBullet.exact, '**Item One**：first `bullet`');

  // 2. Parent bullet item with nested children -> ONLY parent's paragraph (NOT nested sub-items!)
  const aParent = captureAtEmptyCursor('has children');
  assert.equal(aParent.exact, '**Parent Item**：has children');

  // 3. Nested sub-item A -> ONLY sub-item A (NOT parent or sub-item B!)
  const aNested = captureAtEmptyCursor('60%');
  assert.equal(aNested.exact, '**Nested Sub A**：`60%` traffic');

  // 4. Ordered list item 2 -> ONLY ordered item 2
  const aOrd = captureAtEmptyCursor('second');
  assert.equal(aOrd.exact, 'Ordered `second`');

  // 5. Task list item 2 -> ONLY task item 2
  const aTask = captureAtEmptyCursor('Task checked');
  assert.equal(aTask.exact, 'Task checked');

  // 6. Blockquote para 2 -> ONLY quote para 2 (NOT para 1!)
  const aQuote = captureAtEmptyCursor('Quote para 2');
  assert.equal(aQuote.exact, 'Quote para 2');

  // 7. Callout body para -> ONLY callout body para
  const aCallout = captureAtEmptyCursor('Callout body');
  assert.equal(aCallout.exact, 'Callout body para');

  // 8. Table cell -> ONLY that cell (NOT the whole table!)
  const aCell = captureAtEmptyCursor('Cell 2');
  assert.equal(aCell.exact, 'Cell `2`');
  const aHeaderCell = captureAtEmptyCursor('Header B');
  assert.equal(aHeaderCell.exact, 'Header B');

  // 9. Heading & plain paragraph
  const aHead = captureAtEmptyCursor('Top Heading');
  assert.equal(aHead.exact, 'Top Heading');
  const aPara = captureAtEmptyCursor('Plain');
  assert.equal(aPara.exact, 'Plain **paragraph** line.');

  // 10. Non-empty selection is preserved verbatim by resolveMinimalNoteRange
  const p = findCursorPosAt('traffic');
  const nonEmptyState = EditorState.create({
    doc: pmDoc,
    selection: TextSelection.create(pmDoc, p, p + 4),
  });
  assert.deepEqual(resolveMinimalNoteRange(nonEmptyState), { from: p, to: p + 4 });
});

test('parseInlineMarkdownToPmNodes converts inline Markdown (bold, italic, code, strike, nested bold+code, links) into PM inline JSON nodes', () => {
  assert.deepEqual(parseInlineMarkdownToPmNodes(''), []);
  assert.deepEqual(parseInlineMarkdownToPmNodes('plain text 59%'), [{ type: 'text', text: 'plain text 59%' }]);

  // Leading/trailing spaces preserved for inline slices
  assert.deepEqual(parseInlineMarkdownToPmNodes(' **59%** '), [
    { type: 'text', text: ' ' },
    { type: 'text', text: '59%', marks: [{ type: 'bold' }] },
    { type: 'text', text: ' ' },
  ]);

  // Nested bold + code (`**品类搜索 `60%`**`) plus italic, strike, link
  const rich = parseInlineMarkdownToPmNodes('**品类搜索 `60%`**：*斜体*、~~删除~~ 与 [官网](https://demyth.info)');
  assert.deepEqual(rich, [
    { type: 'text', text: '品类搜索 ', marks: [{ type: 'bold' }] },
    { type: 'text', text: '60%', marks: [{ type: 'bold' }, { type: 'code' }] },
    { type: 'text', text: '：' },
    { type: 'text', text: '斜体', marks: [{ type: 'italic' }] },
    { type: 'text', text: '、' },
    { type: 'text', text: '删除', marks: [{ type: 'strike' }] },
    { type: 'text', text: ' 与 ' },
    {
      type: 'text',
      text: '官网',
      marks: [{
        type: 'link',
        attrs: { href: 'https://demyth.info', target: '_blank', rel: 'noopener noreferrer nofollow' },
      }],
    },
  ]);

  // Plain math/underscore that CommonMark does NOT treat as formatting stays plain text
  assert.deepEqual(parseInlineMarkdownToPmNodes('a * b and foo_bar_baz'), [
    { type: 'text', text: 'a * b and foo_bar_baz' },
  ]);
});

test('classifyReplaceSuggestion deterministically selects inline vs stacked by structure only (zero word-count threshold) and unwraps shared outer markers', () => {
  const md = [
    '# Top Title',
    '',
    '### Section Heading',
    '',
    'Short typo teh here, and a very long single-paragraph sentence that intentionally exceeds one hundred characters without any newline or block syntax to prove there is no word-count magic threshold.',
    '',
    '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容',
    '- **补充锚点**：骨传导市占 `59%`',
    '  - **嵌套子项**：占 `60%`',
    '',
    '1. First ordered item',
    '2. Second ordered item',
    '',
    '- [ ] Unchecked task item',
    '',
    '> Quote line single',
    '',
    '```js',
    'const x = a ** b;',
    '```',
    '',
  ].join('\n');
  const pmDoc = pmDocFromMd(md);

  const classify = (exact, replacement) => {
    const r = resolveAnchorInPm(pmDoc, { anchor: { exact } });
    assert.ok(r, `Anchor must resolve: ${exact}`);
    return classifyReplaceSuggestion(pmDoc, r, replacement);
  };

  // 1. Short & very long single-paragraph plain rewrites -> ALWAYS inline (zero magic word-count threshold!)
  const cShort = classify('teh', 'the');
  assert.equal(cShort.layout, 'inline');
  assert.equal(cShort.hasRichSyntax, false);

  const longSentence = 'a very long single-paragraph sentence that intentionally exceeds one hundred characters without any newline or block syntax to prove there is no word-count magic threshold.';
  const cLong = classify(longSentence, `${longSentence} Even longer replacement with zero newlines.`);
  assert.equal(cLong.layout, 'inline');

  // 2. Inline format-only change (`59%` -> **59%**) -> inline + hasRichSyntax
  const cFmt = classify('`59%`', '**59%**');
  assert.equal(cFmt.layout, 'inline');
  assert.equal(cFmt.hasRichSyntax, true);

  // 3. Single line with IDENTICAL outer single-block marker (- / ### / > / 1. / - [ ]) -> inline with shared marker unwrapped!
  const cSameBullet = classify(
    '- **补充锚点**：骨传导市占 `59%`',
    '- **补充锚点**：骨传导市占 **59%**',
  );
  assert.equal(cSameBullet.layout, 'inline');
  assert.equal(cSameBullet.inlineRawExact, '**补充锚点**：骨传导市占 `59%`');
  assert.equal(cSameBullet.inlineReplacement, '**补充锚点**：骨传导市占 **59%**');
  assert.equal(cSameBullet.hasRichSyntax, true);

  const cSameHeading = classify('### Section Heading', '### Updated Heading');
  assert.equal(cSameHeading.layout, 'inline');
  assert.equal(cSameHeading.inlineRawExact, 'Section Heading');
  assert.equal(cSameHeading.inlineReplacement, 'Updated Heading');

  const cSameQuote = classify('> Quote line single', '> Quote line revised');
  assert.equal(cSameQuote.layout, 'inline');
  assert.equal(cSameQuote.inlineRawExact, 'Quote line single');
  assert.equal(cSameQuote.inlineReplacement, 'Quote line revised');

  const cSameOrdered = classify('1. First ordered item', '1. First **ordered** item');
  assert.equal(cSameOrdered.layout, 'inline');
  assert.equal(cSameOrdered.inlineReplacement, 'First **ordered** item');

  const cSameTask = classify('- [ ] Unchecked task item', '- [ ] Renamed task item');
  assert.equal(cSameTask.layout, 'inline');
  assert.equal(cSameTask.inlineReplacement, 'Renamed task item');

  // 4. Block-type / level / state / indent changes -> stacked!
  assert.equal(classify('### Section Heading', '## Section Heading').layout, 'stacked');
  assert.equal(classify('### Section Heading', 'Plain paragraph').layout, 'stacked');
  assert.equal(classify('- **补充锚点**：骨传导市占 `59%`', '1. Numbered item').layout, 'stacked');
  assert.equal(classify('- **补充锚点**：骨传导市占 `59%`', '').layout, 'stacked');
  assert.equal(classify('  - **嵌套子项**：占 `60%`', '- **顶层项**：占 `60%`').layout, 'stacked');
  assert.equal(classify('- [ ] Unchecked task item', '- [x] Unchecked task item').layout, 'stacked');
  assert.equal(classify('Short typo teh here', '- Turned into bullet').layout, 'stacked');

  // 5. Multi-line replacement or multi-textblock original -> stacked!
  assert.equal(classify('Short typo teh here', 'Line one\n\nLine two').layout, 'stacked');
  assert.equal(classify(
    '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容\n- **补充锚点**：骨传导市占 `59%`',
    '- **改写一**：`64.27%`\n- **改写二**：`59%`',
  ).layout, 'stacked');

  // 6. Single-line edit inside a codeBlock stays plain inline (never parses ** as bold!)
  const cCode = classify('a ** b', 'a * b');
  assert.equal(cCode.layout, 'inline');
  assert.equal(cCode.isCodeContext, true);
  assert.equal(cCode.hasRichSyntax, false);
});

test('computeRichInlineDiff renders format-only diffs cleanly, narrows unchanged styled context, and borrows adjacent chars for pure deletions', () => {
  const md = '- **补充锚点**：骨传导市占 `59%`，大盘排 `#15`，删去 **多余** 修饰。\n';
  const pmDoc = pmDocFromMd(md);

  // 1. Format-only change: `59%` -> **59%** must produce full formatted red vs green (NOT empty diff!)
  const rFmt = resolveAnchorInPm(pmDoc, { anchor: { exact: '`59%`' } });
  const cFmt = classifyReplaceSuggestion(pmDoc, rFmt, '**59%**');
  const dFmt = computeRichInlineDiff(pmDoc, rFmt, cFmt, []);
  assert.deepEqual(dFmt.delNodes, [{ type: 'text', text: '59%', marks: [{ type: 'code' }] }]);
  assert.deepEqual(dFmt.insNodes, [{ type: 'text', text: '59%', marks: [{ type: 'bold' }] }]);
  assert.equal(dFmt.pmFrom, rFmt.pmFrom);
  assert.equal(dFmt.pmTo, rFmt.pmTo);

  // 2. Narrowed rich diff across shared surrounding formatted text (`**补充锚点**：骨传导市占 `59%`，大盘排 `#15``)
  const rLine = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '- **补充锚点**：骨传导市占 `59%`，大盘排 `#15`，删去 **多余** 修饰。' },
  });
  const cLine = classifyReplaceSuggestion(
    pmDoc,
    rLine,
    '- **补充锚点**：骨传导市占 **59%**，大盘排 `#15`，删去 **多余** 修饰。',
  );
  const dLine = computeRichInlineDiff(pmDoc, rLine, cLine, []);
  assert.deepEqual(dLine.delNodes, [{ type: 'text', text: '59%', marks: [{ type: 'code' }] }]);
  assert.deepEqual(dLine.insNodes, [{ type: 'text', text: '59%', marks: [{ type: 'bold' }] }]);
  assert.equal(dLine.pmFrom, rFmt.pmFrom);
  assert.equal(dLine.pmTo, rFmt.pmTo);

  // 3. Pure deletion of formatted word borrows adjacent char for visible pairing
  const rDel = resolveAnchorInPm(pmDoc, { anchor: { exact: '**多余**' } });
  const cDel = classifyReplaceSuggestion(pmDoc, rDel, '');
  const dDel = computeRichInlineDiff(pmDoc, rDel, cDel, []);
  assert.equal(dDel.borrowed, true);
  assert.ok(dDel.delNodes.some((n) => n.text === '多余' && n.marks?.some((m) => m.type === 'bold')));
  assert.ok(dDel.insNodes.length > 0, 'Borrowed adjacent char keeps green side non-empty');

  // 4. Inline code span stays atomic (`10%` -> `20%` renders whole `10%` vs `20%`, NOT split `1` vs `2` + orphan `0%`)
  const codeDoc = pmDocFromMd('- **单条改写**：原词 `10%` 待升级\n');
  const rCode = resolveAnchorInPm(codeDoc, { anchor: { exact: '- **单条改写**：原词 `10%` 待升级' } });
  const cCode = classifyReplaceSuggestion(codeDoc, rCode, '- **单条改写**：**新词** `20%` 待升级');
  const dCode = computeRichInlineDiff(codeDoc, rCode, cCode, []);
  assert.deepEqual(dCode.delNodes, [
    { type: 'text', text: '原词 ' },
    { type: 'text', text: '10%', marks: [{ type: 'code' }] },
  ]);
  assert.deepEqual(dCode.insNodes, [
    { type: 'text', text: '新词', marks: [{ type: 'bold' }] },
    { type: 'text', text: ' ' },
    { type: 'text', text: '20%', marks: [{ type: 'code' }] },
  ]);
});

function createHeadlessPmHarness(md, suggestions = [], callbacks = {}) {
  const { doc: docJson, snapshotStore } = parseMarkdownToPmDoc(md);
  const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(docJson);
  let state = EditorState.create({
    doc: pmDoc,
    plugins: [history(), createAiSuggestionsPlugin(callbacks)],
  });
  const view = {
    get state() { return state; },
    dispatch(tr) { state = state.apply(tr); },
  };
  if (suggestions.length > 0) {
    view.dispatch(
      state.tr.setMeta(suggestionsPluginKey, { suggestions }).setMeta('addToHistory', false),
    );
  }
  return {
    view,
    snapshotStore,
    serialize() {
      return serializePmDocDirty(state.doc.toJSON(), snapshotStore);
    },
    undoOnce() {
      return undo(state, (tr) => view.dispatch(tr));
    },
    redoOnce() {
      return redo(state, (tr) => view.dispatch(tr));
    },
    statusOf(id) {
      return suggestionsPluginKey.getState(state)?.suggestions?.find((s) => s.id === id)?.status;
    },
  };
}

test('structured accept inserts real inline marks & structured list/block nodes, preserves untouched blocks byte-for-byte, and supports 1-step undo/redo', () => {
  const originalMd = [
    '---',
    '# keep yaml comment',
    'title: "Structured Accept Fidelity"',
    '---',
    '',
    '# Page 1',
    '',
    '这里有 **能够平静的表达** 错字，还有骨传导市占 `59%` 需要改格式，以及单条列表待改：',
    '',
    '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容',
    '- **补充锚点**：耳机重合度 `70.84%`，运动仅 `35.86%`',
    '',
    '### 三阶搜索漏斗与预算模型',
    '',
    '- **业务病灶**：品类渗透率仅 `3%`，嵌入式占大盘 `73%–77%`',
    '- **三阶漏斗拆预算**（聚光后台数据反推）：',
    '  - **品类搜索**（占 `58%` ➔ 投 `60%` 预算）：洗碗机有必要吗',
    '  - **品牌搜索**（占 `32%` ➔ 投 `30%` 预算）：方太与西门子对比',
    '  - **型号搜索**（占 `10%` ➔ 投 `10%` 预算）：V6 / Y1 型号深测',
    '- **图表结论**：保留这一条未被替换的尾部列表项。',
    '',
    '* Untouched asterisk bullet 1',
    '* Untouched asterisk bullet 2',
    '',
    '| Keep   | Spacing    |',
    '| :----- | ---------: |',
    '| alpha  | `untouched`|',
    '',
    '~~~bash',
    'echo "untouched tilde fence"',
    '~~~',
    '',
  ].join('\n');

  const sTypoInBold = {
    id: 's_typo_in_bold',
    kind: 'replace',
    status: 'pending',
    anchor: { exact: '能够平静的表达' },
    replacement: '能够平静地表达',
  };
  const sFmtOnly = {
    id: 's_fmt_only',
    kind: 'replace',
    status: 'pending',
    anchor: { exact: '`59%`' },
    replacement: '**59%**',
  };
  const sWholeList = {
    id: 's_whole_list',
    kind: 'replace',
    status: 'pending',
    anchor: {
      exact: '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容\n- **补充锚点**：耳机重合度 `70.84%`，运动仅 `35.86%`',
    },
    replacement: '- **用户平时看什么**：近 60 天 `64.27%` 关注运动内容\n- **增量空间在哪里**：运动大盘仅重合 `35.86%`\n- **策略定调**：确立**运动赛道打认知**主线。',
  };
  const sPartialNestedList = {
    id: 's_fotile_partial',
    kind: 'replace',
    status: 'pending',
    anchor: {
      exact: [
        '- **业务病灶**：品类渗透率仅 `3%`，嵌入式占大盘 `73%–77%`',
        '- **三阶漏斗拆预算**（聚光后台数据反推）：',
        '  - **品类搜索**（占 `58%` ➔ 投 `60%` 预算）：洗碗机有必要吗',
        '  - **品牌搜索**（占 `32%` ➔ 投 `30%` 预算）：方太与西门子对比',
        '  - **型号搜索**（占 `10%` ➔ 投 `10%` 预算）：V6 / Y1 型号深测',
      ].join('\n'),
    },
    replacement: [
      '- **业务病灶**：中国家庭洗碗机渗透率仅 `3%`，市场超七成买嵌入式（`73%–77%`）',
      '- **三阶搜索投放配比**（按消费者决策旅程分配预算）：',
      '  - **品类搜索 `60%`**：卡位「洗碗机有必要吗」等大入口',
      '  - **品牌搜索 `30%`**：承接「方太与西门子对比」',
      '  - **型号搜索 `10%`**：深测 V6 / Y1 型号',
      '- **产品线重心**：预算 `70%` 倾斜至嵌入式主战场。',
    ].join('\n'),
  };

  const h = createHeadlessPmHarness(originalMd, [sTypoInBold, sFmtOnly, sWholeList, sPartialNestedList]);

  // 1. Plain inline typo inside **bold** preserves bold mark cleanly!
  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_typo_in_bold'), true);
  assert.equal(h.statusOf('s_typo_in_bold'), 'accepted');
  assert.ok(h.serialize().includes('**能够平静地表达**'), 'Plain typo fix inside bold must preserve bold mark');

  // 2. Format-only inline replace (`59%` -> **59%**) inserts REAL bold mark (ZERO literal `**` text in PM doc!)
  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_fmt_only'), true);
  assert.equal(h.view.state.doc.textContent.includes('**59%**'), false, 'PM doc textContent must never contain literal **');
  assert.ok(h.serialize().includes('骨传导市占 **59%** 需要改格式'));

  // 3. Stacked whole-list replace replaces 2-item list with real 3-item bulletList (with bold + code marks)
  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_whole_list'), true);
  assert.equal(h.view.state.doc.textContent.includes('- **用户平时看什么**'), false, 'PM doc must contain real list nodes, not literal `- **`');
  const afterWhole = h.serialize();
  assert.ok(afterWhole.includes('- **用户平时看什么**：近 60 天 `64.27%` 关注运动内容'));
  assert.ok(afterWhole.includes('- **策略定调**：确立**运动赛道打认知**主线。'));

  // 4. Stacked partial-list replace (s_fotile_partial): replaces items 0..1 with 3 items (including nested bold+code sub-items)
  //    while keeping item 2 (`图表结论`) intact inside the SAME bulletList!
  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_fotile_partial'), true);
  const afterPartial = h.serialize();
  assert.ok(afterPartial.includes('  - **品类搜索 `60%`**：卡位「洗碗机有必要吗」等大入口'));
  assert.ok(afterPartial.includes('- **产品线重心**：预算 `70%` 倾斜至嵌入式主战场。'));
  assert.ok(afterPartial.includes('- **图表结论**：保留这一条未被替换的尾部列表项。'), 'Untouched trailing list item must remain intact!');
  assert.equal(afterPartial.includes('聚光后台数据反推'), false);

  // Verify the Fotile bulletList has 4 top-level listItems (3 replaced + 1 untouched) and item 1 has a nested bulletList of 3 items!
  let fotileList = null;
  h.view.state.doc.forEach((n) => {
    if (n.type.name === 'bulletList' && n.textContent.includes('三阶搜索投放配比')) fotileList = n;
  });
  assert.ok(fotileList, 'Fotile bulletList must exist as real PM bulletList node');
  assert.equal(fotileList.childCount, 4);
  assert.equal(fotileList.child(1).child(1)?.type?.name, 'bulletList');
  assert.equal(fotileList.child(1).child(1)?.childCount, 3);

  // 5. Untouched blocks MUST stay 100% byte-for-byte preserved!
  assert.ok(afterPartial.includes('---\n# keep yaml comment\ntitle: "Structured Accept Fidelity"\n---'));
  assert.ok(afterPartial.includes('* Untouched asterisk bullet 1\n* Untouched asterisk bullet 2'));
  assert.ok(afterPartial.includes('| Keep   | Spacing    |\n| :----- | ---------: |\n| alpha  | `untouched`|'));
  assert.ok(afterPartial.includes('~~~bash\necho "untouched tilde fence"\n~~~'));

  // 6. Single-step undo reverts s_fotile_partial (BOTH structure and status!) and single-step redo restores both!
  assert.equal(h.undoOnce(), true);
  assert.equal(h.statusOf('s_fotile_partial'), 'pending');
  assert.ok(h.serialize().includes('聚光后台数据反推'));
  assert.equal(h.serialize().includes('产品线重心'), false);
  assert.equal(h.redoOnce(), true);
  assert.equal(h.statusOf('s_fotile_partial'), 'accepted');
  assert.ok(h.serialize().includes('产品线重心'));
});

test('structured accept handles indented nested sub-lists, block-type changes, empty block deletions, mixed Accept All with overlap skipping, and resolution summary', () => {
  const md = [
    '# Mixed Test',
    '',
    'First paragraph with teh typo and `10%` stat.',
    '',
    '- Outer item',
    '  - **Sub A** `10%`',
    '    - **Deep C** `30%`',
    '- Outer tail',
    '',
    'Paragraph to become list.',
    '',
    '- Keep bullet 1',
    '- Delete me bullet 2',
    '- Keep bullet 3',
    '',
  ].join('\n');

  const suggestions = [
    { id: 's_inline_typo', kind: 'replace', status: 'pending', anchor: { exact: 'teh' }, replacement: 'the' },
    { id: 's_inline_overlap', kind: 'replace', status: 'pending', anchor: { exact: 'teh typo' }, replacement: 'the mistake' },
    { id: 's_inline_fmt', kind: 'replace', status: 'pending', anchor: { exact: '`10%`' }, replacement: '**12%**' },
    {
      id: 's_deep_nested',
      kind: 'replace',
      status: 'pending',
      anchor: { exact: '    - **Deep C** `30%`' },
      replacement: '    - **Deep C revised** `35%`\n    - **Deep D** `40%`',
    },
    {
      id: 's_para_to_list',
      kind: 'replace',
      status: 'pending',
      anchor: { exact: 'Paragraph to become list.' },
      replacement: '- Converted bullet A\n- Converted bullet B',
    },
    {
      id: 's_del_item',
      kind: 'replace',
      status: 'pending',
      anchor: { exact: '- Delete me bullet 2' },
      replacement: '',
    },
    {
      id: 's_unmapped_replace',
      kind: 'replace',
      status: 'pending',
      anchor: { exact: 'nonexistent ghost text' },
      replacement: 'anything',
    },
    {
      id: 's_stale_replace',
      kind: 'replace',
      status: 'stale',
      anchor: { exact: 'stale text' },
      replacement: 'x',
    },
    {
      id: 'f_mapped',
      kind: 'flag',
      status: 'pending',
      anchor: { exact: 'Outer tail' },
      reason: 'check',
    },
    {
      id: 'f_unmapped',
      kind: 'flag',
      status: 'pending',
      anchor: { exact: 'missing flag target' },
      reason: 'check',
    },
  ];

  const h = createHeadlessPmHarness(md, suggestions);

  // Resolution summary accurately distinguishes mapped vs unmapped/overlap-deferred (CE-2) and excludes stale
  const summary = getSuggestionResolutionSummary(h.view.state);
  assert.equal(summary.total, 5);
  assert.equal(summary.totalPendingReplaces, 7);
  assert.deepEqual(summary.unmappedReplaceIds, ['s_inline_overlap', 's_unmapped_replace']);
  assert.deepEqual(summary.resolvedFlagIds, ['f_mapped']);
  assert.deepEqual(summary.unmappedFlagIds, ['f_unmapped']);
  assert.equal(summary.resolvedIds.includes('s_inline_typo'), true);
  assert.equal(summary.resolvedIds.includes('s_inline_overlap'), false);
  assert.equal(summary.resolvedIds.includes('f_mapped'), true);
  assert.equal(summary.resolvedIds.includes('s_unmapped_replace'), false);

  // Mixed Accept All in ONE single transaction: handles inline + stacked + deep indented + para->list + item delete, skipping overlap!
  const acceptedIds = dispatchAcceptAllPmSuggestions(h.view);
  assert.equal(acceptedIds.length, 5, `Expected 5 non-overlapping accepted suggestions, got ${JSON.stringify(acceptedIds)}`);
  assert.equal(acceptedIds.includes('s_inline_fmt'), true);
  assert.equal(acceptedIds.includes('s_deep_nested'), true);
  assert.equal(acceptedIds.includes('s_para_to_list'), true);
  assert.equal(acceptedIds.includes('s_del_item'), true);
  // Exactly one of the two overlapping suggestions (`s_inline_typo` vs `s_inline_overlap`) was accepted
  assert.equal(acceptedIds.includes('s_inline_typo') !== acceptedIds.includes('s_inline_overlap'), true);

  const out = h.serialize();
  assert.ok(out.includes('**12%** stat.'));
  assert.ok(out.includes('Deep C revised'), 'Indented deep nested sub-list must update cleanly');
  assert.ok(out.includes('Deep D'), 'Second deep sub-item inserted cleanly');
  assert.equal(out.includes('```'), false, '4-space indented nested list must NEVER turn into a code block!');
  assert.ok(out.includes('- Converted bullet A\n- Converted bullet B'));
  assert.equal(out.includes('Delete me bullet 2'), false);
  assert.ok(out.includes('- Keep bullet 1\n- Keep bullet 3'));

  // ONE single undo reverts ALL 5 mixed accepted suggestions simultaneously!
  assert.equal(h.undoOnce(), true);
  assert.equal(h.serialize(), md);
  for (const id of acceptedIds) {
    assert.equal(h.statusOf(id), 'pending', `${id} must revert to pending on 1-step undo`);
  }
});

test('pure-insertion anchors (exact === "") resolve to zero-width PM hits, borrow adjacent chars inline, and accept/undo cleanly', () => {
  const md = [
    '# 标题',
    '',
    '我们需要加速推进这个项目。',
    '',
    '- **核心指标**：持续增长',
    '',
    '最后一句',
    '',
    '下一段',
    '',
  ].join('\n');

  const { doc: docJson } = parseMarkdownToPmDoc(md);
  const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(docJson);

  // 1. Mid-sentence pure insertion
  const sMid = {
    id: 's_pure_ins_mid',
    kind: 'replace',
    status: 'pending',
    anchor: { exact: '', prefix: '我们需要', suffix: '加速推进' },
    replacement: '持续',
  };
  const hitMid = resolveAnchorInPm(pmDoc, sMid);
  assert.ok(hitMid, 'Pure-insertion mid-sentence anchor must resolve in PM');
  assert.equal(hitMid.pmFrom, hitMid.pmTo);
  assert.equal(hitMid.charFrom, hitMid.charTo);
  assert.equal(hitMid.spansMultipleTextblocks, false);
  assert.equal(hitMid.exact, '');
  const clsMid = classifyReplaceSuggestion(pmDoc, hitMid, sMid.replacement);
  assert.equal(clsMid.layout, 'inline');
  const diffMid = computeRichInlineDiff(pmDoc, hitMid, clsMid, []);
  assert.equal(diffMid.borrowed, true);
  assert.deepEqual(diffMid.delNodes, [{ type: 'text', text: '要' }]);
  assert.deepEqual(diffMid.insNodes, [{ type: 'text', text: '要持续' }]);

  // 2. Formatted list-item prefix/suffix pure insertion (rich replacement)
  const sListRich = {
    id: 's_pure_ins_list',
    kind: 'replace',
    status: 'pending',
    anchor: { exact: '', prefix: '- **核心指标**：', suffix: '持续增长' },
    replacement: '**同比** ',
  };
  const hitList = resolveAnchorInPm(pmDoc, sListRich);
  assert.ok(hitList, 'Formatted pure-insertion anchor inside bullet list must resolve in PM');
  assert.equal(hitList.pmFrom, hitList.pmTo);
  assert.equal(hitList.spansMultipleTextblocks, false);

  // 3. End-of-paragraph pure insertion with trailing newline in suffix (must stay at end of first paragraph!)
  const sEol = {
    id: 's_pure_ins_eol',
    kind: 'replace',
    status: 'pending',
    anchor: { exact: '', prefix: '最后一句', suffix: '\n\n下一段' },
    replacement: '补充。',
  };
  const hitEol = resolveAnchorInPm(pmDoc, sEol);
  assert.ok(hitEol, 'End-of-paragraph pure-insertion anchor must resolve in PM');
  assert.equal(hitEol.pmFrom, hitEol.pmTo);
  assert.equal(hitEol.blockText, '最后一句');
  assert.equal(hitEol.charFrom, '最后一句'.length);

  // 4. Too-short prefix+suffix (< 4 chars) returns null (mirrors sidecar-anchor.mjs)
  assert.equal(resolveAnchorInPm(pmDoc, { anchor: { exact: '', prefix: '我', suffix: '们' } }), null);

  // 5. End-to-end headless plugin mapping + accept + 1-step undo
  const h = createHeadlessPmHarness(md, [sMid, sListRich, sEol]);
  const summary = getSuggestionResolutionSummary(h.view.state);
  assert.equal(summary.total, 3, 'All 3 pure-insertion suggestions must be mapped (not unmapped)');
  assert.deepEqual(summary.unmappedReplaceIds, []);

  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_pure_ins_mid'), true);
  assert.ok(h.serialize().includes('我们需要持续加速推进这个项目。'));
  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_pure_ins_list'), true);
  assert.ok(h.serialize().includes('- **核心指标**：**同比** 持续增长'));
  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_pure_ins_eol'), true);
  assert.ok(h.serialize().includes('最后一句补充。\n\n下一段'));

  assert.equal(h.undoOnce(), true);
  assert.equal(h.statusOf('s_pure_ins_eol'), 'pending');
  assert.ok(h.serialize().includes('最后一句\n\n下一段'));
});

test('resolveAnchorInPm reuses prebuilt opts.docMap and sibling inline replaces in the same block avoid adjacent-char borrow collisions', () => {
  const md = '甲乙丙丁戊\n';
  const { doc: docJson } = parseMarkdownToPmDoc(md);
  const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(docJson);

  // 1. Prebuilt opts.docMap is reused without rebuilding block maps
  const sharedDocMap = buildDocPosMap(pmDoc);
  const hitWithShared = resolveAnchorInPm(pmDoc, { anchor: { exact: '乙' } }, { docMap: sharedDocMap });
  assert.ok(hitWithShared);
  assert.equal(hitWithShared.map, sharedDocMap.blocks[0].map, 'resolveAnchorInPm must reuse opts.docMap.blocks[i].map');

  // 2. Adjacent pure-deletion siblings in the same block share docMap and avoid borrow collision
  const s1 = { id: 's_sib_1', kind: 'replace', status: 'pending', anchor: { exact: '乙' }, replacement: '' };
  const s2 = { id: 's_sib_2', kind: 'replace', status: 'pending', anchor: { exact: '丙' }, replacement: '' };
  const plugin = createAiSuggestionsPlugin({});
  let state = EditorState.create({ doc: pmDoc, plugins: [plugin] });
  state = state.apply(state.tr.setMeta(suggestionsPluginKey, { suggestions: [s1, s2] }).setMeta('addToHistory', false));

  const pluginState = suggestionsPluginKey.getState(state);
  const r1 = pluginState.suggestions.find((s) => s.id === 's_sib_1')?.pmResolved;
  const r2 = pluginState.suggestions.find((s) => s.id === 's_sib_2')?.pmResolved;
  assert.ok(r1 && r2);
  assert.equal(r1.map, r2.map, 'resolveSuggestionsInDoc must share one docMap per pass');

  const decoSet = plugin.props.decorations(state);
  const hiddenDecos = decoSet
    .find()
    .filter((d) => d.type?.attrs?.class?.includes('pm-pmd-replaced-hidden'))
    .sort((a, b) => a.from - b.from);
  assert.equal(hiddenDecos.length, 2, 'Expected 2 inline hidden decorations for sibling deletes');
  assert.ok(
    hiddenDecos[0].to <= hiddenDecos[1].from,
    `Sibling inline borrows must NOT overlap: [${hiddenDecos[0].from}, ${hiddenDecos[0].to}) vs [${hiddenDecos[1].from}, ${hiddenDecos[1].to})`,
  );
});

test('partial list bulletList <-> orderedList conversion splits surrounding list cleanly and persists in PM and Markdown', () => {
  // 1. Partial middle bulletList items -> orderedList
  const mdMid = [
    '- Item 1',
    '- Item 2',
    '- Item 3',
    '- Item 4',
    '',
  ].join('\n');
  const hMid = createHeadlessPmHarness(mdMid, [
    {
      id: 's_bul_to_ord_mid',
      kind: 'replace',
      status: 'pending',
      anchor: { exact: '- Item 2\n- Item 3' },
      replacement: '1. Step A\n2. Step B',
    },
  ]);
  assert.equal(dispatchAcceptPmSuggestion(hMid.view, 's_bul_to_ord_mid'), true);
  const midTypes = [];
  hMid.view.state.doc.forEach((n) => midTypes.push(n.type.name));
  assert.deepEqual(midTypes, ['bulletList', 'orderedList', 'bulletList']);
  const outMid = hMid.serialize();
  assert.ok(outMid.includes('- Item 1'));
  assert.ok(outMid.includes('1. Step A\n2. Step B'), `Expected orderedList on disk, got:\n${outMid}`);
  assert.ok(outMid.includes('- Item 4'));
  assert.equal(hMid.undoOnce(), true);
  assert.equal(hMid.serialize(), mdMid);

  // 2. Partial leading orderedList items -> bulletList
  const mdLead = [
    '1. First',
    '2. Second',
    '3. Third',
    '',
  ].join('\n');
  const hLead = createHeadlessPmHarness(mdLead, [
    {
      id: 's_ord_to_bul_lead',
      kind: 'replace',
      status: 'pending',
      anchor: { exact: '1. First\n2. Second' },
      replacement: '- Bullet X\n- Bullet Y',
    },
  ]);
  assert.equal(dispatchAcceptPmSuggestion(hLead.view, 's_ord_to_bul_lead'), true);
  const leadTypes = [];
  hLead.view.state.doc.forEach((n) => leadTypes.push(n.type.name));
  assert.deepEqual(leadTypes, ['bulletList', 'orderedList']);
  const outLead = hLead.serialize();
  assert.ok(outLead.includes('- Bullet X\n- Bullet Y'), `Expected bulletList on disk, got:\n${outLead}`);
  assert.ok(outLead.includes('1. Third'), `Expected trailing orderedList on disk, got:\n${outLead}`);

  // 3. Partial trailing bulletList item -> orderedList
  const mdTrail = [
    '- Keep 1',
    '- Keep 2',
    '- Convert me',
    '',
  ].join('\n');
  const hTrail = createHeadlessPmHarness(mdTrail, [
    {
      id: 's_bul_to_ord_trail',
      kind: 'replace',
      status: 'pending',
      anchor: { exact: '- Convert me' },
      replacement: '1. Final 1\n2. Final 2',
    },
  ]);
  assert.equal(dispatchAcceptPmSuggestion(hTrail.view, 's_bul_to_ord_trail'), true);
  const trailTypes = [];
  hTrail.view.state.doc.forEach((n) => trailTypes.push(n.type.name));
  assert.deepEqual(trailTypes, ['bulletList', 'orderedList']);
  assert.ok(hTrail.serialize().includes('1. Final 1\n2. Final 2'));
});

test('partial blockquote stacked accept unwraps replacement blockquote children and never creates nested > > quotes', () => {
  const md = [
    '> 第一段引用内容。',
    '>',
    '> 第二段旧引用内容。',
    '>',
    '> 第三段引用内容。',
    '',
  ].join('\n');

  const h = createHeadlessPmHarness(md, [
    {
      id: 's_partial_quote',
      kind: 'replace',
      status: 'pending',
      anchor: { exact: '> 第二段旧引用内容。' },
      replacement: '> 第二段新引用内容。\n>\n> 补充一段引用。',
    },
  ]);

  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_partial_quote'), true);
  let nestedQuoteCount = 0;
  h.view.state.doc.descendants((node, _pos, parent) => {
    if (node.type.name === 'blockquote' && parent?.type?.name === 'blockquote') {
      nestedQuoteCount += 1;
    }
  });
  assert.equal(nestedQuoteCount, 0, 'PM doc must never contain nested blockquote > blockquote');
  assert.equal(h.view.state.doc.childCount, 1);
  assert.equal(h.view.state.doc.child(0).type.name, 'blockquote');
  assert.equal(h.view.state.doc.child(0).childCount, 4);

  const out = h.serialize();
  assert.equal(out.includes('> >'), false, `Serialized Markdown must not contain nested "> >", got:\n${out}`);
  assert.ok(out.includes('> 第一段引用内容。'));
  assert.ok(out.includes('> 第二段新引用内容。'));
  assert.ok(out.includes('> 补充一段引用。'));
  assert.ok(out.includes('> 第三段引用内容。'));

  assert.equal(h.undoOnce(), true);
  assert.equal(h.serialize(), md);
});

test('stacked widget cache key includes content and reason hash so equal-length same-id updates always refresh DOM', () => {
  const md = '- 旧项一\n- 旧项二\n';
  const { doc: docJson } = parseMarkdownToPmDoc(md);
  const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(docJson);
  const plugin = createAiSuggestionsPlugin({});

  const getStackKey = (replacement, reason) => {
    let state = EditorState.create({ doc: pmDoc, plugins: [plugin] });
    state = state.apply(
      state.tr
        .setMeta(suggestionsPluginKey, {
          suggestions: [
            {
              id: 's_same_id',
              kind: 'replace',
              status: 'pending',
              anchor: { exact: '- 旧项一\n- 旧项二' },
              replacement,
              reason,
            },
          ],
        })
        .setMeta('addToHistory', false),
    );
    const decos = plugin.props.decorations(state).find();
    const widget = decos.find((d) => typeof d.spec?.key === 'string' && d.spec.key.startsWith('rep-stack-'));
    assert.ok(widget, 'Expected stacked widget decoration');
    return widget.spec.key;
  };

  const replA = '- 方案甲\n- 方案乙';
  const replB = '- 方案丙\n- 方案丁';
  assert.equal(replA.length, replB.length, 'Sanity check: equal-length replacements');

  const key1 = getStackKey(replA, '理由甲');
  const key2 = getStackKey(replB, '理由甲');
  const key3 = getStackKey(replB, '理由乙');

  assert.notEqual(key1, key2, `Equal-length replacement change for same id must change stacked widget key: "${key1}" vs "${key2}"`);
  assert.notEqual(key2, key3, `Equal-length reason change for same id must change stacked widget key: "${key2}" vs "${key3}"`);
});

test('I-13: dispatchRejectPmSuggestion pushes SuggestionStatusStep onto PM history with symmetric 1-step undo/redo and closeHistory isolation', async () => {
  const md = '# Undo Symmetry\n\nAlpha oldword here and beta keepme here.\n';
  const undoRedoEvents = [];
  const h = createHeadlessPmHarness(
    md,
    [
      { id: 's_acc_1', kind: 'replace', status: 'pending', anchor: { exact: 'oldword' }, replacement: 'newword', reason: 'r1' },
      { id: 's_rej_1', kind: 'replace', status: 'pending', anchor: { exact: 'keepme' }, replacement: 'changeme', reason: 'r2' },
    ],
    {
      onSuggestionUndoRedo: (effects) => undoRedoEvents.push(effects),
    },
  );

  // 1. Rapid consecutive accept s_acc_1 followed immediately by reject s_rej_1 (0ms apart)
  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_acc_1'), true);
  assert.equal(h.statusOf('s_acc_1'), 'accepted');
  assert.ok(h.serialize().includes('newword'));

  assert.equal(dispatchRejectPmSuggestion(h.view, 's_rej_1'), true);
  assert.equal(h.statusOf('s_rej_1'), 'rejected');
  assert.ok(h.serialize().includes('keepme'), 'Rejecting must keep original prose untouched');

  // Re-rejecting an already rejected suggestion returns false
  assert.equal(dispatchRejectPmSuggestion(h.view, 's_rej_1'), false);

  // 2. First 1-step undo reverts ONLY red reject (s_rej_1 -> pending), keeping s_acc_1 accepted!
  assert.equal(h.undoOnce(), true);
  assert.equal(h.statusOf('s_rej_1'), 'pending');
  assert.equal(h.statusOf('s_acc_1'), 'accepted');
  assert.ok(h.serialize().includes('newword'));
  assert.ok(h.serialize().includes('keepme'));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(undoRedoEvents[undoRedoEvents.length - 1], [{ id: 's_rej_1', status: 'pending' }]);

  // 3. 1-step redo re-applies red reject (s_rej_1 -> rejected)!
  assert.equal(h.redoOnce(), true);
  assert.equal(h.statusOf('s_rej_1'), 'rejected');
  assert.equal(h.statusOf('s_acc_1'), 'accepted');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(undoRedoEvents[undoRedoEvents.length - 1], [{ id: 's_rej_1', status: 'rejected' }]);

  // 4. Two consecutive undos revert s_rej_1, then s_acc_1 (symmetric!)
  assert.equal(h.undoOnce(), true);
  assert.equal(h.statusOf('s_rej_1'), 'pending');
  assert.equal(h.statusOf('s_acc_1'), 'accepted');

  assert.equal(h.undoOnce(), true);
  assert.equal(h.statusOf('s_acc_1'), 'pending');
  assert.equal(h.serialize(), md);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(undoRedoEvents[undoRedoEvents.length - 1], [{ id: 's_acc_1', status: 'pending' }]);

  // 5. Two consecutive redos re-apply s_acc_1, then s_rej_1
  assert.equal(h.redoOnce(), true);
  assert.equal(h.statusOf('s_acc_1'), 'accepted');
  assert.ok(h.serialize().includes('newword'));
  assert.equal(h.statusOf('s_rej_1'), 'pending');

  assert.equal(h.redoOnce(), true);
  assert.equal(h.statusOf('s_rej_1'), 'rejected');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(undoRedoEvents[undoRedoEvents.length - 1], [{ id: 's_rej_1', status: 'rejected' }]);
});

test('normalizeLinkHref preserves relative .md and local paths while still adding https:// to bare external domains', async () => {
  const { normalizeLinkHref } = await import('../editor-src/link-popover.js');
  assert.equal(normalizeLinkHref('brand-strategy-os-and-moat-spectrum.md'), 'brand-strategy-os-and-moat-spectrum.md');
  assert.equal(normalizeLinkHref('./guide.md'), './guide.md');
  assert.equal(normalizeLinkHref('../cases/study.md'), '../cases/study.md');
  assert.equal(normalizeLinkHref('cases/skechers-2023.md#sec'), 'cases/skechers-2023.md#sec');
  assert.equal(normalizeLinkHref('assets/chart.png'), 'assets/chart.png');
  assert.equal(normalizeLinkHref('/docs/index.html'), '/docs/index.html');
  assert.equal(normalizeLinkHref('#section-1'), '#section-1');
  assert.equal(normalizeLinkHref('custom-relative-doc', 'custom-relative-doc'), 'custom-relative-doc');
  assert.equal(normalizeLinkHref('https://example.com/a'), 'https://example.com/a');
  assert.equal(normalizeLinkHref('mailto:a@b.com'), 'mailto:a@b.com');
  assert.equal(normalizeLinkHref('example.com'), 'https://example.com');
  assert.equal(normalizeLinkHref('github.com/thePlannerIvan/planners-note'), 'https://github.com/thePlannerIvan/planners-note');
});

test('Ticket #06: formatSuggestionRationale renders neutral flag detail without hardcoded 核查方向： and dead block.type === image checks are removed', () => {
  assert.equal(
    formatSuggestionRationale({ kind: 'flag', reason: '缺少来源支撑', detail: '2026 Q3 财报附注' }),
    '缺少来源支撑\n2026 Q3 财报附注',
  );
  assert.equal(
    formatSuggestionRationale({ kind: 'flag', reason: '', detail: '仅补充说明' }),
    '仅补充说明',
  );
  assert.equal(
    formatSuggestionRationale({ kind: 'flag', reason: '仅原因', detail: '' }),
    '仅原因',
  );
  assert.equal(
    formatSuggestionRationale({ kind: 'flag', reason: '', detail: '', verifyHint: 'legacy-ignored' }),
    '已标记，点击勾选回流跟进',
  );
  assert.equal(
    formatSuggestionRationale({ kind: 'flag', reason: '需确认', verifyHint: 'legacy-ignored' }).includes('核查方向'),
    false,
  );
  assert.equal(
    formatSuggestionRationale({ kind: 'flag', reason: '需确认', verifyHint: 'legacy-ignored' }),
    '需确认',
  );

  // Dead `block.type === 'image'` branches removed in favor of canonical `block.isImage`
  const dirtySrc = readFileSync(join(ROOT, 'editor-src', 'dirty-markdown.js'), 'utf8');
  const pmAnchorSrc = readFileSync(join(ROOT, 'editor-src', 'pm-anchor.js'), 'utf8');
  const suggestionsSrc = readFileSync(join(ROOT, 'editor-src', 'suggestions.js'), 'utf8');
  const bundleSrc = readFileSync(BUNDLE_PATH, 'utf8');

  assert.equal(/\b(?:block|blk)\.type\s*===\s*['"]image['"]/.test(dirtySrc), false, 'dirty-markdown.js must rely solely on block.isImage');
  assert.equal(/\b(?:block|blk)\.type\s*===\s*['"]image['"]/.test(pmAnchorSrc), false, 'pm-anchor.js must rely solely on block.isImage');
  assert.equal(suggestionsSrc.includes('verifyHint'), false, 'suggestions.js must not reference retired verifyHint');
  assert.equal(suggestionsSrc.includes('核查方向'), false, 'suggestions.js must not hardcode 核查方向');
  assert.equal(bundleSrc.includes('核查方向'), false, 'rebuilt editor.bundle.js must not hardcode 核查方向');
  assert.equal(bundleSrc.includes('verifyHint'), false, 'rebuilt editor.bundle.js must not reference retired verifyHint');

  // Image parsing & anchoring continue working via canonical block.isImage
  const imgDoc = '# Photos\n\n![cover](assets/cover.png)\n\nCaption after image.\n';
  const { doc, snapshotStore } = parseMarkdownToPmDoc(imgDoc);
  assert.equal(doc.content[1].type, 'docImage');
  assert.equal(doc.content[1].attrs.src, 'assets/cover.png');
  assert.equal(serializePmDocDirty(doc, snapshotStore), imgDoc);
  const pmDoc = pmDocFromMd(imgDoc);
  const resolved = resolveAnchorInPm(pmDoc, { anchor: { exact: 'Caption after image.' } });
  assert.ok(resolved, 'Anchor after standalone image must resolve cleanly');
});
