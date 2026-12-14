/**
 * Bounded sidecar version history (cap 50 snapshots) backed by the shared CAS blob pool.
 * Metadata files store canonical CAS SHA-256 references (<2 KB each) pointing into `blobs/<sha256>.md`.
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
  sha256,
  stateDirFor,
  statKeyOf,
} from './doc-io.mjs';

export const HISTORY_CONTRACT = 'planners-note-history/1';
export const MAX_HISTORY_SNAPSHOTS = 50;

const RECORD_ID_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{4}-[0-9a-f]{8}-[0-9a-f]{6}$/;
const RECORD_ID_HASH_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{4}-([0-9a-f]{8})-[0-9a-f]{6}$/;
const HASH_PREFIX_RE = /^[0-9a-f]{6,64}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const HISTORY_CACHE_MAX = 64;
const historyListCache = new Map();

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

function isValidRecordId(id) {
  return typeof id === 'string' && RECORD_ID_RE.test(id);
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
    preview: typeof record.preview === 'string' ? record.preview : '',
  };
}

function pruneOldSnapshots(dir, cap = MAX_HISTORY_SNAPSHOTS) {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.json') && isValidRecordId(name.slice(0, -'.json'.length)))
    .sort((a, b) => a.localeCompare(b));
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
  return metaOf(record, id);
}

function readJsonRecordById(docPath, id, { includeRaw = true } = {}) {
  if (!isValidRecordId(id)) fail('history_id', 'Invalid history version id');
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
    || 'raw' in record
  ) {
    fail('history_corrupt', `History version metadata invalid: ${path}`);
  }

  if (!includeRaw) {
    if (!hasBlob(docPath, record.sha256)) {
      fail('history_corrupt', `History blob missing for version: ${id}`);
    }
    return record;
  }

  let raw;
  try {
    raw = getBlob(docPath, record.sha256);
  } catch (err) {
    if (err?.code === 'cas_corrupt') {
      fail('history_corrupt', `History CAS blob digest mismatch: ${record.sha256}`);
    }
    throw err;
  }
  if (typeof raw !== 'string') {
    fail('history_corrupt', `History blob missing for version: ${id}`);
  }
  if (record.sha256 !== sha256(raw) || record.bytes !== Buffer.byteLength(raw)) {
    fail('history_corrupt', `History version digest/bytes mismatch: ${path}`);
  }
  return { ...record, raw };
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

  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!isValidRecordId(id)) continue;
    try {
      versions.push(metaOf(readJsonRecordById(docPath, id, { includeRaw: false }), id));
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

/** O(1) lookup by canonical version id or hash prefix (6..64 hex chars via filename hash segment). */
export function readVersion(docPath, idOrHashPrefix) {
  if (typeof idOrHashPrefix !== 'string' || !idOrHashPrefix.trim()) {
    fail('history_id', 'Invalid history version id or hash prefix');
  }
  const query = idOrHashPrefix.trim();
  const dir = historyDirFor(docPath);

  if (RECORD_ID_RE.test(query)) {
    return { id: query, ...readJsonRecordById(docPath, query, { includeRaw: true }) };
  }

  if (HASH_PREFIX_RE.test(query)) {
    if (!existsSync(dir)) fail('history_missing', `History version not found: ${query}`);
    const lower = query.toLowerCase();
    const prefix8 = lower.slice(0, 8);
    const names = readdirSync(dir);

    const candidates = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      const match = id.match(RECORD_ID_HASH_RE);
      if (match && match[1].startsWith(prefix8)) candidates.push(id);
    }

    candidates.sort().reverse();
    for (const id of candidates) {
      const record = readJsonRecordById(docPath, id, { includeRaw: true });
      if (record.sha256.startsWith(lower)) {
        return { id, ...record };
      }
    }

    fail('history_missing', `History version not found for hash prefix: ${query}`);
  }

  fail('history_id', 'Invalid history version id or hash prefix');
}
