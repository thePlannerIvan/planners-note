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
  splitMarkdownBlocks,
  tsvToMarkdownTable,
  wordCountOf,
} from '../editor-src/blocks.js';
import {
  computeCleanReplaceEdit,
  computeSuggestionDisplay,
} from '../editor-src/suggestions.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUNDLE_PATH = join(ROOT, 'assets', 'cm6-editor.bundle.js');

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

test('incremental blockSpansField avoids multi-block select-and-paste duplication and keeps disjoint spans', () => {
  const { EditorState, blockSpansField } = loadEditorBundle();
  const initial = [
    '# Section 1',
    '',
    'Alpha paragraph.',
    '',
    'Beta paragraph.',
    '',
    'Gamma paragraph.',
  ].join('\n');

  let state = EditorState.create({
    doc: initial,
    extensions: [blockSpansField],
  });

  // Select across Beta and Gamma and paste 3 new blocks
  const from = initial.indexOf('Beta');
  const to = initial.indexOf('Gamma') + 'Gamma paragraph.'.length;
  const pasted = 'Pasted 1.\n\n## Subheading\n\nPasted 2.';
  state = state.update({
    changes: { from, to, insert: pasted },
  }).state;

  const { spans } = state.field(blockSpansField);
  const docStr = state.doc.toString();
  for (let i = 1; i < spans.length; i += 1) {
    assert.ok(spans[i].from >= spans[i - 1].to, `Span ${i} overlaps previous span`);
  }
  const reconstructed = spans.map((s) => docStr.slice(s.from, s.to));
  const fresh = splitMarkdownBlocks(docStr).map((b) => docStr.slice(b.from, b.to));
  assert.deepEqual([...reconstructed], fresh);
});

test('incremental blockSpansField propagates code fence open/close across downstream blocks', () => {
  const { EditorState, blockSpansField } = loadEditorBundle();
  const initial = [
    '# Top',
    '',
    '```js',
    'const a = 1;',
    '',
    '# Inside until closed',
    '',
    'plain line',
  ].join('\n');

  let state = EditorState.create({
    doc: initial,
    extensions: [blockSpansField],
  });

  assert.equal(state.field(blockSpansField).spans.filter((s) => s.type === 'heading').length, 1);

  const insertAt = initial.indexOf('const a = 1;') + 'const a = 1;'.length;
  state = state.update({
    changes: { from: insertAt, to: insertAt, insert: '\n```' },
  }).state;

  const { spans } = state.field(blockSpansField);
  const headings = spans.filter((s) => s.type === 'heading');
  assert.equal(headings.length, 2);
  assert.equal(headings[1].text, 'Inside until closed');

  state = state.update({
    changes: { from: insertAt, to: insertAt + 4, insert: '' },
  }).state;
  assert.equal(state.field(blockSpansField).spans.filter((s) => s.type === 'heading').length, 1);
});

test('outlineOf, headingAtPos, computeHeadingSubtreeRange, and wordCountOf work accurately', () => {
  const { EditorState, blockSpansField, outlineOf, headingAtPos } = loadEditorBundle();
  const doc = [
    '# H1',
    '',
    'Intro text 中文测试.',
    '',
    '## H2 A',
    '',
    'Body A.',
    '',
    '### H3 A1',
    '',
    'Sub body.',
    '',
    '## H2 B',
    '',
    'Body B.',
  ].join('\n');

  const state = EditorState.create({ doc, extensions: [blockSpansField] });
  const { spans } = state.field(blockSpansField);
  const outline = outlineOf(state.doc, spans);
  assert.deepEqual([...outline.map((h) => h.text)], ['H1', 'H2 A', 'H3 A1', 'H2 B']);

  const posInSub = doc.indexOf('Sub body.');
  assert.equal(headingAtPos(outline, posInSub)?.text, 'H3 A1');

  const h2AIdx = spans.findIndex((s) => s.type === 'heading' && s.text === 'H2 A');
  const range = computeHeadingSubtreeRange(state.doc, spans, h2AIdx);
  assert.equal(
    doc.slice(range.from, range.to),
    ['## H2 A', '', 'Body A.', '', '### H3 A1', '', 'Sub body.'].join('\n'),
  );

  const wc = wordCountOf(doc);
  assert.equal(wc.cjk, 4);
  assert.ok(wc.words > 4);
});

test('computeSuggestionDisplay borrows adjacent chars for pure deletion/insertion and computeCleanReplaceEdit cleans whitespace/punctuation', () => {
  const cn = '能够平静的表达，但发出去朋友说，对抗岁月的具体的“抗皱”，Estée Lauder的 “Every”。';
  // Minimal diff replacement
  const f1 = cn.indexOf('能够平静的表达');
  const d1 = computeSuggestionDisplay(cn, f1, f1 + '能够平静的表达'.length, '能够平静地表达');
  assert.equal(d1.delText, '的');
  assert.equal(d1.insText, '地');

  // Pure insertion -> borrows left char
  const f2 = cn.indexOf('但发出去朋友说');
  const d2 = computeSuggestionDisplay(cn, f2, f2 + '但发出去朋友说'.length, '但发出去，朋友说');
  assert.equal(d2.delText, '去');
  assert.equal(d2.insText, '去，');

  // Pure space deletion -> borrows both adjacent chars
  const f3 = cn.indexOf('Estée Lauder的 “Every');
  const d3 = computeSuggestionDisplay(cn, f3, f3 + 'Estée Lauder的 “Every'.length, 'Estée Lauder的“Every');
  assert.equal(d3.delText, '的 “');
  assert.equal(d3.insText, '的“');

  // Pure word deletion -> borrows left char
  const f4 = cn.indexOf('具体的');
  const d4 = computeSuggestionDisplay(cn, f4, f4 + '具体的'.length, '');
  assert.equal(d4.delText, '的具体的');
  assert.equal(d4.insText, '的');

  // Clean accept of pure deletion between ASCII spaces removes double space
  const en = 'Hello redundant world.';
  const eFrom = en.indexOf('redundant');
  const edit = computeCleanReplaceEdit(en, eFrom, eFrom + 'redundant'.length, '');
  const applied = en.slice(0, edit.from) + edit.insert + en.slice(edit.to);
  assert.equal(applied, 'Hello world.');

  // Clean accept of pure deletion leaving duplicate comma removes extra comma
  const dupPunc = '先看这里，，再看那里。';
  const pFrom = dupPunc.indexOf('，');
  // Deleting word between commas scenario: "先看这里，多余，再看那里。" where "多余，" is deleted? No, "多余" is deleted -> "先看这里，，再看那里"
  const pDoc = '先看这里，多余，再看那里。';
  const pWordFrom = pDoc.indexOf('多余');
  const pEdit = computeCleanReplaceEdit(pDoc, pWordFrom, pWordFrom + '多余'.length, '');
  assert.equal(pDoc.slice(0, pEdit.from) + pEdit.insert + pDoc.slice(pEdit.to), '先看这里，再看那里。');
});
