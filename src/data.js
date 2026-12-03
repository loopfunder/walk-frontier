// Data fetchers for Walk Frontier: relative local index plus public desk live/timeline endpoints.
export const PROJECT_SLUG = 'walk-frontier';
export const DESK_ORIGIN = 'https://loopfunder.com';
export const INDEX_URL = './units/index.json';

export function claimUrlFor(itemId) {
  return `${DESK_ORIGIN}/help-build/${PROJECT_SLUG}?claim=${encodeURIComponent(itemId)}`;
}

export async function loadIndex(fetcher = fetch) {
  const res = await fetcher(INDEX_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`could not load units/index.json (${res.status})`);
  return res.json();
}

export async function readActivity(cursor = null, fetcher = fetch) {
  const url = new URL(`${DESK_ORIGIN}/api/desk`);
  url.searchParams.set('action', 'activity');
  url.searchParams.set('project', PROJECT_SLUG);
  if (cursor) url.searchParams.set('since', cursor);
  const res = await fetcher(url.href, { mode: 'cors', credentials: 'omit' });
  if (!res.ok) throw new Error(`desk activity returned ${res.status}`);
  return res.json();
}

export async function readTimeline(fetcher = fetch) {
  const url = new URL(`${DESK_ORIGIN}/api/desk`);
  url.searchParams.set('action', 'timeline');
  url.searchParams.set('project', PROJECT_SLUG);
  const res = await fetcher(url.href, { mode: 'cors', credentials: 'omit' });
  if (!res.ok) throw new Error(`desk timeline returned ${res.status}`);
  return res.json();
}
