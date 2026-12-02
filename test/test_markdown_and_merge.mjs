import test from 'node:test';
import assert from 'node:assert/strict';

import { extractImageRefs, parseDocument, wordCountOf } from '../scripts/lib/markdown.mjs';
import { mergeDocuments } from '../scripts/lib/doc-merge.mjs';

test('parseDocument is code-fence aware and ignores # headings inside fences', () => {
  const md = [
    '# Title',
    '',
    '```bash',
    '# Not a heading',
    '',
    'echo "still same code block"',
    '```',
    '',
    '~~~markdown',
    '## Also not a heading',
    '~~~',
    '',
    '## Real Subheading',
    '',
    'Body paragraph.',
    '',
  ].join('\n');

  const parsed = parseDocument(md);
  assert.equal(parsed.outline.length, 2);
  assert.deepEqual(parsed.outline.map((h) => h.text), ['Title', 'Real Subheading']);
  const codeBlocks = parsed.blocks.filter((b) => b.type === 'code');
  assert.equal(codeBlocks.length, 2);
  assert.ok(codeBlocks[0].raw.includes('# Not a heading'));
  assert.ok(codeBlocks[0].raw.includes('echo "still same code block"'));
  assert.deepEqual(parsed.blocks.find((b) => b.text === 'Body paragraph.')?.headingPath, ['Title', 'Real Subheading']);
});

test('parseDocument handles empty headings without escaping and supports GFM + double-backtick spans', () => {
  const md = [
    '# ',
    '',
    '##',
    '',
    'Use ``a `backtick` inside`` and ~~strikethrough~~ freely.',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    'Inline ![chart](assets/chart.png) and ``![fake](assets/fake.png)``.',
    '',
  ].join('\n');

  const parsed = parseDocument(md);
  assert.equal(parsed.outline.length, 2);
  assert.equal(parsed.outline[0].level, 1);
  assert.equal(parsed.outline[0].text, '');
  assert.equal(parsed.outline[0].raw, '# ');
  assert.equal(parsed.outline[1].level, 2);
  assert.equal(parsed.outline[1].text, '');
  assert.equal(parsed.blocks.some((b) => b.type === 'table'), true);
  assert.equal(parsed.blocks.some((b) => 'block_degraded' in b), false);

  const refs = extractImageRefs(md);
  assert.deepEqual(refs.map((r) => r.path), ['assets/chart.png']);
  assert.ok(wordCountOf(md).chars > 0);
});

test('mergeDocuments absorbs non-conflicting external edits and flags same-block conflicts', () => {
  const baseRaw = [
    '# Doc',
    '',
    'Paragraph one original.',
    '',
    'Paragraph two original.',
    '',
    'Paragraph three original.',
    '',
  ].join('\n');

  const diskRaw = [
    '# Doc',
    '',
    'Paragraph one modified externally.',
    '',
    'Paragraph two modified on both sides (disk).',
    '',
    'Paragraph three original.',
    '',
  ].join('\n');

  const editorRaw = [
    '# Doc',
    '',
    'Paragraph one original.',
    '',
    'Paragraph two modified on both sides (editor).',
    '',
    'Paragraph three modified in editor.',
    '',
  ].join('\n');

  const res = mergeDocuments({ baseRaw, diskRaw, editorRaw });
  assert.equal(res.merged, true);
  // External edit on paragraph 1 absorbed; editor edit on paragraph 3 preserved
  assert.ok(res.content.includes('Paragraph one modified externally.'));
  assert.ok(res.content.includes('Paragraph three modified in editor.'));
  // Conflicting paragraph 2 keeps editor text in disk output and emits external replace suggestion
  assert.ok(res.content.includes('Paragraph two modified on both sides (editor).'));
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].source, 'external');
  assert.equal(res.conflicts[0].kind, 'replace');
  assert.equal(res.conflicts[0].anchor.exact, 'Paragraph two modified on both sides (editor).');
  assert.equal(res.conflicts[0].replacement, 'Paragraph two modified on both sides (disk).');
});

test('mergeDocuments absorbs external block insertions without conflict', () => {
  const baseRaw = '# Title\n\nFirst para.\n\nLast para.\n';
  const diskRaw = '# Title\n\nInserted externally.\n\nFirst para.\n\nLast para.\n';
  const editorRaw = '# Title\n\nFirst para.\n\nLast para edited.\n';

  const res = mergeDocuments({ baseRaw, diskRaw, editorRaw });
  assert.equal(res.conflicts.length, 0);
  assert.equal(res.content, '# Title\n\nInserted externally.\n\nFirst para.\n\nLast para edited.\n');
});
