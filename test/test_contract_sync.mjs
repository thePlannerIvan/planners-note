import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import * as publicApi from '../scripts/api.mjs';
import {
  COMMAND_ROUTE_NAMES,
  HTTP_ROUTES,
  MODEL_ONLY_ROUTES as ROUTER_MODEL_ONLY_ROUTES,
  resolveRouteName,
  ROUTES,
} from '../scripts/lib/router.mjs';
import {
  MODEL_ONLY_ROUTES as CLI_MODEL_ONLY_ROUTES,
  SUBCOMMAND_USAGE,
  SURFACE_WATCH_FILES,
  USAGE,
} from '../scripts/planners-note.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKILL_PATH = join(ROOT, 'SKILL.md');
const README_PATH = join(ROOT, 'README.md');
const GLOSSARY_PATH = join(ROOT, 'GLOSSARY.md');
const EVALS_PATH = join(ROOT, 'evals', 'evals.json');
const CONTRACT_PATH = join(ROOT, 'contracts', 'planners-note.md');
const ROUTER_PATH = join(ROOT, 'scripts', 'lib', 'router.mjs');
const SERVER_PATH = join(ROOT, 'scripts', 'lib', 'server.mjs');
const CLI_PATH = join(ROOT, 'scripts', 'planners-note.mjs');
const COMMAND_WORKER_PATH = join(ROOT, 'scripts', 'lib', 'command-worker.mjs');
const TRANSPORT_PATH = join(ROOT, 'assets', 'app-transport.js');
const BACKEND_PATH = join(ROOT, 'review-backend.json');

const RETIRED_DOC_SYMBOL_RE = /(?:\b(?:validate-assets|doc-assets\/1|heartbeat|lease_expires_at|cmdk|acked_by_waiter|verifyHint|mermaid_inlined|mermaid_upgraded|planners-note-mermaid|reviewDock)\b|#reviewDock|(?<!dsh-)review-dock|--ttl\b|--mermaid\b|--dismiss-flags\b|notes\.json|tasks\.json|planners-note-notes\/1|planners-note-tasks\/1|核查方向|联网检索|一手来源)/i;

const FORBIDDEN_GLOSSARY_TERMS_RE = /(?:红字删除线|红色删除线|Storyline\s*工作台|核查工作台|文字工作台|提案编辑器|来源索引|(?<!来)源索引|样本账目|审计副本|审计底账|指标账本|审阅页|修订页|3\.37 MB|闸门|护栏|防线|工作稿|(?<!DSH )Review Dock)/;

const LOCAL_ABS_PATH_LEAK_RE = /(?:\/(?:Users|home)\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\)/;

function collectAuthoredSources(dir, relPrefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'showcase' || entry.name.startsWith('.')) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectAuthoredSources(full, rel));
    } else if (
      entry.isFile()
      && /\.(?:mjs|js|html|css)$/.test(entry.name)
      && !entry.name.endsWith('.bundle.js')
    ) {
      out.push(rel);
    }
  }
  return out.sort();
}

function findEscapingRelativeLinks(markdownText, relFilePosix) {
  const relParent = posix.dirname(relFilePosix);
  const baseParts = relParent === '.' ? [] : relParent.split('/').filter(Boolean);
  const escaping = [];
  let inFence = false;
  for (const [idx, line] of markdownText.split(/\r?\n/).entries()) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const stripped = line.replace(/`[^`]*`/g, '');
    for (const m of stripped.matchAll(/\]\(([^)]+)\)/g)) {
      const rawTarget = m[1].trim().split(/\s+(?=["'])/)[0].replace(/^<|>$/g, '');
      if (!rawTarget || /^(?:https?:|mailto:|data:|#)/i.test(rawTarget)) continue;
      const cleanTarget = rawTarget.split('#')[0].split('?')[0].trim();
      if (!cleanTarget.includes('..')) continue;
      const parts = [...baseParts];
      let escaped = false;
      for (const seg of cleanTarget.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          if (parts.length === 0) { escaped = true; break; }
          parts.pop();
        } else {
          parts.push(seg);
        }
      }
      if (escaped) escaping.push({ line: idx + 1, target: rawTarget });
    }
  }
  return escaping;
}

test('contracts/planners-note.md exists and stays synced with router.mjs, server.mjs, planners-note.mjs, app-transport.js, and review-backend.json', () => {
  assert.equal(existsSync(CONTRACT_PATH), true, 'contracts/planners-note.md must exist');
  const contract = readFileSync(CONTRACT_PATH, 'utf8');
  const routerSrc = readFileSync(ROUTER_PATH, 'utf8');
  const serverSrc = readFileSync(SERVER_PATH, 'utf8');
  const cliSrc = readFileSync(CLI_PATH, 'utf8');
  const workerSrc = readFileSync(COMMAND_WORKER_PATH, 'utf8');
  const transportSrc = readFileSync(TRANSPORT_PATH, 'utf8');
  const backend = JSON.parse(readFileSync(BACKEND_PATH, 'utf8'));

  // 0. Both HTTP server and CLI command adapter delegate to shared router.mjs (single source of truth)
  assert.ok(serverSrc.includes("from './router.mjs'"), 'server.mjs must delegate business routes to ./router.mjs');
  assert.ok(workerSrc.includes("from './router.mjs'"), 'command-worker.mjs must delegate command routes to ./router.mjs');
  assert.equal(/\bconst ROUTES\s*=/.test(workerSrc), false, 'command-worker.mjs must not define a duplicate ROUTES table');
  assert.ok(cliSrc.includes("from './lib/router.mjs'"), 'planners-note.mjs must delegate command routes to ./lib/router.mjs');
  assert.equal(/\bconst ROUTES\s*=/.test(cliSrc), false, 'planners-note.mjs must not define a duplicate ROUTES table');

  // 1. Every HTTP route (transport shell routes in server.mjs + unified router HTTP_ROUTES) must be documented
  const httpRoutes = new Set(Object.keys(HTTP_ROUTES));
  for (const match of serverSrc.matchAll(/url\.pathname\s*===\s*'([^']+)'/g)) {
    httpRoutes.add(match[1]);
  }
  assert.ok(httpRoutes.size >= 18, `Expected >= 18 HTTP routes across server.mjs + router.mjs, found ${httpRoutes.size}`);
  assert.equal(httpRoutes.has('/api/cmdk'), false, 'Retired /api/cmdk must not exist in HTTP routes');
  assert.equal(httpRoutes.has('/api/lease/heartbeat'), false, 'Retired /api/lease/heartbeat must not exist in HTTP routes');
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
  assert.equal('heartbeat' in transportRoutes, false, 'Retired heartbeat must not exist in AppTransport.ROUTES');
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
  assert.equal(commandRoutes.has('heartbeat'), false, 'Retired heartbeat must not exist in COMMAND_ROUTE_NAMES');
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
  assert.deepEqual(routerModelRoutes, ['claim', 'complete', 'suggest'],
    'MODEL_ONLY_ROUTES must remain strictly [claim, complete, suggest]');
  assert.equal(ROUTES.task_release?.requireLease, true, 'task_release must require active Session Lease');
  assert.equal(ROUTES.task_cancel?.requireLease, true, 'task_cancel must require active Session Lease');
  assert.equal(ROUTES.task_release?.mutating, true, 'task_release must be mutating');
  assert.equal(ROUTES.task_cancel?.mutating, true, 'task_cancel must be mutating');
  assert.deepEqual(
    SURFACE_WATCH_FILES,
    ['suggestions.json', 'queue.json', 'lease.json', 'head.json'],
    'DSH SURFACE_WATCH_FILES must watch unified queue.json',
  );
  assert.equal(backend.backend_id, 'planners-note/1');
  assert.deepEqual(backend.read_only_commands?.keys, ['route', 'op'],
    'review-backend.json read_only_commands.keys must cover route and op');
  assert.equal(backend.read_only_commands?.values?.includes('heartbeat'), false,
    'review-backend.json read_only_commands.values must NOT include retired heartbeat');
  const expectedReadOnlyRoutes = COMMAND_ROUTE_NAMES
    .filter((name) => {
      const canonical = resolveRouteName(name);
      return canonical && ROUTES[canonical].mutating === false;
    })
    .sort();
  assert.deepEqual(
    [...(backend.read_only_commands?.values ?? [])].sort(),
    expectedReadOnlyRoutes,
    'review-backend.json read_only_commands.values must stay bidirectionally synced with all non-mutating routes/aliases in router.mjs',
  );
  assert.ok(backend.read_only_commands.values.includes('mermaid_bundle'),
    'review-backend.json read_only_commands.values must include mermaid_bundle');

  // 5. Every CLI subcommand in handlers (planners-note.mjs) must be documented (and validate-assets is evicted)
  const handlersMatch = cliSrc.match(/const handlers = \{([\s\S]*?)\};/);
  assert.ok(handlersMatch, 'Could not locate handlers in planners-note.mjs');
  const subcommands = [...handlersMatch[1].matchAll(/['"]?([a-z-]+)['"]?\s*:/g)].map((m) => m[1]);
  assert.equal(subcommands.includes('validate-assets'), false, 'Evicted validate-assets must NOT be registered in CLI handlers');
  assert.equal('validate-assets' in SUBCOMMAND_USAGE, false, 'Evicted validate-assets must NOT exist in SUBCOMMAND_USAGE');
  for (const sub of subcommands) {
    assert.ok(contract.includes(`\`${sub}\``), `CLI subcommand "${sub}" missing from contracts/planners-note.md`);
  }

  // 6. Thin public ESM API seam (scripts/api.mjs) must be bidirectionally synced with contracts/planners-note.md
  const actualApiExports = Object.keys(publicApi).sort();
  assert.ok(actualApiExports.length >= 17, `Expected >= 17 public ESM exports in scripts/api.mjs, found ${actualApiExports.length}`);
  const esmSectionMatch = contract.match(/## \d+\.\s*薄公开 ESM 编程接缝（`scripts\/api\.mjs`）([\s\S]*?)(?=\n## |\s*$)/);
  assert.ok(esmSectionMatch, 'contracts/planners-note.md must contain a dedicated 薄公开 ESM 编程接缝（`scripts/api.mjs`） section');
  const esmBulletText = [...esmSectionMatch[1].matchAll(/^- \*\*[^*\n]+\*\*：([^\n]+)/gm)]
    .map((m) => m[1])
    .join('\n');
  assert.ok(esmBulletText.length > 0, '薄公开 ESM 编程接缝 section must list exported functions in bullet lines');
  const documentedApiExports = [...new Set(
    [...esmBulletText.matchAll(/`([a-z][A-Za-z0-9]+)`/g)].map((m) => m[1]),
  )].sort();
  assert.deepEqual(
    documentedApiExports,
    actualApiExports,
    'contracts/planners-note.md thin public ESM API exports must bidirectionally match scripts/api.mjs',
  );

  // 7. Sidecar files and contracts must be documented
  for (const artifact of [
    '.planners-note/<bucket>/',
    'binding.json',
    'review-surface.json',
    'head.json',
    'index.html',
    'baseline.json',
    'blobs/',
    'suggestions.json',
    'queue.json',
    'lease.json',
    'presence.json',
    'lease-history.json',
    'history/',
    'write.lock/',
    'planners-note/1',
    'planners-note-surface/1',
    'planners-note-head/1',
    'planners-note-suggestions/1',
    'planners-note-queue/2',
    'planners-note-baseline/1',
    'planners-note-lease/1',
    'planners-note-presence/1',
    'planners-note-history/1',
    'review-surface/2.0.0',
  ]) {
    assert.ok(contract.includes(artifact), `Sidecar/contract "${artifact}" missing from contracts/planners-note.md`);
  }
});

test('SKILL.md, contracts/planners-note.md, CLI --help, and all authored sources stay synced with v2.0 invariants and zero retired symbols', () => {
  const skill = readFileSync(SKILL_PATH, 'utf8');
  const contract = readFileSync(CONTRACT_PATH, 'utf8');

  // 1. SKILL.md carries zero retired symbols, zero leaked internal files, and zero editor fact-check policy
  assert.equal(RETIRED_DOC_SYMBOL_RE.test(skill), false, `SKILL.md contains retired or leaked symbol: ${skill.match(RETIRED_DOC_SYMBOL_RE)?.[0]}`);
  assert.equal(/tasks[^\n]*--complete[^\n]*--dismiss/i.test(skill), false, 'SKILL.md must not document retired tasks --complete --dismiss dialect');
  assert.equal(skill.includes('## 核心机制'), false, 'SKILL.md must not duplicate Playbook mechanics in a separate ## 核心机制 section');
  for (const leaked of ['lease.json', 'presence.json', 'note_update']) {
    assert.equal(skill.includes(leaked), false, `SKILL.md must not leak internal/browser-only detail "${leaked}" (belongs in contracts/planners-note.md)`);
  }
  for (const token of [
    '阿祖不看 TVC',
    '[demyth.info](https://demyth.info)',
    'review_open',
    '会话租约（Session Lease）',
    '监听在线态（Waiter Presence）',
    'superseded',
    'pending',
    'claimed',
    'handled',
    'resumed: true',
    '--release',
    '--cancel',
    '--all',
    '--file',
    '--json-stdin',
    '--dismiss',
    'partial',
    'rejected',
    'detail',
    'scripts/api.mjs',
    '完成判据',
  ]) {
    assert.ok(skill.includes(token), `SKILL.md is missing required v2.0 guidance token: "${token}"`);
  }
  const criteriaCount = (skill.match(/完成判据/g) || []).length;
  assert.ok(criteriaCount >= 4, `Expected checkable 完成判据 on all >=4 playbook steps, found ${criteriaCount}`);

  // 2. contracts/planners-note.md covers all v2.0 internals with zero retired symbols
  for (const token of [
    'read_only_commands',
    'mermaid_bundle',
    'note_update',
    'note_locked',
    'baseline_missing',
    'editor_summary',
    'disk_summary',
    'compare',
    'suggestion_ops',
    'session_id: null',
    'task_release',
    'task_cancel',
    '`detail`',
    'partial',
    'scripts/api.mjs',
  ]) {
    assert.ok(contract.includes(token), `contracts/planners-note.md is missing "${token}"`);
  }
  assert.equal(
    RETIRED_DOC_SYMBOL_RE.test(contract),
    false,
    `contracts/planners-note.md contains retired symbol: ${contract.match(RETIRED_DOC_SYMBOL_RE)?.[0]}`,
  );

  // 3. CLI USAGE & SUBCOMMAND_USAGE stay aligned with v2.0 and carry zero retired flags
  assert.equal(USAGE.includes('--mermaid'), false, 'USAGE must not advertise retired --mermaid flag');
  assert.equal(USAGE.includes('mermaid_upgraded'), false, 'USAGE must not mention retired mermaid_upgraded');
  assert.ok(USAGE.includes('--session <id>'), 'USAGE must include --session <id>');
  assert.ok(USAGE.includes('--release <id>'), 'USAGE must include --release <id>');
  assert.ok(USAGE.includes('--cancel <id>'), 'USAGE must include --cancel <id>');
  assert.ok(USAGE.includes('--all'), 'USAGE must include --all');
  assert.equal(USAGE.includes('--ttl'), false, 'USAGE must not advertise retired --ttl flag');
  assert.equal(USAGE.includes('validate-assets'), false, 'USAGE must not advertise evicted validate-assets');
  assert.equal(USAGE.includes('--dismiss-flags'), false, 'USAGE must not advertise retired --dismiss-flags');
  assert.equal(SUBCOMMAND_USAGE.wait.includes('--ttl'), false, 'wait --help must not advertise retired --ttl flag');
  assert.ok(SUBCOMMAND_USAGE.wait.includes('resumed: true'), 'wait --help must document same-session resumption');
  assert.equal(SUBCOMMAND_USAGE.surface.includes('--mermaid'), false, 'surface --help must not advertise retired --mermaid');
  assert.equal(SUBCOMMAND_USAGE.suggest.includes('mermaid_upgraded'), false, 'suggest --help must not document retired mermaid_upgraded');
  assert.ok(SUBCOMMAND_USAGE.suggest.includes('"detail"'), 'suggest --help must document neutral detail field');
  assert.ok(SUBCOMMAND_USAGE.suggest.includes('partial'), 'suggest --help must document partial-success exit code 3');
  assert.equal(SUBCOMMAND_USAGE.suggest.includes('verifyHint'), false, 'suggest --help must not advertise retired verifyHint');
  assert.equal(/\bcmdk\b/i.test(SUBCOMMAND_USAGE.suggest), false, 'suggest --help must not advertise retired cmdk source');
  assert.equal(/\bcmdk\b/i.test(SUBCOMMAND_USAGE.tasks), false, 'tasks --help must not carry cmdk sediment');
  assert.equal(SUBCOMMAND_USAGE.tasks.includes('--dismiss-flags'), false, 'tasks --help must not advertise retired --dismiss-flags');
  assert.ok(SUBCOMMAND_USAGE.tasks.includes('--session <id>'), 'tasks --help must document --take --session <id>');
  assert.ok(SUBCOMMAND_USAGE.tasks.includes('--all'), 'tasks --help must document --all');
  assert.ok(SUBCOMMAND_USAGE.tasks.includes('--release <id>'), 'tasks --help must document --release <id>');
  assert.ok(SUBCOMMAND_USAGE.tasks.includes('--cancel <id>'), 'tasks --help must document --cancel <id>');
  assert.ok(SUBCOMMAND_USAGE.tasks.includes('queue.json'), 'tasks --help must reference unified queue.json');

  // 4. Every authored source file under scripts/, editor-src/, and assets/ carries zero retired symbols
  const authoredSources = [
    ...collectAuthoredSources(join(ROOT, 'scripts'), 'scripts'),
    ...collectAuthoredSources(join(ROOT, 'editor-src'), 'editor-src'),
    ...collectAuthoredSources(join(ROOT, 'assets'), 'assets'),
  ];
  assert.ok(authoredSources.length >= 30, `Expected >= 30 authored source files, found ${authoredSources.length}`);
  const retiredCodeRe = /(?:\b(?:validate-assets|doc-assets\/1|validateAssetManifest|manifestPathFor|ASSET_CONTRACT|heartbeat|renewLease|lease_expires_at|ttlMs|cmdk|migrateLegacyHistoryToCas|SAFE_LEGACY_ID_RE|presenceMonitorTimer|syncPresenceMonitor|NOTES_CONTRACT|TASKS_CONTRACT|notesPathFor|tasksPathFor|acked_by_waiter|consumePendingWaiterTask|VALID_SOURCES|verifyHint|dismiss_flags|isInlineDismissDirective|hasMermaidFence|mermaid_inlined|mermaid_upgraded|planners-note-mermaid|maybeUpgradeSurfaceForMermaid|existingSurfaceHasMermaid|hasPendingMermaidSuggestion|isOfflineMermaidOmitted|createMermaidReloadFallback|reviewDock|lastReviewDockSig|renderReviewDock)\b|review-dock|--ttl|--mermaid|--dismiss-flags|notes\.json|tasks\.json|核查方向|(?:block|blk)\.type\s*===\s*['"]image['"])/i;
  for (const rel of authoredSources) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    assert.equal(
      retiredCodeRe.test(src),
      false,
      `${rel} still contains retired v1.x symbol: ${src.match(retiredCodeRe)?.[0]}`,
    );
  }
});

test('README.md, evals/evals.json, GLOSSARY.md, SKILL.md, and contracts/planners-note.md pass v2.0 sync, glossary, and public hygiene gates', () => {
  const readme = readFileSync(README_PATH, 'utf8');
  assert.match(readme, /\]\(TECHNICAL\.md\)/);
  const docs = readme + '\n' + readFileSync(join(ROOT, 'TECHNICAL.md'), 'utf8');
  const evalsRaw = readFileSync(EVALS_PATH, 'utf8');
  const evals = JSON.parse(evalsRaw);
  const glossary = readFileSync(GLOSSARY_PATH, 'utf8');
  const skill = readFileSync(SKILL_PATH, 'utf8');
  const contract = readFileSync(CONTRACT_PATH, 'utf8');

  // 1. README.md reflects v2.0 unified queue, thin ESM seam, lazy Mermaid, and recovery commands with canonical attribution
  for (const token of [
    '阿祖不看 TVC',
    '[demyth.info](https://demyth.info)',
    'queue.json',
    'planners-note-queue/2',
    'mermaid_bundle',
    'scripts/api.mjs',
    '--release',
    '--cancel',
    '--dismiss',
    '--all',
  ]) {
    assert.ok(docs.includes(token), `README.md is missing v2.0 token "${token}"`);
  }
  assert.equal(
    RETIRED_DOC_SYMBOL_RE.test(docs),
    false,
    `README.md contains retired symbol: ${docs.match(RETIRED_DOC_SYMBOL_RE)?.[0]}`,
  );

  // 2. evals/evals.json is structurally valid, covers v2.0 behaviors, and carries zero retired symbols
  assert.equal(evals.skill_name, 'planners-note');
  assert.ok(Array.isArray(evals.evals) && evals.evals.length >= 4, 'evals/evals.json must contain >= 4 eval cases');
  const ids = new Set();
  for (const item of evals.evals) {
    assert.equal(typeof item.id, 'string');
    assert.equal(ids.has(item.id), false, `Duplicate eval id "${item.id}"`);
    ids.add(item.id);
    assert.ok(typeof item.prompt === 'string' && item.prompt.trim().length > 0, `Eval "${item.id}" missing prompt`);
    assert.ok(
      typeof item.expected_behavior_change === 'string' && item.expected_behavior_change.trim().length > 0,
      `Eval "${item.id}" missing expected_behavior_change`,
    );
    assert.ok(Array.isArray(item.must_do) && item.must_do.length > 0, `Eval "${item.id}" must have non-empty must_do`);
    assert.ok(Array.isArray(item.must_not_do) && item.must_not_do.length > 0, `Eval "${item.id}" must have non-empty must_not_do`);
  }
  for (const token of ['detail', '--dismiss', 'partial', 'rejected', '--release', '--cancel']) {
    assert.ok(evalsRaw.includes(token), `evals/evals.json is missing v2.0 coverage token "${token}"`);
  }
  assert.equal(
    RETIRED_DOC_SYMBOL_RE.test(evalsRaw),
    false,
    `evals/evals.json contains retired or leaked symbol: ${evalsRaw.match(RETIRED_DOC_SYMBOL_RE)?.[0]}`,
  );

  // 3. Public hygiene + forbidden GLOSSARY _Avoid_ terms across all public docs (ignoring _Avoid_: lines inside GLOSSARY.md)
  const docFiles = [
    ['SKILL.md', skill],
    ['contracts/planners-note.md', contract],
    ['README.md', docs],
    ['GLOSSARY.md', glossary],
    ['evals/evals.json', evalsRaw],
  ];
  for (const [rel, text] of docFiles) {
    assert.equal(
      LOCAL_ABS_PATH_LEAK_RE.test(text),
      false,
      `${rel} leaks local absolute user path: ${text.match(LOCAL_ABS_PATH_LEAK_RE)?.[0]}`,
    );
    const linesToCheck = rel === 'GLOSSARY.md'
      ? text.split(/\r?\n/).filter((line) => !line.trimStart().startsWith('_Avoid_:')).join('\n')
      : text;
    assert.equal(
      FORBIDDEN_GLOSSARY_TERMS_RE.test(linesToCheck),
      false,
      `${rel} contains forbidden GLOSSARY _Avoid_ term: ${linesToCheck.match(FORBIDDEN_GLOSSARY_TERMS_RE)?.[0]}`,
    );
    if (rel.endsWith('.md')) {
      const escaping = findEscapingRelativeLinks(text, rel);
      assert.deepEqual(
        escaping,
        [],
        `${rel} contains relative Markdown link(s) escaping skill root: ${JSON.stringify(escaping)}`,
      );
    }
  }
});
