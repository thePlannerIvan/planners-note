/**
 * Bounded sidecar version history (cap 50 snapshots).
 * Filenames include timestamp + monotonic seq + sha256 prefix for O(1) lookup.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWrite, sha256, stateDirFor } from './doc-io.mjs';

export const HISTORY_CONTRACT = 'planners-note-history/1';
export const MAX_HISTORY_SNAPSHOTS = 50;

const RECORD_ID_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{4}-[0-9a-f]{8}-[0-9a-f]{6}$/;
const HASH_PREFIX_RE = /^[0-9a-f]{6,64}$/i;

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
    preview: previewOf(record.raw),
  };
}

function pruneOldSnapshots(dir, cap = MAX_HISTORY_SNAPSHOTS) {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort(); // oldest first by timestamp + seq prefix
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
  const digest = sha256(raw);
  const nowMs = Date.now();
  const created = new Date(nowMs);
  const seq = nextSeqHex(nowMs);
  const id = `${created.toISOString().replace(/[:.]/g, '-')}-${seq}-${digest.slice(0, 8)}-${randomBytes(3).toString('hex')}`;
  const record = {
    contract: HISTORY_CONTRACT,
    doc: basename(resolve(docPath)),
    sha256: digest,
    bytes: Buffer.byteLength(raw),
    operation,
    archived_at: created.toISOString(),
    raw,
  };
  const dir = historyDirFor(docPath);
  mkdirSync(dir, { recursive: true });
  atomicWrite(join(dir, `${id}.json`), `${JSON.stringify(record, null, 2)}\n`);
  pruneOldSnapshots(dir, maxSnapshots);
  return metaOf(record, id);
}

function readRecordById(docPath, id) {
  if (typeof id !== 'string' || !RECORD_ID_RE.test(id)) fail('history_id', 'Invalid history version id');
  const path = join(historyDirFor(docPath), `${id}.json`);
  if (!existsSync(path)) fail('history_missing', `History version not found: ${id}`);
  let record;
  try {
    record = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail('history_corrupt', `History version is invalid JSON: ${path}`);
  }
  if (
    record?.contract !== HISTORY_CONTRACT
    || typeof record.raw !== 'string'
    || typeof record.sha256 !== 'string'
    || record.sha256 !== sha256(record.raw)
  ) {
    fail('history_corrupt', `History version digest mismatch: ${path}`);
  }
  if (record.doc !== basename(resolve(docPath)) || record.bytes !== Buffer.byteLength(record.raw)) {
    fail('history_corrupt', `History version document/bytes mismatch: ${path}`);
  }
  return record;
}

export function listVersions(docPath) {
  const dir = historyDirFor(docPath);
  if (!existsSync(dir)) return { versions: [], errors: [] };
  const versions = [];
  const errors = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    try {
      versions.push(metaOf(readRecordById(docPath, id), id));
    } catch (error) {
      errors.push({ id, error: error?.message ?? String(error) });
    }
  }
  versions.sort((left, right) => right.id.localeCompare(left.id));
  return { versions, errors };
}

/** O(1) lookup by exact version id or hash prefix (via filename hash segment). */
export function readVersion(docPath, idOrHashPrefix) {
  if (typeof idOrHashPrefix !== 'string' || !idOrHashPrefix.trim()) {
    fail('history_id', 'Invalid history version id or hash prefix');
  }
  const query = idOrHashPrefix.trim();
  if (RECORD_ID_RE.test(query)) {
    return { id: query, ...readRecordById(docPath, query) };
  }
  if (HASH_PREFIX_RE.test(query)) {
    const dir = historyDirFor(docPath);
    if (!existsSync(dir)) fail('history_missing', `History version not found: ${query}`);
    const prefix8 = query.slice(0, 8).toLowerCase();
    const candidates = readdirSync(dir)
      .filter((name) => name.endsWith('.json') && name.includes(`-${prefix8}-`))
      .sort()
      .reverse();
    for (const name of candidates) {
      const id = name.slice(0, -'.json'.length);
      const record = readRecordById(docPath, id);
      if (record.sha256.startsWith(query.toLowerCase())) {
        return { id, ...record };
      }
    }
    fail('history_missing', `History version not found for hash prefix: ${query}`);
  }
  fail('history_id', 'Invalid history version id or hash prefix');
}
