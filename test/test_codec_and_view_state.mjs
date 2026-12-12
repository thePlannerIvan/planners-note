import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { sha256 } from '../scripts/lib/doc-io.mjs';
import { parseLinkRefDefs, sha256Hex } from '../scripts/lib/block-scanner.mjs';
import { extractImageRefs, parseDocument } from '../scripts/lib/markdown.mjs';
import {
  nodeFingerprint,
  parseMarkdownToPmDoc,
  serializeNodeToMarkdown,
  serializePmDocDirty,
  splitRawBlocks,
} from '../editor-src/dirty-markdown.js';
import { ALPHABETS, assertProperty, gen } from './lib/prop.mjs';

const editorReq = createRequire(new URL('../editor-src/package.json', import.meta.url));
const importEditorEsm = (pkg) => import(pathToFileURL(editorReq.resolve(pkg).replace(/\.cjs$/, '.js')).href);
const { Schema } = await importEditorEsm('@tiptap/pm/model');

// Matches TipTap StarterKit + custom Link.extend({ addAttributes: title }) in editor-src/index.js
const TIPTAP_LINK_SCHEMA = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*', attrs: { blockUid: { default: null } } },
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
        href: { default: null },
        title: { default: null },
        target: { default: '_blank' },
        rel: { default: 'noopener noreferrer nofollow' },
        class: { default: null },
      },
    },
  },
});

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function normalizeScannedBlock(blk) {
  return {
    index: blk.index,
    type: blk.type,
    isImage: Boolean(blk.isImage),
    raw: blk.raw,
    from: blk.from,
    to: blk.to,
    lineFrom: blk.lineFrom,
    lineTo: blk.lineTo,
    headingPath: blk.headingPath,
    blockHash: blk.blockHash,
  };
}

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (/\.(?:m?js)$/.test(entry.name) && !entry.name.endsWith('.bundle.js')) out.push(full);
  }
  return out;
}

test('CE-7 guard: editor-src/blocks.js is removed and zero authored files import it', () => {
  assert.equal(existsSync(join(ROOT, 'editor-src', 'blocks.js')), false, 'editor-src/blocks.js must be deleted');
  const files = [
    ...collectFiles(join(ROOT, 'editor-src')),
    ...collectFiles(join(ROOT, 'scripts')),
    ...collectFiles(join(ROOT, 'test')),
  ];
  for (const file of files) {
    if (file.endsWith('test_codec_and_view_state.mjs')) continue;
    const src = readFileSync(file, 'utf8');
    assert.equal(
      /from\s+['"][^'"]*\/blocks\.js['"]/.test(src),
      false,
      `Found forbidden blocks.js import in ${file}`,
    );
  }
});

test('CE-7 exact counterexample: paragraph followed by standalone image line splits identically on backend and frontend while preserving downstream paragraph type', () => {
  const md = 'Paragraph line\n![](assets/a.png)\n';
  const backend = parseDocument(md).blocks.map(normalizeScannedBlock);
  const frontend = splitRawBlocks(md).blocks.map(normalizeScannedBlock);

  assert.equal(backend.length, 2);
  assert.deepEqual(backend.map((b) => b.type), ['paragraph', 'paragraph']);
  assert.deepEqual(backend.map((b) => b.isImage), [false, true]);
  assert.deepEqual(frontend, backend);
});

test('property (CE-7): backend parseDocument and frontend splitRawBlocks agree 100% on blocks, offsets, types, headingPath, and blockHash', () => {
  const imageBlockGen = gen.record({
    alt: gen.word({ minLength: 0, maxLength: 10, alphabet: ALPHABETS.lower }),
    file: gen.word({ minLength: 2, maxLength: 10, alphabet: ALPHABETS.lower }),
    title: gen.nullable(gen.word({ minLength: 2, maxLength: 8, alphabet: ALPHABETS.lower }), 0.6),
  }).map(({ alt, file, title }) => (title ? `![${alt}](assets/${file}.png "${title}")` : `![${alt}](assets/${file}.png)`));

  const paraThenImageGen = gen.tuple(
    gen.mdParagraph({ minLines: 1, maxLines: 1, richInline: true }),
    imageBlockGen,
  ).map(([p, img]) => `${p}\n${img}`);

  const linkRefDefGen = gen.record({
    id: gen.word({ minLength: 1, maxLength: 10, alphabet: ALPHABETS.lower }),
    slug: gen.word({ minLength: 2, maxLength: 10, alphabet: ALPHABETS.lower }),
    title: gen.nullable(gen.word({ minLength: 2, maxLength: 8, alphabet: ALPHABETS.lower }), 0.5),
  }).map(({ id, slug, title }) => (title ? `[${id}]: https://example.com/${slug} "${title}"` : `[${id}]: https://example.com/${slug}`));

  const mixedListGen = gen.mdList({ minItems: 2, maxItems: 5, allowMixed: true });

  const richBlockGen = gen.oneOf(
    gen.mdHeading({ allowEmpty: true }),
    gen.mdParagraph({ minLines: 1, maxLines: 2, richInline: true }),
    gen.mdList({ allowTask: true }),
    mixedListGen,
    gen.mdCodeBlock({ allowFenceLikeBody: true }),
    gen.mdBlockquote({ allowCallout: true }),
    gen.mdTable(),
    gen.mdHr(),
    imageBlockGen,
    paraThenImageGen,
    linkRefDefGen,
  );

  const docGen = gen.record({
    frontmatter: gen.nullable(gen.mdFrontmatter(), 0.4),
    blocks: gen.array(richBlockGen, { minLength: 1, maxLength: 10 }),
    seps: gen.array(gen.constantFrom('\n\n', '\n\n\n', '\n'), { minLength: 10, maxLength: 10 }),
    trailing: gen.constantFrom('', '\n', '\n\n'),
  }).map(({ frontmatter, blocks, seps, trailing }) => {
    const parts = frontmatter ? [frontmatter, ...blocks] : blocks;
    let out = '';
    for (let i = 0; i < parts.length; i += 1) {
      out += parts[i];
      if (i + 1 < parts.length) out += seps[i % seps.length];
    }
    return out + trailing;
  });

  assertProperty(
    docGen,
    (md) => {
      const backend = parseDocument(md).blocks.map(normalizeScannedBlock);
      const frontendSplit = splitRawBlocks(md);
      const frontend = frontendSplit.blocks.map(normalizeScannedBlock);

      assert.deepEqual(frontend, backend);

      // Reconstruct exact source from leadingWs + blocks(raw + sepAfter)
      const reconstructed = frontendSplit.leadingWs
        + frontendSplit.blocks.map((b) => b.raw + b.sepAfter).join('');
      assert.equal(reconstructed, md);

      // Every blockHash must equal Node crypto sha256(raw)
      for (const blk of frontend) {
        assert.equal(blk.blockHash, sha256(blk.raw));
      }
    },
    { name: 'CE-7-single-block-scanner-parity' },
  );
});

test('property: pure-JS sha256Hex matches Node crypto sha256 identically across ASCII, CJK, emoji, and boundary lengths', () => {
  const utf8Gen = gen.oneOf(
    gen.constantFrom('', 'a', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(128), '🎉🚀中文测试\n'),
    gen.string({ minLength: 0, maxLength: 140, alphabet: `${ALPHABETS.mixedText}\n\t*_\`[]()!\\🚀✨` }),
  );
  assertProperty(
    utf8Gen,
    (s) => {
      assert.equal(sha256Hex(s), sha256(s));
    },
    { name: 'sha256Hex-node-parity', runs: 100 },
  );
});

// --- Slice 2: Block-Group Lossless Writeback (CE-6b) & Link Reference Definitions (CE-6a) ---

test('CE-6b exact counterexample: mixed bullet + task list survives untouched byte-for-byte on unmodified save AND sibling edit', () => {
  const original = '- bullet item\n- [x] task item\n\nTarget paragraph.\n';
  const { doc, snapshotStore } = parseMarkdownToPmDoc(original);

  // Mixed list splits into sibling bulletList + taskList PM nodes, each with a unique blockUid
  assert.equal(doc.content[0].type, 'bulletList');
  assert.equal(doc.content[1].type, 'taskList');
  assert.equal(doc.content[2].type, 'paragraph');
  assert.ok(doc.content[0].attrs?.blockUid);
  assert.ok(doc.content[1].attrs?.blockUid);
  assert.notEqual(doc.content[0].attrs.blockUid, doc.content[1].attrs.blockUid);

  // 1. Unmodified roundtrip
  assert.equal(serializePmDocDirty(doc, snapshotStore), original);

  // 2. Edit sibling paragraph -> mixed bullet + task list must remain byte-for-byte untouched!
  doc.content[2].content = [{ type: 'text', text: 'Updated paragraph.' }];
  assert.equal(
    serializePmDocDirty(doc, snapshotStore),
    '- bullet item\n- [x] task item\n\nUpdated paragraph.\n',
  );

  // 3. Edit inside first half of mixed list -> degrades cleanly without losing second half
  doc.content[0].content[0].content[0].content = [{ type: 'text', text: 'changed bullet' }];
  const afterMixedEdit = serializePmDocDirty(doc, snapshotStore);
  assert.ok(afterMixedEdit.includes('- changed bullet'));
  assert.ok(afterMixedEdit.includes('- [x] task item'));
});

test('CE-6a exact counterexample: link reference definitions parse into linkRefDef atomic nodes, preserve raw bytes, and never create invisible empty paragraphs', () => {
  const md = [
    'See [the docs][docs] and [API][api].',
    '',
    '[docs]: https://example.com/docs "Documentation"',
    '[api]: <https://example.com/api> \'API Guide\'',
    '',
    '[TODO]: this is a normal paragraph with extra words after colon',
    '',
    'Editable tail paragraph.',
    '',
  ].join('\n');

  const { doc, snapshotStore } = parseMarkdownToPmDoc(md);

  // Block 0: paragraph, Block 1: linkRefDef (2 entries), Block 2: normal paragraph, Block 3: editable tail
  assert.equal(doc.content.length, 4);
  assert.equal(doc.content[0].type, 'paragraph');
  assert.equal(doc.content[1].type, 'linkRefDef');
  assert.equal(
    doc.content[1].attrs.raw,
    '[docs]: https://example.com/docs "Documentation"\n[api]: <https://example.com/api> \'API Guide\'',
  );
  assert.deepEqual(parseLinkRefDefs(doc.content[1].attrs.raw), [
    { label: 'docs', href: 'https://example.com/docs', title: 'Documentation' },
    { label: 'api', href: 'https://example.com/api', title: 'API Guide' },
  ]);
  // [TODO]: ... with extra text MUST remain a normal paragraph (CommonMark §4.7)
  assert.equal(doc.content[2].type, 'paragraph');
  assert.equal(doc.content[3].type, 'paragraph');

  // Unmodified roundtrip
  assert.equal(serializePmDocDirty(doc, snapshotStore), md);

  // Editing tail paragraph preserves linkRefDef raw bytes identically
  doc.content[3].content = [{ type: 'text', text: 'Tail updated.' }];
  const afterTailEdit = serializePmDocDirty(doc, snapshotStore);
  assert.equal(
    afterTailEdit,
    md.replace('Editable tail paragraph.', 'Tail updated.'),
  );

  // Direct node serialization (e.g. after move/reorder) preserves raw link ref def
  assert.equal(serializeNodeToMarkdown(doc.content[1]), doc.content[1].attrs.raw);
});

test('property (CE-6a/CE-6b/P04): editing any other block preserves untouched multi-node mixed lists and link ref defs byte-for-byte with unique blockUids', () => {
  const mixedListGen = gen.record({
    items: gen.array(
      gen.tuple(
        gen.constantFrom('- ', '* ', '+ ', '- [ ] ', '- [x] ', '* [X] '),
        gen.sentence({ minWords: 2, maxWords: 4, includeCjk: true }),
      ),
      { minLength: 2, maxLength: 6 },
    ),
  }).map(({ items }) => items.map(([prefix, text]) => `${prefix}${text}`).join('\n'));

  const linkRefGroupGen = gen.array(
    gen.record({
      id: gen.word({ minLength: 1, maxLength: 8, alphabet: ALPHABETS.lower }),
      slug: gen.word({ minLength: 2, maxLength: 10, alphabet: ALPHABETS.lower }),
      title: gen.nullable(gen.word({ minLength: 2, maxLength: 8, alphabet: ALPHABETS.lower }), 0.5),
    }),
    { minLength: 1, maxLength: 3 },
  ).map((entries) => entries
    .map(({ id, slug, title }) => (title ? `[${id}]: https://example.com/${slug} "${title}"` : `[${id}]: https://example.com/${slug}`))
    .join('\n'));

  const untouchedGen = gen.oneOf(
    mixedListGen,
    linkRefGroupGen,
    gen.mdCodeBlock({ allowFenceLikeBody: true }),
    gen.mdTable(),
    gen.mdBlockquote({ allowCallout: true }),
    gen.mdHeading({ allowEmpty: true }),
  );

  const scenarioGen = gen.record({
    before: gen.array(untouchedGen, { minLength: 1, maxLength: 3 }),
    after: gen.array(untouchedGen, { minLength: 1, maxLength: 3 }),
    replacement: gen.sentence({ minWords: 2, maxWords: 5, includeCjk: true }),
  });

  assertProperty(
    scenarioGen,
    ({ before, after, replacement }) => {
      const markerPara = 'UNIQUE_EDIT_TARGET_LINE';
      const original = `${[...before, markerPara, ...after].join('\n\n')}\n`;
      const { doc, snapshotStore } = parseMarkdownToPmDoc(original);

      // All non-null blockUids across top-level nodes must be strictly unique
      const seenUids = new Set();
      for (const n of doc.content) {
        const uid = n.attrs?.blockUid;
        if (uid) {
          assert.equal(seenUids.has(uid), false, `Duplicate blockUid detected: ${uid}`);
          seenUids.add(uid);
        }
      }

      // 1. Unmodified roundtrip is 100% byte-identical
      assert.equal(serializePmDocDirty(doc, snapshotStore), original);

      // 2. Edit ONLY the marker paragraph
      const targetNode = doc.content.find(
        (n) => n.type === 'paragraph' && n.content?.[0]?.text === markerPara,
      );
      assert.ok(targetNode);
      targetNode.content = [{ type: 'text', text: replacement }];

      const out = serializePmDocDirty(doc, snapshotStore);
      const expected = `${[...before, replacement, ...after].join('\n\n')}\n`;
      assert.equal(out, expected);
    },
    { name: 'CE-6a-6b-block-group-frame-condition' },
  );
});

// --- Slice 3: Literal Markdown Metacharacter Escaping in Edited Blocks (CE-6d) ---

test('CE-6d exact counterexample: literal Markdown metacharacters & block prefixes typed in WYSIWYG roundtrip identically without becoming syntax', async () => {
  const cases = [
    'Use *foo* and [bar](baz) literally',
    'Mix **bold** _italic_ __strong__ ~~strike~~ `code` and \\backslash\\',
    '# Not a heading',
    '### Also not a heading',
    '- Not a bullet',
    '+ Not a plus bullet',
    '1. Not an ordered list',
    '42) Not a paren ordered list',
    '> Not a blockquote',
    '---',
    '***',
    '___',
    '~~~',
    '```js',
    '[ref]: https://example.com "Title"',
    '![alt](assets/fake.png)',
    '<https://example.com> and &amp; literal',
    'Keep snake_case_ident and ~50% readable',
  ];

  for (const literal of cases) {
    const { doc, snapshotStore } = parseMarkdownToPmDoc('Placeholder.\n');
    doc.content[0].content = [{ type: 'text', text: literal }];
    const md = serializePmDocDirty(doc, snapshotStore);
    const reparsed = parseMarkdownToPmDoc(md).doc;

    assert.equal(reparsed.content.length, 1, `Expected 1 block for ${JSON.stringify(literal)}, got md:\n${md}`);
    assert.equal(reparsed.content[0].type, 'paragraph', `Expected paragraph for ${JSON.stringify(literal)}, got md:\n${md}`);
    assert.deepEqual(
      reparsed.content[0].content,
      [{ type: 'text', text: literal }],
      `Roundtrip mismatch for ${JSON.stringify(literal)} via md: ${JSON.stringify(md)}`,
    );
  }

  // Heading with trailing `#` must not lose trailing `#` on reload, while empty headings still emit `# ` (P01)
  const headingNode = { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Topic ###' }] };
  const hMd = serializeNodeToMarkdown(headingNode);
  const hReparsed = parseMarkdownToPmDoc(`${hMd}\n`).doc;
  assert.equal(hReparsed.content[0].type, 'heading');
  assert.deepEqual(hReparsed.content[0].content, [{ type: 'text', text: 'Topic ###' }]);

  assert.equal(serializeNodeToMarkdown({ type: 'heading', attrs: { level: 1 } }), '# ');
  assert.equal(serializeNodeToMarkdown({ type: 'heading', attrs: { level: 2 } }), '## ');

  // Plain bullet item starting with literal `[x] ` must NOT become a taskList on reload
  const plainBullet = {
    type: 'bulletList',
    content: [{
      type: 'listItem',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '[x] literal checkbox text' }] }],
    }],
  };
  const bMd = serializeNodeToMarkdown(plainBullet);
  const bReparsed = parseMarkdownToPmDoc(`${bMd}\n`).doc;
  assert.equal(bReparsed.content[0].type, 'bulletList');
  assert.deepEqual(bReparsed.content[0].content[0].content[0].content, [{ type: 'text', text: '[x] literal checkbox text' }]);

  // Code block & inline code mark must NEVER escape literal metacharacters
  const codeBlock = { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'const x = "*[a]_" + `\\`;' }] };
  const cMd = serializeNodeToMarkdown(codeBlock);
  assert.equal(cMd, '```js\nconst x = "*[a]_" + `\\`;\n```');

  const inlineCodePara = {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Run ' },
      { type: 'text', text: '*foo* [bar] \\baz', marks: [{ type: 'code' }] },
      { type: 'text', text: ' with *stars*' },
    ],
  };
  const icMd = serializeNodeToMarkdown(inlineCodePara);
  const icReparsed = parseMarkdownToPmDoc(`${icMd}\n`).doc;
  assert.deepEqual(icReparsed.content[0].content, inlineCodePara.content);

  // Dirty-block serialization preserves link `title` and wraps link/image paths with spaces or parentheses in `<...>`
  const { extractImageRefs } = await import('../scripts/lib/markdown.mjs');
  const { nodeFingerprint } = await import('../editor-src/dirty-markdown.js');

  const linkNoTitleA = { type: 'text', text: 'Ref', marks: [{ type: 'link', attrs: { href: 'docs/a.md', title: null } }] };
  const linkNoTitleB = { type: 'text', text: 'Ref', marks: [{ type: 'link', attrs: { href: 'docs/a.md' } }] };
  const linkWithTitle = { type: 'text', text: 'Ref', marks: [{ type: 'link', attrs: { href: 'docs/a.md', title: 'Spec Title' } }] };
  assert.equal(nodeFingerprint({ type: 'paragraph', content: [linkNoTitleA] }), nodeFingerprint({ type: 'paragraph', content: [linkNoTitleB] }));
  assert.notEqual(
    nodeFingerprint({ type: 'paragraph', content: [linkNoTitleA] }),
    nodeFingerprint({ type: 'paragraph', content: [linkWithTitle] }),
    'nodeFingerprint must track link title changes as dirty edits',
  );

  const paraWithTitledSpaceLink = {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Read ' },
      {
        type: 'text',
        text: 'Q4 Deck',
        marks: [{
          type: 'link',
          attrs: {
            href: 'docs/Q4 Strategy (Final).pdf',
            title: 'Board "Final" Copy',
            target: '_blank',
            rel: 'noopener noreferrer nofollow',
          },
        }],
      },
      { type: 'text', text: ' today.' },
    ],
  };
  const linkMd = serializeNodeToMarkdown(paraWithTitledSpaceLink);
  assert.ok(linkMd.includes('<docs/Q4 Strategy (Final).pdf>'), `Expected <...> destination for space/paren href, got: ${linkMd}`);
  assert.ok(linkMd.includes('"Board \\"Final\\" Copy"'), `Expected escaped link title, got: ${linkMd}`);
  const linkReparsed = parseMarkdownToPmDoc(`${linkMd}\n`).doc;
  assert.deepEqual(linkReparsed.content[0].content, paraWithTitledSpaceLink.content);

  const imgWithSpacesAndParens = {
    type: 'docImage',
    attrs: {
      src: 'assets/revenue chart (2026).png',
      alt: 'Revenue [2026]',
      title: 'Annual "Net" Chart',
    },
  };
  const imgMd = serializeNodeToMarkdown(imgWithSpacesAndParens);
  assert.ok(imgMd.includes('<assets/revenue chart (2026).png>'), `Expected <...> destination for image src with spaces/parens, got: ${imgMd}`);
  const imgReparsed = parseMarkdownToPmDoc(`${imgMd}\n`).doc;
  assert.equal(imgReparsed.content[0].type, 'docImage');
  assert.equal(imgReparsed.content[0].attrs.src, 'assets/revenue chart (2026).png');
  assert.equal(imgReparsed.content[0].attrs.alt, 'Revenue [2026]');
  assert.equal(imgReparsed.content[0].attrs.title, 'Annual "Net" Chart');

  const extractedRefs = extractImageRefs(`# Title\n\n${imgMd}\n`);
  assert.equal(extractedRefs.length, 1);
  assert.equal(extractedRefs[0].path, 'assets/revenue chart (2026).png');
  assert.equal(extractedRefs[0].alt, 'Revenue [2026]');
});

test('property (CE-6d): arbitrary literal Markdown metacharacter strings typed into edited paragraphs roundtrip identically', () => {
  const prefixGen = gen.constantFrom('', '# ', '## ', '- ', '+ ', '* ', '1. ', '2) ', '> ', '---', '***', '___', '~~~', '```', '![a](b.png)', '[id]: https://x.com', '<https://a.com> ', '&amp; ');
  const bodyGen = gen.string({
    minLength: 1,
    maxLength: 36,
    alphabet: `${ALPHABETS.markdownMeta}中文&<>`,
  }).map((s) => s.replace(/\s+/g, ' ').trim()).filter((s) => s.length > 0);

  const literalGen = gen.tuple(prefixGen, bodyGen).map(([pre, body]) => {
    const combined = `${pre}${body}`.trim();
    return combined || 'a';
  });

  assertProperty(
    literalGen,
    (literal) => {
      const { doc, snapshotStore } = parseMarkdownToPmDoc('Seed paragraph.\n');
      doc.content[0].content = [{ type: 'text', text: literal }];
      const md = serializePmDocDirty(doc, snapshotStore);
      const reparsed = parseMarkdownToPmDoc(md).doc;

      assert.equal(reparsed.content.length, 1, `Split into ${reparsed.content.length} blocks for md:\n${md}`);
      assert.equal(reparsed.content[0].type, 'paragraph', `Wrong block type ${reparsed.content[0].type} for md:\n${md}`);
      assert.deepEqual(reparsed.content[0].content, [{ type: 'text', text: literal }]);
    },
    { name: 'CE-6d-literal-metacharacter-roundtrip', runs: 120 },
  );
});

test('property (CE-6d): intentional marks (bold, italic, strike, code, link) with literal metacharacters roundtrip without corruption', () => {
  const safeWord = gen.word({ minLength: 2, maxLength: 8, alphabet: ALPHABETS.lower });
  const metaFragment = gen.string({
    minLength: 1,
    maxLength: 12,
    alphabet: 'ab*_`[]\\~',
  });
  const scenarioGen = gen.record({
    plainLead: metaFragment,
    boldText: gen.tuple(safeWord, metaFragment).map(([w, m]) => `${w}${m}${w}`),
    italicText: safeWord,
    codeText: metaFragment,
    linkLabel: gen.tuple(safeWord, gen.constantFrom('[x]', '*a*', '_b_', 'plain')).map(([w, s]) => `${w}${s}`),
    plainTail: metaFragment,
  });

  assertProperty(
    scenarioGen,
    ({ plainLead, boldText, italicText, codeText, linkLabel, plainTail }) => {
      const content = [
        { type: 'text', text: `L${plainLead} ` },
        { type: 'text', text: boldText, marks: [{ type: 'bold' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: italicText, marks: [{ type: 'italic' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: codeText, marks: [{ type: 'code' }] },
        { type: 'text', text: ' ' },
        {
          type: 'text',
          text: linkLabel,
          marks: [{ type: 'link', attrs: { href: 'https://example.com/p', target: '_blank', rel: 'noopener noreferrer nofollow' } }],
        },
        { type: 'text', text: ` ${plainTail}R` },
      ];
      const para = { type: 'paragraph', content };
      const md = serializeNodeToMarkdown(para);
      const reparsed = parseMarkdownToPmDoc(`${md}\n`).doc;

      assert.equal(reparsed.content.length, 1);
      assert.equal(reparsed.content[0].type, 'paragraph');
      assert.deepEqual(reparsed.content[0].content, content);
    },
    { name: 'CE-6d-intentional-marks-with-metachars', runs: 80 },
  );
});

// --- Slice 4: Strict View-State vs Content-State Separation (CE-6c) ---

test('CE-6c codec & extension invariants: docImage carries no persisted width attr, and callout/image/heading-fold isolate view state from PM content mutations', () => {
  // 1. docImage parsed PM JSON must NOT include persisted `width` attr
  const { doc } = parseMarkdownToPmDoc('![Diagram](assets/chart.png "Title")\n');
  assert.equal(doc.content[0].type, 'docImage');
  assert.equal('width' in (doc.content[0].attrs ?? {}), false, 'docImage must not carry persisted width PM attr');

  // 2. Callout collapse toggle & image resize MUST NOT call setNodeMarkup on the PM document
  const calloutSrc = readFileSync(join(ROOT, 'editor-src', 'extensions', 'callout.js'), 'utf8');
  const foldClickBlock = calloutSrc.slice(calloutSrc.indexOf("foldBtn.addEventListener('click'"));
  assert.equal(
    foldClickBlock.slice(0, 600).includes('setNodeMarkup'),
    false,
    'callout fold click must persist in local view state without dispatching setNodeMarkup',
  );

  const imageSrc = readFileSync(join(ROOT, 'editor-src', 'extensions', 'doc-image.js'), 'utf8');
  const resizeBlock = imageSrc.slice(imageSrc.indexOf("resizeHandle.addEventListener('mousedown'"));
  assert.equal(
    resizeBlock.slice(0, 1200).includes('setNodeMarkup'),
    false,
    'docImage resize must persist in local view state without dispatching setNodeMarkup',
  );
  assert.equal(
    /addAttributes\(\)[\s\S]{0,200}\bwidth\s*:/.test(imageSrc),
    false,
    'docImage schema must not declare persisted width attribute',
  );

  // 3. Heading fold toggle must set addToHistory: false and never mutate doc content
  const foldSrc = readFileSync(join(ROOT, 'editor-src', 'extensions', 'heading-fold.js'), 'utf8');
  assert.ok(foldSrc.includes("setMeta('addToHistory', false)"), 'heading-fold toggle must not pollute undo history');
});

// --- Regression: TipTap Link mark attrs normalization & Reference-style links ---

test('regression (Fix #1): untouched paragraph with inline link + _italic_ + titled link saves byte-for-byte identical from live TipTap PMNode', () => {
  const original = [
    'Read [link](https://example.com) and _italic_ plus [**bold link**](https://example.com/b "Bold Title").',
    '',
    'Sibling paragraph to edit.',
    '',
  ].join('\n');

  const { doc, snapshotStore } = parseMarkdownToPmDoc(original);
  const pmDoc = TIPTAP_LINK_SCHEMA.nodeFromJSON(doc);

  // Live PMNode link mark has class: null (and drops title); fingerprint MUST still match JSON snapshot
  const firstPmChild = pmDoc.child(0);
  const firstSnap = snapshotStore.snapshots.get(firstPmChild.attrs.blockUid);
  assert.ok(firstSnap, 'First paragraph snapshot must exist');
  assert.equal(
    nodeFingerprint(firstPmChild),
    firstSnap.fingerprint,
    'Live TipTap PMNode fingerprint must match JSON snapshot fingerprint on link blocks',
  );

  // Edit ONLY the sibling paragraph (child 1) -> untouched link + _italic_ paragraph must stay byte-for-byte identical!
  const editedSibling = TIPTAP_LINK_SCHEMA.node('paragraph', pmDoc.child(1).attrs, [
    TIPTAP_LINK_SCHEMA.text('Sibling edited.'),
  ]);
  const updatedPmDoc = TIPTAP_LINK_SCHEMA.node('doc', null, [firstPmChild, editedSibling]);

  const out = serializePmDocDirty(updatedPmDoc, snapshotStore);
  assert.equal(
    out,
    original.replace('Sibling paragraph to edit.', 'Sibling edited.'),
    'Untouched link block must NOT be re-serialized (e.g. _italic_ -> *italic*)',
  );
});

test('regression (Fix #2): reference-style links [text][ref] parse as real link marks and survive editing their paragraph without escaping', () => {
  const original = [
    'See [the docs][Ref  One], [Shortcut], and [Collapsed][] for details.',
    '',
    '[ref one]: https://example.com/docs "Documentation"',
    '[shortcut]: https://example.com/short',
    '[collapsed]: https://example.com/collapsed',
    '',
  ].join('\n');

  const { doc, snapshotStore } = parseMarkdownToPmDoc(original);
  const para = doc.content[0];
  assert.equal(para.type, 'paragraph');

  // Verify all three reference-style links resolved into real link marks
  const links = (para.content ?? []).filter((n) => n.marks?.some((m) => m.type === 'link'));
  assert.equal(links.length, 3, `Expected 3 resolved reference links, got: ${JSON.stringify(para.content)}`);
  assert.deepEqual(
    links.map((n) => ({ text: n.text, href: n.marks.find((m) => m.type === 'link').attrs.href })),
    [
      { text: 'the docs', href: 'https://example.com/docs' },
      { text: 'Shortcut', href: 'https://example.com/short' },
      { text: 'Collapsed', href: 'https://example.com/collapsed' },
    ],
  );

  // Untouched roundtrip via live PMNode stays byte-for-byte identical (keeping [text][Ref  One] syntax!)
  const pmDoc = TIPTAP_LINK_SCHEMA.nodeFromJSON(doc);
  assert.equal(serializePmDocDirty(pmDoc, snapshotStore), original);

  // Editing the paragraph via live PMNode (not just raw JSON) must preserve link title and NOT mangle into \[text\]\[ref\]
  const pmPara = pmDoc.child(0);
  const editedPmPara = TIPTAP_LINK_SCHEMA.node('paragraph', pmPara.attrs, [
    ...Array.from({ length: pmPara.childCount }, (_, idx) => pmPara.child(idx)),
    TIPTAP_LINK_SCHEMA.text(' Added note.'),
  ]);
  const editedPmDoc = TIPTAP_LINK_SCHEMA.node(
    'doc',
    null,
    [editedPmPara, ...Array.from({ length: pmDoc.childCount - 1 }, (_, idx) => pmDoc.child(idx + 1))],
  );
  const afterEdit = serializePmDocDirty(editedPmDoc, snapshotStore);
  assert.equal(afterEdit.includes('\\['), false, `Reference link was mangled into escaped brackets:\n${afterEdit}`);
  assert.ok(
    afterEdit.includes('[the docs](https://example.com/docs "Documentation")'),
    `Expected clean Markdown link after edit, got:\n${afterEdit}`,
  );
  assert.ok(afterEdit.includes('[Shortcut](https://example.com/short)'), `Expected shortcut link preserved, got:\n${afterEdit}`);
  assert.ok(afterEdit.includes('[Collapsed](https://example.com/collapsed)'), `Expected collapsed link preserved, got:\n${afterEdit}`);
  // Link ref def block itself remains untouched byte-for-byte
  assert.ok(afterEdit.includes('[ref one]: https://example.com/docs "Documentation"'));
});
