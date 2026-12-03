import { claimUrlFor, readTimeline } from './data.js';
import { LiveFrontier, POLL_INTERVAL_MS, pollFrontier } from './live.js';
import { createReplay } from './replay.js';
import { connectPresence } from './presence.js';
import { formatBigInt, formatCoreCost, relativeTime, renderPrefixLatticeSvg } from './map.js';

const state = new LiveFrontier();
let filter = 'all';
let query = '';
let selectedId = null;
let replay = null;
let replayPos = 0;
let replayPlaying = false;
let replaySpeed = 1;
let replayRaf = null;
let lastFrameAt = 0;
let presence = null;
let pollTimer = null;

const $ = (id) => document.getElementById(id);

function reducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function currentSnapshot() {
  const base = state.visibleIndex();
  if (!base) return null;
  if (!replay) return base;
  const frame = replay.frame(replayPos);
  const acceptedIds = new Set(frame.accepted.map((u) => u.id));
  const acceptedByN = new Map();
  for (const u of frame.accepted) {
    if (!acceptedByN.has(u.n)) acceptedByN.set(u.n, { count: 0, walks: 0n });
    const row = acceptedByN.get(u.n);
    row.count++;
    row.walks += BigInt(u.result.walks);
  }
  const bands = base.bands.map((b) => {
    const info = acceptedByN.get(b.n) ?? { count: 0, walks: 0n };
    const complete = b.total_units > 0 && info.count === b.total_units;
    const walksStr = info.walks.toString();
    return {
      ...b,
      accepted_units: info.count,
      complete,
      walks: walksStr,
      verified_known: complete && b.known_walks !== null ? walksStr === b.known_walks : null,
    };
  });
  const allAsOpen = [
    ...base.openSlots,
    ...base.accepted
      .filter((u) => !acceptedIds.has(u.id))
      .map((u) => ({
        id: u.id, title: u.title, tier: u.tier, points: u.points, agree: 2,
        n: u.n, prefix_len: u.prefix_len, band_index: u.band_index, band_total: u.band_total,
        is_frontier: u.is_frontier, range: u.range, first_dir: u.first_dir, last_dir: u.last_dir,
        estimated_core_minutes: u.estimated_core_minutes, detail: u.detail,
      })),
  ].sort((a, b) => a.id.localeCompare(b.id, 'en'));
  return {
    ...base,
    totals: {
      ...base.totals,
      accepted_units: frame.count,
      open_units: base.totals.total_units - frame.count,
      walks: frame.walks,
      core_hours: frame.core_hours,
    },
    bands,
    accepted: frame.accepted,
    openSlots: allAsOpen,
  };
}

function renderTotals(snap) {
  $('total-walks').textContent = formatBigInt(snap.totals.walks);
  $('total-blocks').textContent = `${snap.totals.accepted_units} / ${snap.totals.total_units}`;
  $('total-open-note').textContent = `${snap.totals.open_units} open units across 3 tiers`;
  $('total-core-hours').textContent = `${Number(snap.totals.core_hours).toFixed(2)} h`;
  const knownTotal = snap.bands.filter((b) => b.known_walks !== null).length;
  const knownVerified = snap.bands.filter((b) => b.verified_known === true).length;
  $('total-known').textContent = `${knownVerified} / ${knownTotal}`;
}

function renderLadder(snap) {
  const container = $('sequence-ladder');
  container.replaceChildren();
  for (const band of snap.bands) {
    const pct = band.total_units > 0 ? Math.round((band.accepted_units / band.total_units) * 100) : 0;
    const cls = ['band-card'];
    if (band.verified_known) cls.push('is-verified');
    if (band.role === 'frontier') cls.push('is-frontier');
    const badgeText = band.verified_known
      ? 'Verified'
      : band.role === 'frontier'
        ? 'Frontier'
        : 'Known target';
    const badgeCls = band.verified_known
      ? 'badge badge-verified'
      : band.role === 'frontier'
        ? 'badge badge-frontier'
        : 'badge badge-known';

    const countLine = band.accepted_units > 0
      ? formatBigInt(band.walks)
      : (band.known_walks ? `Target ${formatBigInt(band.known_walks)}` : 'New direct-enumeration term');

    container.append(
      el('article', { className: cls.join(' '), role: 'listitem' }, [
        el('div', { className: 'band-top' }, [
          el('span', { className: 'band-n', textContent: `n = ${band.n}` }),
          el('span', { className: badgeCls, textContent: badgeText }),
        ]),
        el('div', { className: 'band-count', textContent: countLine }),
        el('div', { className: 'band-bar', 'aria-hidden': 'true' }, [
          el('span', { style: `width:${pct}%` }),
        ]),
        el('div', { className: 'band-meta' }, [
          el('span', { textContent: `${band.accepted_units}/${band.total_units} blocks` }),
          el('span', { textContent: `~${band.estimated_core_hours} core-h` }),
        ]),
      ]),
    );
  }
}

function renderHappening() {
  const list = $('happening-list');
  const status = $('live-status');
  list.replaceChildren();

  if (replay) {
    status.textContent = 'Replay mode';
    list.append(el('span', { className: 'activity-chip', textContent: 'Replaying recorded history from the desk timeline.' }));
    return;
  }

  status.textContent = state.deskOnline ? 'Live desk connected' : 'Local snapshot (desk offline)';
  const chips = [];
  for (const row of state.live.values()) {
    const isClaim = row.state === 'claimed';
    const label = isClaim
      ? `${row.item_id} claimed by ${row.handle} (${relativeTime(row.since)})`
      : `${row.item_id} ${row.state === 'agreeing' ? 'waiting for agreement' : 'being checked'} · ${row.handle}`;
    chips.push(el('span', {
      className: `activity-chip ${isClaim ? 'is-claimed' : 'is-checking'}`,
      textContent: label,
    }));
  }
  const recent = [...state.events].reverse().slice(0, 8);
  for (const ev of recent) {
    const verb = ev.kind === 'accepted' ? 'run by' : ev.kind;
    chips.push(el('span', {
      className: `activity-chip ${ev.kind === 'accepted' ? 'is-accepted' : ''}`,
      textContent: `${ev.item_id} ${verb} ${ev.handle} (${relativeTime(ev.at)})`,
    }));
  }
  if (chips.length === 0) {
    const seeds = state.index?.accepted?.length ?? 0;
    chips.push(el('span', {
      className: 'activity-chip is-accepted',
      textContent: `${seeds} calibration blocks live. No claims in flight right now.`,
    }));
  }
  list.append(...chips);
}

function matchesFilter(entry, isAccepted) {
  if (filter === 'accepted' && !isAccepted) return false;
  if (filter === 'open' && isAccepted) return false;
  if (filter === 'starter' && entry.tier !== 'starter') return false;
  if (filter === 'standard' && entry.tier !== 'standard') return false;
  if (filter === 'showcase' && entry.tier !== 'showcase') return false;
  if (filter === 'frontier' && !entry.is_frontier) return false;
  if (query) {
    const q = query.toLowerCase();
    const hay = `${entry.id} ${entry.title} ${entry.first_dir} ${entry.last_dir} ${entry.author ?? ''}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function renderMap(snap) {
  const container = $('search-map');
  container.replaceChildren();

  const acceptedMap = new Map(snap.accepted.map((u) => [u.id, u]));
  const combined = [
    ...snap.accepted.map((u) => ({ entry: u, accepted: true })),
    ...snap.openSlots.map((s) => ({ entry: s, accepted: false })),
  ].sort((a, b) => a.entry.n - b.entry.n || a.entry.band_index - b.entry.band_index || a.entry.id.localeCompare(b.entry.id, 'en'));

  const groups = new Map();
  for (const item of combined) {
    if (!matchesFilter(item.entry, item.accepted)) continue;
    if (!groups.has(item.entry.n)) groups.set(item.entry.n, []);
    groups.get(item.entry.n).push(item);
  }

  if (groups.size === 0) {
    container.append(el('p', { className: 'muted', textContent: 'No blocks match the current filter.' }));
    return;
  }

  let frontierInserted = false;
  const bandInfo = new Map(snap.bands.map((b) => [b.n, b]));

  for (const [n, items] of groups) {
    if (!frontierInserted && n >= snap.frontier_start_n) {
      frontierInserted = true;
      container.append(
        el('div', {
          className: 'frontier-divider',
          role: 'separator',
          'aria-label': 'Frontier line: first direct-enumeration terms beyond a single laptop',
        }, [el('span', { textContent: 'Frontier line · First direct-enumeration terms beyond a single laptop (n >= 33)' })]),
      );
    }

    const b = bandInfo.get(n);
    const groupNode = el('section', { className: 'map-group', 'aria-label': `Walk length n=${n}` }, [
      el('div', { className: 'map-group-head' }, [
        el('h3', { textContent: `Length n = ${n} · ${b?.label ?? ''}` }),
        el('span', {
          className: 'map-group-meta',
          textContent: b?.verified_known
            ? `Verified ${formatBigInt(b.walks)} walks`
            : `${b?.accepted_units ?? 0}/${b?.total_units ?? items.length} blocks · ~${b?.estimated_core_hours ?? 0} core-h`,
        }),
      ]),
    ]);

    const grid = el('div', { className: 'tile-grid' });
    for (const { entry, accepted } of items) {
      const liveInfo = !replay ? state.liveStateFor(entry.id) : null;
      const cls = ['unit-tile', `tier-${entry.tier}`];
      let sub = `${entry.first_dir}`;
      let badge = null;

      if (accepted) {
        cls.push('state-accepted');
        const who = state.creditFor(entry.id) || entry.author;
        sub = who;
        if (!replay && state.fresh.has(entry.id)) cls.push('is-fresh');
      } else if (liveInfo) {
        if (liveInfo.state === 'claimed') {
          cls.push('state-claimed');
          badge = `claimed · ${liveInfo.handle}`;
        } else {
          cls.push('state-checking');
          badge = liveInfo.state === 'agreeing' ? 'agreeing' : 'checking';
        }
      }
      if (selectedId === entry.id) cls.push('is-selected');

      const ariaDesc = accepted
        ? `${entry.id}, accepted block run by ${entry.author}, ${formatBigInt(entry.result.walks)} walks, ${entry.core_hours} core-hours`
        : liveInfo
          ? `${entry.id}, ${liveInfo.state} by ${liveInfo.handle}, ${entry.tier} tier`
          : `${entry.id}, open ${entry.tier} work unit, ${formatCoreCost(entry.estimated_core_minutes)}`;

      const tile = el('button', {
        type: 'button',
        className: cls.join(' '),
        'data-unit-id': entry.id,
        'aria-label': ariaDesc,
        'aria-pressed': selectedId === entry.id ? 'true' : 'false',
        onclick: () => selectUnit(entry.id, true),
      }, [
        el('span', { className: 'tile-id', textContent: entry.id }),
        badge
          ? el('span', { className: 'tile-badge', textContent: badge })
          : el('span', { className: 'tile-sub', textContent: sub }),
      ]);
      grid.append(tile);
    }

    groupNode.append(grid);
    container.append(groupNode);
  }
}

function renderInspector(snap) {
  const body = $('inspector-body');
  if (!snap) return;

  const accepted = snap.accepted.find((u) => u.id === selectedId);
  const open = !accepted ? snap.openSlots.find((s) => s.id === selectedId) : null;
  const entry = accepted || open || snap.accepted[0] || snap.openSlots[0];
  if (!entry) return;
  selectedId = entry.id;

  const isAccepted = Boolean(accepted);
  const liveInfo = !replay ? state.liveStateFor(entry.id) : null;

  body.replaceChildren();
  body.append(
    el('div', { className: 'inspector-head' }, [
      el('span', { className: 'mono', textContent: `${entry.id} · n = ${entry.n}` }),
      el('span', {
        className: `badge badge-${entry.tier}`,
        textContent: isAccepted ? `${entry.tier} · accepted` : `${entry.tier} · ${entry.points} pts`,
      }),
    ]),
    el('h3', { className: 'inspector-title', textContent: entry.title }),
  );

  const svgHost = el('div');
  svgHost.innerHTML = renderPrefixLatticeSvg(entry, { accepted: isAccepted });
  body.append(svgHost.firstElementChild);

  if (isAccepted) {
    const r = entry.result;
    const meanR2 = (Number(BigInt(r.r2_sum) * 1000n / BigInt(r.walks)) / 1000).toFixed(3);
    const who = state.creditFor(entry.id) || entry.author;
    const coreLabel = entry.measured?.core_seconds !== undefined && entry.measured !== null
      ? `${entry.core_hours} core-h (${entry.measured.core_seconds}s on ${entry.measured.threads} threads)`
      : `${entry.core_hours} core-h (nominal)`;

    body.append(
      el('p', { className: 'muted', textContent: `Run by ${who}. ${entry.isSeed ? 'This calibration count matches the published sequence.' : 'The verifier sums the committed slice results and reruns a sample selected from the base revision.'}` }),
      el('dl', { className: 'kv-list' }, [
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Walks counted' }), el('dd', { textContent: formatBigInt(r.walks) })]),
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Mean R^2' }), el('dd', { textContent: meanR2 })]),
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Compute cost' }), el('dd', { textContent: coreLabel })]),
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Polygon returns' }), el('dd', { textContent: formatBigInt(r.polygon_returns) })]),
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Max R^2' }), el('dd', { textContent: String(r.max_r2) })]),
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Prefix range' }), el('dd', { textContent: `${entry.first_dir} .. ${entry.last_dir}` })]),
      ]),
      el('div', { className: 'cmd-box', textContent: `Digest: ${entry.digest}` }),
    );
  } else {
    const cmd = `node tools/worker/run.mjs desk/items/${entry.id}.json --agreement`;
    const parts = [
      liveInfo
        ? el('p', {
          className: 'activity-chip is-claimed',
          textContent: `Live: ${liveInfo.state} by ${liveInfo.handle} (${relativeTime(liveInfo.since)})`,
        })
        : null,
      el('p', { className: 'muted', textContent: entry.detail?.summary ?? '' }),
      el('dl', { className: 'kv-list' }, [
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Estimated compute' }), el('dd', { textContent: formatCoreCost(entry.estimated_core_minutes) })]),
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Points on merge' }), el('dd', { textContent: `${entry.points} pts` })]),
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Prefix block' }), el('dd', { textContent: `${entry.range.end_index - entry.range.start_index} prefixes (${entry.first_dir}..${entry.last_dir})` })]),
        el('div', { className: 'kv' }, [el('dt', { textContent: 'Verification' }), el('dd', { textContent: `${entry.slice_count ?? 64} slices · agree ${entry.agree ?? 2}` })]),
      ]),
      el('p', {
        className: 'how-line',
        textContent: 'How it works: claim this block, let your agent start the shipped local worker on your hardware, and submit the tiny JSON result for blind agreement.',
      }),
      el('div', { className: 'cmd-box', textContent: cmd }),
      el('div', { className: 'inspector-actions' }, [
        el('a', {
          className: 'btn btn-primary',
          href: claimUrlFor(entry.id),
          rel: 'noopener',
          textContent: 'Claim this block',
        }),
      ]),
    ].filter(Boolean);
    body.append(...parts);
  }
}

function renderAll() {
  const snap = currentSnapshot();
  if (!snap) return;
  renderTotals(snap);
  renderLadder(snap);
  renderHappening();
  renderMap(snap);
  renderInspector(snap);
}

function selectUnit(id, pushHash = false) {
  selectedId = id;
  if (pushHash && window.location.hash !== `#${id}`) {
    history.replaceState(null, '', `#${id}`);
  }
  const tile = document.querySelector(`[data-unit-id="${CSS.escape(id)}"]`);
  if (tile && presence) {
    const stage = $('map-stage').getBoundingClientRect();
    const rect = tile.getBoundingClientRect();
    presence.move({
      x: (rect.left + rect.width / 2 - stage.left) / Math.max(1, stage.width),
      y: (rect.top + rect.height / 2 - stage.top) / Math.max(1, stage.height),
      slot: id,
    });
  }
  renderAll();
}

function renderReplayUi() {
  const panel = $('replay-panel');
  if (!replay) {
    panel.hidden = true;
    panel.dataset.ready = 'false';
    return;
  }
  panel.hidden = false;
  panel.dataset.ready = 'true';
  const scrub = $('replay-scrub');
  scrub.max = String(replay.length);
  scrub.value = String(Math.floor(replayPos));
  const frame = replay.frame(replayPos);
  $('replay-count').textContent = `${frame.count} blocks · ${formatBigInt(frame.walks)} walks`;
  $('replay-date').textContent = frame.date ? new Date(frame.date).toISOString().slice(0, 10) : 'Calibration seeds';
  $('replay-play').textContent = replayPlaying ? 'Pause' : 'Play';
  $('replay-caption').textContent = frame.last
    ? `${frame.last.remove ? 'Removed' : 'Accepted'} ${frame.last.item.item_id} (${frame.last.item.handle || 'Loopfunder'})`
    : 'Press Play or drag the scrubber to step through arrivals.';
}

function tickReplay(ts) {
  if (!replay || !replayPlaying) return;
  if (!lastFrameAt) lastFrameAt = ts;
  const dt = Math.max(0, ts - lastFrameAt);
  lastFrameAt = ts;
  const stepMs = replay.length > 0 ? replay.durationMs / replay.length : 250;
  replayPos = Math.min(replay.length, replayPos + (dt * replaySpeed) / Math.max(1, stepMs));
  renderReplayUi();
  renderAll();
  if (replayPos >= replay.length) {
    replayPlaying = false;
    renderReplayUi();
    return;
  }
  replayRaf = requestAnimationFrame(tickReplay);
}

async function enterReplay() {
  if (!state.index) return;
  let timeline = null;
  try { timeline = await readTimeline(); } catch { timeline = { items: [] }; }
  replay = createReplay(state.index, timeline);
  replayPos = 0;
  replayPlaying = false;
  lastFrameAt = 0;
  renderReplayUi();
  renderAll();
}

function exitReplay() {
  replayPlaying = false;
  if (replayRaf) cancelAnimationFrame(replayRaf);
  replay = null;
  renderReplayUi();
  renderAll();
}

function renderPresence({ count, visible, markers }) {
  const pill = $('presence-count');
  const toggle = $('presence-toggle');
  const layer = $('presence-layer');
  toggle.hidden = false;
  toggle.textContent = visible ? 'Hide visitors' : 'Show visitors';
  pill.hidden = false;
  pill.textContent = count === 1 ? '1 person here' : `${count} people here`;
  layer.replaceChildren();
  if (!visible) return;
  for (const m of markers) {
    layer.append(
      el('span', {
        className: 'visitor-dot',
        style: `left:${(m.x * 100).toFixed(1)}%;top:${(m.y * 100).toFixed(1)}%`,
        textContent: m.handle,
      }),
    );
  }
}

function wireControls() {
  $('copy-start').addEventListener('click', async () => {
    const text = $('agent-start-line').textContent;
    try {
      await navigator.clipboard.writeText(text);
      $('copy-start').textContent = 'Copied';
      setTimeout(() => { $('copy-start').textContent = 'Copy line'; }, 1800);
    } catch {
      $('copy-start').textContent = 'Select text above';
    }
  });

  for (const btn of document.querySelectorAll('.pill[data-filter]')) {
    btn.addEventListener('click', () => {
      filter = btn.dataset.filter;
      for (const p of document.querySelectorAll('.pill[data-filter]')) {
        p.classList.toggle('is-active', p === btn);
      }
      renderAll();
    });
  }

  $('search-input').addEventListener('input', (ev) => {
    query = ev.target.value.trim();
    renderAll();
  });

  $('replay-toggle').addEventListener('click', () => {
    if (replay) exitReplay();
    else enterReplay();
  });

  $('replay-exit').addEventListener('click', exitReplay);
  $('replay-play').addEventListener('click', () => {
    if (!replay) return;
    if (replayPos >= replay.length) replayPos = 0;
    replayPlaying = !replayPlaying;
    lastFrameAt = 0;
    renderReplayUi();
    if (replayPlaying) replayRaf = requestAnimationFrame(tickReplay);
  });

  $('replay-scrub').addEventListener('input', (ev) => {
    if (!replay) return;
    replayPlaying = false;
    replayPos = Number(ev.target.value);
    renderReplayUi();
    renderAll();
  });

  for (const btn of document.querySelectorAll('.speed-btn[data-speed]')) {
    btn.addEventListener('click', () => {
      replaySpeed = Number(btn.dataset.speed) || 1;
      for (const b of document.querySelectorAll('.speed-btn[data-speed]')) {
        b.classList.toggle('is-active', b === btn);
      }
    });
  }

  $('presence-toggle').addEventListener('click', () => {
    if (!presence) return;
    presence.setHidden(!presence.isHidden());
  });

  $('map-stage').addEventListener('pointermove', (ev) => {
    if (!presence) return;
    const rect = $('map-stage').getBoundingClientRect();
    presence.move({
      x: (ev.clientX - rect.left) / Math.max(1, rect.width),
      y: (ev.clientY - rect.top) / Math.max(1, rect.height),
    });
  });

  window.addEventListener('hashchange', () => {
    const id = window.location.hash.replace(/^#/, '');
    if (/^w[0-9]{3}$/.test(id)) selectUnit(id, false);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    } else if (!pollTimer) {
      pollFrontier(state, fetch, Date.now(), renderAll);
      pollTimer = setInterval(() => pollFrontier(state, fetch, Date.now(), renderAll), POLL_INTERVAL_MS);
    }
  });
}

async function boot() {
  wireControls();
  const initialHash = window.location.hash.replace(/^#/, '');
  if (/^w[0-9]{3}$/.test(initialHash)) selectedId = initialHash;

  await pollFrontier(state, fetch, Date.now(), renderAll);
  renderAll();

  const params = new URLSearchParams(window.location.search);
  if (params.get('replay') === '1') {
    await enterReplay();
  }

  pollTimer = setInterval(() => {
    if (!document.hidden && !replay) pollFrontier(state, fetch, Date.now(), renderAll);
  }, POLL_INTERVAL_MS);

  presence = await connectPresence({
    reducedMotion: reducedMotion(),
    onChange: renderPresence,
  });
}

boot();
