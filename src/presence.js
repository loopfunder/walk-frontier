// Spec 28B visitor presence client wrapper.
// Loads https://loopfunder.com/js/world-presence.js when available and fails
// silently when offline or unreachable. Clamps all coordinates and sanitizes
// labels strictly as plain text.
import { DESK_ORIGIN, PROJECT_SLUG } from './data.js';

const PRESENCE_MODULE_URL = `${DESK_ORIGIN}/js/world-presence.js`;
const HANDLE_RE = /^~?[a-z0-9][a-z0-9-]{0,38}$/i;
const MAX_MARKERS = 50;

export function sanitizePresence(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const x = Number(entry.x);
    const y = Number(entry.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const clampedX = Math.max(0, Math.min(1, x));
    const clampedY = Math.max(0, Math.min(1, y));
    const handle = typeof entry.handle === 'string' && HANDLE_RE.test(entry.handle)
      ? entry.handle
      : 'a visitor';
    const slot = typeof entry.slot === 'string' && /^w[0-9]{3}$/.test(entry.slot)
      ? entry.slot
      : null;
    out.push({ x: clampedX, y: clampedY, handle, slot });
    if (out.length >= MAX_MARKERS) break;
  }
  return out;
}

export async function connectPresence({
  loader = (url) => import(/* @vite-ignore */ url),
  onChange,
  reducedMotion = false,
} = {}) {
  let mod;
  try {
    mod = await loader(PRESENCE_MODULE_URL);
  } catch {
    return null;
  }
  if (!mod || typeof mod.join !== 'function') return null;

  let hidden = Boolean(reducedMotion);
  let latest = [];
  let lastMoveAt = 0;

  const emit = () => {
    onChange?.({
      count: latest.length,
      visible: !hidden,
      markers: hidden ? [] : latest,
    });
  };

  try {
    await mod.join(PROJECT_SLUG, {
      onChange: (peers) => {
        latest = sanitizePresence(peers);
        emit();
      },
    });
  } catch {
    return null;
  }

  return {
    move(point) {
      const now = Date.now();
      if (now - lastMoveAt < 200) return; // <= 5 updates/sec
      lastMoveAt = now;
      if (typeof mod.move !== 'function') return;
      const x = Math.max(0, Math.min(1, Number(point?.x) || 0));
      const y = Math.max(0, Math.min(1, Number(point?.y) || 0));
      const payload = { x, y };
      if (typeof point?.slot === 'string' && /^w[0-9]{3}$/.test(point.slot)) {
        payload.slot = point.slot;
      }
      try { mod.move(payload); } catch { /* silent */ }
    },
    setHidden(nextHidden) {
      hidden = Boolean(nextHidden);
      emit();
    },
    isHidden() {
      return hidden;
    },
    leave() {
      try { mod.leave?.(); } catch { /* silent */ }
    },
  };
}
