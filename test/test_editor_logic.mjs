import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  computeHeadingSubtreeRange,
  formatMarkdownTable,
  htmlTableToMarkdownTable,
  parseImageLine,
  parseTableBlock,
  scanMarkdownBlocks,
  splitMarkdownBlocks,
  tsvToMarkdownTable,
  wordCountOf,
} from '../editor-src/blocks.js';
import {
  nodeFingerprint,
  parseMarkdownFragmentToPmNodes,
  parseMarkdownToPmDoc,
  serializeNodeToMarkdown,
  serializePmDocDirty,
  serializeSliceToMarkdown,
  splitRawBlocks,
} from '../editor-src/dirty-markdown.js';
import { buildBlockPosMap } from '../editor-src/pm-anchor.js';
import {
  computeCleanReplaceEdit,
  computeSuggestionDisplay,
} from '../editor-src/suggestions.js';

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

test('splitMarkdownBlocks handles fences, headings, compact lists, tables, blockquotes, and images', () => {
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

  const blocks = splitMarkdownBlocks(md);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['heading', 'list', 'code', 'table', 'image'],
  );
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[0].text, 'Title');
  assert.equal(blocks[3].table.header.length, 2);
  assert.deepEqual(blocks[3].table.align, [null, 'left']);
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

test('wordCountOf and computeHeadingSubtreeRange work accurately', () => {
  const doc = [
    '# H1',
    '',
    'Intro text 中文测试.',
    '',
    '## H2 A',
    '',
    'Body A.',
  ].join('\n');

  const spans = splitMarkdownBlocks(doc);
  const h2AIdx = spans.findIndex((s) => s.type === 'heading' && s.text === 'H2 A');
  const range = computeHeadingSubtreeRange({ length: doc.length }, spans, h2AIdx);
  assert.equal(doc.slice(range.from, range.to), '## H2 A\n\nBody A.');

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
