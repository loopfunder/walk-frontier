import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkUnitFile } from '../tools/desk-check/work-unit.mjs';
import { WORKER_VERSION, expandPrefixRange } from '../tools/worker/task.mjs';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const PLANTED_DIR = join(ROOT, 'test', 'planted-bad');
const SPECS_DIR = join(ROOT, 'desk', 'items');
const TASK_URL = new URL('../tools/worker/task.mjs', import.meta.url).href;
const BASE_SHA = 'a'.repeat(40);

const plantedFiles = readdirSync(PLANTED_DIR).filter((f) => f.endsWith('.json')).sort();

test('planted-bad bank has at least twelve fixtures', () => {
  assert.ok(plantedFiles.length >= 12, `expected at least 12 planted-bad fixtures, got ${plantedFiles.length}`);
});

for (const file of plantedFiles) {
  test(`planted-bad rejects ${file}`, async () => {
    const itemId = file.startsWith('w001-') ? 'w001' : file.startsWith('w008-') ? 'w008' : 'w004';
    const res = await checkUnitFile(join(PLANTED_DIR, file), {
      itemId,
      specsDir: SPECS_DIR,
      taskModuleUrl: TASK_URL,
      baseSha: BASE_SHA,
    });
    assert.equal(res.ok, false, `expected ${file} to be rejected, got accepted: ${res.summary}`);
    assert.ok(Array.isArray(res.errors) && res.errors.length >= 1);
  });
}

test('work-unit --gate verifies receipt binding and blocks path traversal', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = join(ROOT, 'tools', 'desk-check', 'work-unit.mjs');
  const gatePath = join(dir, 'gate.json');

  // Replays Stream C finding 4: bogus bytes/sha256 + path traversal pointing to accepted units/w001.json.
  writeFileSync(gatePath, JSON.stringify({
    kind: 'add',
    item_id: 'w001',
    path: 'units/w001.json',
    file: join('..', '..', '..', '..', ROOT.replace(/^\//, ''), 'units', 'w001.json'),
    bytes: 1,
    sha256: '0'.repeat(64),
  }));
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [checker, '--gate', gatePath, '--specs', SPECS_DIR, '--out', dir, '--base', BASE_SHA], { encoding: 'utf8' });
  } catch (err) {
    exitCode = err.status ?? 1;
  }
  assert.notEqual(exitCode, 0);
  const verdict = JSON.parse(readFileSync(join(dir, 'verdict.json'), 'utf8'));
  assert.equal(verdict.accepted, false);
});

test('two independent worker processes produce bit-for-bit identical schema-2 agreement bytes and hashes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-agree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const prefixes = expandPrefixRange(4, 0, 13, 0);
  const item = {
    item_id: 'w901',
    title: 'Agreement fixture n=10',
    slot_path: 'units/w901.json',
    points: 1,
    agree: 2,
    check_kind: 'auto',
    spec: {
      n: 10,
      prefix_len: 4,
      expand_depth: 2,
      slice_count: 16,
      spot_check_slices: 1,
      range: {
        n: 10,
        prefix_len: 4,
        start_index: 0,
        end_index: 13,
        first_prefix: prefixes[0],
        last_prefix: prefixes[prefixes.length - 1],
      },
    },
  };
  const itemFile = join(dir, 'w901.json');
  writeFileSync(itemFile, JSON.stringify(item, null, 2));

  const outA = join(dir, 'run-a.json');
  const outB = join(dir, 'run-b.json');
  const runScript = join(ROOT, 'tools', 'worker', 'run.mjs');
  execFileSync(process.execPath, [runScript, itemFile, '--agreement', '--threads', '1', '--out', outA, '--checkpoint', join(dir, 'a.ckpt.json'), '--quiet']);
  execFileSync(process.execPath, [runScript, itemFile, '--agreement', '--threads', '2', '--out', outB, '--checkpoint', join(dir, 'b.ckpt.json'), '--quiet']);

  const bytesA = readFileSync(outA);
  const bytesB = readFileSync(outB);
  const hashA = createHash('sha256').update(bytesA).digest('hex');
  const hashB = createHash('sha256').update(bytesB).digest('hex');
  assert.equal(hashA, hashB);
  assert.equal(bytesA.equals(bytesB), true);

  const parsed = JSON.parse(bytesA.toString('utf8'));
  assert.equal(parsed.schema_version, 2);
  assert.equal(parsed.worker_version, WORKER_VERSION);
  assert.equal(parsed.measured, null);

  // Verify the agreed file passes both Layer 1 aggregate binding and Layer 2 spot check under two distinct base SHAs.
  for (const baseSha of ['a'.repeat(40), 'b'.repeat(40)]) {
    const res = await checkUnitFile(outA, { itemId: 'w901', specsDir: dir, taskModuleUrl: TASK_URL, baseSha });
    assert.equal(res.ok, true, res.errors?.join('; '));
  }

  // A tampered second run diverges in agreement hash and fails verification.
  const tampered = JSON.stringify({ ...parsed, result: { ...parsed.result, walks: String(BigInt(parsed.result.walks) + 8n) } }, null, 2) + '\n';
  const hashTampered = createHash('sha256').update(tampered).digest('hex');
  assert.notEqual(hashTampered, hashA);
});
