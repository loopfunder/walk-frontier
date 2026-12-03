// Spec 27B live state machine for Walk Frontier.
// Polls desk activity every 15 s while visible, backs off on errors, and falls
// back silently to polling the site's own published units/index.json when offline.
import { loadIndex, readActivity } from './data.js';

export const POLL_INTERVAL_MS = 15_000;
const LIVE_STATES = new Set(['claimed', 'submitted', 'checked', 'agreeing']);

export class LiveFrontier {
  index = null;
  cursor = null;
  live = new Map();
  events = [];
  accepted = new Map();
  removed = new Map();
  fresh = new Set();
  retryAt = 0;
  failures = 0;
  deskOnline = false;

  applyActivity(reply) {
    if (!reply || typeof reply !== 'object') return;
    if (typeof reply.cursor === 'string') this.cursor = reply.cursor;
    const liveRows = Array.isArray(reply.live) ? reply.live : [];
    this.live = new Map(
      liveRows
        .filter((row) => row && typeof row.item_id === 'string' && LIVE_STATES.has(row.state))
        .map((row) => [row.item_id, row]),
    );

    const seen = new Map(this.events.map((e) => [e.seq, e]));
    const incoming = Array.isArray(reply.events) ? reply.events : [];
    for (const ev of incoming) {
      if (!ev || seen.has(ev.seq)) continue;
      seen.set(ev.seq, ev);
      if (ev.kind === 'accepted') {
        this.removed.delete(ev.item_id);
        this.accepted.set(ev.item_id, ev);
        this.fresh.add(ev.item_id);
      } else if (ev.kind === 'removed') {
        const currentDigest = this.index?.accepted?.find((u) => u.id === ev.item_id)?.digest ?? null;
        this.removed.set(ev.item_id, currentDigest);
        this.accepted.delete(ev.item_id);
        this.fresh.delete(ev.item_id);
      } else if (ev.kind === 'released' || ev.kind === 'rejected') {
        this.live.delete(ev.item_id);
      }
    }
    this.events = [...seen.values()].slice(-200);
    this.deskOnline = true;
  }

  applyIndex(index, now = Date.now()) {
    const prevAccepted = new Map((this.index?.accepted ?? []).map((u) => [u.id, u]));
    const nextAccepted = new Map((index?.accepted ?? []).map((u) => [u.id, u]));

    for (const [id, oldDigest] of this.removed) {
      if (!nextAccepted.has(id) || (this.accepted.has(id) && nextAccepted.get(id).digest !== oldDigest)) {
        this.removed.delete(id);
      }
    }

    if (this.index) {
      for (const u of index.accepted ?? []) {
        if (!prevAccepted.has(u.id)) {
          this.fresh.add(u.id);
          this.live.delete(u.id);
        }
      }
      for (const [id] of prevAccepted) {
        if (!nextAccepted.has(id)) {
          this.fresh.delete(id);
          this.accepted.delete(id);
        }
      }
    }
    this.index = index;
    this.lastIndexAt = now;
  }

  visibleIndex() {
    if (!this.index) return null;
    if (this.removed.size === 0) return this.index;
    const removedIds = new Set(this.removed.keys());
    const accepted = this.index.accepted.filter((u) => !removedIds.has(u.id));
    const removedUnits = this.index.accepted.filter((u) => removedIds.has(u.id));
    const restoredOpen = removedUnits.map((u) => ({
      id: u.id,
      title: u.title,
      tier: u.tier,
      points: u.points,
      agree: 2,
      n: u.n,
      prefix_len: u.prefix_len,
      band_index: u.band_index,
      band_total: u.band_total,
      is_frontier: u.is_frontier,
      range: u.range,
      first_dir: u.first_dir,
      last_dir: u.last_dir,
      estimated_core_minutes: u.estimated_core_minutes,
      detail: u.detail,
    }));
    return {
      ...this.index,
      accepted,
      openSlots: [...this.index.openSlots, ...restoredOpen].sort((a, b) => a.id.localeCompare(b.id, 'en')),
    };
  }

  liveStateFor(itemId) {
    return this.live.get(itemId) ?? null;
  }

  creditFor(itemId) {
    return this.accepted.get(itemId)?.handle ?? null;
  }
}

export async function pollFrontier(state, fetcher = fetch, now = Date.now(), onUpdate) {
  await Promise.all([
    loadIndex(fetcher)
      .then((index) => {
        state.applyIndex(index, now);
        onUpdate?.();
      })
      .catch(() => {}),
    now >= state.retryAt
      ? readActivity(state.cursor, fetcher)
        .then((reply) => {
          state.applyActivity(reply);
          state.failures = 0;
          state.retryAt = 0;
          onUpdate?.();
        })
        .catch(() => {
          state.deskOnline = false;
          state.live.clear();
          state.failures++;
          state.retryAt = now + Math.min(240_000, POLL_INTERVAL_MS * 2 ** Math.min(4, state.failures));
          onUpdate?.();
        })
      : Promise.resolve(),
  ]);
}
