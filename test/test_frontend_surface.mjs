import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildSurface } from '../scripts/planners-md.mjs';
import { startServer } from '../scripts/lib/server.mjs';

test('HTTP server serves bundled frontend static assets and blocks traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planners-md-fe-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, '# Hello\n\nBody.\n', 'utf8');
  const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
  try {
    const htmlRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('cm6-editor.bundle.js'));
    assert.ok(html.includes('id="wordCount"'));

    for (const [assetPath, expectedMime] of [
      ['/app.css', 'text/css'],
      ['/cm6-editor.css', 'text/css'],
      ['/cm6-editor.bundle.js', 'text/javascript'],
      ['/app.js', 'text/javascript'],
      ['/app-transport.js', 'text/javascript'],
    ]) {
      const res = await fetch(`${srv.baseUrl}${assetPath}`);
      assert.equal(res.status, 200, `Expected 200 for ${assetPath}, got ${res.status}`);
      assert.ok(res.headers.get('content-type').includes(expectedMime));
    }

    const trav = await fetch(`${srv.baseUrl}/../package.json`);
    assert.ok(trav.status === 403 || trav.status === 404);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSurface produces self-contained Bear UI HTML without legacy marked, doc-feedback, getSpanRects, or 3s polling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planners-md-surf-'));
  const docPath = join(dir, 'note.md');
  writeFileSync(docPath, '# Surface Test\n\nParagraph.\n', 'utf8');
  try {
    const out = await buildSurface({ docPath });
    const html = readFileSync(out.entry_path, 'utf8');
    assert.ok(html.includes('{{REVIEW_BRIDGE}}'));
    assert.ok(html.includes('DocMdEditor'));
    assert.ok(html.includes('id="wordCount"'));
    assert.ok(html.includes('id="toc"'));
    assert.ok(!html.includes('marked.umd'));
    assert.ok(!html.includes('doc-feedback.js'));
    assert.ok(!html.includes('getSpanRects'));
    assert.ok(!html.includes('setInterval(syncTasks'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
