// Merging per-dataset metrics and detecting true figure changes. Zero dependencies.

// Fresh metrics replace everything from their dataset. For a failed dataset,
// the previous values are carried forward with stale: true.
export function merge(previous, fresh, failedDatasets) {
  const out = {};
  for (const [k, m] of Object.entries(previous)) {
    if (failedDatasets.has(m.dataset)) out[k] = { ...m, stale: true };
  }
  Object.assign(out, fresh);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

// True only when a figure was added/removed or its value, unit, or period changed.
// Metadata-only changes (stale marks, source_url, notes, period_type) still save
// to data.json without advancing `generated`.
export function figuresChanged(previous, next) {
  const prevKeys = Object.keys(previous || {});
  const nextKeys = Object.keys(next || {});
  if (prevKeys.length !== nextKeys.length) return true;
  for (const k of nextKeys) {
    const a = previous[k];
    const b = next[k];
    if (!a || !b) return true;
    if (a.value !== b.value || a.unit !== b.unit || a.period !== b.period || Boolean(a.disclosed === false) !== Boolean(b.disclosed === false)) return true;
  }
  return false;
}
