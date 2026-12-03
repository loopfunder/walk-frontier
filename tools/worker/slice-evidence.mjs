// Lossless witness for the original strided work partition. A pair of printable
// characters carries 13 bits without escaping in JSON. Integer arithmetic only.
import { createHash } from 'node:crypto';
import { expandPrefixRange } from './task.mjs';
import { hashSliceShort, packSliceDigests } from './lib.mjs';

const alphabet = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i))
  .filter(c => !['"', '\\', '<', '>'].includes(c)).join('');
const digit = new Map([...alphabet].map((c, i) => [c, i]));
export const historicSeeds = new Map([
  ['w001', 'fe79aedb5ad3ee82ab207af30907da7896fd1dfc8d37e3afb05884a3e0024d36'],
  ['w002', 'e29bfdcd06050c53e300a099a64bedf0afbfb07ce18a5cb6d420462714909107'],
  ['w003', '2a7eb736a7857fc2df7634f194f92d81e1fe300adb647c378ad64c54f8d947b3'],
]);

function geometry(spec) {
  const { n, prefix_len, expand_depth, range } = spec;
  const total = expandPrefixRange(prefix_len, range.start_index, range.end_index, expand_depth).length;
  const values = new Set([0]);
  for (let x = 0; x <= n; x++) {
    for (let y = 0; x + y <= n; y++) {
      if ((x + y) % 2 === n % 2) values.add(x*x + y*y);
    }
  }
  return { total, distances: [...values].sort((a,b) => a-b) };
}
function prefixesInSlice(spec, total, i) {
  return Math.floor((total + spec.slice_count - 1 - i) / spec.slice_count);
}
function straightWeight(spec, i) {
  return spec.range.start_index === 0 && i === 0 ? 4n : 0n;
}

function fields(spec, g, i, row) {
  const straight = straightWeight(spec, i);
  const walks = BigInt(row.walks) - straight;
  const sum = BigInt(row.r2_sum) - straight * BigInt(spec.n ** 2);
  const returns = BigInt(row.polygon_returns) - (spec.n === 1 ? straight : 0n);
  // For odd n, squared displacement is 1 mod 4 for every individual walk.
  const odd = spec.n % 2 === 1;
  const adjusted = odd ? sum - walks : sum;
  const divisor = odd ? 32n : 8n;
  const rank = g.distances.indexOf(row.max_r2);
  if (walks < 0n || walks % 8n || adjusted < 0n || adjusted % divisor ||
      returns < 0n || returns % 8n || (!odd && returns !== 0n) || rank < 0 ||
      row.subprefixes !== prefixesInSlice(spec, g.total, i)) {
    throw new Error('slice output violates lattice symmetry, distance, or prefix count');
  }
  return [walks/8n, adjusted/divisor, returns/8n, BigInt(rank)];
}

const bitWidth = n => n === 0n ? 0 : n.toString(2).length;

export function packSummaries(spec, outputs) {
  if (outputs.length !== spec.slice_count) throw new Error('missing slice summaries');
  const g = geometry(spec);
  const widths = [0, 0, 0, 0];
  const rows = outputs.map((row,i) => fields(spec,g,i,row));
  for (const row of rows) {
    row.forEach((value,k) => { widths[k] = Math.max(widths[k], bitWidth(value)); });
  }
  if (widths.some(w => w > 64)) throw new Error('slice field exceeds 64 bits');
  let bits = 0, pending = 0n, data = '';
  function emit(value) {
    data += alphabet[Math.floor(value / 91)] + alphabet[value % 91];
  }
  for (const row of rows) {
    for (const [k, value] of row.entries()) {
      pending |= value << BigInt(bits);
      bits += widths[k];
      while (bits >= 13) {
        emit(Number(pending & 8191n));
        pending >>= 13n;
        bits -= 13;
      }
    }
  }
  if (bits) emit(Number(pending));
  return widths.map(w => w.toString(16).padStart(2, '0')).join('') + data;
}

export function unpackSummaries(spec, encoded) {
  if (typeof encoded !== 'string' || !/^[0-9a-f]{8}/.test(encoded)) throw new Error('invalid summary header');
  const widths = encoded.slice(0,8).match(/../g).map(h => parseInt(h,16));
  const rowBits = widths.reduce((a,b) => a+b, 0);
  if (widths.some(w => w > 64) || encoded.length !== 8 + 2 * Math.ceil(rowBits * spec.slice_count / 13)) {
    throw new Error('invalid summary widths or length');
  }
  const g = geometry(spec);
  const observed = [0, 0, 0, 0];
  let at = 8, bits = 0, pending = 0n;
  const odd = spec.n % 2 === 1;
  const rows = [];
  for (let i = 0; i < spec.slice_count; i++) {
    const [walks, adjusted, returns, rank] = widths.map((width,k) => {
      while (bits < width) {
        const hi = digit.get(encoded[at++]), lo = digit.get(encoded[at++]);
        const chunk = hi * 91 + lo;
        if (!Number.isInteger(chunk) || chunk >= 8192) throw new Error('invalid summary digits');
        pending |= BigInt(chunk) << BigInt(bits);
        bits += 13;
      }
      const value = pending & ((1n << BigInt(width)) - 1n);
      bits -= width;
      pending >>= BigInt(width);
      observed[k] = Math.max(observed[k], bitWidth(value));
      return value;
    });
    if (rank >= BigInt(g.distances.length) || (!odd && returns !== 0n)) throw new Error('invalid slice distance or parity');
    const straight = straightWeight(spec,i);
    const count = walks*8n + straight;
    const sum = (odd ? adjusted*4n + walks : adjusted)*8n + straight*BigInt(spec.n**2);
    const hits = returns*8n + (spec.n === 1 ? straight : 0n);
    const max = g.distances[Number(rank)];
    const prefixes = prefixesInSlice(spec, g.total, i);
    const minNonReturnR2 = odd ? (spec.n === 1 ? 1n : 5n) : 2n;
    const nonReturns = count - hits;
    const minSum = count === 0n ? 0n
      : hits + (nonReturns > 0n ? (nonReturns - 1n) * minNonReturnR2 + BigInt(max) : 0n);
    const maxSum = hits + nonReturns * BigInt(max);
    if (hits > count ||
        (count === 0n && (max !== 0 || sum !== 0n)) ||
        (count > 0n && nonReturns > 0n && BigInt(max) < minNonReturnR2) ||
        (count > 0n && nonReturns === 0n && max !== 1) ||
        sum < minSum || sum > maxSum ||
        (prefixes === 0 && count !== 0n)) {
      throw new Error('inconsistent committed slice arithmetic');
    }
    rows.push({walks: String(count), r2_sum: String(sum), polygon_returns: String(hits), max_r2: max, subprefixes: prefixes});
  }
  if (pending !== 0n || observed.some((w,k) => widths[k] !== w)) throw new Error('noncanonical slice summary');
  return rows;
}

// Short tables travel verbatim. Large tables travel as their SHA-256 plus all
// preimages. The verifier reconstructs each indexed entry before checking its root.
export function commitSliceDigests(digests) {
  const b64 = packSliceDigests(digests);
  return digests.length <= 512 ? b64 : createHash('sha256').update(Buffer.from(b64,'base64')).digest('hex');
}

export function indexedDigests(unitId, version, spec, rows) {
  return rows.map((row, i) => hashSliceShort(unitId, version, spec.range, i, row));
}
