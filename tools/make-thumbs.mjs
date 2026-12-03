#!/usr/bin/env node
// Deterministic SVG thumbnail generator for Walk Frontier.
// Renders actual canonical lattice prefix paths for every accepted block
// (thumbs/<id>.svg) and every open work unit (thumbs/slot-<id>.svg).
// Node 22 standard library only, no network, light and dark safe, under 20 KB.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePrefixPoints, enumerateCanonicalPrefixes } from './worker/task.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const TIER_COLORS = {
  starter: { stroke: '#0d9488', fill: 'rgba(13,148,136,0.14)', badge: '#0f766e' },
  standard: { stroke: '#d97706', fill: 'rgba(217,119,6,0.14)', badge: '#b45309' },
  showcase: { stroke: '#dc2626', fill: 'rgba(220,38,38,0.14)', badge: '#b91c1c' },
};

function samplePrefixCodes(range, maxPaths = 6) {
  const all = enumerateCanonicalPrefixes(range.prefix_len);
  const start = range.start_index;
  const end = range.end_index;
  const span = end - start;
  if (span <= maxPaths) {
    return all.slice(start, end).map((p) => p.code);
  }
  const codes = [];
  for (let i = 0; i < maxPaths; i++) {
    const idx = start + Math.floor((i * (span - 1)) / (maxPaths - 1));
    codes.push(all[idx].code);
  }
  return codes;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderUnitSvg(entry, { accepted = false } = {}) {
  const palette = TIER_COLORS[entry.tier] ?? TIER_COLORS.starter;
  const codes = samplePrefixCodes(entry.range, accepted ? 8 : 5);
  const allPolys = codes.map(decodePrefixPoints);

  let minX = 0, maxX = 1, minY = 0, maxY = 1;
  for (const pts of allPolys) {
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const pad = 16;
  const plotW = 160 - pad * 2;
  const plotH = 112 - pad * 2;
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const scale = Math.min(plotW / spanX, plotH / spanY);
  const ox = pad + (plotW - spanX * scale) / 2 - minX * scale;
  const oy = pad + 18 + (plotH - spanY * scale) / 2 + maxY * scale;

  const mapPt = ([x, y]) => `${(ox + x * scale).toFixed(1)},${(oy - y * scale).toFixed(1)}`;
  const originPt = [ox, oy];

  // Subtle lattice dots
  const dots = [];
  for (let gx = minX; gx <= maxX; gx++) {
    for (let gy = minY; gy <= maxY; gy++) {
      const cx = (ox + gx * scale).toFixed(1);
      const cy = (oy - gy * scale).toFixed(1);
      dots.push(`<circle cx="${cx}" cy="${cy}" r="1.1" fill="#64748b" opacity="0.35"/>`);
    }
  }

  const lines = allPolys.map((pts, i) => {
    const op = accepted ? (0.45 + 0.55 * ((i + 1) / allPolys.length)).toFixed(2) : (0.35 + 0.35 * ((i + 1) / allPolys.length)).toFixed(2);
    const dash = accepted ? '' : ' stroke-dasharray="3 2"';
    const d = pts.map((p, k) => `${k === 0 ? 'M' : 'L'}${mapPt(p)}`).join(' ');
    return `<path d="${d}" fill="none" stroke="${palette.stroke}" stroke-width="${accepted ? '2.2' : '1.8'}" stroke-linecap="round" stroke-linejoin="round" opacity="${op}"${dash}/>`;
  });

  const frontierTag = entry.is_frontier ? 'FRONTIER' : (entry.isSeed ? 'SEED' : 'KNOWN');
  const footer = accepted
    ? `n=${entry.n} · ${Number(entry.result.walks).toExponential(2)} walks`
    : `n=${entry.n} · ${entry.tier} · ${entry.estimated_core_minutes >= 60 ? `${entry.estimated_core_minutes / 60}h` : `${entry.estimated_core_minutes}m`} CPU`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" width="160" height="160" role="img" aria-label="${escapeXml(entry.id)} ${escapeXml(entry.title)}">`,
    `  <rect x="1" y="1" width="158" height="158" rx="12" fill="#0f172a" stroke="${palette.stroke}" stroke-opacity="${accepted ? '0.8' : '0.4'}" stroke-width="1.5"/>`,
    `  <rect x="8" y="8" width="144" height="20" rx="5" fill="${palette.fill}"/>`,
    `  <text x="14" y="21" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10" font-weight="700" fill="#f8fafc">${escapeXml(entry.id)}</text>`,
    `  <text x="146" y="21" text-anchor="end" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="8.5" font-weight="600" fill="${palette.stroke}">${frontierTag}</text>`,
    `  <g>${dots.join('')}</g>`,
    `  <g>${lines.join('')}</g>`,
    `  <circle cx="${originPt[0].toFixed(1)}" cy="${originPt[1].toFixed(1)}" r="3" fill="#f8fafc" stroke="${palette.stroke}" stroke-width="1.5"/>`,
    `  <text x="80" y="147" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="9" fill="#cbd5e1">${escapeXml(footer)}</text>`,
    `</svg>`,
    '',
  ].join('\n');
}

export function writeThumbnails(index, { root = ROOT, check = false } = {}) {
  const dir = join(resolve(root), 'thumbs');
  mkdirSync(dir, { recursive: true });
  let changed = 0;

  const emit = (filename, svg) => {
    const filePath = join(dir, filename);
    const prev = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null;
    if (prev !== svg) {
      if (check) throw new Error(`thumbs/${filename} is out of date`);
      writeFileSync(filePath, svg, { mode: 0o644 });
      changed++;
    }
  };

  for (const unit of index.accepted ?? []) {
    const svg = renderUnitSvg(unit, { accepted: true });
    emit(`${unit.id}.svg`, svg);
    if (unit.isSeed) emit(`slot-${unit.id}.svg`, svg);
  }
  for (const slot of index.openSlots ?? []) {
    emit(`slot-${slot.id}.svg`, renderUnitSvg(slot, { accepted: false }));
  }
  return { changed, total: (index.accepted?.length ?? 0) + (index.accepted?.filter(unit => unit.isSeed).length ?? 0) + (index.openSlots?.length ?? 0) };
}

if (import.meta.main) {
  const indexPath = join(ROOT, 'units', 'index.json');
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  const check = process.argv.includes('--check');
  const res = writeThumbnails(index, { root: ROOT, check });
  console.log(`thumbs: ${res.total} svgs (${res.changed} updated)`);
}
