import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CONTRACT_PATH = join(ROOT, 'contracts', 'planners-note.md');
const SERVER_PATH = join(ROOT, 'scripts', 'lib', 'server.mjs');
const CLI_PATH = join(ROOT, 'scripts', 'planners-note.mjs');
const BACKEND_PATH = join(ROOT, 'review-backend.json');

test('contracts/planners-note.md exists and stays synced with server.mjs, planners-note.mjs, and review-backend.json', () => {
  assert.equal(existsSync(CONTRACT_PATH), true, 'contracts/planners-note.md must exist');
  const contract = readFileSync(CONTRACT_PATH, 'utf8');
  const serverSrc = readFileSync(SERVER_PATH, 'utf8');
  const cliSrc = readFileSync(CLI_PATH, 'utf8');
  const backend = JSON.parse(readFileSync(BACKEND_PATH, 'utf8'));

  // 1. Every HTTP route handled in server.mjs must be documented
  const httpRoutes = new Set();
  for (const match of serverSrc.matchAll(/url\.pathname\s*===\s*'([^']+)'/g)) {
    httpRoutes.add(match[1]);
  }
  assert.ok(httpRoutes.size >= 18, `Expected >= 18 HTTP routes in server.mjs, found ${httpRoutes.size}`);
  for (const route of httpRoutes) {
    assert.ok(contract.includes(`\`${route}\``) || contract.includes(route),
      `HTTP route "${route}" in server.mjs is missing from contracts/planners-note.md`);
  }

  // Every documented `/api/...` route in contract must exist in server.mjs
  for (const match of contract.matchAll(/`(\/api\/[a-z0-9/_-]+)`/g)) {
    assert.ok(httpRoutes.has(match[1]),
      `Documented HTTP route "${match[1]}" in contracts/planners-note.md does not exist in server.mjs`);
  }

  // 2. Every SSE event broadcasted in server.mjs must be documented
  const sseEvents = new Set(['connected']);
  for (const match of serverSrc.matchAll(/broadcast\(\s*'([a-z0-9_]+)'/g)) {
    sseEvents.add(match[1]);
  }
  for (const ev of sseEvents) {
    assert.ok(contract.includes(`\`${ev}\``), `SSE event "${ev}" missing from contracts/planners-note.md`);
  }

  // 3. Every command backend route in ROUTES (planners-note.mjs) must be documented
  const routesMatch = cliSrc.match(/const ROUTES = \{([\s\S]*?)\n\};/);
  assert.ok(routesMatch, 'Could not locate ROUTES in planners-note.mjs');
  const commandRoutes = new Set();
  for (const line of routesMatch[1].split('\n')) {
    const keyMatch = line.match(/^\s{2}([a-z_]+)\s*:/);
    if (keyMatch) commandRoutes.add(keyMatch[1]);
  }
  assert.ok(commandRoutes.size >= 20, `Expected >= 20 command routes, found ${commandRoutes.size}`);
  for (const route of commandRoutes) {
    assert.ok(contract.includes(`\`${route}\``),
      `Command route "${route}" in planners-note.mjs is missing from contracts/planners-note.md`);
  }

  // 4. MODEL_ONLY_ROUTES in planners-note.mjs must match review-backend.json and contract
  const modelRoutesMatch = cliSrc.match(/MODEL_ONLY_ROUTES = new Set\(\[([^\]]+)\]\)/);
  assert.ok(modelRoutesMatch, 'Could not locate MODEL_ONLY_ROUTES');
  const codeModelRoutes = [...modelRoutesMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual([...backend.model_only_routes].sort(), codeModelRoutes,
    'review-backend.json model_only_routes must match MODEL_ONLY_ROUTES in planners-note.mjs');
  assert.equal(backend.backend_id, 'planners-note/1');

  // 5. Every CLI subcommand in handlers (planners-note.mjs) must be documented
  const handlersMatch = cliSrc.match(/const handlers = \{([\s\S]*?)\};/);
  assert.ok(handlersMatch, 'Could not locate handlers in planners-note.mjs');
  const subcommands = [...handlersMatch[1].matchAll(/['"]?([a-z-]+)['"]?\s*:/g)].map((m) => m[1]);
  assert.ok(subcommands.includes('validate-assets'), 'validate-assets must be registered in CLI handlers');
  for (const sub of subcommands) {
    assert.ok(contract.includes(`\`${sub}\``), `CLI subcommand "${sub}" missing from contracts/planners-note.md`);
  }

  // 6. Sidecar files and contracts must be documented
  for (const artifact of [
    '.planners-note/<bucket>/',
    'binding.json',
    'review-surface.json',
    'index.html',
    'baseline.json',
    'suggestions.json',
    'notes.json',
    'tasks.json',
    'lease.json',
    'lease-history.json',
    'history/',
    'write.lock/',
    'planners-note/1',
    'planners-note-surface/1',
    'planners-note-suggestions/1',
    'planners-note-notes/1',
    'planners-note-tasks/1',
    'planners-note-baseline/1',
    'planners-note-lease/1',
    'planners-note-history/1',
    'doc-assets/1',
    'review-surface/2.0.0',
  ]) {
    assert.ok(contract.includes(artifact), `Sidecar/contract "${artifact}" missing from contracts/planners-note.md`);
  }
});
