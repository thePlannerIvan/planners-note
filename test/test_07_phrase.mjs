import test from 'node:test';
import assert from 'node:assert/strict';
import { openNote } from './lib/browser.mjs';
import { pushSuggestions } from '../scripts/api.mjs';

test('B5: shortening a phrase uses its own context and never splits a grapheme', async t => {
  const note = await openNote(t, '先找的往往是一把椅子。\n\n标记 👩‍💻 和另一处 é。\n', {
    prepare: path => pushSuggestions(path, [
      { exact: '往往是', replacement: '是' },
      { exact: '👩‍💻', replacement: '👩‍🔬' },
      { exact: 'é', replacement: 'è' },
    ]),
  });
  if (!note) return;
  const { page } = note;
  const sides = page.getByRole('button', { name: /^(保留原文|采纳建议)/ });
  assert.deepEqual(await sides.allTextContents(), ['往往是', '是', '👩‍💻', '👩‍🔬', 'é', 'è']);
});
