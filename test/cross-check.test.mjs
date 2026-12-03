import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  computeSlice,
  enumerateCanonicalPrefixes,
  foldSlices,
} from '../tools/worker/task.mjs';
import { KNOWN_SAW_COUNTS } from '../tools/worker/known.mjs';
import { checkUnitFile } from '../tools/desk-check/work-unit.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

// Deliberately simple, unoptimized, non-canonicalized brute-force SAW enumerator.
// Explores all 4 directions from (0, 0) with a plain Set of "x,y" keys.
function bruteForceAllWalks(n) {
  let walks = 0n;
  let r2Sum = 0n;
  let returns = 0n;
  let maxR2 = 0;
  const byCanonicalPrefix = new Map();
  const visited = new Set(['0,0']);
  const steps = [];

  function canonicalizePrefix(rawSteps, len) {
    // Rotate so rawSteps[0] becomes 0 (East).
    const rot = (4 - rawSteps[0]) & 3;
    const rotated = [];
    for (let i = 0; i < len; i++) rotated.push((rawSteps[i] + rot) & 3);
    // Reflect across x-axis (swap 1 <-> 3) if first non-0 step is 3 (South).
    let flip = false;
    for (let i = 1; i < len; i++) {
      if (rotated[i] === 1) break;
      if (rotated[i] === 3) { flip = true; break; }
    }
    if (flip) {
      for (let i = 0; i < len; i++) {
        if (rotated[i] === 1) rotated[i] = 3;
        else if (rotated[i] === 3) rotated[i] = 1;
      }
    }
    return rotated.join('');
  }

  function dfs(x, y, depth) {
    if (depth === n) {
      const d2 = x * x + y * y;
      walks += 1n;
      r2Sum += BigInt(d2);
      if (d2 === 1) returns += 1n;
      if (d2 > maxR2) maxR2 = d2;
      if (n >= 4) {
        const key = canonicalizePrefix(steps, Math.min(4, n));
        let bucket = byCanonicalPrefix.get(key);
        if (!bucket) {
          bucket = { walks: 0n, r2Sum: 0n, returns: 0n, maxR2: 0 };
          byCanonicalPrefix.set(key, bucket);
        }
        bucket.walks += 1n;
        bucket.r2Sum += BigInt(d2);
        if (d2 === 1) bucket.returns += 1n;
        if (d2 > bucket.maxR2) bucket.maxR2 = d2;
      }
      return;
    }
    for (let d = 0; d < 4; d++) {
      const nx = x + DX[d];
      const ny = y + DY[d];
      const k = `${nx},${ny}`;
      if (visited.has(k)) continue;
      visited.add(k);
      steps.push(d);
      dfs(nx, ny, depth + 1);
      steps.pop();
      visited.delete(k);
    }
  }

  dfs(0, 0, 0);
  return { walks, r2Sum, returns, maxR2, byCanonicalPrefix };
}

test('worker matches independent brute-force SAW enumerator across n=4..10', () => {
  for (let n = 4; n <= 10; n++) {
    const brute = bruteForceAllWalks(n);
    assert.equal(brute.walks.toString(), KNOWN_SAW_COUNTS[n], `brute force mismatch vs OEIS at n=${n}`);

    const prefixLen = Math.min(4, n - 1);
    const prefixes = enumerateCanonicalPrefixes(prefixLen);
    const spec = {
      n,
      prefix_len: prefixLen,
      expand_depth: n >= 7 ? 2 : 0,
      range: {
        n,
        prefix_len: prefixLen,
        start_index: 0,
        end_index: prefixes.length,
        first_prefix: prefixes[0].code,
        last_prefix: prefixes[prefixes.length - 1].code,
      },
      slice_count: 8,
    };
    const slices = Array.from({ length: spec.slice_count }, (_, s) => computeSlice(spec, s));
    const folded = foldSlices(spec, slices);
    assert.equal(folded.walks, brute.walks.toString(), `walks mismatch at n=${n}`);
    assert.equal(folded.r2_sum, brute.r2Sum.toString(), `r2_sum mismatch at n=${n}`);
    assert.equal(folded.polygon_returns, brute.returns.toString(), `returns mismatch at n=${n}`);
    assert.equal(folded.max_r2, brute.maxR2, `max_r2 mismatch at n=${n}`);
  }
});

test('worker matches independent brute force on >300 individual prefix sub-problems', () => {
  let casesChecked = 0;
  // Compare every individual length-4 prefix bucket across n=5..9, plus multi-prefix slices & slice counts.
  for (let n = 5; n <= 9; n++) {
    const brute = bruteForceAllWalks(n);
    const prefixes = enumerateCanonicalPrefixes(4);
    for (let i = 0; i < prefixes.length; i++) {
      for (const sliceCount of [1, 3, 7]) {
        const spec = {
          n,
          prefix_len: 4,
          expand_depth: n >= 7 ? 1 : 0,
          range: {
            n,
            prefix_len: 4,
            start_index: i,
            end_index: i + 1,
            first_prefix: prefixes[i].code,
            last_prefix: prefixes[i].code,
          },
          slice_count: sliceCount,
        };
        const slices = Array.from({ length: sliceCount }, (_, s) => computeSlice(spec, s));
        const folded = foldSlices(spec, slices);
        const expected = brute.byCanonicalPrefix.get(prefixes[i].code);
        assert.ok(expected, `missing brute bucket for ${prefixes[i].code} at n=${n}`);
        assert.equal(folded.walks, expected.walks.toString(), `walks mismatch n=${n} prefix=${prefixes[i].code}`);
        assert.equal(folded.r2_sum, expected.r2Sum.toString(), `r2 mismatch n=${n} prefix=${prefixes[i].code}`);
        assert.equal(folded.polygon_returns, expected.returns.toString(), `returns mismatch n=${n} prefix=${prefixes[i].code}`);
        assert.equal(folded.max_r2, expected.maxR2, `max_r2 mismatch n=${n} prefix=${prefixes[i].code}`);
        casesChecked++;
      }
    }
    // Also test contiguous multi-prefix blocks [a, b) for every pair 0 <= a < b <= 13 at n=6,7,8.
    if (n >= 6 && n <= 8) {
      for (let a = 0; a < prefixes.length; a++) {
        for (let b = a + 2; b <= prefixes.length; b += 2) {
          const spec = {
            n,
            prefix_len: 4,
            expand_depth: 1,
            range: {
              n,
              prefix_len: 4,
              start_index: a,
              end_index: b,
              first_prefix: prefixes[a].code,
              last_prefix: prefixes[b - 1].code,
            },
            slice_count: 5,
          };
          const slices = Array.from({ length: 5 }, (_, s) => computeSlice(spec, s));
          const folded = foldSlices(spec, slices);
          let w = 0n;
          let r2 = 0n;
          let ret = 0n;
          for (let k = a; k < b; k++) {
            const bkt = brute.byCanonicalPrefix.get(prefixes[k].code);
            w += bkt.walks;
            r2 += bkt.r2Sum;
            ret += bkt.returns;
          }
          assert.equal(folded.walks, w.toString());
          assert.equal(folded.r2_sum, r2.toString());
          assert.equal(folded.polygon_returns, ret.toString());
          casesChecked++;
        }
      }
    }
  }
  assert.ok(casesChecked >= 300, `expected >= 300 cross-check cases, ran ${casesChecked}`);
});

test('all three real seed units verify and match published OEIS A001411 counts', async () => {
  const expected = [
    ['w001', 20, KNOWN_SAW_COUNTS[20]],
    ['w002', 21, KNOWN_SAW_COUNTS[21]],
    ['w003', 22, KNOWN_SAW_COUNTS[22]],
  ];
  for (const [id, n, count] of expected) {
    const file = join(ROOT, 'units', `${id}.json`);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(data.result.n, n);
    assert.equal(data.result.walks, count, `seed ${id} must match OEIS A001411[${n}]`);
    const res = await checkUnitFile(file, {
      itemId: id,
      specsDir: join(ROOT, 'desk', 'items'),
      baseSha: '1'.repeat(40),
    });
    assert.equal(res.ok, true, `seed ${id} check failed: ${res.errors?.join('; ')}`);
  }
});
