import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import {
  COMMAND_ROUTE_NAMES,
  HTTP_ROUTES,
  MODEL_ONLY_ROUTES as ROUTER_MODEL_ONLY_ROUTES,
} from '../scripts/lib/router.mjs';
import {
  MODEL_ONLY_ROUTES as CLI_MODEL_ONLY_ROUTES,
  SUBCOMMAND_USAGE,
  USAGE,
} from '../scripts/planners-note.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKILL_PATH = join(ROOT, 'SKILL.md');
const CONTRACT_PATH = join(ROOT, 'contracts', 'planners-note.md');
const ROUTER_PATH = join(ROOT, 'scripts', 'lib', 'router.mjs');
const SERVER_PATH = join(ROOT, 'scripts', 'lib', 'server.mjs');
const CLI_PATH = join(ROOT, 'scripts', 'planners-note.mjs');
const TRANSPORT_PATH = join(ROOT, 'assets', 'app-transport.js');
const BACKEND_PATH = join(ROOT, 'review-backend.json');

test('contracts/planners-note.md exists and stays synced with router.mjs, server.mjs, planners-note.mjs, app-transport.js, and review-backend.json', () => {
  assert.equal(existsSync(CONTRACT_PATH), true, 'contracts/planners-note.md must exist');
  const contract = readFileSync(CONTRACT_PATH, 'utf8');
  const routerSrc = readFileSync(ROUTER_PATH, 'utf8');
  const serverSrc = readFileSync(SERVER_PATH, 'utf8');
  const cliSrc = readFileSync(CLI_PATH, 'utf8');
  const transportSrc = readFileSync(TRANSPORT_PATH, 'utf8');
  const backend = JSON.parse(readFileSync(BACKEND_PATH, 'utf8'));

  // 0. Both HTTP server and CLI command adapter delegate to shared router.mjs (single source of truth)
  assert.ok(serverSrc.includes("from './router.mjs'"), 'server.mjs must delegate business routes to ./router.mjs');
  assert.ok(cliSrc.includes("from './lib/router.mjs'"), 'planners-note.mjs must delegate command routes to ./lib/router.mjs');
  assert.equal(/\bconst ROUTES\s*=/.test(cliSrc), false, 'planners-note.mjs must not define a duplicate ROUTES table');

  // 1. Every HTTP route (transport shell routes in server.mjs + unified router HTTP_ROUTES) must be documented
  const httpRoutes = new Set(Object.keys(HTTP_ROUTES));
  for (const match of serverSrc.matchAll(/url\.pathname\s*===\s*'([^']+)'/g)) {
    httpRoutes.add(match[1]);
  }
  assert.ok(httpRoutes.size >= 18, `Expected >= 18 HTTP routes across server.mjs + router.mjs, found ${httpRoutes.size}`);
  assert.equal(httpRoutes.has('/api/cmdk'), false, 'Retired /api/cmdk must not exist in HTTP routes');
  for (const route of httpRoutes) {
    assert.ok(contract.includes(`\`${route}\``) || contract.includes(route),
      `HTTP route "${route}" is missing from contracts/planners-note.md`);
  }

  // Every documented `/api/...` route in contract must exist in HTTP routes
  for (const match of contract.matchAll(/`(\/api\/[a-z0-9/_-]+)`/g)) {
    assert.ok(httpRoutes.has(match[1]),
      `Documented HTTP route "${match[1]}" in contracts/planners-note.md does not exist in server.mjs / router.mjs`);
  }

  // Every frontend AppTransport route must exist in unified HTTP_ROUTES (and no retired cmdk)
  const sandbox = { globalThis: null, URLSearchParams };
  sandbox.globalThis = sandbox;
  runInNewContext(transportSrc, sandbox);
  const transportRoutes = sandbox.AppTransport?.ROUTES ?? {};
  assert.equal('cmdk' in transportRoutes, false, 'Retired cmdk must not exist in AppTransport.ROUTES');
  for (const [name, path] of Object.entries(transportRoutes)) {
    assert.ok(httpRoutes.has(path), `AppTransport route "${name}" -> "${path}" missing from unified HTTP_ROUTES`);
    assert.ok(COMMAND_ROUTE_NAMES.includes(name), `AppTransport route "${name}" missing from COMMAND_ROUTE_NAMES`);
  }

  // 2. Every SSE event broadcasted in server.mjs or emitted in router.mjs must be documented
  const sseEvents = new Set(['connected']);
  for (const match of serverSrc.matchAll(/broadcast\(\s*'([a-z0-9_]+)'/g)) {
    sseEvents.add(match[1]);
  }
  for (const match of serverSrc.matchAll(/\['[a-z0-9_.-]+',\s*'([a-z0-9_]+)'\]/g)) {
    sseEvents.add(match[1]);
  }
  for (const match of routerSrc.matchAll(/emit\?\.\(\s*'([a-z0-9_]+)'/g)) {
    if (match[1] !== 'doc_sha') sseEvents.add(match[1]);
  }
  for (const ev of sseEvents) {
    assert.ok(contract.includes(`\`${ev}\``), `SSE event "${ev}" missing from contracts/planners-note.md`);
  }

  // 3. Every command backend route in router.mjs must be bi-directionally synced with contracts/planners-note.md
  const commandRoutes = new Set(COMMAND_ROUTE_NAMES);
  assert.ok(commandRoutes.size >= 20, `Expected >= 20 command routes in router.mjs, found ${commandRoutes.size}`);
  assert.equal(commandRoutes.has('cmdk'), false, 'Retired cmdk must not exist in COMMAND_ROUTE_NAMES');
  const cmdLineMatch = contract.match(/- \*\*命令后端路由\*\*：([^\n]+)/);
  assert.ok(cmdLineMatch, 'Could not locate 命令后端路由 line in contracts/planners-note.md');
  const documentedCmdRoutes = new Set([...cmdLineMatch[1].matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]));
  for (const route of commandRoutes) {
    assert.ok(documentedCmdRoutes.has(route),
      `Command route "${route}" in router.mjs is missing from 命令后端路由 in contracts/planners-note.md`);
  }
  for (const route of documentedCmdRoutes) {
    assert.ok(commandRoutes.has(route),
      `Documented command route "${route}" in contracts/planners-note.md does not exist in router.mjs`);
  }

  // 4. MODEL_ONLY_ROUTES in router.mjs & planners-note.mjs must match review-backend.json
  const routerModelRoutes = [...ROUTER_MODEL_ONLY_ROUTES].sort();
  const cliModelRoutes = [...CLI_MODEL_ONLY_ROUTES].sort();
  assert.deepEqual(cliModelRoutes, routerModelRoutes,
    'planners-note.mjs MODEL_ONLY_ROUTES must match router.mjs MODEL_ONLY_ROUTES');
  assert.deepEqual([...backend.model_only_routes].sort(), routerModelRoutes,
    'review-backend.json model_only_routes must match MODEL_ONLY_ROUTES in router.mjs');
  assert.equal(backend.backend_id, 'planners-note/1');
  assert.deepEqual(backend.read_only_commands?.keys, ['route', 'op'],
    'review-backend.json read_only_commands.keys must cover route and op');
  for (const ro of ['open', 'doc', 'lease', 'heartbeat', 'suggestions', 'notes', 'tasks', 'history']) {
    assert.ok(backend.read_only_commands?.values?.includes(ro),
      `review-backend.json read_only_commands.values must include "${ro}"`);
  }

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
    'blobs/',
    'suggestions.json',
    'notes.json',
    'tasks.json',
    'lease.json',
    'presence.json',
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
    'planners-note-presence/1',
    'planners-note-history/1',
    'doc-assets/1',
    'review-surface/2.0.0',
  ]) {
    assert.ok(contract.includes(artifact), `Sidecar/contract "${artifact}" missing from contracts/planners-note.md`);
  }
});

test('SKILL.md, contracts/planners-note.md, and CLI --help stay synced on ADR-0018 semantics with zero retired cmdk sediment', () => {
  const skill = readFileSync(SKILL_PATH, 'utf8');
  const contract = readFileSync(CONTRACT_PATH, 'utf8');

  // 1. SKILL.md carries zero retired cmdk sediment, zero duplicate 核心机制 section,
  //    zero leaked internal storage filenames or browser-only routes, and covers all ADR-0018 operational triggers
  assert.equal(/\bcmdk\b/i.test(skill), false, 'SKILL.md must carry zero retired cmdk references');
  assert.equal(skill.includes('## 核心机制'), false, 'SKILL.md must not duplicate Playbook mechanics in a separate ## 核心机制 section');
  for (const leaked of ['lease.json', 'presence.json', 'note_update']) {
    assert.equal(skill.includes(leaked), false, `SKILL.md must not leak internal/browser-only detail "${leaked}" (belongs in contracts/planners-note.md)`);
  }
  for (const token of [
    '--mermaid',
    'mermaid_upgraded',
    'review_open',
    '会话租约（Session Lease）',
    '监听在线态（Waiter Presence）',
    'superseded',
    'pending',
    'claimed',
    'handled',
    '完成判据',
  ]) {
    assert.ok(skill.includes(token), `SKILL.md is missing required ADR-0018 guidance token: "${token}"`);
  }
  const criteriaCount = (skill.match(/完成判据/g) || []).length;
  assert.ok(criteriaCount >= 4, `Expected checkable 完成判据 on all >=4 playbook steps, found ${criteriaCount}`);

  // 2. contracts/planners-note.md covers internal layout, browser-only note_update, Mermaid upgrade,
  //    tiered lock, CAS baseline_missing (+ compare / version summaries), and mentions legacy cmdk at most once
  for (const token of [
    'mermaid_inlined',
    'mermaid_upgraded',
    'planners-note-mermaid',
    'note_update',
    'note_locked',
    'baseline_missing',
    'editor_summary',
    'disk_summary',
    'compare',
    'suggestion_ops',
    'session_id: null',
  ]) {
    assert.ok(contract.includes(token), `contracts/planners-note.md is missing "${token}"`);
  }
  const contractCmdkHits = contract.match(/\bcmdk\b/gi) || [];
  assert.ok(contractCmdkHits.length <= 1, `contracts/planners-note.md should mention legacy cmdk at most once (read-only tolerance), found ${contractCmdkHits.length}`);

  // 3. CLI USAGE & SUBCOMMAND_USAGE stay aligned with ADR-0018 (no dead --ttl or cmdk write sediment)
  assert.ok(USAGE.includes('--mermaid'), 'USAGE must include --mermaid');
  assert.ok(USAGE.includes('--session <id>'), 'USAGE must include --session <id>');
  assert.equal(USAGE.includes('--ttl'), false, 'USAGE must not advertise retired --ttl flag');
  assert.equal(SUBCOMMAND_USAGE.wait.includes('--ttl'), false, 'wait --help must not advertise retired --ttl flag');
  assert.ok(SUBCOMMAND_USAGE.surface.includes('--mermaid'), 'surface --help must mention --mermaid');
  assert.ok(SUBCOMMAND_USAGE.suggest.includes('mermaid_upgraded'), 'suggest --help must document mermaid_upgraded');
  assert.equal(/\bcmdk\b/i.test(SUBCOMMAND_USAGE.suggest), false, 'suggest --help must not advertise retired cmdk source');
  assert.equal(/\bcmdk\b/i.test(SUBCOMMAND_USAGE.tasks), false, 'tasks --help must not carry cmdk sediment');
  assert.ok(SUBCOMMAND_USAGE.tasks.includes('--session <id>'), 'tasks --help must document --take --session <id>');
});
