import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sha256 } from '../scripts/lib/doc-io.mjs';
import {
  extractImageRefs,
  maskInlineCodeSpans,
  parseDocument,
  wordCountOf,
} from '../scripts/lib/markdown.mjs';
import { mergeDocuments } from '../scripts/lib/doc-merge.mjs';
import { captureAnchor, resolveAnchor } from '../scripts/lib/sidecar-anchor.mjs';
import {
  parseMarkdownToPmDoc,
  serializePmDocDirty,
} from '../editor-src/dirty-markdown.js';
import { ALPHABETS, assertProperty, gen } from './lib/prop.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ASSETS_DIR = join(ROOT, 'assets');
const EDITOR_SRC_DIR = join(ROOT, 'editor-src');
const CANONICAL_TOKENS_PATH = resolve(HERE, '../../../docs/workbench-design/workbench-tokens.css');

// --- 1. Markdown Parser & Pure Document Baseline Invariants (P01, P02, P03) ---

test('property: parseDocument structural invariants, determinism, offset exactness, outline bijection, and wordCountOf', () => {
  const docGen = gen.mdDoc({
    minBlocks: 1,
    maxBlocks: 10,
    frontmatter: true,
    richInline: true,
    allowEmptyHeading: true,
    allowTask: true,
    allowCallout: true,
  });

  assertProperty(
    docGen,
    (md) => {
      const a = parseDocument(md);
      const b = parseDocument(md);

      // Determinism & raw preservation
      assert.equal(a.raw, md);
      assert.deepEqual(a, b);

      // Block offset, slice, hash, index, and strict non-overlap invariants
      for (let i = 0; i < a.blocks.length; i += 1) {
        const blk = a.blocks[i];
        assert.equal(blk.index, i);
        assert.ok(blk.from >= 0 && blk.from <= blk.to && blk.to <= md.length);
        assert.equal(md.slice(blk.from, blk.to), blk.raw);
        assert.equal(blk.blockHash, sha256(blk.raw));
        assert.ok(blk.lineFrom >= 0 && blk.lineFrom <= blk.lineTo);
        if (i > 0) {
          const prev = a.blocks[i - 1];
          assert.ok(prev.to < blk.from, `Overlapping or touching offsets: prev.to=${prev.to}, blk.from=${blk.from}`);
          assert.ok(prev.lineTo < blk.lineFrom, `Overlapping line ranges: prev.lineTo=${prev.lineTo}, blk.lineFrom=${blk.lineFrom}`);
        }
      }

      // Outline bijection with heading blocks
      const headingBlocks = a.blocks.filter((blk) => blk.type === 'heading');
      assert.equal(a.outline.length, headingBlocks.length);
      for (let i = 0; i < a.outline.length; i += 1) {
        const item = a.outline[i];
        const blk = headingBlocks[i];
        assert.equal(item.index, blk.index);
        assert.equal(item.level, blk.level);
        assert.equal(item.text, blk.text);
        assert.equal(item.raw, blk.raw);
        assert.equal(item.from, blk.from);
        assert.equal(item.to, blk.to);
        assert.deepEqual(item.headingPath, blk.headingPath);
      }

      // wordCountOf invariants
      const wc = wordCountOf(md);
      assert.equal(wc.chars, md.length);
      assert.ok(wc.chars_no_ws >= 0 && wc.chars_no_ws <= wc.chars);
      assert.ok(wc.cjk >= 0 && wc.latin_words >= 0 && wc.lines >= 0);
      assert.equal(wc.words, wc.cjk + wc.latin_words);
    },
    { name: 'parseDocument-structural-invariants' },
  );
});

test('property (P01): empty ATX headings preserve exact count and levels without backslash escaping', () => {
  const emptyHeadingGen = gen.record({
    level: gen.int(1, 6),
    trailingSpaces: gen.int(0, 3),
  }).map(({ level, trailingSpaces }) => ({
    kind: 'emptyHeading',
    level,
    raw: `${'#'.repeat(level)}${' '.repeat(trailingSpaces)}`,
  }));

  const paraEntryGen = gen.mdParagraph({ minLines: 1, maxLines: 2 }).map((raw) => ({
    kind: 'paragraph',
    raw,
  }));

  const entriesGen = gen.array(
    gen.oneOf(emptyHeadingGen, paraEntryGen),
    { minLength: 1, maxLength: 10 },
  );

  assertProperty(
    entriesGen,
    (entries) => {
      const md = `${entries.map((e) => e.raw).join('\n\n')}\n`;
      const parsed = parseDocument(md);
      const expectedHeadings = entries.filter((e) => e.kind === 'emptyHeading');
      assert.equal(parsed.outline.length, expectedHeadings.length);
      for (let i = 0; i < expectedHeadings.length; i += 1) {
        assert.equal(parsed.outline[i].level, expectedHeadings[i].level);
        assert.equal(parsed.outline[i].text, '');
        assert.equal(parsed.outline[i].raw.includes('\\#'), false);
      }
    },
    { name: 'P01-empty-headings' },
  );
});

test('property (P02): fenced code blocks isolate # headings and ![img](x) references from outline and extractImageRefs', () => {
  const realHeadingGen = gen.word({ minLength: 3, maxLength: 10, alphabet: ALPHABETS.lower })
    .map((w) => ({ kind: 'heading', text: `Real ${w}`, raw: `## Real ${w}` }));
  const realImageGen = gen.word({ minLength: 3, maxLength: 10, alphabet: ALPHABETS.lower })
    .map((w) => ({ kind: 'image', path: `assets/${w}.png`, raw: `See ![${w}](assets/${w}.png) here.` }));
  const fencedTrapGen = gen.mdCodeBlock({ minLines: 1, maxLines: 5, allowFenceLikeBody: true })
    .map((raw) => ({ kind: 'code', raw }));

  const docPartsGen = gen.array(
    gen.oneOf(fencedTrapGen, realHeadingGen, realImageGen),
    { minLength: 1, maxLength: 10 },
  );

  assertProperty(
    docPartsGen,
    (parts) => {
      const md = `${parts.map((p) => p.raw).join('\n\n')}\n`;
      const parsed = parseDocument(md);
      const expectedHeadings = parts.filter((p) => p.kind === 'heading').map((p) => p.text);
      const expectedImages = parts.filter((p) => p.kind === 'image').map((p) => p.path);

      assert.deepEqual(parsed.outline.map((h) => h.text), expectedHeadings);
      assert.deepEqual(extractImageRefs(md).map((r) => r.path), expectedImages);
    },
    { name: 'P02-code-fence-isolation' },
  );
});

test('property (P03): maskInlineCodeSpans preserves exact length and hides images inside N-backtick inline code spans', () => {
  assertProperty(
    gen.string({ minLength: 0, maxLength: 80, alphabet: 'ab`\\![]()01产品 ' }),
    (text) => {
      const masked = maskInlineCodeSpans(text);
      assert.equal(masked.length, text.length);
    },
    { name: 'P03-mask-inline-length', runs: 100 },
  );

  const wrappedImageGen = gen.record({
    ticks: gen.int(1, 5),
    alt: gen.word({ minLength: 1, maxLength: 8, alphabet: ALPHABETS.lower }),
    file: gen.word({ minLength: 1, maxLength: 8, alphabet: ALPHABETS.lower }),
    before: gen.word({ minLength: 1, maxLength: 8, alphabet: ALPHABETS.lower }),
    after: gen.word({ minLength: 1, maxLength: 8, alphabet: ALPHABETS.lower }),
  });

  assertProperty(
    wrappedImageGen,
    ({ ticks, alt, file, before, after }) => {
      const delim = '`'.repeat(ticks);
      const md = `${before} ${delim} ![${alt}](assets/${file}.png) ${delim} ${after}.\n`;
      assert.equal(extractImageRefs(md).length, 0);
    },
    { name: 'P03-mask-inline-images' },
  );
});

// --- 2. Standard Pure Markdown Dirty-Block Lossless Roundtrip & Frame Condition (P04 baseline) ---

test('property (P04 baseline): unmodified standard pure Markdown round-trips byte-for-byte via dirty serializer', () => {
  // Use standard single-type blocks without ambiguous leading `---` HR + later `---` HR
  const standardBlockGen = gen.mdBlock({
    types: ['paragraph', 'heading', 'list', 'code', 'blockquote', 'table'],
    richInline: true,
    allowTask: true,
    allowCallout: true,
    allowFenceLikeBody: true,
  });

  const standardDocGen = gen.record({
    frontmatter: gen.nullable(gen.mdFrontmatter(), 0.5),
    blocks: gen.array(standardBlockGen, { minLength: 1, maxLength: 8 }),
    trailingNewline: gen.bool(0.8),
  }).map(({ frontmatter, blocks, trailingNewline }) => {
    const parts = frontmatter ? [frontmatter, ...blocks] : blocks;
    const body = parts.join('\n\n');
    return trailingNewline ? `${body}\n` : body;
  });

  assertProperty(
    standardDocGen,
    (md) => {
      const { doc, snapshotStore } = parseMarkdownToPmDoc(md);
      const out = serializePmDocDirty(doc, snapshotStore);
      assert.equal(out, md);
    },
    { name: 'P04-unmodified-lossless-roundtrip' },
  );
});

test('property (P04 baseline): editing one paragraph preserves all untouched blocks byte-for-byte (frame condition)', () => {
  const nonParaBlockGen = gen.mdBlock({
    types: ['heading', 'list', 'code', 'blockquote', 'table'],
    richInline: true,
    allowTask: true,
    allowCallout: true,
  });

  const scenarioGen = gen.record({
    prefixBlocks: gen.array(nonParaBlockGen, { minLength: 0, maxLength: 3 }),
    targetPara: gen.mdParagraph({ minLines: 1, maxLines: 1, richInline: false, includeCjk: true }),
    suffixBlocks: gen.array(nonParaBlockGen, { minLength: 1, maxLength: 3 }),
    replacementText: gen.sentence({ minWords: 3, maxWords: 6, includeCjk: true }),
  }).filter(({ targetPara, replacementText }) => targetPara !== replacementText);

  assertProperty(
    scenarioGen,
    ({ prefixBlocks, targetPara, suffixBlocks, replacementText }) => {
      const blocks = [...prefixBlocks, targetPara, ...suffixBlocks];
      const original = `${blocks.join('\n\n')}\n`;
      const targetIndex = prefixBlocks.length;

      const { doc, snapshotStore } = parseMarkdownToPmDoc(original);
      const pmTarget = doc.content[targetIndex];
      assert.equal(pmTarget?.type, 'paragraph');
      pmTarget.content = [{ type: 'text', text: replacementText }];

      const out = serializePmDocDirty(doc, snapshotStore);
      assert.ok(out.includes(replacementText), 'Edited paragraph text must appear in output');

      // Every untouched block must survive verbatim byte-for-byte
      for (let i = 0; i < blocks.length; i += 1) {
        if (i === targetIndex) continue;
        assert.ok(out.includes(blocks[i]), `Untouched block #${i} was mutated:\n${blocks[i]}`);
      }
      // Re-constructing expected output confirms exact separator and block fidelity
      const expected = `${[...prefixBlocks, replacementText, ...suffixBlocks].join('\n\n')}\n`;
      assert.equal(out, expected);
    },
    { name: 'P04-single-edit-frame-condition' },
  );
});

// --- 3. 3-Way Merge Algebraic Laws (P17 baseline on non-delete docs) ---

test('property (P17 baseline): mergeDocuments satisfies identity laws merge(B,B,E)=E, merge(B,D,B)=D, merge(B,X,X)=X', () => {
  const pairGen = gen.record({
    base: gen.mdDoc({ minBlocks: 1, maxBlocks: 5 }),
    other: gen.mdDoc({ minBlocks: 1, maxBlocks: 5 }),
  });

  assertProperty(
    pairGen,
    ({ base, other }) => {
      const r1 = mergeDocuments({ baseRaw: base, diskRaw: base, editorRaw: other });
      assert.equal(r1.content, other);
      assert.equal(r1.merged, false);
      assert.deepEqual(r1.conflicts, []);

      const r2 = mergeDocuments({ baseRaw: base, diskRaw: other, editorRaw: base });
      assert.equal(r2.content, other);
      assert.equal(r2.merged, other !== base);
      assert.deepEqual(r2.conflicts, []);

      const r3 = mergeDocuments({ baseRaw: base, diskRaw: other, editorRaw: other });
      assert.equal(r3.content, other);
      assert.equal(r3.merged, false);
      assert.deepEqual(r3.conflicts, []);
    },
    { name: 'P17-merge-identity-laws' },
  );
});

test('property (P17 baseline): disjoint block edits & non-conflicting insertions preserve both sides with zero conflicts', () => {
  const disjointScenarioGen = gen.int(2, 7).flatMap((count) => gen.record({
    blocks: gen.array(gen.sentence({ minWords: 2, maxWords: 5 }), { minLength: count, maxLength: count }),
    // Assign each block to: 0 = untouched, 1 = disk-edited, 2 = editor-edited
    roles: gen.array(gen.int(0, 2), { minLength: count, maxLength: count }),
    insertPos: gen.nullable(gen.int(0, count), 0.4),
    insertedText: gen.sentence({ minWords: 2, maxWords: 5 }),
  }));

  assertProperty(
    disjointScenarioGen,
    ({ blocks, roles, insertPos, insertedText }) => {
      // Tag each block uniquely so block identity is unambiguous across sides
      const baseBlocks = blocks.map((b, i) => `B${i} ${b}`);
      const diskBlocks = baseBlocks.map((b, i) => (roles[i] === 1 ? `DISK${i} ${b}` : b));
      const editorBlocks = baseBlocks.map((b, i) => (roles[i] === 2 ? `EDIT${i} ${b}` : b));

      const insertedBlock = insertPos !== null ? `INS ${insertedText}` : null;
      if (insertPos !== null) {
        diskBlocks.splice(insertPos, 0, insertedBlock);
      }

      const baseRaw = `${baseBlocks.join('\n\n')}\n`;
      const diskRaw = `${diskBlocks.join('\n\n')}\n`;
      const editorRaw = `${editorBlocks.join('\n\n')}\n`;

      const res = mergeDocuments({ baseRaw, diskRaw, editorRaw });
      assert.equal(res.conflicts.length, 0);

      // Build independent expected merged block sequence
      const expectedBlocks = baseBlocks.map((b, i) => {
        if (roles[i] === 1) return `DISK${i} ${b}`;
        if (roles[i] === 2) return `EDIT${i} ${b}`;
        return b;
      });
      if (insertPos !== null) {
        expectedBlocks.splice(insertPos, 0, insertedBlock);
      }
      assert.equal(res.content, `${expectedBlocks.join('\n\n')}\n`);
    },
    { name: 'P17-merge-disjoint-edits-and-insertions' },
  );
});

test('property (P17 baseline): same-block non-delete conflict keeps editor text and emits resolvable external replace', () => {
  const conflictScenarioGen = gen.int(1, 6).flatMap((count) => gen.record({
    blocks: gen.array(gen.sentence({ minWords: 2, maxWords: 5 }), { minLength: count, maxLength: count }),
    conflictIdx: gen.int(0, count - 1),
    diskEdit: gen.sentence({ minWords: 2, maxWords: 5 }),
    editorEdit: gen.sentence({ minWords: 2, maxWords: 5 }),
  }));

  assertProperty(
    conflictScenarioGen,
    ({ blocks, conflictIdx, diskEdit, editorEdit }) => {
      const baseBlocks = blocks.map((b, i) => `Base block ${i}: ${b}`);
      const diskText = `Disk revision ${conflictIdx}: ${diskEdit}`;
      const editorText = `Editor revision ${conflictIdx}: ${editorEdit}`;

      const diskBlocks = baseBlocks.slice();
      diskBlocks[conflictIdx] = diskText;
      const editorBlocks = baseBlocks.slice();
      editorBlocks[conflictIdx] = editorText;

      const res = mergeDocuments({
        baseRaw: `${baseBlocks.join('\n\n')}\n`,
        diskRaw: `${diskBlocks.join('\n\n')}\n`,
        editorRaw: `${editorBlocks.join('\n\n')}\n`,
      });

      assert.equal(res.merged, true);
      assert.equal(res.conflicts.length, 1);
      const conflict = res.conflicts[0];
      assert.equal(conflict.source, 'external');
      assert.equal(conflict.kind, 'replace');
      assert.equal(conflict.anchor.exact, editorText);
      assert.equal(conflict.replacement, diskText);

      // Output preserves editor's version and conflict anchor resolves cleanly against merged output
      assert.ok(res.content.includes(editorText));
      const resolved = resolveAnchor(res.content, conflict.anchor);
      assert.equal(resolved.status, 'resolved');
      assert.equal(res.content.slice(resolved.from, resolved.to), editorText);
    },
    { name: 'P17-merge-same-block-conflict-resolvable' },
  );
});

// --- 4. Plain-Text Sidecar Anchoring Roundtrip & Shift Invariance (P05/P07 baseline) ---

test('property (P05/P07 baseline): plain-text captureAnchor -> resolveAnchor round-trips exactly and survives upstream shifts', () => {
  const anchorScenarioGen = gen.int(2, 6).flatMap((blockCount) => gen.record({
    sentences: gen.array(gen.sentence({ minWords: 5, maxWords: 10 }), { minLength: blockCount, maxLength: blockCount }),
    targetIdx: gen.int(0, blockCount - 1),
    sliceStartFrac: gen.float(0.05, 0.45),
    sliceLen: gen.int(6, 20),
    shiftLines: gen.int(1, 80),
  }));

  assertProperty(
    anchorScenarioGen,
    ({ sentences, targetIdx, sliceStartFrac, sliceLen, shiftLines }) => {
      // Uniquely tagged paragraphs guarantee distinct blockHashes (avoiding CE-3 duplicate-block defect owned by #07)
      const blocks = sentences.map((s, i) => `Section ${i} [id${i}]: ${s} tail token ${i}.`);
      const md = `${blocks.join('\n\n')}\n`;
      const parsed = parseDocument(md);
      const targetBlock = parsed.blocks[targetIdx];
      assert.ok(targetBlock);

      const relStart = Math.min(
        targetBlock.raw.length - 2,
        Math.max(0, Math.floor(targetBlock.raw.length * sliceStartFrac)),
      );
      const relEnd = Math.min(targetBlock.raw.length, relStart + Math.max(4, sliceLen));
      const from = targetBlock.from + relStart;
      const to = targetBlock.from + relEnd;

      // 1. Exact Tier 1 roundtrip
      const anchor = captureAnchor(md, from, to, parsed);
      const exactRes = resolveAnchor(md, anchor, parsed);
      assert.equal(exactRes.status, 'resolved');
      assert.equal(exactRes.tier, 1);
      assert.equal(exactRes.from, from);
      assert.equal(exactRes.to, to);
      assert.equal(md.slice(exactRes.from, exactRes.to), anchor.exact);

      // 2. Pure insertion anchor roundtrip (exact === '')
      const insAnchor = captureAnchor(md, targetBlock.from, targetBlock.from, parsed);
      const insRes = resolveAnchor(md, insAnchor, parsed);
      assert.equal(insRes.status, 'resolved');
      assert.equal(insRes.from, targetBlock.from);
      assert.equal(insRes.to, targetBlock.from);

      // 3. Upstream shift invariance (Tier 1 when block unchanged)
      const prefixBlock = Array.from({ length: shiftLines }, (_, k) => `Upstream filler line #${k + 1}.`).join('\n');
      const prefixInsertion = `${prefixBlock}\n\n`;
      const shiftedMd = `${prefixInsertion}${md}`;
      const delta = prefixInsertion.length;

      const shiftTier1 = resolveAnchor(shiftedMd, anchor);
      assert.equal(shiftTier1.status, 'resolved');
      assert.equal(shiftTier1.tier, 1);
      assert.equal(shiftTier1.from, from + delta);
      assert.equal(shiftTier1.to, to + delta);
      assert.equal(shiftedMd.slice(shiftTier1.from, shiftTier1.to), anchor.exact);

      // 4. Upstream shift + target block tail mutation (changes blockHash -> Tier 2 exact context relocation)
      const editedBlocks = blocks.slice();
      editedBlocks[targetIdx] = `${editedBlocks[targetIdx]} appended external note`;
      const shiftedEditedMd = `${prefixInsertion}${editedBlocks.join('\n\n')}\n`;
      // Only check Tier 2 uniqueness when `exact` occurs uniquely in the shifted edited document
      const firstHit = shiftedEditedMd.indexOf(anchor.exact);
      if (firstHit !== -1 && shiftedEditedMd.indexOf(anchor.exact, firstHit + 1) === -1) {
        const shiftTier2 = resolveAnchor(shiftedEditedMd, anchor);
        assert.equal(shiftTier2.status, 'resolved');
        assert.equal(shiftTier2.tier, 2);
        assert.equal(shiftTier2.from, from + delta);
        assert.equal(shiftTier2.to, to + delta);
        assert.equal(shiftedEditedMd.slice(shiftTier2.from, shiftTier2.to), anchor.exact);
      }
    },
    { name: 'P05-P07-plain-text-anchor-roundtrip-and-shift' },
  );
});

// --- 5. Dual-Theme Design Token & Static UI Guardrail (P22) ---

function extractBraceSection(css, startPattern) {
  const idx = css.search(startPattern);
  assert.ok(idx !== -1, `Missing CSS section matching ${startPattern}`);
  const open = css.indexOf('{', idx);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`Unclosed CSS block for ${startPattern}`);
}

function collectAuthoredFiles(dir, exts, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectAuthoredFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext)) && !entry.name.endsWith('.bundle.js')) {
      out.push(full);
    }
  }
  return out;
}

test('property (P22): dual-theme --wb-* & --diff-* token parity and static UI invariants across all authored frontend files', () => {
  // 1. Canonical workbench-tokens.css hash & light/dark parity
  const tokensPath = join(ASSETS_DIR, 'workbench-tokens.css');
  const tokensCss = readFileSync(tokensPath, 'utf8');
  if (existsSync(CANONICAL_TOKENS_PATH)) {
    const canonicalHash = createHash('sha256').update(readFileSync(CANONICAL_TOKENS_PATH)).digest('hex');
    const localHash = createHash('sha256').update(readFileSync(tokensPath)).digest('hex');
    assert.equal(localHash, canonicalHash, 'assets/workbench-tokens.css must match canonical workbench-tokens.css');
  }
  const extractTokens = (block, prefix) => [...block.matchAll(new RegExp(`(${prefix}[a-z0-9-]+)\\s*:`, 'g'))]
    .map((m) => m[1])
    .sort();

  const wbLight = extractTokens(extractBraceSection(tokensCss, /:root,\s*\nbody\s*\{/), '--wb-');
  const wbDshDark = extractTokens(extractBraceSection(tokensCss, /body\[data-ds-dark-theme\]\s*\{/), '--wb-');
  const wbMediaDark = extractTokens(
    extractBraceSection(
      extractBraceSection(tokensCss, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{/),
      /body:not\(\[data-ds-light-theme\]\)\s*\{/,
    ),
    '--wb-',
  );
  assert.ok(wbLight.length > 0);
  assert.deepEqual(wbDshDark, wbMediaDark, 'DSH dark and media-query dark must override identical --wb-* tokens');

  // 2. Dual-theme --diff-* token parity in both assets/editor.css and editor-src/editor.css
  const assetsEditorCss = readFileSync(join(ASSETS_DIR, 'editor.css'), 'utf8');
  const srcEditorCss = readFileSync(join(EDITOR_SRC_DIR, 'editor.css'), 'utf8');
  assert.equal(assetsEditorCss, srcEditorCss, 'assets/editor.css must stay byte-identical to editor-src/editor.css');

  const diffLight = extractTokens(extractBraceSection(srcEditorCss, /(?:^|\n)body\s*\{/), '--diff-');
  const diffDshDark = extractTokens(extractBraceSection(srcEditorCss, /(?:^|\n)body\[data-ds-dark-theme\]\s*\{/), '--diff-');
  const diffMediaDark = extractTokens(
    extractBraceSection(
      extractBraceSection(srcEditorCss, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{/),
      /body:not\(\[data-ds-light-theme\]\)\s*\{/,
    ),
    '--diff-',
  );
  assert.ok(diffLight.length >= 10);
  assert.deepEqual(diffLight, diffDshDark, 'Light and DSH dark must define identical --diff-* tokens');
  assert.deepEqual(diffDshDark, diffMediaDark, 'DSH dark and system dark must define identical --diff-* tokens');

  // 3. Universal scan across ALL authored JS/HTML/CSS files in assets/ and editor-src/
  const jsAndHtml = [
    ...collectAuthoredFiles(ASSETS_DIR, ['.js', '.mjs', '.html']),
    ...collectAuthoredFiles(EDITOR_SRC_DIR, ['.js', '.mjs']),
  ];
  assert.ok(jsAndHtml.length >= 10, 'Expected authored frontend source files to scan');
  for (const filePath of jsAndHtml) {
    const content = readFileSync(filePath, 'utf8');
    assert.equal(
      /\bwindow\.(?:alert|confirm|prompt)\s*\(/.test(content),
      false,
      `Forbidden native modal call found in ${filePath}`,
    );
    assert.equal(
      /保存主稿|保存文档/.test(content),
      false,
      `Forbidden manual save label found in ${filePath}`,
    );
  }

  const cssFiles = [
    ...collectAuthoredFiles(ASSETS_DIR, ['.css']),
    ...collectAuthoredFiles(EDITOR_SRC_DIR, ['.css']),
  ];
  const decorativeStripRe = /border-left\s*:\s*[2-9]\d*(?:\.\d+)?px\s+solid\s+(?!var\(--line)/i;
  for (const cssPath of cssFiles) {
    const css = readFileSync(cssPath, 'utf8');
    assert.equal(
      decorativeStripRe.test(css),
      false,
      `Forbidden decorative colored border-left strip found in ${cssPath}`,
    );
  }
});
