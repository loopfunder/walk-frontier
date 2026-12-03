import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { claimUrlFor } from '../src/data.js';
import { LiveFrontier, pollFrontier } from '../src/live.js';
import { createReplay } from '../src/replay.js';
import { connectPresence, sanitizePresence } from '../src/presence.js';
import { formatBigInt, renderPrefixLatticeSvg } from '../src/map.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const liveIndex = JSON.parse(readFileSync(join(ROOT, 'units', 'index.json'), 'utf8'));

test('live state machine handles claimed -> submitted -> accepted, claimed -> released, accepted -> removed, and offline fallback', async () => {
  const state = new LiveFrontier();
  state.applyIndex(liveIndex, 1000);

  // 1. claimed -> submitted -> accepted
  state.applyActivity({
    cursor: 'c1',
    live: [{ item_id: 'w004', handle: '~ada', state: 'claimed', since: '2026-12-01T10:00:00Z' }],
    events: [{ seq: 1, at: '2026-12-01T10:00:00Z', kind: 'claimed', item_id: 'w004', handle: '~ada' }],
  });
  assert.equal(state.liveStateFor('w004')?.state, 'claimed');
  assert.equal(state.liveStateFor('w004')?.handle, '~ada');

  state.applyActivity({
    cursor: 'c2',
    live: [{ item_id: 'w004', handle: '~ada', state: 'submitted', since: '2026-12-01T10:05:00Z' }],
    events: [{ seq: 2, at: '2026-12-01T10:05:00Z', kind: 'submitted', item_id: 'w004', handle: '~ada' }],
  });
  assert.equal(state.liveStateFor('w004')?.state, 'submitted');

  state.applyActivity({
    cursor: 'c3',
    live: [],
    events: [{ seq: 3, at: '2026-12-01T10:06:00Z', kind: 'accepted', item_id: 'w004', handle: '~ada' }],
  });
  assert.equal(state.liveStateFor('w004'), null);
  assert.equal(state.creditFor('w004'), '~ada');
  assert.equal(state.fresh.has('w004'), true);

  // 2. claimed -> released
  state.applyActivity({
    cursor: 'c4',
    live: [{ item_id: 'w005', handle: '~lin', state: 'claimed', since: '2026-12-01T10:07:00Z' }],
    events: [{ seq: 4, at: '2026-12-01T10:07:00Z', kind: 'claimed', item_id: 'w005', handle: '~lin' }],
  });
  assert.equal(state.liveStateFor('w005')?.state, 'claimed');
  state.applyActivity({
    cursor: 'c5',
    live: [],
    events: [{ seq: 5, at: '2026-12-01T10:15:00Z', kind: 'released', item_id: 'w005', handle: '~lin' }],
  });
  assert.equal(state.liveStateFor('w005'), null);

  // 3. accepted -> removed hides the piece immediately even before index rebuild
  state.applyActivity({
    cursor: 'c6',
    live: [],
    events: [{ seq: 6, at: '2026-12-01T10:20:00Z', kind: 'removed', item_id: 'w001', handle: 'Loopfunder' }],
  });
  assert.equal(state.visibleIndex().accepted.some((u) => u.id === 'w001'), false);
  assert.equal(state.visibleIndex().openSlots.some((s) => s.id === 'w001'), true);

  // 4. Offline fallback keeps local index and backs off desk retries
  const offline = new LiveFrontier();
  const fakeFetch = async (url) => {
    if (String(url).includes('units/index.json')) return { ok: true, json: async () => liveIndex };
    throw new Error('network down');
  };
  await pollFrontier(offline, fakeFetch, 10000);
  assert.equal(offline.index.accepted.length, 3);
  assert.equal(offline.deskOnline, false);
  assert.equal(offline.failures, 1);
  assert.ok(offline.retryAt > 10000);
});

test('replay orders arrivals, removes withdrawn pieces, and reaches an end state identical to live', () => {
  const timeline = {
    project: 'walk-frontier',
    truncated: false,
    items: [
      { item_id: 'w002', title: 'n=21', handle: '~b', accepted_at: '2026-12-01T10:05:00Z', removed_at: null },
      { item_id: 'w001', title: 'n=20', handle: '~a', accepted_at: '2026-12-01T10:00:00Z', removed_at: null },
      { item_id: 'w004', title: 'n=27', handle: '~c', accepted_at: '2026-12-01T10:02:00Z', removed_at: '2026-12-01T10:04:00Z' },
      { item_id: 'w003', title: 'n=22', handle: '~d', accepted_at: '2026-12-01T10:10:00Z', removed_at: null },
    ],
  };
  const replay = createReplay(liveIndex, timeline);
  assert.ok(replay.durationMs <= 40_000);
  assert.equal(replay.frame(0).count, 0);
  assert.equal(replay.frame(0).walks, '0');
  // Step 1: w001 arrives first.
  assert.deepEqual(replay.frame(1).accepted.map((u) => u.id), ['w001']);
  // End state equals live index exactly.
  const end = replay.frame(replay.length);
  assert.equal(end.atEnd, true);
  assert.deepEqual(end.accepted, liveIndex.accepted);
  assert.equal(end.walks, liveIndex.totals.walks);
});

test('click-to-claim URLs, prefix SVG renderer, and visitor presence work with a fake module', async () => {
  assert.equal(claimUrlFor('w004'), 'https://loopfunder.com/help-build/walk-frontier?claim=w004');
  const svg = renderPrefixLatticeSvg(liveIndex.openSlots[0], { accepted: false });
  assert.match(svg, /^<svg /);
  assert.match(svg, /Origin \(0,0\)/);
  assert.equal(formatBigInt('16741957935348'), '16,741,957,935,348');

  // Presence sanitizes invalid handles, clamps coords, and caps at 50 markers.
  const cleaned = sanitizePresence([
    { x: 1.5, y: -0.2, handle: '<script>alert(1)</script>', slot: 'w004' },
    { x: 0.4, y: 0.6, handle: '~ada', slot: 'bad' },
  ]);
  assert.deepEqual(cleaned, [
    { x: 1, y: 0, handle: 'a visitor', slot: 'w004' },
    { x: 0.4, y: 0.6, handle: '~ada', slot: null },
  ]);

  let cb;
  let moved = null;
  let left = false;
  const events = [];
  const fakeModule = {
    join: async (project, opts) => {
      assert.equal(project, 'walk-frontier');
      cb = opts.onChange;
    },
    move: (pt) => { moved = pt; },
    leave: () => { left = true; },
  };
  const client = await connectPresence({
    loader: async () => fakeModule,
    onChange: (snap) => events.push(snap),
    reducedMotion: false,
  });
  cb([{ x: 0.5, y: 0.5, handle: '~ada', slot: 'w004' }]);
  assert.equal(events.at(-1).count, 1);
  assert.equal(events.at(-1).visible, true);
  client.setHidden(true);
  assert.equal(events.at(-1).visible, false);
  assert.equal(events.at(-1).markers.length, 0);
  client.move({ x: 0.25, y: 0.75, slot: 'w004' });
  assert.deepEqual(moved, { x: 0.25, y: 0.75, slot: 'w004' });
  client.leave();
  assert.equal(left, true);

  // Silent failure when module cannot load.
  const offlineClient = await connectPresence({ loader: async () => { throw new Error('404'); } });
  assert.equal(offlineClient, null);
});

test('user-facing copy obeys all project copy rules (no exclamation marks, no token, no AI vendor/model names)', () => {
  const files = [
    'index.html',
    'README.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'docs/FORMAT.md',
    'docs/QUALITY.md',
    'desk/words.json',
    'src/main.js',
    'src/map.js',
  ];
  const forbidden = /\b(?:token|tokens|openai|anthropic|claude|chatgpt|gpt-\d|gemini|deepseek|llama|mistral|grok)\b/i;
  for (const rel of files) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, forbidden, `${rel} contains forbidden wording`);
    if (!rel.endsWith('.js') && !rel.endsWith('.html')) {
      assert.doesNotMatch(text, /!/, `${rel} must not contain exclamation marks`);
    }
  }
  // Check visible text of index.html has no exclamation marks (excluding <!DOCTYPE html>).
  const htmlBody = readFileSync(join(ROOT, 'index.html'), 'utf8').replace(/<!DOCTYPE html>/i, '');
  assert.doesNotMatch(htmlBody, /!/, 'index.html must not contain exclamation marks');
});
