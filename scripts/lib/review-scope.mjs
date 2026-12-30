// Check the whole queue before intersecting it with the author's selection.
// A contained range must not hide its parent's collision with the next range.
export function overlappingIds(ranges) {
  const overlaps = new Set();
  let furthest = null;
  for (const item of ranges.sort((a, b) => a.from - b.from || a.to - b.to)) {
    const sameInsertion = item.from === item.to && furthest?.from === item.from && furthest.to === item.to;
    if (furthest && (item.from < furthest.to || sameInsertion)) {
      overlaps.add(item.id);
      overlaps.add(furthest.id);
    }
    if (!furthest || item.to >= furthest.to) furthest = item;
  }
  return overlaps;
}

export function isReviewable(suggestion) {
  return suggestion.kind === 'replace' && suggestion.status === 'pending' && suggestion.source !== 'external';
}

export function activeFlagTasks(tasks) {
  const active = new Map();
  for (const task of tasks) {
    if (task.kind !== 'flag_verify' || !['pending', 'claimed'].includes(task.status)) continue;
    for (const item of task.items) active.set(item.suggestion_id, task);
  }
  return active;
}
