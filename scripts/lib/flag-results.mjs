import { isDeepStrictEqual } from 'node:util';
import { resolveExactAnchor } from './sidecar-anchor.mjs';

function claimedFlag(ctx, taskId, flag) {
  const task = ctx.tasks.find(t => t.id === taskId && t.kind === 'flag_verify' && t.status === 'claimed');
  const item = task?.items.find(i => i.suggestion_id === flag?.id);
  if (!item || flag.kind !== 'flag' || flag.status !== 'checked' || !isDeepStrictEqual(flag.anchor, item.anchor)) {
    return { code: 'flag_task', message: 'Expected a checked flag belonging to the claimed task' };
  }
  if (task.session_id && ctx.lease.bound && ctx.lease.session_id !== task.session_id) {
    return { code: 'session_superseded', message: 'The session owning this task has been replaced' };
  }
  return resolveExactAnchor(ctx.raw, item.anchor, ctx.parsed);
}

function overlaps(a, b) {
  return a.status === 'resolved' && b.status === 'resolved' && a.from < b.to && b.from < a.to;
}

const invalidRevision = { code: 'flag_revision', message: 'Expected a matching, located revision for this flag and task' };

export function linkRevision(ctx, flagId, { record, resolved, explicitId }) {
  if (record.kind !== 'replace' || !record.task_id || typeof flagId !== 'string' || !flagId.trim()) return invalidRevision;
  const flag = ctx.suggestions.find(s => s.id === flagId);
  const pos = claimedFlag(ctx, record.task_id, flag);
  if (pos.code) return pos;
  if (!overlaps(pos, resolved)) return invalidRevision;
  const existing = ctx.suggestions.find(s => s.flag_id === flagId && s.task_id === record.task_id);
  if (existing) {
    const hit = resolveExactAnchor(ctx.raw, existing.anchor, ctx.parsed);
    if (existing.status !== 'pending' || (explicitId && explicitId !== existing.id)
      || hit.from !== resolved.from || hit.to !== resolved.to || existing.replacement !== record.replacement) return invalidRevision;
    return { existing: { ...existing, resolved: hit } };
  }
  if (ctx.suggestions.some(s => s.id === record.id)) return invalidRevision;
  record.flag_id = flagId;
  ctx.newRevisions.add(record.id);
}

export function recordFlagResult(ctx, entry, target, nowIso) {
  const { flag_id, task_id, reason, revision_id } = entry ?? {};
  if (![flag_id, task_id, reason].every(v => typeof v === 'string' && v.trim())
    || (revision_id !== undefined && (target !== 'dismiss' || typeof revision_id !== 'string' || !revision_id.trim()))
    || Object.keys(entry).some(key => !['flag_id', 'task_id', 'reason', 'revision_id'].includes(key))) {
    return { code: 'flag_result', message: 'Expected flag_id, task_id and reason' };
  }
  const outcome = revision_id ? 'revision' : target === 'dismiss' ? 'verified' : 'unresolved';
  const result = { flag_id, task_id, reason, outcome };
  if (revision_id) result.revision_id = revision_id;
  const flag = ctx.suggestions.find(s => s.id === flag_id);
  const prior = flag?.flag_results?.find(r => r.task_id === task_id);
  if (prior) return isDeepStrictEqual(prior, result) ? prior
    : { code: 'flag_conflict', message: 'A different outcome already exists for this flag and task' };

  const pos = claimedFlag(ctx, task_id, flag);
  if (pos.code) return pos;
  if (outcome === 'verified' && (ctx.linkedRequests.has(flag_id)
    || ctx.suggestions.some(s => s.task_id === task_id && s.flag_id === flag_id))) return invalidRevision;
  if (outcome === 'verified' && pos.status !== 'resolved') {
    return { code: 'suggestion_stale', message: 'The original flag is no longer uniquely located' };
  }
  if (revision_id) {
    const revision = ctx.suggestions.find(s => s.id === revision_id);
    if (ctx.newRevisions.has(revision_id) || revision?.kind !== 'replace' || revision.task_id !== task_id || revision.flag_id !== flag_id
      || revision.status !== 'pending' || !overlaps(pos, resolveExactAnchor(ctx.raw, revision.anchor, ctx.parsed))) {
      return invalidRevision;
    }
  }
  (flag.flag_results ??= []).push(result);
  if (target === 'dismiss') flag.status = 'dismissed';
  flag.updated_at = nowIso;
  return result;
}
