import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  buildResultObject,
  canonicalAgreementBytes,
  packSliceDigests,
  serializeResult,
} from '../tools/worker/lib.mjs';
import { runWorker } from '../tools/worker/run.mjs';
import * as task from '../tools/worker/task.mjs';
import { checkUnitText, validateWorkUnitItem } from '../tools/desk-check/work-unit.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BASE_A = 'a'.repeat(40);
const BASE_B = 'b'.repeat(40);

// Fast synthetic n=14 unit fixture using the exact Walk Frontier task module.
function makeSmallUnit(id = 'w004', startIndex = 0, endIndex = 5, slices = 8) {
  const prefixes = task.enumerateCanonicalPrefixes(4);
  return {
    item_id: id,
    title: `Test n=14 block`,
    brief: 'Run local worker.',
    acceptance: 'Canonical JSON.',
    points: 1,
    slot_path: `units/${id}.json`,
    check_kind: 'auto',
    agree: 2,
    depends_on: [],
    spec: {
      n: 14,
      prefix_len: 4,
      expand_depth: 2,
      range: {
        n: 14,
        prefix_len: 4,
        start_index: startIndex,
        end_index: endIndex,
        first_prefix: prefixes[startIndex].code,
        last_prefix: prefixes[endIndex - 1].code,
      },
      slice_count: slices,
      spot_check_slices: 1,
    },
  };
}

function scratch(t) {
  const dir = mkdtempSync(join(ROOT, '.wf-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('lying worker, skipped range, stale version, wrong unit, and bad consistency all fail', async (t) => {
  const dir = scratch(t);
  const item = makeSmallUnit('w004', 0, 5, 8);
  const itemPath = join(dir, 'w004.json');
  const outPath = join(dir, 'result.json');
  writeFileSync(itemPath, JSON.stringify(item));

  const run = await runWorker({ unitFile: itemPath, outPath, threads: 2, quiet: true });
  const honest = run.result;

  // Honest result passes for both base SHAs.
  for (const sha of [BASE_A, BASE_B]) {
    const ok = await checkUnitText(serializeResult(honest), { expectedId: 'w004', item, task, baseSha: sha });
    assert.equal(ok.ok, true, ok.errors?.join('; '));
  }

  // 1. Liar: wrong walks with untouched running digest.
  const lie1 = { ...honest, result: { ...honest.result, walks: (BigInt(honest.result.walks) + 4n).toString() } };
  const r1 = await checkUnitText(serializeResult(lie1), { expectedId: 'w004', item, task, baseSha: BASE_A });
  assert.equal(r1.ok, false);
  assert.match(r1.errors[0], /running digest/);

  // 2. Clever liar: forged slice digests + recomputed valid running digest -> caught by spot check.
  const fakeSlices = packSliceDigests(Array.from({ length: 8 }, (_, i) => `${(i + 1).toString(16).padStart(16, 'f')}`));
  const lie2 = buildResultObject({
    unitId: 'w004',
    workerVersion: task.WORKER_VERSION,
    range: item.spec.range,
    result: honest.result,
    sliceDigestsB64: fakeSlices,
    sliceSummaries: honest.slice_summaries,
    measured: null,
  });
  const r2 = await checkUnitText(serializeResult(lie2), { expectedId: 'w004', item, task, baseSha: BASE_A });
  assert.equal(r2.ok, false);
  assert.match(r2.errors[0], /slice digest table/);

  // 3. Skipped range (only [0, 3) instead of [0, 5)).
  const shrunk = makeSmallUnit('w004', 0, 3, 8);
  const shrunkFile = join(dir, 'shrunk.json');
  const shrunkOut = join(dir, 'shrunk-out.json');
  writeFileSync(shrunkFile, JSON.stringify(shrunk));
  const shrunkRun = await runWorker({ unitFile: shrunkFile, outPath: shrunkOut, threads: 1, quiet: true });
  const r3 = await checkUnitText(serializeResult(shrunkRun.result), { expectedId: 'w004', item, task, baseSha: BASE_A });
  assert.equal(r3.ok, false);
  assert.match(r3.errors[0], /range does not match/);

  // 4. Stale worker version.
  const stale = buildResultObject({
    unitId: 'w004',
    workerVersion: '0.1.0',
    range: item.spec.range,
    result: honest.result,
    sliceDigestsB64: honest.slice_digests,
    sliceSummaries: honest.slice_summaries,
    measured: null,
  });
  const r4 = await checkUnitText(serializeResult(stale), { expectedId: 'w004', item, task, baseSha: BASE_A });
  assert.equal(r4.ok, false);
  assert.match(r4.errors[0], /stale or unknown worker_version/);

  // 5. Result for another unit (submitted into w005 slot).
  const r5 = await checkUnitText(serializeResult(honest), {
    expectedId: 'w005',
    item: makeSmallUnit('w005', 5, 10, 8),
    task,
    baseSha: BASE_A,
  });
  assert.equal(r5.ok, false);
  assert.match(r5.errors[0], /result is for unit w004, not slot w005/);

  // 6. Arithmetic inconsistency: even n with non-zero polygon_returns.
  const badParity = buildResultObject({
    unitId: 'w004',
    workerVersion: task.WORKER_VERSION,
    range: item.spec.range,
    result: { ...honest.result, polygon_returns: '4' },
    sliceDigestsB64: honest.slice_digests,
    sliceSummaries: honest.slice_summaries,
    measured: null,
  });
  const r6 = await checkUnitText(serializeResult(badParity), { expectedId: 'w004', item, task, baseSha: BASE_A });
  assert.equal(r6.ok, false);
  assert.match(r6.errors[0], /polygon_returns/);
});

test('Walk Frontier worker is deterministic across thread counts and resumes cleanly', async (t) => {
  const dir = scratch(t);
  const item = makeSmallUnit('w004', 0, 5, 8);
  const itemPath = join(dir, 'w004.json');
  writeFileSync(itemPath, JSON.stringify(item));

  const out1 = join(dir, 't1.json');
  const out4 = join(dir, 't4.json');
  const r1 = await runWorker({ unitFile: itemPath, outPath: out1, checkpointPath: join(dir, 'c1.json'), threads: 1, agreement: true, quiet: true });
  const r4 = await runWorker({ unitFile: itemPath, outPath: out4, checkpointPath: join(dir, 'c4.json'), threads: 4, agreement: true, quiet: true });
  assert.equal(readFileSync(out1).equals(readFileSync(out4)), true);
  assert.equal(canonicalAgreementBytes(r1.result).equals(canonicalAgreementBytes(r4.result)), true);

  // Resume after interruption at slice 3 of 8.
  const outRes = join(dir, 'res.json');
  const ckpt = join(dir, 'res.ckpt.json');
  const p1 = await runWorker({ unitFile: itemPath, outPath: outRes, checkpointPath: ckpt, threads: 2, agreement: true, maxSlicesToRun: 3, quiet: true });
  assert.equal(p1.completed, false);
  assert.equal(p1.slicesDone, 3);
  const p2 = await runWorker({ unitFile: itemPath, outPath: outRes, checkpointPath: ckpt, threads: 1, agreement: true, quiet: true });
  assert.equal(p2.completed, true);
  assert.equal(readFileSync(outRes).equals(readFileSync(out1)), true);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`single-thread CLI pauses and resumes after ${signal}`, async (t) => {
    const dir = scratch(t);
    const itemPath = join(dir, 'unit.json');
    const outPath = join(dir, 'resumed.json');
    const directPath = join(dir, 'direct.json');
    const checkpoint = `${itemPath}.checkpoint.json`;
    const sliceCount = 24;
    const item = makeSmallUnit('w004', 0, 5, sliceCount);
    // Allow time to observe normal CLI progress before the unit finishes.
    item.spec.n = item.spec.range.n = 22;
    writeFileSync(itemPath, JSON.stringify(item));

    const args = [join(ROOT, 'tools/worker/run.mjs'), itemPath, '--threads', '1', '--agreement', '--out'];
    const limits = { timeout: 60_000, killSignal: 'SIGKILL' };
    const child = spawn(process.execPath, [...args, outPath], { ...limits, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let slicesAtSignal;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (slicesAtSignal !== undefined) return;
      const progress = stderr.match(/\] (\d+)\/\d+ \(/);
      if (progress && Number(progress[1]) < sliceCount && child.kill(signal)) {
        slicesAtSignal = Number(progress[1]);
      }
    });
    const [code, exitSignal] = await once(child, 'close');
    assert.ok(slicesAtSignal > 0, 'sent a signal after partial CLI progress');
    assert.equal(exitSignal, null, 'worker should exit without being killed');
    assert.equal(code, 130, 'worker should exit with the pause status');
    assert.ok(!existsSync(outPath), 'paused worker should leave no result');
    assert.ok(existsSync(checkpoint), 'paused worker should write the default checkpoint');
    const slicesSaved = Object.keys(JSON.parse(readFileSync(checkpoint, 'utf8')).slices).length;
    assert.ok(slicesSaved < sliceCount && slicesSaved >= slicesAtSignal, 'checkpoint should preserve partial progress');

    const resumed = spawnSync(process.execPath, [...args, outPath], { ...limits, encoding: 'utf8' });
    assert.equal(resumed.status, 0, 'resume should complete');
    assert.ok(resumed.stderr.includes(`slices ${slicesSaved}/${sliceCount} (resumed)`), 'resume should load the saved checkpoint');
    assert.ok(!existsSync(checkpoint), 'completed worker should remove its checkpoint');

    const direct = spawnSync(process.execPath, [...args, directPath, '--quiet'], limits);
    assert.equal(direct.status, 0, 'direct run should complete');
    assert.ok(readFileSync(outPath).equals(readFileSync(directPath)), 'canonical agreement bytes should match');
  });
}

test('all 268 generated items, partition, index, and thumbnails satisfy desk and tier rules', () => {
  const itemsDir = join(ROOT, 'desk', 'items');
  const files = readdirSync(itemsDir).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 268);

  const seeds = [];
  const units = [];
  const tierCounts = { starter: 0, standard: 0, showcase: 0 };

  for (const file of files) {
    const item = JSON.parse(readFileSync(join(itemsDir, file), 'utf8'));
    const isSeed = /^w00[1-3]$/.test(item.item_id);
    const errors = validateWorkUnitItem(item, { isSeed });
    assert.deepEqual(errors, [], `${file} invalid: ${errors.join('; ')}`);
    if (isSeed) {
      seeds.push(item);
      assert.equal(existsSync(join(ROOT, 'thumbs', `${item.item_id}.svg`)), true);
    } else {
      units.push(item);
      tierCounts[item.detail.tier]++;
      assert.equal(item.agree, 2, `${file} must declare agree: 2`);
      assert.equal(existsSync(join(ROOT, 'thumbs', `slot-${item.item_id}.svg`)), true);
    }
  }

  assert.equal(seeds.length, 3);
  assert.ok(units.length >= 200, `expected >= 200 open units, got ${units.length}`);
  assert.ok(tierCounts.standard / units.length >= 1 / 3, 'at least 1/3 open units must be standard');
  assert.ok(tierCounts.showcase / units.length >= 1 / 6, 'at least 1/6 open units must be showcase');
  assert.equal(task.verifyPartition({ seeds, units }), null);

  const index = JSON.parse(readFileSync(join(ROOT, 'units', 'index.json'), 'utf8'));
  assert.equal(index.accepted.length, 3);
  assert.equal(index.openSlots.length, 265);
  assert.equal(index.bands.filter((b) => b.verified_known === true).length, 3);
});

test('complete fold, ordered commitments, and base-selected rerun each check distinct evidence', async () => {
  const { commitSliceDigests, indexedDigests, packSummaries, unpackSummaries } =
    await import('../tools/worker/slice-evidence.mjs');
  const { selectSpotSlices } = await import('../tools/worker/lib.mjs');
  for (const count of [64, 512, 4096]) {
    const item = makeSmallUnit('w904', 0, 13, count);
    item.spec.n = item.spec.range.n = 9;
    item.spec.expand_depth = 3;
    const rows = Array.from({length: count}, (_,i) => task.computeSlice(item.spec,i));
    const folded = task.foldSlices(item.spec, rows);
    function make(data, result = task.foldSlices(item.spec, data)) {
      return buildResultObject({
        unitId: item.item_id, workerVersion: task.WORKER_VERSION, range: item.spec.range, result,
        sliceSummaries: packSummaries(item.spec,data),
        sliceDigestsB64: commitSliceDigests(indexedDigests(item.item_id,task.WORKER_VERSION,item.spec,data)),
      });
    }
    function check(witness, options = {}) {
      return checkUnitText(serializeResult(witness), {
        expectedId: item.item_id, item, task, baseSha: BASE_A, ...options,
      });
    }
    const honest = make(rows);
    assert.deepEqual(unpackSummaries(item.spec,honest.slice_summaries), rows);
    for (const baseSha of [BASE_A,BASE_B]) {
      const ok = await check(honest,{baseSha});
      assert.equal(ok.ok, true, ok.errors?.join());
      assert.deepEqual(ok.spotChecked, selectSpotSlices(baseSha,item.item_id,count));
    }
    for (const [field,value] of Object.entries({
      walks:String(BigInt(folded.walks)+8n), r2_sum:String(BigInt(folded.r2_sum)+32n),
      polygon_returns:String(BigInt(folded.polygon_returns)+8n),
      max_r2:folded.max_r2-1, subprefixes:folded.subprefixes+1,
    })) {
      const diff = await check(make(rows,{...folded,[field]:value}));
      assert.equal(diff.ok,false);
      assert.match(diff.errors[0],/aggregate does not match/,field);
    }
    const [a,b] = [1,2].map(start => rows.findIndex((r,i) =>
      i >= start && i !== 0 && r.walks !== '0' && r.subprefixes === rows[1].subprefixes &&
      (start === 1 || JSON.stringify(rows[1]) !== JSON.stringify(r))));
    assert.ok(a > 0 && b > a);
    const reordered = rows.slice();
    [reordered[a],reordered[b]] = [rows[b],rows[a]];
    const swapped = make(reordered);
    const hit = await check(swapped,{explicitSlices:[a]});
    assert.match(hit.errors[0],/spot check failed/);
    const miss = await check(swapped,{explicitSlices:[0]});
    assert.equal(miss.ok,true); // The limits of one spot check.
    const oldFormat = buildResultObject({unitId:item.item_id,workerVersion:task.WORKER_VERSION,
      range:item.spec.range,result:folded,sliceDigestsB64:honest.slice_digests});
    assert.equal((await check(oldFormat)).ok,false);
    const expired = await check(honest,{spotBudgetMs:0});
    assert.match(expired.errors[0],/budget/);
    assert.ok(Buffer.byteLength(serializeResult(honest)) <= 65536);
  }
});

test('historical seed compatibility requires the archived bytes', async () => {
  for (const id of ['w001','w002','w003']) {
    const text = readFileSync(join(ROOT,'units',id+'.json'),'utf8');
    const item = JSON.parse(readFileSync(join(ROOT,'desk','items',id+'.json')));
    const options = {expectedId:id,item,task,skipSpotCheck:true};
    assert.equal((await checkUnitText(text,options)).ok,true);
    const changed = await checkUnitText(text+' ',options);
    assert.match(changed.errors[0],/archived bytes/);
  }
});

test('dense 102-bit showcase rows round-trip inside the original slot cap', async () => {
  const { commitSliceDigests, indexedDigests, packSummaries, unpackSummaries } =
    await import('../tools/worker/slice-evidence.mjs');
  const item = JSON.parse(readFileSync(join(ROOT, 'desk', 'items', 'w224.json')));
  const { spec } = item;
  const total = task.expandPrefixRange(8, spec.range.start_index, spec.range.end_index, 7).length;
  // Codec stress data only. This fixture is not a computed scientific result.
  const rows = Array.from({length: spec.slice_count}, (_, i) => {
    const orbits = (1n << 30n) + BigInt(i);
    const adjusted = (1n << 36n) + BigInt(i * 13);
    return {
      walks: String(orbits * 8n),
      r2_sum: String((adjusted * 4n + orbits) * 8n),
      polygon_returns: String(((1n << 26n) + BigInt(i)) * 8n),
      max_r2: 1089,
      subprefixes: Math.floor((total + spec.slice_count - 1 - i) / spec.slice_count),
    };
  });
  const encoded = packSummaries(spec, rows);
  assert.equal(encoded.slice(0,8),'1f251b07');
  assert.deepEqual(unpackSummaries(spec,encoded),rows);
  assert.throws(() => unpackSummaries(spec,encoded.slice(0,-1)),/length/);
  assert.throws(() => unpackSummaries(spec,encoded.slice(0,-2)+'~~'),/digits/);
  const record = buildResultObject({
    unitId:item.item_id,workerVersion:task.WORKER_VERSION,range:spec.range,
    result:task.foldSlices(spec,rows),sliceSummaries:encoded,
    sliceDigestsB64:commitSliceDigests(indexedDigests(item.item_id,task.WORKER_VERSION,spec,rows)),
  });
  assert.ok(Buffer.byteLength(serializeResult(record)) <= 65536);
});
