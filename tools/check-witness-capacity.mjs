// Bound every open result's byte size without enumerating its complete walks.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { KNOWN_SAW_COUNTS } from './worker/known.mjs';
import { expandPrefixRange, WORKER_VERSION } from './worker/task.mjs';
import { buildResultObject, serializeResult } from './worker/lib.mjs';

const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
const endpoints = new Map();
const visited = new Set([0]);
// Coordinates stay within [-18,18], so this integer key is injective.
function enumerateNine(x,y,steps) {
  if (steps === 9) {
    const key = 100*x+y;
    endpoints.set(key, (endpoints.get(key) ?? 0)+1);
    return;
  }
  for (const [dx,dy] of dirs) {
    const key = 100*(x+dx)+y+dy;
    if (visited.has(key)) continue;
    visited.add(key);
    enumerateNine(x+dx,y+dy,steps+1);
    visited.delete(key);
  }
}
enumerateNine(0,0,0);
const pairs = new Map();
let countNine = 0, sumNine = 0;
for (const [u, count] of endpoints) {
  const x = Math.round(u/100), y = u-100*x;
  countNine += count;
  sumNine += (x*x+y*y)*count;
  for (const [v,other] of endpoints) pairs.set(u+v,(pairs.get(u+v) ?? 0)+count*other);
}
assert.equal(countNine, 16268);
const bits = n => n === 0 ? 0 : Math.ceil(Math.log2(n+1));
const maxima = {};
const configs = new URL('../desk/items/', import.meta.url);
for (const file of readdirSync(configs).sort()) {
  const {item_id, spec, agree, detail} = JSON.parse(readFileSync(new URL(file,configs)));
  if (agree !== 2) continue;
  const {n, range, prefix_len, expand_depth, slice_count} = spec;
  const remaining = n-prefix_len-expand_depth;
  const expanded = expandPrefixRange(prefix_len,range.start_index,range.end_index,expand_depth);
  const maxPrefixes = Math.ceil(expanded.length/slice_count);
  const count = maxPrefixes * Number(KNOWN_SAW_COUNTS[remaining]);
  let widths = [bits(count),bits(count*n*n),n%2 ? bits(count) : 0];
  if (slice_count === 4096 && n%2) {
    assert.equal(remaining, 18);
    const max = [0,0];
    for (let i=0;i<slice_count;i++) {
      let sum=0, hits=0;
      for (let j=i;j<expanded.length;j+=slice_count) {
        const {x,y} = expanded[j];
        // Gluing arbitrary nine-step walks includes every valid 18-step suffix.
        // Symmetry cancels the cross terms in the squared-displacement sum.
        sum += (countNine**2*(x*x+y*y) + 2*countNine*sumNine)/4;
        for (const [dx,dy] of dirs) {
          if (dx === 1) continue; // Every prefix already visited (1,0).
          hits += pairs.get((dx-x)*100+dy-y) ?? 0;
        }
      }
      max[0] = Math.max(max[0],sum);
      max[1] = Math.max(max[1],hits);
    }
    widths = [bits(count), ...max.map(bits)];
  }
  const distances = new Set([0]);
  for(let x=0;x<=n;x++) for (let y=0;x+y<=n;y++) if((x+y)%2===n%2) distances.add(x*x+y*y);
  widths.push(bits(distances.size-1));
  assert.ok(widths.every(w => w<=64));
  const rowBits = widths.reduce((a,b)=>a+b);
  const summaryLength = 8 + 2*Math.ceil(slice_count*rowBits/13);
  const digestLength = slice_count<=512 ? 4*Math.ceil(slice_count*8/3) : 64;
  // Forty decimal places per count and twenty per timing cover these partitions.
  const result = {n,walks:'9'.repeat(40),r2_sum:'9'.repeat(40),polygon_returns:'9'.repeat(40),
    max_r2:n*n,subprefixes:expanded.length};
  const envelope = buildResultObject({unitId:item_id,workerVersion:WORKER_VERSION,range,result,
    sliceSummaries:'',sliceDigestsB64:'x'.repeat(digestLength),measured:null});
  envelope.measured={wall_seconds:'9'.repeat(20),core_seconds:'9'.repeat(20),threads:4096};
  const maxBytes = Buffer.byteLength(serializeResult(envelope)) + summaryLength;
  assert.ok(maxBytes<=65536, item_id+' exceeds slot capacity: '+maxBytes);
  const prior = maxima[detail.tier];
  if (!prior || prior.maxBytes < maxBytes) maxima[detail.tier]={item_id,rowBits,maxBytes};
}
console.log(JSON.stringify(maxima));
