import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../scripts/api.mjs';

export function loadPlaywright() {
  const req = createRequire(import.meta.url);
  if (process.env.PLAYWRIGHT_MODULE_PATH) {
    return req(process.env.PLAYWRIGHT_MODULE_PATH);
  }
  try {
    return req('playwright');
  } catch {
    try {
      const cleanEnv = { ...process.env };
      delete cleanEnv.npm_config_prefix;
      delete cleanEnv.NPM_CONFIG_PREFIX;
      const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', env: cleanEnv }).trim();
      return req(join(globalRoot, 'playwright'));
    } catch {
      return null;
    }
  }
}

export function makeTempDoc(content) {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-e2e-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

// Exercise the real browser and HTTP host against an isolated Markdown file.
export async function openNote(t, content, { context = {}, server = {}, prepare } = {}) {
  const pw = loadPlaywright();
  if (!pw?.chromium) return t.skip('Playwright is not installed locally or globally');
  const { dir, docPath } = makeTempDoc(content);
  let srv, browser;
  t.after(async () => {
    await browser?.close();
    await srv?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await prepare?.(docPath);
  srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0, ...server });
  browser = await pw.chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, ...context });
  await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
  await page.locator('.ProseMirror').first().waitFor();
  return { page, docPath, srv, browser, dir };
}

// Select a single rendered text run via the browser's native drag gesture.
export async function dragText(page, text, { release = true } = {}) {
  const run = page.locator('.ProseMirror').getByText(text).first();
  await run.scrollIntoViewIfNeeded();
  const { left, right, y } = await run.evaluate((el, target) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      const offset = node.data.indexOf(target);
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + target.length);
      const rect = range.getBoundingClientRect();
      return { left: rect.left + 1, right: rect.right - 1, y: rect.top + rect.height / 2 };
    }
    throw new Error('Expected one text run containing ' + target);
  }, text);
  await page.mouse.move(left, y);
  await page.mouse.down();
  await page.mouse.move(right, y, { steps: 8 });
  if (release) await page.mouse.up();
}
