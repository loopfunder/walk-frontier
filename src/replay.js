// Spec 27B deterministic history replay for Walk Frontier.
// Empties the search space, replays accepted blocks in accepted_at order and
// removes withdrawn blocks at removed_at, guaranteeing an end state identical
// to the live index.
export function createReplay(index, timeline) {
  const acceptedMap = new Map((index?.accepted ?? []).map((u) => [u.id, u]));
  const allIds = new Set([
    ...(index?.accepted ?? []).map((u) => u.id),
    ...(index?.openSlots ?? []).map((s) => s.id),
  ]);

  const timed = (timeline?.items ?? []).filter(
    (row) => row && allIds.has(row.item_id) && Number.isFinite(Date.parse(row.accepted_at)),
  );
  const coveredCurrent = new Set(timed.filter((r) => !r.removed_at).map((r) => r.item_id));
  const undated = (index?.accepted ?? [])
    .filter((u) => !coveredCurrent.has(u.id))
    .map((u) => ({
      item_id: u.id,
      title: u.title,
      handle: u.author,
      accepted_at: null,
      removed_at: null,
    }));

  const former = new Set(timed.filter((r) => r.removed_at).map((r) => r.item_id));
  const steps = [];
  for (const item of [...undated, ...timed]) {
    steps.push({ item, date: item.accepted_at, remove: false });
    if (Number.isFinite(Date.parse(item.removed_at))) {
      steps.push({ item, date: item.removed_at, remove: true });
    }
  }

  const orderKey = (step) =>
    step.date ? Date.parse(step.date) : (former.has(step.item.item_id) ? Infinity : -Infinity);
  steps.sort((a, b) => orderKey(a) - orderKey(b) || a.item.item_id.localeCompare(b.item.item_id, 'en'));

  const length = steps.length;
  const durationMs = Math.min(40_000, length * 250);

  return {
    length,
    durationMs,
    truncated: Boolean(timeline?.truncated),
    steps,
    frame(position) {
      const stop = Math.max(0, Math.min(length, Math.floor(position)));
      if (stop === length) {
        return {
          accepted: index.accepted,
          count: index.accepted.length,
          walks: index.totals.walks,
          core_hours: index.totals.core_hours,
          date: steps[length - 1]?.date ?? null,
          last: steps[length - 1] ?? null,
          atEnd: true,
        };
      }
      const visible = new Map();
      for (let i = 0; i < stop; i++) {
        const { item, remove } = steps[i];
        if (!remove) visible.set(item.item_id, item);
        else if (visible.get(item.item_id) === item) visible.delete(item.item_id);
      }
      const accepted = [];
      let walks = 0n;
      let coreHours = 0;
      for (const [id, item] of visible) {
        const full = acceptedMap.get(id);
        if (full && !item.removed_at) {
          accepted.push({ ...full, author: item.handle || full.author });
          walks += BigInt(full.result.walks);
          coreHours += Number(full.core_hours || 0);
        }
      }
      return {
        accepted,
        count: accepted.length,
        walks: walks.toString(),
        core_hours: Math.round(coreHours * 1000) / 1000,
        date: steps[stop - 1]?.date ?? null,
        last: steps[stop - 1] ?? null,
        atEnd: false,
      };
    },
  };
}
