/**
 * Bounded sidecar version history (cap 50 snapshots) backed by the shared CAS blob pool.
 * Metadata files store SHA-256 references (<2 KB each) with seamless backward-compatible
 * reading of legacy inline `<id>.json`, `<id>.md`, and `index.json` snapshots.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import {
  atomicWrite,
  blobsDirFor,
  getBlob,
  hasBlob,
  putBlob,
  readJsonSafe,
  sha256,
  stateDirFor,
  statKeyOf,
} from './doc-io.mjs';

export const HISTORY_CONTRACT = 'planners-note-history/1';
export const MAX_HISTORY_SNAPSHOTS = 50;

const RECORD_ID_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{4}-[0-9a-f]{8}-[0-9a-f]{6}$/;
const RECORD_ID_HASH_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{4}-([0-9a-f]{8})-[0-9a-f]{6}$/;
const SAFE_LEGACY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HASH_PREFIX_RE = /^[0-9a-f]{6,64}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const HISTORY_CACHE_MAX = 64;
const historyListCache = new Map();
const migratedHistoryDirSig = new Map();

function touchCache(map, key, value, max = HISTORY_CACHE_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function statDirKey(dirPath) {
  try {
    const st = statSync(dirPath, { bigint: true });
    if (!st.isDirectory()) return null;
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return null;
  }
}

function isValidRecordId(id, allowLegacy = false) {
  if (typeof id !== 'string' || !id || id === 'index' || id.includes('..')) return false;
  if (RECORD_ID_RE.test(id)) return true;
  return Boolean(allowLegacy && SAFE_LEGACY_ID_RE.test(id));
}

function cloneHistoryListResult(result) {
  return {
    versions: result.versions.map((v) => ({ ...v })),
    errors: result.errors.map((e) => ({ ...e })),
  };
}

function buildHistoryDirSignature(docPath, dir, names) {
  const dirSig = statDirKey(dir);
  if (!dirSig) return null;
  const blobsSig = statDirKey(blobsDirFor(docPath)) ?? 'none';
  const entrySigs = names.map((name) => `${name}:${statKeyOf(join(dir, name)) ?? ''}`);
  return `${dirSig}|${blobsSig}|${entrySigs.join(',')}`;
}

const fail = (code, message) => {
  throw Object.assign(Error(message), { code });
};

let lastMs = 0;
let seqInMs = 0;
function nextSeqHex(nowMs) {
  if (nowMs === lastMs) {
    seqInMs = (seqInMs + 1) & 0xffff;
  } else {
    lastMs = nowMs;
    seqInMs = 0;
  }
  return seqInMs.toString(16).padStart(4, '0');
}

export function historyDirFor(docPath) {
  return join(stateDirFor(docPath), 'history');
}

function previewOf(raw) {
  const lines = String(raw).split('\n');
  let start = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
    if (end > 0) start = end + 1;
  }
  const body = lines.slice(start);
  const line = body.find((value) => value.trim() && !/^#{1,6}(?:\s|$)/.test(value))
    ?? body.find((value) => value.trim())
    ?? '';
  return line.replace(/^#+\s*/, '').replace(/\s+/g, ' ').slice(0, 80);
}

function metaOf(record, id) {
  return {
    id,
    sha256: record.sha256,
    bytes: record.bytes,
    operation: record.operation,
    archived_at: record.archived_at,
    preview: typeof record.preview === 'string'
      ? record.preview
      : (typeof record.raw === 'string' ? previewOf(record.raw) : ''),
  };
}

function slimRecordOf(record, expectedDoc) {
  return {
    contract: HISTORY_CONTRACT,
    doc: expectedDoc,
    sha256: record.sha256,
    bytes: record.bytes,
    operation: typeof record.operation === 'string' ? record.operation : 'legacy',
    archived_at: record.archived_at,
    preview: typeof record.preview === 'string'
      ? record.preview
      : (typeof record.raw === 'string' ? previewOf(record.raw) : ''),
  };
}

function migrateLegacyHistoryToCas(docPath, dir) {
  const dirKey = statDirKey(dir);
  if (!dirKey) return;
  if (migratedHistoryDirSig.get(dir) === dirKey) return;

  const expectedDoc = basename(resolve(docPath));
  const names = readdirSync(dir);
  const seenIds = new Set();

  // 1. Migrate legacy inline <id>.json files (stripping inline `raw` after writing CAS blob)
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'index.json') continue;
    const id = name.slice(0, -'.json'.length);
    seenIds.add(id);
    if (!isValidRecordId(id, true)) continue;
    const filePath = join(dir, name);
    const record = readJsonSafe(filePath, null);
    if (!record || typeof record !== 'object') continue;
    if (
      typeof record.raw === 'string'
      && record.contract === HISTORY_CONTRACT
      && record.doc === expectedDoc
      && typeof record.sha256 === 'string'
      && SHA256_HEX_RE.test(record.sha256)
      && record.sha256 === sha256(record.raw)
      && record.bytes === Buffer.byteLength(record.raw)
    ) {
      putBlob(docPath, record.raw);
      atomicWrite(filePath, `${JSON.stringify(slimRecordOf(record, expectedDoc))}\n`);
      const pairedMd = join(dir, `${id}.md`);
      if (existsSync(pairedMd)) {
        try { unlinkSync(pairedMd); } catch { /* ignore */ }
      }
    }
  }

  // 2. Migrate legacy history/index.json entries into CAS + slim <id>.json metadata
  const indexPath = join(dir, 'index.json');
  if (existsSync(indexPath)) {
    const legacyIndex = readLegacyIndexMap(dir);
    let allMigrated = true;
    for (const [id, entry] of legacyIndex) {
      const legacyMdPath = entry?.file ? join(dir, basename(entry.file)) : join(dir, `${id}.md`);
      if (seenIds.has(id)) {
        if (existsSync(legacyMdPath)) {
          try { unlinkSync(legacyMdPath); } catch { /* ignore */ }
        }
        continue;
      }
      if (!isValidRecordId(id, true)) {
        allMigrated = false;
        continue;
      }
      try {
        const rec = readLegacyEntryRecord(docPath, dir, id, entry);
        putBlob(docPath, rec.raw);
        atomicWrite(join(dir, `${id}.json`), `${JSON.stringify(slimRecordOf(rec, expectedDoc))}\n`);
        seenIds.add(id);
        if (existsSync(legacyMdPath)) {
          try { unlinkSync(legacyMdPath); } catch { /* ignore */ }
        }
      } catch {
        allMigrated = false;
      }
    }
    if (allMigrated) {
      try { unlinkSync(indexPath); } catch { /* ignore */ }
    }
  }

  // 3. Migrate standalone legacy <id>.md files into CAS + slim <id>.json metadata
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const id = name.slice(0, -'.md'.length);
    const mdPath = join(dir, name);
    if (seenIds.has(id) || !existsSync(mdPath) || !isValidRecordId(id, true)) continue;
    try {
      const rec = readLegacyEntryRecord(docPath, dir, id, null);
      putBlob(docPath, rec.raw);
      atomicWrite(join(dir, `${id}.json`), `${JSON.stringify(slimRecordOf(rec, expectedDoc))}\n`);
      seenIds.add(id);
      try { unlinkSync(mdPath); } catch { /* ignore */ }
    } catch {
      /* leave unreadable legacy .md untouched */
    }
  }
}

function pruneOldSnapshots(dir, cap = MAX_HISTORY_SNAPSHOTS) {
  const files = readdirSync(dir)
    .filter((name) => {
      if (!name.endsWith('.json') || name === 'index.json') return false;
      return isValidRecordId(name.slice(0, -'.json'.length), true);
    })
    .sort((a, b) => {
      const aStd = RECORD_ID_RE.test(a.slice(0, -'.json'.length));
      const bStd = RECORD_ID_RE.test(b.slice(0, -'.json'.length));
      if (aStd !== bStd) return aStd ? 1 : -1; // prune non-timestamped legacy snapshots before newer standard ones
      return a.localeCompare(b);
    });
  const excess = files.length - cap;
  for (let i = 0; i < excess; i += 1) {
    try {
      unlinkSync(join(dir, files[i]));
    } catch {
      /* ignore concurrent removal */
    }
  }
}

export function archiveVersion(docPath, { raw, operation = 'write', maxSnapshots = MAX_HISTORY_SNAPSHOTS } = {}) {
  if (typeof raw !== 'string' || raw === '') return null;
  const dir = historyDirFor(docPath);
  mkdirSync(dir, { recursive: true });
  migrateLegacyHistoryToCas(docPath, dir);

  const { sha256: digest, bytes } = putBlob(docPath, raw);
  const nowMs = Date.now();
  const created = new Date(nowMs);
  const seq = nextSeqHex(nowMs);
  const id = `${created.toISOString().replace(/[:.]/g, '-')}-${seq}-${digest.slice(0, 8)}-${randomBytes(3).toString('hex')}`;
  const record = {
    contract: HISTORY_CONTRACT,
    doc: basename(resolve(docPath)),
    sha256: digest,
    bytes,
    operation,
    archived_at: created.toISOString(),
    preview: previewOf(raw),
  };
  atomicWrite(join(dir, `${id}.json`), `${JSON.stringify(record)}\n`);
  pruneOldSnapshots(dir, maxSnapshots);
  historyListCache.delete(dir);
  const postKey = statDirKey(dir);
  if (postKey) touchCache(migratedHistoryDirSig, dir, postKey);
  return metaOf(record, id);
}

function readLegacyIndexMap(dir) {
  const idxPath = join(dir, 'index.json');
  const map = new Map();
  if (!existsSync(idxPath)) return map;
  const parsed = readJsonSafe(idxPath, null);
  const list = Array.isArray(parsed?.versions)
    ? parsed.versions
    : (Array.isArray(parsed?.entries) ? parsed.entries : []);
  for (const entry of list) {
    if (entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.trim()) {
      map.set(entry.id.trim(), entry);
    }
  }
  return map;
}

function resolveRawForEntry(docPath, dir, id, entry) {
  if (typeof entry.raw === 'string') return entry.raw;
  if (typeof entry.sha256 === 'string' && SHA256_HEX_RE.test(entry.sha256)) {
    try {
      const fromCas = getBlob(docPath, entry.sha256);
      if (typeof fromCas === 'string') return fromCas;
    } catch (err) {
      if (err?.code === 'cas_corrupt') {
        fail('history_corrupt', `History CAS blob digest mismatch: ${entry.sha256}`);
      }
      throw err;
    }
  }
  const mdName = typeof entry.file === 'string' && entry.file ? basename(entry.file) : `${id}.md`;
  const mdPath = join(dir, mdName);
  if (existsSync(mdPath)) {
    return readFileSync(mdPath, 'utf8');
  }
  return null;
}

function readJsonRecordById(docPath, id, { includeRaw = true, allowLegacyId = false } = {}) {
  if (!isValidRecordId(id, allowLegacyId)) fail('history_id', 'Invalid history version id');
  const dir = historyDirFor(docPath);
  const path = join(dir, `${id}.json`);
  if (!existsSync(path)) fail('history_missing', `History version not found: ${id}`);
  let record;
  try {
    record = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail('history_corrupt', `History version is invalid JSON: ${path}`);
  }
  const expectedDoc = basename(resolve(docPath));
  if (
    record?.contract !== HISTORY_CONTRACT
    || typeof record.sha256 !== 'string'
    || !SHA256_HEX_RE.test(record.sha256)
    || record.doc !== expectedDoc
    || !Number.isInteger(record.bytes)
    || record.bytes < 0
  ) {
    fail('history_corrupt', `History version metadata invalid: ${path}`);
  }

  // Legacy inline JSON format
  if (typeof record.raw === 'string') {
    if (record.sha256 !== sha256(record.raw) || record.bytes !== Buffer.byteLength(record.raw)) {
      fail('history_corrupt', `History version digest/bytes mismatch: ${path}`);
    }
    return record;
  }

  // CAS-backed metadata JSON (or legacy paired <id>.md)
  if (!includeRaw) {
    if (!hasBlob(docPath, record.sha256) && !existsSync(join(dir, `${id}.md`))) {
      fail('history_corrupt', `History blob missing for version: ${id}`);
    }
    return record;
  }

  const raw = resolveRawForEntry(docPath, dir, id, record);
  if (typeof raw !== 'string') {
    fail('history_corrupt', `History blob missing for version: ${id}`);
  }
  if (record.sha256 !== sha256(raw) || record.bytes !== Buffer.byteLength(raw)) {
    fail('history_corrupt', `History version digest/bytes mismatch: ${path}`);
  }
  return { ...record, raw };
}

function readLegacyEntryRecord(docPath, dir, id, entry = null) {
  const mdPath = entry?.file ? join(dir, basename(entry.file)) : join(dir, `${id}.md`);
  const raw = entry ? resolveRawForEntry(docPath, dir, id, entry) : (existsSync(mdPath) ? readFileSync(mdPath, 'utf8') : null);
  if (typeof raw !== 'string') {
    fail('history_missing', `History version not found: ${id}`);
  }
  const digest = sha256(raw);
  const bytes = Buffer.byteLength(raw);
  if (entry?.sha256 && entry.sha256 !== digest) {
    fail('history_corrupt', `Legacy history digest mismatch: ${id}`);
  }
  const archivedAt = typeof entry?.archived_at === 'string'
    ? entry.archived_at
    : (existsSync(mdPath) ? statSync(mdPath).mtime.toISOString() : new Date().toISOString());
  return {
    contract: HISTORY_CONTRACT,
    doc: basename(resolve(docPath)),
    sha256: digest,
    bytes,
    operation: typeof entry?.operation === 'string' ? entry.operation : 'legacy',
    archived_at: archivedAt,
    preview: typeof entry?.preview === 'string' ? entry.preview : previewOf(raw),
    raw,
  };
}

export function listVersions(docPath) {
  const dir = historyDirFor(docPath);
  if (!existsSync(dir)) {
    historyListCache.delete(dir);
    return { versions: [], errors: [] };
  }
  const names = readdirSync(dir).sort();
  const sig = buildHistoryDirSignature(docPath, dir, names);
  if (sig) {
    const cached = historyListCache.get(dir);
    if (cached && cached.sig === sig) {
      touchCache(historyListCache, dir, cached);
      return cloneHistoryListResult(cached.result);
    }
  }

  const versions = [];
  const errors = [];
  const seenIds = new Set();
  const legacyIndex = readLegacyIndexMap(dir);

  // 1. Primary per-snapshot <id>.json files (CAS metadata, migrated legacy, or legacy inline JSON)
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'index.json') continue;
    const id = name.slice(0, -'.json'.length);
    seenIds.add(id);
    try {
      versions.push(metaOf(readJsonRecordById(docPath, id, { includeRaw: false, allowLegacyId: true }), id));
    } catch (error) {
      errors.push({ id, error: error?.message ?? String(error) });
    }
  }

  // 2. Legacy index.json entries not already represented by <id>.json
  for (const [id, entry] of legacyIndex) {
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    try {
      versions.push(metaOf(readLegacyEntryRecord(docPath, dir, id, entry), id));
    } catch (error) {
      errors.push({ id, error: error?.message ?? String(error) });
    }
  }

  // 3. Standalone legacy history/<id>.md files not already represented
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const id = name.slice(0, -'.md'.length);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    try {
      versions.push(metaOf(readLegacyEntryRecord(docPath, dir, id, null), id));
    } catch (error) {
      errors.push({ id, error: error?.message ?? String(error) });
    }
  }

  versions.sort((left, right) => right.id.localeCompare(left.id));
  const result = { versions, errors };
  if (sig) {
    touchCache(historyListCache, dir, { sig, result });
  }
  return cloneHistoryListResult(result);
}

/** O(1) lookup by exact version id or hash prefix (6..64 hex chars via filename hash segment + legacy fallbacks). */
export function readVersion(docPath, idOrHashPrefix) {
  if (typeof idOrHashPrefix !== 'string' || !idOrHashPrefix.trim()) {
    fail('history_id', 'Invalid history version id or hash prefix');
  }
  const query = idOrHashPrefix.trim();
  const dir = historyDirFor(docPath);

  if (RECORD_ID_RE.test(query)) {
    const jsonPath = join(dir, `${query}.json`);
    if (existsSync(jsonPath)) {
      return { id: query, ...readJsonRecordById(docPath, query, { includeRaw: true }) };
    }
    if (existsSync(dir)) {
      const legacyIndex = readLegacyIndexMap(dir);
      if (legacyIndex.has(query)) {
        return { id: query, ...readLegacyEntryRecord(docPath, dir, query, legacyIndex.get(query)) };
      }
      if (existsSync(join(dir, `${query}.md`))) {
        return { id: query, ...readLegacyEntryRecord(docPath, dir, query, null) };
      }
    }
    fail('history_missing', `History version not found: ${query}`);
  }

  if (HASH_PREFIX_RE.test(query)) {
    if (!existsSync(dir)) fail('history_missing', `History version not found: ${query}`);
    const lower = query.toLowerCase();
    const prefix8 = lower.slice(0, 8);
    const names = readdirSync(dir);

    const stdCandidates = [];
    const legacyJsonCandidates = [];
    for (const name of names) {
      if (!name.endsWith('.json') || name === 'index.json') continue;
      const id = name.slice(0, -'.json'.length);
      const match = id.match(RECORD_ID_HASH_RE);
      if (match) {
        if (match[1].startsWith(prefix8)) stdCandidates.push(id);
      } else if (isValidRecordId(id, true)) {
        legacyJsonCandidates.push(id);
      }
    }

    stdCandidates.sort().reverse();
    for (const id of stdCandidates) {
      const record = readJsonRecordById(docPath, id, { includeRaw: true });
      if (record.sha256.startsWith(lower)) {
        return { id, ...record };
      }
    }

    legacyJsonCandidates.sort().reverse();
    for (const id of legacyJsonCandidates) {
      const meta = readJsonRecordById(docPath, id, { includeRaw: false, allowLegacyId: true });
      if (meta.sha256.startsWith(lower)) {
        const record = readJsonRecordById(docPath, id, { includeRaw: true, allowLegacyId: true });
        return { id, ...record };
      }
    }

    // Legacy index.json & standalone .md fallback
    const legacyIndex = readLegacyIndexMap(dir);
    for (const [id, entry] of [...legacyIndex.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
      const sha = typeof entry.sha256 === 'string' ? entry.sha256.toLowerCase() : '';
      if (!sha || sha.startsWith(lower)) {
        const record = readLegacyEntryRecord(docPath, dir, id, entry);
        if (record.sha256.startsWith(lower)) return { id, ...record };
      }
    }
    const mdCandidates = names.filter((name) => name.endsWith('.md')).sort().reverse();
    for (const name of mdCandidates) {
      const id = name.slice(0, -'.md'.length);
      const record = readLegacyEntryRecord(docPath, dir, id, null);
      if (record.sha256.startsWith(lower)) return { id, ...record };
    }

    fail('history_missing', `History version not found for hash prefix: ${query}`);
  }

  // Also check migrated or unmigrated non-standard legacy snapshot id if present
  if (existsSync(dir)) {
    if (isValidRecordId(query, true) && existsSync(join(dir, `${query}.json`))) {
      return { id: query, ...readJsonRecordById(docPath, query, { includeRaw: true, allowLegacyId: true }) };
    }
    const legacyIndex = readLegacyIndexMap(dir);
    if (legacyIndex.has(query)) {
      return { id: query, ...readLegacyEntryRecord(docPath, dir, query, legacyIndex.get(query)) };
    }
    if (isValidRecordId(query, true) && existsSync(join(dir, `${query}.md`))) {
      return { id: query, ...readLegacyEntryRecord(docPath, dir, query, null) };
    }
  }

  fail('history_id', 'Invalid history version id or hash prefix');
}
