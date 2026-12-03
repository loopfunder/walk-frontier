// Walk Frontier task module: exact enumeration of 2D square-lattice
// self-avoiding walks (SAWs), partitioned by canonical prefix.
// Node 22 standard library only. Pure integer / BigInt arithmetic.
import { performance } from 'node:perf_hooks';
import { BudgetExceededError, TIER_SPEC, round3 } from './lib.mjs';
import { BAND_META, FRONTIER_START_N, KNOWN_SAW_COUNTS } from './known.mjs';

export const WORKER_VERSION = '1.0.0';

// 80x80 flat lattice grid supports walks up to length 39 without boundary checks.
const STRIDE = 80;
const OFFSET = 40;
const GRID_SIZE = STRIDE * STRIDE;
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];
const STEP_LABEL = ['E', 'N', 'W', 'S'];
const DECIMAL_RE = /^[0-9]+$/;

const prefixCache = new Map();

// Enumerate all canonical self-avoiding prefixes of exact length `len` in
// lexicographical order of step codes ('0'=E, '1'=N, '2'=W, '3'=S).
// Canonical rule: step 0 is '0' (E); first non-'0' step (if any) is '1' (N).
export function enumerateCanonicalPrefixes(len) {
  if (!Number.isSafeInteger(len) || len < 1 || len > 16) {
    throw new Error(`prefix_len must be 1..16 (got ${len})`);
  }
  const cached = prefixCache.get(len);
  if (cached) return cached;

  const visited = new Uint8Array(GRID_SIZE);
  const out = [];
  const stepBuf = new Array(len);
  const pts = [[0, 0]];

  visited[OFFSET * STRIDE + OFFSET] = 1;
  visited[OFFSET * STRIDE + OFFSET + 1] = 1;
  stepBuf[0] = '0';
  pts.push([1, 0]);

  function dfs(x, y, depth, turned) {
    if (depth === len) {
      out.push({
        index: out.length,
        code: stepBuf.join(''),
        turned,
        x,
        y,
        points: pts.map(([px, py]) => [px, py]),
      });
      return;
    }
    const maxDir = turned ? 4 : 2; // if not yet turned, only 0 (E) or 1 (N) allowed
    for (let d = 0; d < maxDir; d++) {
      const nx = x + DX[d];
      const ny = y + DY[d];
      const cell = (ny + OFFSET) * STRIDE + (nx + OFFSET);
      if (visited[cell]) continue;
      visited[cell] = 1;
      stepBuf[depth] = String(d);
      pts.push([nx, ny]);
      dfs(nx, ny, depth + 1, turned || d === 1);
      pts.pop();
      visited[cell] = 0;
    }
  }

  dfs(1, 0, 1, false);
  prefixCache.set(len, out);
  return out;
}

export function prefixToDirections(code) {
  return [...code].map((c) => STEP_LABEL[Number(c)]).join('');
}

export function decodePrefixPoints(code) {
  let x = 0;
  let y = 0;
  const pts = [[0, 0]];
  for (let i = 0; i < code.length; i++) {
    const d = Number(code[i]);
    x += DX[d];
    y += DY[d];
    pts.push([x, y]);
  }
  return pts;
}

// Expand a contiguous range of canonical prefixes by `expandDepth` canonical steps.
export function expandPrefixRange(prefixLen, startIndex, endIndex, expandDepth) {
  const prefixes = enumerateCanonicalPrefixes(prefixLen);
  if (startIndex < 0 || endIndex > prefixes.length || startIndex >= endIndex) {
    throw new Error(`prefix range [${startIndex}, ${endIndex}) out of bounds for len=${prefixLen} (${prefixes.length})`);
  }
  if (expandDepth === 0) {
    return prefixes.slice(startIndex, endIndex);
  }
  const visited = new Uint8Array(GRID_SIZE);
  const expanded = [];
  const suffix = new Array(expandDepth);

  for (let i = startIndex; i < endIndex; i++) {
    const p = prefixes[i];
    visited.fill(0);
    for (const [px, py] of p.points) {
      visited[(py + OFFSET) * STRIDE + (px + OFFSET)] = 1;
    }
    const pts = p.points.map(([px, py]) => [px, py]);

    function dfs(x, y, depth, turned) {
      if (depth === expandDepth) {
        expanded.push({
          code: p.code + suffix.join(''),
          turned,
          x,
          y,
          points: pts.map(([px, py]) => [px, py]),
        });
        return;
      }
      const maxDir = turned ? 4 : 2;
      for (let d = 0; d < maxDir; d++) {
        const nx = x + DX[d];
        const ny = y + DY[d];
        const cell = (ny + OFFSET) * STRIDE + (nx + OFFSET);
        if (visited[cell]) continue;
        visited[cell] = 1;
        suffix[depth] = String(d);
        pts.push([nx, ny]);
        dfs(nx, ny, depth + 1, turned || d === 1);
        pts.pop();
        visited[cell] = 0;
      }
    }

    dfs(p.x, p.y, 0, p.turned);
  }
  return expanded;
}

// Fast exact integer DFS for an already-turned canonical sub-prefix.
// Uses chunked BigInt accumulation so safe integer bounds can never overflow.
function countTurnedSubtree(visited, startX, startY, rem, deadline) {
  let totalCount = 0n;
  let totalR2 = 0n;
  let totalRet = 0n;
  let maxR2 = 0;
  let checks = 0;

  let localCount = 0;
  let localR2 = 0;
  let localRet = 0;

  function flushLocal() {
    if (localCount > 0) {
      totalCount += BigInt(localCount);
      totalR2 += BigInt(localR2);
      totalRet += BigInt(localRet);
      localCount = 0;
      localR2 = 0;
      localRet = 0;
    }
  }

  function dfs(cx, cy, r) {
    const base = cy * STRIDE + cx;
    if (r === 1) {
      const rx = cx - OFFSET;
      const ry = cy - OFFSET;
      if (!visited[base + 1]) {
        const nx = rx + 1;
        const d2 = nx * nx + ry * ry;
        localCount++;
        localR2 += d2;
        if (d2 === 1) localRet++;
        if (d2 > maxR2) maxR2 = d2;
      }
      if (!visited[base - 1]) {
        const nx = rx - 1;
        const d2 = nx * nx + ry * ry;
        localCount++;
        localR2 += d2;
        if (d2 === 1) localRet++;
        if (d2 > maxR2) maxR2 = d2;
      }
      if (!visited[base + STRIDE]) {
        const ny = ry + 1;
        const d2 = rx * rx + ny * ny;
        localCount++;
        localR2 += d2;
        if (d2 === 1) localRet++;
        if (d2 > maxR2) maxR2 = d2;
      }
      if (!visited[base - STRIDE]) {
        const ny = ry - 1;
        const d2 = rx * rx + ny * ny;
        localCount++;
        localR2 += d2;
        if (d2 === 1) localRet++;
        if (d2 > maxR2) maxR2 = d2;
      }
      return;
    }

    if (r === 6) {
      if ((++checks & 4095) === 0) {
        flushLocal();
        if (deadline !== undefined && performance.now() > deadline) {
          throw new BudgetExceededError('too large to verify: spot check exceeded time budget');
        }
      }
    }

    if (!visited[base + 1]) {
      visited[base + 1] = 1;
      dfs(cx + 1, cy, r - 1);
      visited[base + 1] = 0;
    }
    if (!visited[base - 1]) {
      visited[base - 1] = 1;
      dfs(cx - 1, cy, r - 1);
      visited[base - 1] = 0;
    }
    if (!visited[base + STRIDE]) {
      visited[base + STRIDE] = 1;
      dfs(cx, cy + 1, r - 1);
      visited[base + STRIDE] = 0;
    }
    if (!visited[base - STRIDE]) {
      visited[base - STRIDE] = 1;
      dfs(cx, cy - 1, r - 1);
      visited[base - STRIDE] = 0;
    }

    if (r === 12) flushLocal();
  }

  if (rem === 0) {
    const d2 = startX * startX + startY * startY;
    return {
      count: 1n,
      r2: BigInt(d2),
      ret: d2 === 1 ? 1n : 0n,
      maxR2: d2,
    };
  }

  dfs(startX + OFFSET, startY + OFFSET, rem);
  flushLocal();
  return { count: totalCount, r2: totalR2, ret: totalRet, maxR2 };
}

// Compute exact walks, r2_sum, polygon_returns, max_r2 for one canonical sub-prefix.
function evaluateSubPrefix(visited, sub, rem, deadline) {
  if (sub.turned) {
    visited.fill(0);
    for (const [px, py] of sub.points) {
      visited[(py + OFFSET) * STRIDE + (px + OFFSET)] = 1;
    }
    const r = countTurnedSubtree(visited, sub.x, sub.y, rem, deadline);
    return {
      walks: 8n * r.count,
      r2Sum: 8n * r.r2,
      returns: 8n * r.ret,
      maxR2: r.count > 0n ? r.maxR2 : 0,
    };
  }

  // Straight sub-prefix (0,0) -> (1,0) -> ... -> (sub.x, 0):
  // 1) Completely straight continuation of length rem (multiplicity 4).
  const endX = sub.x + rem;
  let walks = 4n;
  let r2Sum = 4n * BigInt(endX * endX);
  let returns = endX === 1 ? 4n : 0n;
  let maxR2 = endX * endX;

  // 2) First turn North after k additional East steps (0 <= k <= rem - 1), multiplicity 8.
  for (let k = 0; k < rem; k++) {
    visited.fill(0);
    for (let i = 0; i <= sub.x + k; i++) {
      visited[OFFSET * STRIDE + OFFSET + i] = 1;
    }
    const tx = sub.x + k;
    const ty = 1;
    visited[(OFFSET + ty) * STRIDE + OFFSET + tx] = 1;
    const r = countTurnedSubtree(visited, tx, ty, rem - k - 1, deadline);
    walks += 8n * r.count;
    r2Sum += 8n * r.r2;
    returns += 8n * r.ret;
    if (r.count > 0n && r.maxR2 > maxR2) maxR2 = r.maxR2;
  }

  return { walks, r2Sum, returns, maxR2 };
}

// Required kit contract: compute one deterministic slice of a unit.
export function computeSlice(spec, sliceIndex, opts = {}) {
  const { n, prefix_len, expand_depth, range, slice_count } = spec;
  if (!Number.isSafeInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= slice_count) {
    throw new Error(`sliceIndex ${sliceIndex} out of range 0..${slice_count - 1}`);
  }
  const subLen = prefix_len + expand_depth;
  const rem = n - subLen;
  if (rem < 0) throw new Error(`invalid spec: n=${n} < prefix_len+expand_depth=${subLen}`);

  const subPrefixes = expandPrefixRange(prefix_len, range.start_index, range.end_index, expand_depth);
  const visited = new Uint8Array(GRID_SIZE);
  let walks = 0n;
  let r2Sum = 0n;
  let returns = 0n;
  let maxR2 = 0;
  let processed = 0;

  for (let j = sliceIndex; j < subPrefixes.length; j += slice_count) {
    if (opts.deadline !== undefined && performance.now() > opts.deadline) {
      throw new BudgetExceededError('too large to verify: spot check exceeded time budget');
    }
    const r = evaluateSubPrefix(visited, subPrefixes[j], rem, opts.deadline);
    walks += r.walks;
    r2Sum += r.r2Sum;
    returns += r.returns;
    if (r.maxR2 > maxR2) maxR2 = r.maxR2;
    processed++;
  }

  return {
    walks: walks.toString(),
    r2_sum: r2Sum.toString(),
    polygon_returns: returns.toString(),
    max_r2: maxR2,
    subprefixes: processed,
  };
}

// Required kit contract: fold ordered slice outputs into the unit result.
export function foldSlices(spec, sliceOutputs) {
  let walks = 0n;
  let r2Sum = 0n;
  let returns = 0n;
  let maxR2 = 0;
  let subprefixes = 0;

  for (const s of sliceOutputs) {
    walks += BigInt(s.walks);
    r2Sum += BigInt(s.r2_sum);
    returns += BigInt(s.polygon_returns);
    if (s.max_r2 > maxR2) maxR2 = s.max_r2;
    subprefixes += s.subprefixes;
  }

  return {
    n: spec.n,
    walks: walks.toString(),
    r2_sum: r2Sum.toString(),
    polygon_returns: returns.toString(),
    max_r2: maxR2,
    subprefixes,
  };
}

// Required kit contract: internal arithmetic consistency checks (Layer 1).
export function verifyResultConsistency(spec, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return 'result must be an object';
  }
  const expectedKeys = ['n', 'walks', 'r2_sum', 'polygon_returns', 'max_r2', 'subprefixes'];
  for (const k of Object.keys(result)) {
    if (!expectedKeys.includes(k)) return `result has unknown field "${k}"`;
  }
  for (const k of expectedKeys) {
    if (!Object.hasOwn(result, k)) return `result is missing "${k}"`;
  }
  if (result.n !== spec.n) return `result.n (${result.n}) does not match spec.n (${spec.n})`;
  for (const field of ['walks', 'r2_sum', 'polygon_returns']) {
    if (typeof result[field] !== 'string' || !DECIMAL_RE.test(result[field]) ||
        (result[field].length > 1 && result[field].startsWith('0'))) {
      return `result.${field} must be a canonical non-negative decimal integer string`;
    }
  }
  const walks = BigInt(result.walks);
  const r2Sum = BigInt(result.r2_sum);
  const returns = BigInt(result.polygon_returns);
  if (!Number.isSafeInteger(result.max_r2) || result.max_r2 < 0 || result.max_r2 > spec.n * spec.n) {
    return `result.max_r2 (${result.max_r2}) must be 0..${spec.n * spec.n}`;
  }
  if (!Number.isSafeInteger(result.subprefixes) || result.subprefixes < 1) {
    return 'result.subprefixes must be a positive integer';
  }
  if (walks < 4n) return 'result.walks must be at least 4';
  if (walks % 4n !== 0n) return 'result.walks must be divisible by 4 (lattice symmetry)';
  if (returns > walks) return 'result.polygon_returns cannot exceed result.walks';
  // Even-length walks on Z^2 always end at even Manhattan distance, never at distance 1.
  if (spec.n % 2 === 0 && returns !== 0n) {
    return `even walk length n=${spec.n} must have 0 polygon_returns`;
  }
  // Exact lattice squared-displacement bounds on Z^2:
  // Even n >= 2: every SAW ends at r^2 >= 2 (polygon_returns = 0).
  // Odd n >= 3: polygon returns have r^2 = 1; all other SAWs have r^2 >= 5.
  const odd = spec.n % 2 === 1;
  const minNonReturnR2 = odd ? (spec.n === 1 ? 1n : 5n) : 2n;
  const nonReturns = walks - returns;
  if (nonReturns > 0n && BigInt(result.max_r2) < minNonReturnR2) {
    return `result.max_r2 (${result.max_r2}) is below minimum attainable non-return distance ${minNonReturnR2}`;
  }
  if (nonReturns === 0n && result.max_r2 !== 1) {
    return `result.max_r2 (${result.max_r2}) must be 1 when all walks are polygon returns`;
  }
  const minR2Sum = returns + (nonReturns > 0n ? (nonReturns - 1n) * minNonReturnR2 + BigInt(result.max_r2) : 0n);
  const maxR2Sum = returns + nonReturns * BigInt(result.max_r2);
  if (r2Sum < minR2Sum || r2Sum > maxR2Sum) {
    return 'result.r2_sum violates exact lattice bounds';
  }
  return null;
}

export function formatSummary(spec, result) {
  return `n=${result.n} walks=${result.walks} maxR2=${result.max_r2}`;
}

// Compute fast subtree continuation weights for load-balancing prefix ranges.
function prefixWeights(prefixLen, probeSteps = 6) {
  const prefixes = enumerateCanonicalPrefixes(prefixLen);
  const visited = new Uint8Array(GRID_SIZE);
  return prefixes.map((p) => {
    const r = evaluateSubPrefix(visited, p, probeSteps);
    return Number(r.walks / 4n);
  });
}

// Partition [0, weights.length) into contiguous blocks matching target weight shares.
function balancedSplit(weights, targets) {
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const targetSum = targets.reduce((a, b) => a + b, 0);
  const blocks = [];
  let cursor = 0;
  let cumTarget = 0;
  let cumWeight = 0;

  for (let i = 0; i < targets.length; i++) {
    cumTarget += targets[i];
    const remainingBlocks = targets.length - i - 1;
    if (remainingBlocks === 0) {
      blocks.push([cursor, weights.length]);
      break;
    }
    const idealWeight = (cumTarget / targetSum) * totalWeight;
    const maxEnd = weights.length - remainingBlocks;
    let end = cursor + 1;
    let w = cumWeight + weights[cursor];
    while (end < maxEnd && Math.abs(w + weights[end] - idealWeight) <= Math.abs(w - idealWeight)) {
      w += weights[end];
      end++;
    }
    blocks.push([cursor, end]);
    cumWeight = w;
    cursor = end;
  }
  return blocks;
}

// Deterministic partition of Walk Frontier into 3 calibration seeds + 265 open units
// across the three cost tiers (starter ~5 core-min, standard ~1 core-hr, showcase ~8 core-hr).
const BAND_PLANS = [
  // Seeds (run by us on day one): complete canonical spaces for n=20, 21, 22
  { n: 20, prefixLen: 4, expandDepth: 4, seed: true, tier: 'starter', slices: 32, estMin: 1, blocks: 1 },
  { n: 21, prefixLen: 4, expandDepth: 4, seed: true, tier: 'starter', slices: 32, estMin: 1, blocks: 1 },
  { n: 22, prefixLen: 4, expandDepth: 4, seed: true, tier: 'starter', slices: 32, estMin: 1, blocks: 1 },
  // Starter tier (~5 core-min each, points: 1, 64 slices -> ~4.5-5.0 s/slice)
  { n: 27, prefixLen: 5, expandDepth: 5, seed: false, tier: 'starter', slices: 64, estMin: 5, blocks: 4 },
  { n: 28, prefixLen: 6, expandDepth: 5, seed: false, tier: 'starter', slices: 64, estMin: 5, blocks: 10 },
  { n: 29, prefixLen: 7, expandDepth: 5, seed: false, tier: 'starter', slices: 64, estMin: 5, blocks: 26 },
  { n: 30, prefixLen: 8, expandDepth: 5, seed: false, tier: 'starter', slices: 64, estMin: 5, blocks: 70 },
  // Standard tier (~1 core-hour each, points: 12, 512 slices -> ~6.8-7.0 s/slice)
  { n: 31, prefixLen: 6, expandDepth: 6, seed: false, tier: 'standard', slices: 512, estMin: 60, blocks: 16 },
  { n: 32, prefixLen: 7, expandDepth: 6, seed: false, tier: 'standard', slices: 512, estMin: 60, blocks: 42 },
  // Frontier n=33 (~110 core-hours total): 52 standard blocks (~1 core-hr) + 8 showcase blocks (~7.3 core-hr)
  {
    n: 33,
    prefixLen: 8,
    seed: false,
    mixed: [
      { tier: 'standard', slices: 512, expandDepth: 6, estMin: 60, blocks: 52, weight: 1 },
      { tier: 'showcase', slices: 4096, expandDepth: 7, estMin: 480, blocks: 8, weight: 7.5 },
    ],
  },
  // Deep frontier n=34 (~294 core-hours total): 37 showcase blocks (~8 core-hr, 4096 slices -> ~7.0 s/slice)
  { n: 34, prefixLen: 8, expandDepth: 7, seed: false, tier: 'showcase', slices: 4096, estMin: 480, blocks: 37 },
];

export function partitionProblem() {
  const seeds = [];
  const units = [];
  let seq = 1;

  for (const plan of BAND_PLANS) {
    const prefixes = enumerateCanonicalPrefixes(plan.prefixLen);
    const weights = prefixWeights(plan.prefixLen, plan.prefixLen >= 8 ? 5 : 6);
    const isFrontier = plan.n >= FRONTIER_START_N;

    const specsForBand = plan.mixed
      ? plan.mixed.flatMap((g) =>
        Array.from({ length: g.blocks }, () => ({
          tier: g.tier,
          slices: g.slices,
          expandDepth: g.expandDepth,
          estMin: g.estMin,
          weight: g.weight,
        })),
      )
      : Array.from({ length: plan.blocks }, () => ({
        tier: plan.tier,
        slices: plan.slices,
        expandDepth: plan.expandDepth,
        estMin: plan.estMin,
        weight: 1,
      }));

    const ranges = balancedSplit(weights, specsForBand.map((s) => s.weight));
    const totalBlocksInBand = ranges.length;

    for (let b = 0; b < totalBlocksInBand; b++) {
      const id = `w${String(seq++).padStart(3, '0')}`;
      const [startIdx, endIdx] = ranges[b];
      const meta = specsForBand[b];
      const firstCode = prefixes[startIdx].code;
      const lastCode = prefixes[endIdx - 1].code;
      const firstDir = prefixToDirections(firstCode);
      const lastDir = prefixToDirections(lastCode);
      const tierInfo = TIER_SPEC[meta.tier];
      const points = plan.seed ? 1 : tierInfo.points;
      const minutes = plan.seed ? 1 : tierInfo.coreMinutes;
      const costText = minutes >= 60
        ? `${minutes / 60} core-hour${minutes > 60 ? 's' : ''} (${minutes} core-minutes)`
        : `${minutes} core-minutes`;

      const bandKind = plan.seed
        ? `seed calibration for length ${plan.n}`
        : isFrontier
          ? `frontier block ${b + 1} of ${totalBlocksInBand} for length ${plan.n}`
          : `known-term block ${b + 1} of ${totalBlocksInBand} for length ${plan.n}`;

      const item = {
        item_id: id,
        title: `n=${plan.n} block ${b + 1}/${totalBlocksInBand} (${firstDir}..${lastDir})`,
        brief: [
          `Compute exact ${plan.n}-step self-avoiding walks on the 2D square lattice for canonical prefixes ${startIdx}..${endIdx - 1} of length ${plan.prefixLen} (${firstDir} through ${lastDir}).`,
          '',
          `Your computer does the work; your agent only starts it. Run:`,
          `node tools/worker/run.mjs desk/items/${id}.json --agreement`,
          '',
          `This ${bandKind} uses ${meta.slices} deterministic slices and needs about ${costText} on CPU. Check locally with node tools/desk-check/local.mjs units/${id}.json before submitting.`,
        ].join('\n'),
        acceptance: [
          `One canonical JSON result file at units/${id}.json, at most 65,536 bytes.`,
          `Matches base range n=${plan.n}, prefix_len=${plan.prefixLen}, indices ${startIdx}..${endIdx - 1}, worker_version ${WORKER_VERSION}, ${meta.slices} slice digests, running digest, deterministic spot check, and ${plan.seed ? 'seed verification' : 'blind agreement (agree=2)'}.`,
        ].join(' '),
        points,
        slot_path: `units/${id}.json`,
        check_kind: 'auto',
        ...(plan.seed ? {} : { agree: 2 }),
        depends_on: [],
        spec: {
          n: plan.n,
          prefix_len: plan.prefixLen,
          expand_depth: meta.expandDepth,
          range: {
            n: plan.n,
            prefix_len: plan.prefixLen,
            start_index: startIdx,
            end_index: endIdx,
            first_prefix: firstCode,
            last_prefix: lastCode,
          },
          slice_count: meta.slices,
          spot_check_slices: 1,
          band_index: b,
          band_total: totalBlocksInBand,
          estimated_core_minutes: minutes,
          is_frontier: isFrontier,
        },
        detail: {
          summary: plan.seed
            ? `Calibration block enumerating every ${plan.n}-step self-avoiding walk on the square grid (${firstDir} through ${lastDir}) to verify the worker against published counts.`
            : isFrontier
              ? `Frontier ${meta.tier} block ${b + 1} of ${totalBlocksInBand} at length n=${plan.n}, enumerating canonical prefixes ${firstDir} through ${lastDir} to push the direct-enumeration frontier.`
              : `Reproduce known term n=${plan.n} (block ${b + 1} of ${totalBlocksInBand}) across canonical prefixes ${firstDir} through ${lastDir}, recording exact walk count and squared-distance sum.`,
          tier: meta.tier,
          effort: {
            minutes,
            model: 'light',
            why: `${costText} on CPU (deterministic local worker; agent only starts it)`,
          },
          preview: `thumbs/slot-${id}.svg`,
          needs: [
            `Exact ${plan.n}-step SAW census over ${endIdx - startIdx} canonical prefixes (${firstDir}..${lastDir})`,
            `Run tools/worker/run.mjs desk/items/${id}.json --agreement with worker v${WORKER_VERSION}`,
            `Submit units/${id}.json for spot check and 2-way blind agreement`,
          ],
        },
      };

      if (plan.seed) seeds.push(item);
      else units.push(item);
    }
  }

  return { seeds, units };
}

// Prove every band partitions [0, P(prefix_len)) with zero gaps and zero overlaps.
export function verifyPartition({ seeds, units }) {
  const byN = new Map();
  for (const item of [...seeds, ...units]) {
    const { n, prefix_len, range } = item.spec;
    if (!byN.has(n)) byN.set(n, { prefix_len, ranges: [] });
    const entry = byN.get(n);
    if (entry.prefix_len !== prefix_len) {
      return `n=${n} mixes prefix_len ${entry.prefix_len} and ${prefix_len}`;
    }
    entry.ranges.push(range);
  }
  for (const [n, { prefix_len, ranges }] of byN) {
    const totalPrefixes = enumerateCanonicalPrefixes(prefix_len).length;
    ranges.sort((a, b) => a.start_index - b.start_index);
    let cursor = 0;
    for (const r of ranges) {
      if (r.start_index !== cursor) {
        return `n=${n}: gap or overlap at prefix index ${cursor} (got ${r.start_index})`;
      }
      if (r.end_index <= r.start_index) return `n=${n}: empty range [${r.start_index}, ${r.end_index})`;
      cursor = r.end_index;
    }
    if (cursor !== totalPrefixes) {
      return `n=${n}: partition ended at ${cursor}, expected ${totalPrefixes}`;
    }
  }
  return null;
}

// Assemble all accepted units and open slots into the published site index.
export function assembleResults(accepted, openItems) {
  const bandMap = new Map();
  for (const meta of BAND_META) {
    bandMap.set(meta.n, {
      n: meta.n,
      label: meta.label,
      role: meta.role,
      known_walks: meta.known,
      total_units: 0,
      accepted_units: 0,
      walks: 0n,
      r2_sum: 0n,
      polygon_returns: 0n,
      max_r2: 0,
      core_seconds: 0,
      estimated_core_minutes: 0,
      verified_known: null,
    });
  }

  let grandWalks = 0n;
  let grandCoreSeconds = 0;

  const acceptedRows = accepted.map((u) => {
    const spec = u.item.spec;
    const res = u.data.result;
    const band = bandMap.get(spec.n);
    const estCoreSec = (spec.estimated_core_minutes ?? 5) * 60;
    const measuredCoreSec = u.data.measured?.core_seconds ?? null;
    // Never let untrusted contributor-reported measured timings inflate published open-slot totals.
    const effectiveCoreSec = u.isSeed && measuredCoreSec !== null ? measuredCoreSec : estCoreSec;

    grandWalks += BigInt(res.walks);
    grandCoreSeconds += effectiveCoreSec;

    if (band) {
      band.total_units++;
      band.accepted_units++;
      band.walks += BigInt(res.walks);
      band.r2_sum += BigInt(res.r2_sum);
      band.polygon_returns += BigInt(res.polygon_returns);
      if (res.max_r2 > band.max_r2) band.max_r2 = res.max_r2;
      band.core_seconds += effectiveCoreSec;
      band.estimated_core_minutes += spec.estimated_core_minutes ?? 5;
    }

    return {
      id: u.id,
      title: u.item.title,
      tier: u.item.detail?.tier ?? 'starter',
      points: u.item.points,
      author: u.author,
      isSeed: u.isSeed,
      n: spec.n,
      prefix_len: spec.prefix_len,
      band_index: spec.band_index,
      band_total: spec.band_total,
      is_frontier: Boolean(spec.is_frontier),
      range: u.data.range,
      first_dir: prefixToDirections(u.data.range.first_prefix),
      last_dir: prefixToDirections(u.data.range.last_prefix),
      result: res,
      digest: u.data.digest,
      worker_version: u.data.worker_version,
      measured: u.data.measured,
      estimated_core_minutes: spec.estimated_core_minutes ?? 5,
      core_hours: round3(effectiveCoreSec / 3600),
      measured_source: measuredCoreSec !== null ? 'measured' : 'nominal',
      detail: u.item.detail,
    };
  });

  const openRows = openItems.map(({ id, item }) => {
    const spec = item.spec;
    const band = bandMap.get(spec.n);
    if (band) {
      band.total_units++;
      band.estimated_core_minutes += spec.estimated_core_minutes ?? 5;
    }
    return {
      id,
      title: item.title,
      tier: item.detail?.tier ?? 'starter',
      points: item.points,
      agree: item.agree ?? 2,
      n: spec.n,
      prefix_len: spec.prefix_len,
      band_index: spec.band_index,
      band_total: spec.band_total,
      is_frontier: Boolean(spec.is_frontier),
      range: spec.range,
      first_dir: prefixToDirections(spec.range.first_prefix),
      last_dir: prefixToDirections(spec.range.last_prefix),
      slice_count: spec.slice_count,
      estimated_core_minutes: spec.estimated_core_minutes ?? 5,
      detail: item.detail,
    };
  });

  const bands = [...bandMap.values()].map((b) => {
    const complete = b.total_units > 0 && b.accepted_units === b.total_units;
    const walksStr = b.walks.toString();
    const verifiedKnown = complete && b.known_walks !== null ? walksStr === b.known_walks : null;
    return {
      n: b.n,
      label: b.label,
      role: b.role,
      known_walks: b.known_walks,
      total_units: b.total_units,
      accepted_units: b.accepted_units,
      complete,
      verified_known: verifiedKnown,
      walks: walksStr,
      r2_sum: b.r2_sum.toString(),
      polygon_returns: b.polygon_returns.toString(),
      max_r2: b.max_r2,
      core_hours: round3(b.core_seconds / 3600),
      estimated_core_hours: round3(b.estimated_core_minutes / 60),
    };
  });

  return {
    version: 1,
    project: 'walk-frontier',
    worker_version: WORKER_VERSION,
    frontier_start_n: FRONTIER_START_N,
    generated_by: 'tools/assemble.mjs',
    totals: {
      total_units: acceptedRows.length + openRows.length,
      accepted_units: acceptedRows.length,
      open_units: openRows.length,
      walks: grandWalks.toString(),
      core_hours: round3(grandCoreSeconds / 3600),
    },
    bands,
    accepted: acceptedRows,
    openSlots: openRows,
  };
}
