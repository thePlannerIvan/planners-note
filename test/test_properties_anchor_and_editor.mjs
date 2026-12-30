import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { captureAnchor, ngramContainment, resolveAnchor } from '../scripts/lib/sidecar-anchor.mjs';
import { parseDocument } from '../scripts/lib/markdown.mjs';
import { parseMarkdownToPmDoc, serializePmDocDirty } from '../editor-src/dirty-markdown.js';
import {
  buildDocPosMap,
  buildMarkdownRawToPlainMap,
  capturePmAnchor,
  formatNoteQuote,
  resolveAnchorInPm,
  resolveMinimalNoteRange,
} from '../editor-src/pm-anchor.js';
import {
  classifyReplaceSuggestion,
  computeRichInlineDiff,
} from '../editor-src/suggestions.js';
import {
  createAiSuggestionsPlugin,
  dispatchAcceptAllPmSuggestions,
  dispatchAcceptPmSuggestion,
  dispatchRejectPmSuggestion,
  getSuggestionResolutionSummary,
  suggestionsPluginKey,
} from '../editor-src/extensions/ai-suggestions.js';
import { createSearchExtension, searchPluginKey } from '../editor-src/search-replace.js';
import { ALPHABETS, assertProperty, gen } from './lib/prop.mjs';

const editorReq = createRequire(new URL('../editor-src/package.json', import.meta.url));
const importEditorEsm = (pkg) => import(pathToFileURL(editorReq.resolve(pkg).replace(/\.cjs$/, '.js')).href);
const { Schema } = await importEditorEsm('@tiptap/pm/model');
const { EditorState, TextSelection } = await importEditorEsm('@tiptap/pm/state');
const { history, undo, redo } = await importEditorEsm('@tiptap/pm/history');

const TEST_PM_SCHEMA = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*', attrs: { blockUid: { default: null } } },
    heading: { group: 'block', content: 'inline*', attrs: { level: { default: 1 }, blockUid: { default: null } } },
    blockquote: { group: 'block', content: 'block+', attrs: { blockUid: { default: null } } },
    callout: {
      group: 'block',
      content: 'block+',
      attrs: { calloutType: { default: 'note' }, title: { default: '' }, collapsible: { default: false }, collapsed: { default: false }, blockUid: { default: null } },
    },
    bulletList: { group: 'block', content: 'listItem+', attrs: { blockUid: { default: null } } },
    orderedList: { group: 'block', content: 'listItem+', attrs: { start: { default: 1 }, blockUid: { default: null } } },
    listItem: { content: 'paragraph block*' },
    taskList: { group: 'block', content: 'taskItem+', attrs: { blockUid: { default: null } } },
    taskItem: { content: 'paragraph block*', attrs: { checked: { default: false } } },
    codeBlock: { group: 'block', content: 'text*', marks: '', code: true, attrs: { language: { default: null }, blockUid: { default: null } } },
    table: { group: 'block', content: 'tableRow+', attrs: { blockUid: { default: null } } },
    tableRow: { content: '(tableCell | tableHeader)+' },
    tableHeader: { content: 'block+', attrs: { colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null }, textAlign: { default: null } } },
    tableCell: { content: 'block+', attrs: { colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null }, textAlign: { default: null } } },
    horizontalRule: { group: 'block', attrs: { blockUid: { default: null } } },
    docImage: { group: 'block', atom: true, attrs: { src: { default: '' }, alt: { default: '' }, title: { default: '' }, blockUid: { default: null } } },
    frontmatter: { group: 'block', atom: true, attrs: { raw: { default: '' }, blockUid: { default: null } } },
    linkRefDef: { group: 'block', atom: true, attrs: { raw: { default: '' }, blockUid: { default: null } } },
    hardBreak: { inline: true, group: 'inline', selectable: false },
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

// ── Slice 1: Backend Sidecar Anchoring (CE-1, CE-2 bounded containment, CE-3, P07) ──

test('property (CE-1/CE-2 boundedness): ngramContainment is always strictly in [0, 1] and equals 1 for any verbatim substring', () => {
  // Explicit audit CE-2 repetitive counterexample ("aaa" vs "aaaaaaaaaa")
  assert.equal(ngramContainment('aaaaaaaaaa', 'aaa'), 1);
  assert.ok(ngramContainment('aaa', 'aaaaaaaaaa') >= 0 && ngramContainment('aaa', 'aaaaaaaaaa') <= 1);

  const pairGen = gen.record({
    a: gen.string({ minLength: 0, maxLength: 60, alphabet: 'ab01汉字 ' }),
    b: gen.string({ minLength: 0, maxLength: 40, alphabet: 'ab01汉字 ' }),
  });
  assertProperty(
    pairGen,
    ({ a, b }) => {
      const score = ngramContainment(a, b);
      assert.ok(Number.isFinite(score) && score >= 0 && score <= 1, `Out-of-bounds containment: ${score}`);
      if (b.length > 0) {
        assert.equal(ngramContainment(`${a}${b}${a}`, b), 1);
      }
    },
    { name: 'CE1-CE2-ngram-containment-bounds', runs: 100 },
  );
});

test('CE-1: Tier 3 fuzzy anchoring resolves short edited phrase inside a 1,000+ char paragraph without Dice length dilution', () => {
  // Repro directly from audit CE-1: 1,500+ char paragraph, 14-char target with 1 digit changed (92.9% similarity)
  const fillerBefore = '这是一个用于模拟真实长段落场景的业务背景铺垫句子，用来验证旁路锚定在长段中不会被总长度稀释。'.repeat(20);
  const fillerAfter = '后续继续展开商业逻辑与渠道结构拆解，确保整个段落字符长度远超常规滑动窗口与对称系数阈值。'.repeat(16);
  const targetOrig = '市占率达到 64.27% 领跑';
  const targetEdited = '市占率达到 64.29% 领跑';

  const originalDoc = `# 行业报告\n\n## 市场分析\n\n${fillerBefore}${targetOrig}${fillerAfter}\n`;
  assert.ok(originalDoc.length > 1500);
  const from = originalDoc.indexOf(targetOrig);
  const anchor = captureAnchor(originalDoc, from, from + targetOrig.length);

  // Modify both the paragraph surrounding wording (breaks Tier 1 blockHash) and 1 digit inside target (breaks Tier 2 exact)
  const editedDoc = `# 行业报告\n\n## 市场分析\n\n新增开头引导。${fillerBefore}${targetEdited}${fillerAfter}补充尾部结论。\n`;
  const resolved = resolveAnchor(editedDoc, anchor);

  assert.equal(resolved.status, 'resolved', `Expected Tier 3 resolution in 1500+ char paragraph, got ${JSON.stringify(resolved)}`);
  assert.equal(resolved.tier, 3);
  assert.ok(resolved.confidence >= 0.7 && resolved.confidence <= 1.0);
  const matched = editedDoc.slice(resolved.from, resolved.to);
  assert.ok(matched.includes('64.29%'), `Expected resolved slice to cover edited target, got "${matched}"`);
});

test('property (CE-1 / P07): Tier 3 containment reliably resolves 1-char mutated 12-20 char targets inside 800-2000 char paragraphs across random upstream shifts', () => {
  const scenarioGen = gen.record({
    repeatBefore: gen.int(12, 26),
    repeatAfter: gen.int(10, 22),
    shiftLines: gen.int(5, 60),
    codeDigits: gen.int(100, 999),
    mutDigit: gen.int(0, 9),
  }).filter(({ codeDigits, mutDigit }) => String(codeDigits)[1] !== String(mutDigit));

  assertProperty(
    scenarioGen,
    ({ repeatBefore, repeatAfter, shiftLines, codeDigits, mutDigit }) => {
      const pre = 'Alpha context block sentence for long paragraph testing. '.repeat(repeatBefore);
      const suf = 'Trailing market discussion sentence extending paragraph length. '.repeat(repeatAfter);
      const digitsStr = String(codeDigits);
      const mutatedStr = `${digitsStr[0]}${mutDigit}${digitsStr[2]}`;
      const origTarget = `Metric X-${digitsStr} rose`;
      const mutTarget = `Metric X-${mutatedStr} rose`;

      const origMd = `# Report\n\n## Section\n\n${pre}${origTarget}${suf}\n`;
      const start = origMd.indexOf(origTarget);
      const anchor = captureAnchor(origMd, start, start + origTarget.length);

      const upstream = Array.from({ length: shiftLines }, (_, i) => `Prepended note #${i + 1}.`).join('\n');
      const editedMd = `${upstream}\n\n# Report\n\n## Section\n\nEdited lead. ${pre}${mutTarget}${suf} Tail.\n`;

      const res = resolveAnchor(editedMd, anchor);
      assert.equal(res.status, 'resolved');
      assert.equal(res.tier, 3);
      assert.ok(editedMd.slice(res.from, res.to).includes(`X-${mutatedStr}`));
    },
    { name: 'CE1-long-paragraph-containment', runs: 30 },
  );
});

test('CE-3: Tier 1 duplicate blockHash disambiguates by headingPath and surrounding context instead of blindly picking index 0', () => {
  // 1. Identical paragraph under different headings (# 第一章 vs # 第二章)
  const docByHeading = [
    '# 第一章',
    '',
    '相同的标准模板段落，用于检验重复块消歧。',
    '',
    '# 第二章',
    '',
    '相同的标准模板段落，用于检验重复块消歧。',
    '',
  ].join('\n');

  const secondStart = docByHeading.lastIndexOf('相同的标准模板段落');
  const secondEnd = secondStart + '相同的标准模板段落，用于检验重复块消歧。'.length;
  const anchorSec2 = captureAnchor(docByHeading, secondStart, secondEnd);

  const resSec2 = resolveAnchor(docByHeading, anchorSec2);
  assert.equal(resSec2.status, 'resolved');
  assert.equal(resSec2.tier, 1);
  assert.equal(resSec2.from, secondStart, `Expected second section offset ${secondStart}, got ${resSec2.from}`);
  assert.equal(resSec2.to, secondEnd);

  // Even when prefix/suffix are omitted, headingPath alone MUST disambiguate identical blockHash blocks
  const headingOnlyAnchor = {
    headingPath: ['第二章'],
    exact: '相同的标准模板段落',
    prefix: '',
    suffix: '',
    blockHash: anchorSec2.blockHash,
  };
  const resHeadingOnly = resolveAnchor(docByHeading, headingOnlyAnchor);
  assert.equal(resHeadingOnly.status, 'resolved');
  assert.equal(resHeadingOnly.tier, 1);
  assert.equal(resHeadingOnly.from, secondStart);

  // 2. Identical LONG (>120 char) duplicate paragraphs under the SAME heading, targeting the middle -> disambiguated by neighbor hashes
  const longIdentical = '这是一段长度超过一百二十个字符的完全相同的模板说明段落，前四十八个字符与后四十八个字符完全落在同一段落内部，中间包含目标短语【核心转化指标】用于验证相邻块指纹消歧能力，尾部继续补充更多通用说明文字以保证上下文窗口完全位于本块以内。';
  const docSameHeading = [
    '# 统一章节',
    '',
    '第一组前导说明段落 Alpha。',
    '',
    longIdentical,
    '',
    '第一组后置说明段落 Alpha。',
    '',
    '第二组前导说明段落 Beta。',
    '',
    longIdentical,
    '',
    '第二组后置说明段落 Beta。',
    '',
  ].join('\n');

  const targetPhrase = '核心转化指标';
  const secondPhraseStart = docSameHeading.lastIndexOf(targetPhrase);
  const secondPhraseEnd = secondPhraseStart + targetPhrase.length;
  const anchorBeta = captureAnchor(docSameHeading, secondPhraseStart, secondPhraseEnd);

  const resBeta = resolveAnchor(docSameHeading, anchorBeta);
  assert.equal(resBeta.status, 'resolved');
  assert.equal(resBeta.tier, 1);
  assert.equal(resBeta.from, secondPhraseStart, `Expected Beta occurrence ${secondPhraseStart}, got ${resBeta.from}`);
  assert.equal(resBeta.to, secondPhraseEnd);
});

test('property (CE-3 / P07): duplicate blockHash blocks under distinct headings always resolve to the exact captured section even after upstream shifts', () => {
  const dupGen = gen.record({
    sectionCount: gen.int(2, 5),
    targetIdx: gen.int(0, 4),
    bodySentence: gen.sentence({ minWords: 4, maxWords: 8 }),
    shiftLines: gen.int(0, 40),
  }).map((x) => ({ ...x, targetIdx: x.targetIdx % x.sectionCount }));

  assertProperty(
    dupGen,
    ({ sectionCount, targetIdx, bodySentence, shiftLines }) => {
      const sharedPara = `Shared template block: ${bodySentence}.`;
      const sections = Array.from({ length: sectionCount }, (_, i) => `## Section ${i + 1}\n\n${sharedPara}`);
      const md = `# Root\n\n${sections.join('\n\n')}\n`;
      const parsed = parseDocument(md);
      const paraBlocks = parsed.blocks.filter((b) => b.raw === sharedPara);
      assert.equal(paraBlocks.length, sectionCount);

      const chosen = paraBlocks[targetIdx];
      const anchor = captureAnchor(md, chosen.from, chosen.to, parsed);

      const resExact = resolveAnchor(md, anchor, parsed);
      assert.equal(resExact.status, 'resolved');
      assert.equal(resExact.tier, 1);
      assert.equal(resExact.from, chosen.from);
      assert.equal(resExact.to, chosen.to);

      if (shiftLines > 0) {
        const prefix = `${Array.from({ length: shiftLines }, (_, k) => `Shift ${k}`).join('\n')}\n\n`;
        const shifted = `${prefix}${md}`;
        const resShift = resolveAnchor(shifted, anchor);
        assert.equal(resShift.status, 'resolved');
        assert.equal(resShift.tier, 1);
        assert.equal(resShift.from, chosen.from + prefix.length);
        assert.equal(resShift.to, chosen.to + prefix.length);
      }
    },
    { name: 'CE3-duplicate-blockHash-disambiguation', runs: 40 },
  );
});

// ── Slice 2: Cross-Mark Cmd+F Search & Replace (CE-14) ──

test('CE-14: Cmd+F search matches and replaces phrases spanning bold, italic, inline code, strike, and link boundaries', () => {
  const md = [
    '# 用户**增长**率报告',
    '',
    'Hello foo**bar** world and *ital*ic`code`mix plus [产品官网](https://demyth.info)说明。',
    '',
    '- 占比 `64%` 领先同业',
    '',
    '| 指标 | 数值 |',
    '| --- | --- |',
    '| 同比**增速**快 | `18%` |',
    '',
  ].join('\n');

  const plugin = createSearchExtension();
  const baseState = EditorState.create({ doc: pmDocFromMd(md), plugins: [plugin] });

  const runSearch = (query, caseSensitive = false) => {
    const st = baseState.apply(
      baseState.tr.setMeta(searchPluginKey, { query, caseSensitive, activeIndex: 0 }),
    );
    const pluginSt = searchPluginKey.getState(st);
    const decos = plugin.props.decorations(st).find();
    return { state: st, matches: pluginSt.matches, decos };
  };

  for (const [query, expectedExact] of [
    ['foobar', 'foobar'],
    ['FOOBAR', 'foobar'],
    ['用户增长率', '用户增长率'],
    ['italiccodemix', 'italiccodemix'],
    ['产品官网说明', '产品官网说明'],
    ['占比 64% 领先', '占比 64% 领先'],
    ['同比增速快', '同比增速快'],
  ]) {
    const { state, matches, decos } = runSearch(query, false);
    assert.equal(matches.length, 1, `Expected 1 cross-mark match for "${query}", got ${matches.length}`);
    assert.equal(state.doc.textBetween(matches[0].from, matches[0].to), expectedExact);
    assert.equal(decos.length, 1);
    assert.equal(decos[0].from, matches[0].from);
    assert.equal(decos[0].to, matches[0].to);
  }

  // Case-sensitive search respects casing across marks
  assert.equal(runSearch('FOOBAR', true).matches.length, 0);
  assert.equal(runSearch('foobar', true).matches.length, 1);

  // Replace across bold boundary cleanly substitutes visible text without breaking surrounding prose
  const { state: stFoo, matches: mFoo } = runSearch('foobar', false);
  const replaced = stFoo.apply(stFoo.tr.insertText('bazqux', mFoo[0].from, mFoo[0].to));
  assert.ok(replaced.doc.textContent.includes('Hello bazqux world'));
  assert.equal(replaced.doc.textContent.includes('foobar'), false);
});

test('property (CE-14): search finds any visible substring split across arbitrary inline mark boundaries', () => {
  const splitGen = gen.record({
    left: gen.word({ minLength: 2, maxLength: 6, alphabet: ALPHABETS.lower }),
    mid: gen.word({ minLength: 2, maxLength: 6, alphabet: ALPHABETS.lower }),
    right: gen.word({ minLength: 2, maxLength: 6, alphabet: ALPHABETS.lower }),
    markStyle: gen.constantFrom('bold', 'italic', 'code', 'strike', 'link'),
  });

  assertProperty(
    splitGen,
    ({ left, mid, right, markStyle }) => {
      let wrappedMid;
      if (markStyle === 'bold') wrappedMid = `**${mid}**`;
      else if (markStyle === 'italic') wrappedMid = `*${mid}*`;
      else if (markStyle === 'code') wrappedMid = `\`${mid}\``;
      else if (markStyle === 'strike') wrappedMid = `~~${mid}~~`;
      else wrappedMid = `[${mid}](https://example.test)`;

      const md = `Prefix ${left}${wrappedMid}${right} suffix.\n`;
      const query = `${left}${mid}${right}`;
      const plugin = createSearchExtension();
      const s0 = EditorState.create({ doc: pmDocFromMd(md), plugins: [plugin] });
      const s1 = s0.apply(s0.tr.setMeta(searchPluginKey, { query, caseSensitive: false, activeIndex: 0 }));
      const { matches } = searchPluginKey.getState(s1);
      assert.ok(matches.length >= 1, `Expected match for "${query}" inside "${md.trim()}"`);
      assert.equal(s1.doc.textBetween(matches[0].from, matches[0].to), query);
    },
    { name: 'CE14-cross-mark-search', runs: 50 },
  );
});

// ── Slice 3: CE-8 (codeBlock multiline replace), CE-2 (overlap prevention) & P08-P12 ──

function createPmHarness(md, suggestions = []) {
  const { doc: docJson, snapshotStore } = parseMarkdownToPmDoc(md);
  const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(docJson);
  const plugin = createAiSuggestionsPlugin({});
  let state = EditorState.create({
    doc: pmDoc,
    plugins: [history(), plugin],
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
    plugin,
    snapshotStore,
    serialize: () => serializePmDocDirty(state.doc.toJSON(), snapshotStore),
    undoOnce: () => undo(state, (tr) => view.dispatch(tr)),
    redoOnce: () => redo(state, (tr) => view.dispatch(tr)),
    statusOf: (id) => suggestionsPluginKey.getState(state)?.suggestions?.find((s) => s.id === id)?.status,
  };
}

test('CE-8: multiline replace inside fenced codeBlock stays plain code text without splitting codeBlock or parsing Markdown', () => {
  const md = [
    '# Code Sample',
    '',
    '```python',
    'a = 1',
    'def run():',
    '    return a',
    '```',
    '',
    'Trailing paragraph.',
    '',
  ].join('\n');

  // 1. First-line multiline replace containing Markdown-like syntax (# comment, - bullet, **power**)
  const sFirst = {
    id: 's_code_first',
    kind: 'replace',
    status: 'pending',
    anchor: { exact: 'a = 1' },
    replacement: 'a = 1\n# compute **power**\nb = a ** 2\n# - keep literal',
  };
  const pmDoc = pmDocFromMd(md);
  const rFirst = resolveAnchorInPm(pmDoc, sFirst);
  assert.ok(rFirst);
  const clsFirst = classifyReplaceSuggestion(pmDoc, rFirst, sFirst.replacement);
  assert.equal(clsFirst.layout, 'inline', 'Multiline edit inside codeBlock must NOT classify as stacked Markdown');
  assert.equal(clsFirst.isCodeContext, true);
  assert.equal(clsFirst.hasRichSyntax, false);

  const h = createPmHarness(md, [sFirst]);
  assert.equal(dispatchAcceptPmSuggestion(h.view, 's_code_first'), true);

  // CodeBlock MUST remain a SINGLE intact codeBlock node with language=python and exact newlines!
  const topTypes = [];
  h.view.state.doc.forEach((n) => topTypes.push(n.type.name));
  assert.deepEqual(topTypes, ['heading', 'codeBlock', 'paragraph']);
  const codeNode = h.view.state.doc.child(1);
  assert.equal(codeNode.attrs.language, 'python');
  assert.equal(
    codeNode.textContent,
    'a = 1\n# compute **power**\nb = a ** 2\n# - keep literal\ndef run():\n    return a',
  );
  const serialized = h.serialize();
  assert.ok(serialized.includes('```python\na = 1\n# compute **power**\nb = a ** 2\n# - keep literal\ndef run():\n    return a\n```'));

  // 1-step undo restores original codeBlock byte-for-byte
  assert.equal(h.undoOnce(), true);
  assert.equal(h.serialize(), md);
  assert.equal(h.statusOf('s_code_first'), 'pending');

  // 2. Indented code deletion inside codeBlock must NOT eat Python indentation spaces
  const sIndentedDel = {
    id: 's_code_indent_del',
    kind: 'replace',
    status: 'pending',
    anchor: { exact: 'return a' },
    replacement: '',
  };
  const hDel = createPmHarness(md, [sIndentedDel]);
  assert.equal(dispatchAcceptPmSuggestion(hDel.view, 's_code_indent_del'), true);
  assert.equal(hDel.view.state.doc.child(1).textContent, 'a = 1\ndef run():\n    ');

  // 3. Whole-fence replacement (starting with ```) still classifies as stacked
  const rWholeFence = resolveAnchorInPm(pmDoc, {
    anchor: { exact: '```python\na = 1\ndef run():\n    return a\n```' },
  });
  assert.ok(rWholeFence);
  const clsWholeFence = classifyReplaceSuggestion(pmDoc, rWholeFence, '```js\nconst a = 1;\n```');
  assert.equal(clsWholeFence.layout, 'stacked');
});

test('property (CE-8): arbitrary multiline code replacements inside fenced codeBlocks never split or corrupt codeBlock structure', () => {
  const codeLineGen = gen.oneOf(
    gen.word({ minLength: 2, maxLength: 10 }).map((w) => `  const ${w} = x ** 2;`),
    gen.word({ minLength: 2, maxLength: 10 }).map((w) => `# heading-like comment ${w}`),
    gen.word({ minLength: 2, maxLength: 10 }).map((w) => `- dash-line ${w}`),
  );
  const scenarioGen = gen.record({
    lang: gen.constantFrom('js', 'python', 'bash', 'yaml'),
    replLines: gen.array(codeLineGen, { minLength: 2, maxLength: 5 }),
  });

  assertProperty(
    scenarioGen,
    ({ lang, replLines }) => {
      const md = `# Code\n\n\`\`\`${lang}\nline_a = 1\nline_b = 2\n\`\`\`\n`;
      const replacement = replLines.join('\n');
      const h = createPmHarness(md, [{
        id: 's_code_prop',
        kind: 'replace',
        status: 'pending',
        anchor: { exact: 'line_a = 1' },
        replacement,
      }]);
      assert.equal(dispatchAcceptPmSuggestion(h.view, 's_code_prop'), true);
      assert.equal(h.view.state.doc.childCount, 2);
      const cb = h.view.state.doc.child(1);
      assert.equal(cb.type.name, 'codeBlock');
      assert.equal(cb.attrs.language, lang);
      assert.equal(cb.textContent, `${replacement}\nline_b = 2`);
      assert.equal(h.undoOnce(), true);
      assert.equal(h.serialize(), md);
    },
    { name: 'CE8-codeblock-multiline-plain', runs: 30 },
  );
});

test('CE-2: overlapping replace suggestions are sorted and later overlapping ranges defer cleanly to unmapped fallback with zero overlapping decorations', () => {
  const md = '# Overlap Guard\n\nAlpha beta gamma delta epsilon zeta.\n';
  const suggestions = [
    // Exact overlap / containment: [beta gamma] vs [gamma delta] vs [beta]
    { id: 's_wide', kind: 'replace', status: 'pending', anchor: { exact: 'beta gamma' }, replacement: 'BETA GAMMA' },
    { id: 's_part', kind: 'replace', status: 'pending', anchor: { exact: 'gamma delta' }, replacement: 'GAMMA DELTA' },
    { id: 's_inner', kind: 'replace', status: 'pending', anchor: { exact: 'beta' }, replacement: 'B' },
    // Non-overlapping later suggestion MUST still map cleanly
    { id: 's_disjoint', kind: 'replace', status: 'pending', anchor: { exact: 'epsilon' }, replacement: 'EPS' },
    // Duplicate pure insertions at exact same offset: second MUST defer
    { id: 's_ins_1', kind: 'replace', status: 'pending', anchor: { exact: '', prefix: 'Alpha ', suffix: 'beta' }, replacement: 'X ' },
    { id: 's_ins_2', kind: 'replace', status: 'pending', anchor: { exact: '', prefix: 'Alpha ', suffix: 'beta' }, replacement: 'Y ' },
  ];

  const h = createPmHarness(md, suggestions);
  const st = suggestionsPluginKey.getState(h.view.state);
  const summary = getSuggestionResolutionSummary(h.view.state);

  // P13 partition invariant: resolvedReplaceIds ⊔ unmappedReplaceIds === all 6 pending replaces
  assert.equal(summary.resolvedReplaceIds.length + summary.unmappedReplaceIds.length, 6);
  const union = new Set([...summary.resolvedReplaceIds, ...summary.unmappedReplaceIds]);
  assert.equal(union.size, 6);

  // Disjoint suggestion is mapped; overlapping ones are deferred cleanly to unmappedReplaceIds
  assert.equal(summary.resolvedReplaceIds.includes('s_disjoint'), true);
  assert.equal(summary.unmappedReplaceIds.includes('s_wide') || summary.unmappedReplaceIds.includes('s_inner'), true);
  assert.equal(summary.unmappedReplaceIds.includes('s_ins_2'), true, 'Second pure insertion at identical offset must defer');

  // Every resolved replace range must be strictly pairwise non-overlapping & in-bounds
  const resolvedRanges = st.suggestions
    .filter((s) => s.kind === 'replace' && s.pmResolved)
    .map((s) => ({ id: s.id, from: s.pmResolved.pmFrom, to: s.pmResolved.pmTo }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 0; i < resolvedRanges.length; i += 1) {
    const r = resolvedRanges[i];
    assert.ok(r.from >= 0 && r.from <= r.to && r.to <= h.view.state.doc.content.size);
    if (i > 0) {
      const prev = resolvedRanges[i - 1];
      if (prev.from === prev.to && r.from === r.to) {
        assert.notEqual(prev.from, r.from, `Duplicate zero-width resolved ranges: ${prev.id} & ${r.id}`);
      } else if (prev.from < prev.to) {
        assert.ok(prev.to <= r.from, `Overlapping resolved ranges: ${prev.id}[${prev.from},${prev.to}) vs ${r.id}[${r.from},${r.to})`);
      }
    }
  }

  // Zero overlapping hidden decorations
  const hidden = h.plugin.props.decorations(h.view.state).find()
    .filter((d) => d.type?.attrs?.class?.includes('pm-pmd-replaced-hidden'))
    .sort((a, b) => a.from - b.from);
  for (let i = 1; i < hidden.length; i += 1) {
    assert.ok(hidden[i - 1].to <= hidden[i].from, `Overlapping hidden decorations at index ${i}`);
  }
});

test('property (CE-2 / P13): arbitrary overlapping suggestion sets maintain strict non-overlap, partition conservation, and safe Accept All', () => {
  const words = ['w0', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9'];
  const spanGen = gen.record({
    a: gen.int(0, words.length - 1),
    len: gen.int(1, 3),
    repl: gen.word({ minLength: 1, maxLength: 6, alphabet: ALPHABETS.upper }),
  });
  const setGen = gen.array(spanGen, { minLength: 2, maxLength: 8 });

  assertProperty(
    setGen,
    (spans) => {
      const md = `${words.join(' ')}\n`;
      const suggestions = spans.map((sp, i) => {
        const end = Math.min(words.length, sp.a + sp.len);
        return {
          id: `s_${i}`,
          kind: 'replace',
          status: 'pending',
          anchor: { exact: words.slice(sp.a, end).join(' ') },
          replacement: `${sp.repl}${i}`,
        };
      });

      const h = createPmHarness(md, suggestions);
      const summary = getSuggestionResolutionSummary(h.view.state);
      assert.equal(summary.resolvedReplaceIds.length + summary.unmappedReplaceIds.length, suggestions.length);
      assert.equal(summary.total, summary.resolvedReplaceIds.length);
      assert.equal(summary.totalPendingReplaces, suggestions.length);

      const hidden = h.plugin.props.decorations(h.view.state).find()
        .filter((d) => d.type?.attrs?.class?.includes('pm-pmd-replaced-hidden'))
        .sort((a, b) => a.from - b.from);
      for (let i = 1; i < hidden.length; i += 1) {
        assert.ok(hidden[i - 1].to <= hidden[i].from);
      }

      const accepted = dispatchAcceptAllPmSuggestions(h.view);
      assert.equal(accepted.length, summary.resolvedReplaceIds.length);
      assert.equal(h.undoOnce(), accepted.length > 0);
      assert.equal(h.serialize(), md);
    },
    { name: 'CE2-P13-overlap-and-partition', runs: 50 },
  );
});

test('property (P08): formatted non-code replacements never leak raw Markdown markers into PM textContent and undo/redo symmetrically', () => {
  const richReplGen = gen.record({
    token: gen.word({ minLength: 3, maxLength: 8, alphabet: ALPHABETS.lower }),
    style: gen.constantFrom('bold', 'italic', 'code', 'strike', 'list'),
  });

  assertProperty(
    richReplGen,
    ({ token, style }) => {
      const md = 'Original targetword stays in paragraph.\n';
      let replacement;
      if (style === 'bold') replacement = `**${token}**`;
      else if (style === 'italic') replacement = `*${token}*`;
      else if (style === 'code') replacement = `\`${token}\``;
      else if (style === 'strike') replacement = `~~${token}~~`;
      else replacement = `- **${token}**\n- \`item2\``;

      const anchorExact = style === 'list' ? 'Original targetword stays in paragraph.' : 'targetword';
      const h = createPmHarness(md, [{
        id: 's_p08',
        kind: 'replace',
        status: 'pending',
        anchor: { exact: anchorExact },
        replacement,
      }]);
      assert.equal(dispatchAcceptPmSuggestion(h.view, 's_p08'), true);
      const visible = h.view.state.doc.textContent;
      assert.equal(visible.includes('**'), false, `Leaked ** in "${visible}"`);
      assert.equal(visible.includes('`'), false, `Leaked backtick in "${visible}"`);
      assert.equal(visible.includes('~~'), false, `Leaked ~~ in "${visible}"`);
      assert.ok(visible.includes(token));

      assert.equal(h.undoOnce(), true);
      assert.equal(h.serialize(), md);
      assert.equal(h.statusOf('s_p08'), 'pending');
      assert.equal(h.redoOnce(), true);
      assert.equal(h.statusOf('s_p08'), 'accepted');
    },
    { name: 'P08-zero-syntax-leak-and-undo', runs: 40 },
  );
});

test('property (P09): partial list type conversion preserves prefix and suffix items verbatim', () => {
  const listGen = gen.int(2, 6).flatMap((len) => gen.record({
    len: gen.constant(len),
    a: gen.int(0, len - 1),
    b: gen.int(0, len - 1),
    srcOrdered: gen.bool(),
  })).map(({ len, a, b, srcOrdered }) => ({
    len,
    a: Math.min(a, b),
    b: Math.max(a, b),
    srcOrdered,
  }));

  assertProperty(
    listGen,
    ({ len, a, b, srcOrdered }) => {
      const items = Array.from({ length: len }, (_, i) => `ItemTag${i}`);
      const fmtLine = (txt, idx, ordered) => (ordered ? `${idx + 1}. ${txt}` : `- ${txt}`);
      const md = `${items.map((t, i) => fmtLine(t, i, srcOrdered)).join('\n')}\n`;
      const exact = items.slice(a, b + 1).map((t, k) => fmtLine(t, a + k, srcOrdered)).join('\n');
      const replacement = srcOrdered ? '- ConvertedX\n- ConvertedY' : '1. ConvertedX\n2. ConvertedY';

      const h = createPmHarness(md, [{
        id: 's_p09',
        kind: 'replace',
        status: 'pending',
        anchor: { exact },
        replacement,
      }]);
      assert.equal(dispatchAcceptPmSuggestion(h.view, 's_p09'), true);
      const out = h.serialize();
      for (let i = 0; i < a; i += 1) assert.ok(out.includes(items[i]), `Prefix item ${items[i]} lost`);
      for (let i = b + 1; i < len; i += 1) assert.ok(out.includes(items[i]), `Suffix item ${items[i]} lost`);
      assert.ok(out.includes('ConvertedX') && out.includes('ConvertedY'));
      assert.equal(h.undoOnce(), true);
      assert.equal(h.serialize(), md);
    },
    { name: 'P09-partial-list-type-conversion', runs: 40 },
  );
});

test('property (P10): partial blockquote replacement with > prefix never creates nested > > blockquotes', () => {
  const qGen = gen.record({
    p1: gen.word({ minLength: 4, maxLength: 10, alphabet: ALPHABETS.lower }),
    p2: gen.word({ minLength: 4, maxLength: 10, alphabet: ALPHABETS.lower }),
    p3: gen.word({ minLength: 4, maxLength: 10, alphabet: ALPHABETS.lower }),
    r1: gen.word({ minLength: 4, maxLength: 10, alphabet: ALPHABETS.upper }),
    r2: gen.word({ minLength: 4, maxLength: 10, alphabet: ALPHABETS.upper }),
  });

  assertProperty(
    qGen,
    ({ p1, p2, p3, r1, r2 }) => {
      const md = `> first ${p1}\n>\n> middle ${p2}\n>\n> last ${p3}\n`;
      const h = createPmHarness(md, [{
        id: 's_p10',
        kind: 'replace',
        status: 'pending',
        anchor: { exact: `> middle ${p2}` },
        replacement: `> replaced ${r1}\n>\n> extra ${r2}`,
      }]);
      assert.equal(dispatchAcceptPmSuggestion(h.view, 's_p10'), true);
      let nested = 0;
      h.view.state.doc.descendants((node, _pos, parent) => {
        if (node.type.name === 'blockquote' && parent?.type?.name === 'blockquote') nested += 1;
      });
      assert.equal(nested, 0, 'Must never nest blockquote inside blockquote');
      assert.equal(h.serialize().includes('> >'), false);
    },
    { name: 'P10-no-nested-blockquote', runs: 30 },
  );
});

test('property (P11): equal-length distinct replacement or reason for same id always produces distinct stacked widget keys', () => {
  const lenGen = gen.int(4, 12).flatMap((len) => gen.record({
    r1: gen.word({ minLength: len, maxLength: len, alphabet: ALPHABETS.lower }),
    r2: gen.word({ minLength: len, maxLength: len, alphabet: ALPHABETS.lower }),
    reason1: gen.word({ minLength: len, maxLength: len, alphabet: ALPHABETS.upper }),
    reason2: gen.word({ minLength: len, maxLength: len, alphabet: ALPHABETS.upper }),
  })).filter(({ r1, r2, reason1, reason2 }) => r1 !== r2 && reason1 !== reason2);

  const md = '- alpha\n- beta\n';
  const pmDoc = pmDocFromMd(md);

  assertProperty(
    lenGen,
    ({ r1, r2, reason1, reason2 }) => {
      const keyFor = (replacement, reason) => {
        const plugin = createAiSuggestionsPlugin({});
        let st = EditorState.create({ doc: pmDoc, plugins: [plugin] });
        st = st.apply(st.tr.setMeta(suggestionsPluginKey, {
          suggestions: [{
            id: 's_same',
            kind: 'replace',
            status: 'pending',
            anchor: { exact: '- alpha\n- beta' },
            replacement: `- ${replacement}\n- tail`,
            reason,
          }],
        }));
        const widget = plugin.props.decorations(st).find().find((d) => String(d.spec?.key ?? '').startsWith('rep-stack-'));
        assert.ok(widget);
        return widget.spec.key;
      };
      const k1 = keyFor(r1, reason1);
      const k2 = keyFor(r2, reason1);
      const k3 = keyFor(r2, reason2);
      assert.notEqual(k1, k2);
      assert.notEqual(k2, k3);
    },
    { name: 'P11-stacked-key-collision-free', runs: 30 },
  );
});

test('property (P12): disjoint same-block suggestions including pure deletions & insertions never produce overlapping inline diff ranges', () => {
  // Sandwiched pure-delete between two adjacent edits: `A B C D E` where B, C, D are edited/deleted simultaneously
  const opsGen = gen.record({
    op1: gen.constantFrom('del', 'rep', 'ins'),
    op2: gen.constantFrom('del', 'rep', 'ins'),
    op3: gen.constantFrom('del', 'rep', 'ins'),
  });

  assertProperty(
    opsGen,
    ({ op1, op2, op3 }) => {
      const md = '甲乙丙丁戊己庚\n';
      const makeItem = (id, ch, left, right, op) => {
        if (op === 'ins') {
          return { id, kind: 'replace', status: 'pending', anchor: { exact: '', prefix: left, suffix: right }, replacement: '新' };
        }
        return { id, kind: 'replace', status: 'pending', anchor: { exact: ch }, replacement: op === 'del' ? '' : '改' };
      };
      const suggestions = [
        makeItem('s1', '乙', '甲', '乙丙', op1),
        makeItem('s2', '丙', '甲乙', '丙丁', op2),
        makeItem('s3', '丁', '乙丙', '丁戊', op3),
      ];
      const h = createPmHarness(md, suggestions);
      const hidden = h.plugin.props.decorations(h.view.state).find()
        .filter((d) => d.type?.attrs?.class?.includes('pm-pmd-replaced-hidden'))
        .sort((a, b) => a.from - b.from);
      for (let i = 1; i < hidden.length; i += 1) {
        assert.ok(
          hidden[i - 1].to <= hidden[i].from,
          `P12 overlap for (${op1},${op2},${op3}): [${hidden[i - 1].from},${hidden[i - 1].to}) vs [${hidden[i].from},${hidden[i].to})`,
        );
      }
    },
    { name: 'P12-same-block-disjoint-borrow-safety', runs: 30 },
  );
});

// ── Slice 4: Unified PM Anchor Bridge, formatNoteQuote, P05, P06 & Frontend CE-3 ──

test('formatNoteQuote cleanly formats headings, lists, tasks, quotes, tables, inline marks, and images via standard parser', () => {
  assert.equal(
    formatNoteQuote('- **首月留存率** 达到 `42%`（见 [官网报告](https://demyth.info)）'),
    '首月留存率 达到 42%（见 官网报告）',
  );
  assert.equal(
    formatNoteQuote('1. *斜体口径* 与 ~~旧数字~~ 和 __重点词__'),
    '斜体口径 与 旧数字 和 重点词',
  );
  assert.equal(formatNoteQuote('- [ ] 待办检查项'), '待办检查项');
  assert.equal(formatNoteQuote('> ### 引用子标题'), '引用子标题');
  assert.equal(formatNoteQuote('| **Bold** | `code` |'), 'Bold code');
  assert.equal(formatNoteQuote('```js\nconst a = 1;\n```'), 'const a = 1;');
  assert.equal(formatNoteQuote('![封面图](assets/cover.png)'), '封面图');
  assert.equal(formatNoteQuote('保留普通正文用于跳转定位验证。'), '保留普通正文用于跳转定位验证。');
  assert.equal(formatNoteQuote('partial** unbalanced `quote'), 'partial unbalanced quote');
});

test('CE-3 (frontend): resolveAnchorInPm disambiguates duplicate blocks by full headingPath, neighbor context, and backend resolved offset tie-breaker', () => {
  const md = [
    '# 文档',
    '',
    '## Page 1',
    '',
    '### 主标题',
    '',
    '这是一段完全相同的长段落模板，包含前导说明与【核心增长引擎】目标词以及尾部补充内容。',
    '',
    '## Page 2',
    '',
    '### 主标题',
    '',
    '这是一段完全相同的长段落模板，包含前导说明与【核心增长引擎】目标词以及尾部补充内容。',
    '',
    '[ref-1]: https://demyth.info',
    '',
  ].join('\n');

  const pmDoc = pmDocFromMd(md);
  // 1. Nested same-leaf heading path (`['文档', 'Page 2', '主标题']` vs `['文档', 'Page 1', '主标题']`)
  const h1 = resolveAnchorInPm(pmDoc, {
    anchor: {
      headingPath: ['文档', 'Page 1', '主标题'],
      exact: '核心增长引擎',
      prefix: '前导说明与【',
      suffix: '】目标词',
    },
  });
  const h2 = resolveAnchorInPm(pmDoc, {
    anchor: {
      headingPath: ['文档', 'Page 2', '主标题'],
      exact: '核心增长引擎',
      prefix: '前导说明与【',
      suffix: '】目标词',
    },
  });
  assert.ok(h1 && h2);
  assert.ok(h2.pmFrom > h1.pmTo, `Page 2 anchor (${h2.pmFrom}) must resolve strictly after Page 1 (${h1.pmTo})`);

  // 2. Identical blocks under the SAME heading with identical internal prefix/suffix -> resolved.from tie-breaker disambiguates cleanly
  const sameHeadMd = [
    '# 相同章节',
    '',
    '前段甲。',
    '',
    '完全一致的重复段落，中间有目标短语【关键数据】以及相同前后文。',
    '',
    '前段乙。',
    '',
    '完全一致的重复段落，中间有目标短语【关键数据】以及相同前后文。',
    '',
  ].join('\n');
  const sameHeadDoc = pmDocFromMd(sameHeadMd);
  const secondOffset = sameHeadMd.lastIndexOf('关键数据');
  const hitSecond = resolveAnchorInPm(sameHeadDoc, {
    anchor: {
      headingPath: ['相同章节'],
      exact: '关键数据',
      prefix: '中间有目标短语【',
      suffix: '】以及相同前后文',
    },
    resolved: { status: 'resolved', from: secondOffset, to: secondOffset + 4 },
  });
  const hitFirst = resolveAnchorInPm(sameHeadDoc, {
    anchor: {
      headingPath: ['相同章节'],
      exact: '关键数据',
      prefix: '中间有目标短语【',
      suffix: '】以及相同前后文',
    },
    resolved: { status: 'resolved', from: sameHeadMd.indexOf('关键数据'), to: sameHeadMd.indexOf('关键数据') + 4 },
  });
  assert.ok(hitFirst && hitSecond);
  assert.ok(hitSecond.pmFrom > hitFirst.pmTo, 'Same-heading duplicate block must disambiguate via resolved offset tie-breaker');
});

test('property (P05): bidirectional capturePmAnchor -> backend resolveAnchor & frontend resolveAnchorInPm round-trips across rich AST blocks', () => {
  const astDocGen = gen.record({
    w1: gen.word({ minLength: 4, maxLength: 8, alphabet: ALPHABETS.lower }),
    w2: gen.word({ minLength: 4, maxLength: 8, alphabet: ALPHABETS.lower }),
    w3: gen.word({ minLength: 4, maxLength: 8, alphabet: ALPHABETS.lower }),
    w4: gen.word({ minLength: 4, maxLength: 8, alphabet: ALPHABETS.lower }),
    w5: gen.word({ minLength: 4, maxLength: 8, alphabet: ALPHABETS.lower }),
    w6: gen.word({ minLength: 4, maxLength: 8, alphabet: ALPHABETS.lower }),
    pickKind: gen.int(0, 7),
  });

  assertProperty(
    astDocGen,
    ({ w1, w2, w3, w4, w5, w6, pickKind }) => {
      const md = [
        `# Head ${w1}`,
        '',
        `Intro **bold${w2}** and \`code${w3}\` and *ital${w4}* plus [lnk${w5}](https://demyth.info).`,
        '',
        `- **ItemA ${w1}**：\`${w2}\` metric`,
        `  - Nested *sub${w3}* detail`,
        `- [x] Task done ${w4}`,
        '',
        `> Quote line with **q${w5}** here`,
        '',
        `> [!tip] Callout`,
        `> Tip body \`c${w6}\` end`,
        '',
        `| ColA | ColB |`,
        `| --- | --- |`,
        `| **cell${w1}** | \`val${w6}\` |`,
        '',
        '```js',
        `const codeVar = "${w2}" + "${w3}";`,
        '```',
        '',
        '[ref-link]: https://demyth.info/ref',
        '',
      ].join('\n');

      const pmDoc = pmDocFromMd(md);
      const pmState = EditorState.create({ doc: pmDoc });
      const docMap = buildDocPosMap(pmDoc);

      const needles = [
        `Head ${w1}`,
        `bold${w2}`,
        `bold${w2} and code${w3}`,
        `lnk${w5}`,
        `sub${w3}`,
        `Task done ${w4}`,
        `c${w6}`,
        `cell${w1}`,
      ];
      const needle = needles[pickKind % needles.length];
      const idx = docMap.text.indexOf(needle);
      assert.ok(idx !== -1, `Expected needle "${needle}" in PM text`);
      const { pmFrom, pmTo } = docMap.toPmRange(idx, idx + needle.length);

      const anchor = capturePmAnchor(pmState, pmFrom, pmTo, md);
      assert.equal(md.slice(anchor.from, anchor.to), anchor.exact);

      // Backend round-trip
      const backendRes = resolveAnchor(md, anchor);
      assert.equal(backendRes.status, 'resolved', `Backend must resolve "${anchor.exact}"`);
      assert.equal(md.slice(backendRes.from, backendRes.to), anchor.exact);

      // Frontend round-trip
      const frontendRes = resolveAnchorInPm(pmDoc, { anchor }, { docMap });
      assert.ok(frontendRes, `Frontend must resolve "${anchor.exact}"`);
      assert.equal(frontendRes.pmFrom, pmFrom);
      assert.equal(frontendRes.pmTo, pmTo);
    },
    { name: 'P05-bidirectional-ast-anchor-roundtrip', runs: 40 },
  );
});

test('property (P06): resolveMinimalNoteRange on every collapsed cursor position targets innermost textblock and never swallows parent lists/tables', () => {
  const docGen = gen.record({
    a: gen.word({ minLength: 3, maxLength: 7, alphabet: ALPHABETS.lower }),
    b: gen.word({ minLength: 3, maxLength: 7, alphabet: ALPHABETS.lower }),
    c: gen.word({ minLength: 3, maxLength: 7, alphabet: ALPHABETS.lower }),
  });

  assertProperty(
    docGen,
    ({ a, b, c }) => {
      const md = [
        `# Title ${a}`,
        '',
        `- Bullet **${a}**`,
        `  - Nested \`${b}\``,
        `- Second ${c}`,
        '',
        `- [ ] Task ${a}`,
        `- [x] Done ${b}`,
        '',
        `| H1 | H2 |`,
        `| --- | --- |`,
        `| ${a} | **${b}** |`,
        '',
        `> Quote ${c}`,
        '',
        '```js',
        `let x = "${a}";`,
        '```',
        '',
      ].join('\n');

      const pmDoc = pmDocFromMd(md);
      const containerBounds = [];
      pmDoc.descendants((node, pos) => {
        if (['bulletList', 'orderedList', 'taskList', 'table'].includes(node.type.name)) {
          containerBounds.push({ from: pos, to: pos + node.nodeSize, innerFrom: pos + 1, innerTo: pos + node.nodeSize - 1 });
        }
      });

      // Test every valid cursor position inside every textblock
      pmDoc.descendants((node, pos) => {
        if (!node.isTextblock) return true;
        const innerStart = pos + 1;
        const innerEnd = pos + node.nodeSize - 1;
        for (const cursor of [innerStart, Math.floor((innerStart + innerEnd) / 2), innerEnd]) {
          const state = EditorState.create({
            doc: pmDoc,
            selection: TextSelection.create(pmDoc, cursor, cursor),
          });
          const { from, to } = resolveMinimalNoteRange(state);
          const $f = pmDoc.resolve(from);
          const $t = pmDoc.resolve(to);
          assert.equal($f.sameParent($t), true, `Range [${from},${to}] must stay inside single parent textblock`);
          assert.equal($f.parent.isTextblock, true, `Parent must be textblock, got ${$f.parent.type.name}`);
          for (const cb of containerBounds) {
            assert.equal(from === cb.from && to === cb.to, false, 'Must never equal outer container range');
            assert.equal(from === cb.innerFrom && to === cb.innerTo, false, 'Must never equal container inner range');
          }
        }
        return false;
      });
    },
    { name: 'P06-minimal-note-range-all-cursors', runs: 25 },
  );
});

test('Ticket #07 architecture guards: single-codec quote formatting in app.js, DOMSerializer in ai-suggestions.js, and preserved public exports', async () => {
  const appJs = readFileSync(fileURLToPath(new URL('../assets/app.js', import.meta.url)), 'utf8');
  assert.ok(appJs.includes('DocMdEditor?.formatNoteQuote'), 'app.js must delegate formatNoteQuote to DocMdEditor.formatNoteQuote');
  assert.equal(/replace\(\/\\\*\\\*\[\^\\s\*\]/.test(appJs), false, 'app.js must not duplicate regex Markdown strippers');

  const aiSugJs = readFileSync(fileURLToPath(new URL('../editor-src/extensions/ai-suggestions.js', import.meta.url)), 'utf8');
  assert.ok(aiSugJs.includes('DOMSerializer.fromSchema'), 'ai-suggestions.js must render preview DOM via DOMSerializer.fromSchema');
  assert.equal(aiSugJs.includes('renderInlineNodesToDom'), false, 'Legacy manual renderInlineNodesToDom must be removed');
  assert.equal(aiSugJs.includes('renderBlockNodesToDom'), false, 'Legacy manual renderBlockNodesToDom must be removed');
  assert.equal(aiSugJs.includes('bindDragSafeClick'), false, 'Per-element bindDragSafeClick listeners must be replaced by container delegation');

  const pmAnchor = await import('../editor-src/pm-anchor.js');
  for (const fnName of [
    'buildBlockPosMap',
    'buildDocPosMap',
    'extractTopBlocks',
    'outlineOfPm',
    'headingAtPmPos',
    'headingPathAtPmPos',
    'computeHeadingSubtreeIndices',
    'buildMarkdownRawToPlainMap',
    'resolveMinimalNoteRange',
    'capturePmAnchor',
    'resolveAnchorInPm',
    'formatNoteQuote',
    'markdownToPlainText',
  ]) {
    assert.equal(typeof pmAnchor[fnName], 'function', `pm-anchor.js must export ${fnName}`);
  }
});
