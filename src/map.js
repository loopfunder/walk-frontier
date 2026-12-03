// Pure SVG prefix-lattice geometry renderer for the Walk Frontier inspector.
// Draws actual 2D square-lattice starting paths from canonical step codes.
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

export function decodeCodeToPoints(code) {
  let x = 0;
  let y = 0;
  const pts = [[0, 0]];
  for (let i = 0; i < code.length; i++) {
    const d = Number(code[i]);
    x += DX[d] ?? 0;
    y += DY[d] ?? 0;
    pts.push([x, y]);
  }
  return pts;
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderPrefixLatticeSvg(unit, { accepted = false } = {}) {
  const firstCode = unit?.range?.first_prefix || '0000';
  const lastCode = unit?.range?.last_prefix || firstCode;
  const firstPts = decodeCodeToPoints(firstCode);
  const lastPts = lastCode === firstCode ? null : decodeCodeToPoints(lastCode);
  const paths = lastPts ? [firstPts, lastPts] : [firstPts];

  let minX = 0, maxX = 2, minY = -1, maxY = 2;
  for (const pts of paths) {
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  const width = 320;
  const height = 180;
  const pad = 26;
  const spanX = Math.max(2, maxX - minX);
  const spanY = Math.max(2, maxY - minY);
  const scale = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanY);
  const ox = pad + ((width - pad * 2) - spanX * scale) / 2 - minX * scale;
  const oy = pad + ((height - pad * 2) - spanY * scale) / 2 + maxY * scale;

  const pt = ([x, y]) => `${(ox + x * scale).toFixed(1)},${(oy - y * scale).toFixed(1)}`;
  const dots = [];
  for (let gx = minX; gx <= maxX; gx++) {
    for (let gy = minY; gy <= maxY; gy++) {
      dots.push(`<circle cx="${(ox + gx * scale).toFixed(1)}" cy="${(oy - gy * scale).toFixed(1)}" r="1.6" fill="#475569" opacity="0.55"/>`);
    }
  }

  const strokePrimary = accepted ? '#10b981' : '#38bdf8';
  const strokeSecondary = accepted ? '#34d399' : '#f59e0b';
  const dFirst = firstPts.map((p, i) => `${i === 0 ? 'M' : 'L'}${pt(p)}`).join(' ');
  const dLast = lastPts ? lastPts.map((p, i) => `${i === 0 ? 'M' : 'L'}${pt(p)}`).join(' ') : null;
  const firstEnd = firstPts[firstPts.length - 1];
  const lastEnd = lastPts ? lastPts[lastPts.length - 1] : null;

  return [
    `<svg class="inspector-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Canonical lattice prefix bounds for ${escapeXml(unit.id)}: ${escapeXml(unit.first_dir)} to ${escapeXml(unit.last_dir)}">`,
    `  <rect width="${width}" height="${height}" fill="#090f1d"/>`,
    `  <g>${dots.join('')}</g>`,
    dLast ? `  <path d="${dLast}" fill="none" stroke="${strokeSecondary}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="${accepted ? 'none' : '5 3'}" opacity="0.82"/>` : '',
    `  <path d="${dFirst}" fill="none" stroke="${strokePrimary}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`,
    `  <circle cx="${(ox).toFixed(1)}" cy="${(oy).toFixed(1)}" r="4.5" fill="#f8fafc" stroke="${strokePrimary}" stroke-width="2"/>`,
    `  <circle cx="${(ox + firstEnd[0] * scale).toFixed(1)}" cy="${(oy - firstEnd[1] * scale).toFixed(1)}" r="3.5" fill="${strokePrimary}"/>`,
    lastEnd ? `  <circle cx="${(ox + lastEnd[0] * scale).toFixed(1)}" cy="${(oy - lastEnd[1] * scale).toFixed(1)}" r="3.5" fill="${strokeSecondary}"/>` : '',
    `  <text x="12" y="18" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10.5" fill="#94a3b8">Origin (0,0) · First: ${escapeXml(unit.first_dir)}${lastPts ? ` · Last: ${escapeXml(unit.last_dir)}` : ''}</text>`,
    `</svg>`,
  ].filter(Boolean).join('\n');
}

export function formatBigInt(str) {
  const s = String(str ?? '0');
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatCoreCost(minutes) {
  if (minutes >= 60) {
    const h = minutes / 60;
    return `${h} core-hour${h === 1 ? '' : 's'} on CPU`;
  }
  return `${minutes} core-minutes on CPU`;
}

export function relativeTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'just now';
  const diff = Math.max(0, Math.floor((now - t) / 1000));
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}
