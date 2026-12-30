import { basename, join, resolve } from 'node:path';
import { readJsonCached, readJsonSafe, stateDirFor } from './doc-io.mjs';

export const QUEUE_CONTRACT = 'planners-note-queue/2';

export const queuePathFor = (docPath) => join(stateDirFor(docPath), 'queue.json');

function emptyQueueStore(docPath) {
  return {
    contract: QUEUE_CONTRACT,
    doc: basename(resolve(docPath)),
    notes: [],
    tasks: [],
    updated_at: null,
  };
}

function isValidQueueStore(data) {
  return Boolean(
    data
    && data.contract === QUEUE_CONTRACT
    && Array.isArray(data.notes)
    && Array.isArray(data.tasks),
  );
}

export function readQueueStore(file) {
  const data = readJsonSafe(queuePathFor(file), null);
  return isValidQueueStore(data) ? data : emptyQueueStore(file);
}

export function readQueueStoreCached(file) {
  const { sig, data } = readJsonCached(queuePathFor(file), null);
  if (isValidQueueStore(data)) {
    return { sig: sig ?? 'empty', store: data };
  }
  return { sig: 'missing', store: emptyQueueStore(file) };
}
