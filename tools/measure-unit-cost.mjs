#!/usr/bin/env node
// Runs at most one sampled slice of each named open item, on one thread.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { arch, cpus, platform, release } from 'node:os';
import { parseArgs } from 'node:util';
import { BudgetExceededError, hashSliceFull, selectSpotSlices } from './worker/lib.mjs';
import { computeSlice, WORKER_VERSION } from './worker/task.mjs';

const { values } = parseArgs({ options: {
  base: { type: 'string', default: '0'.repeat(40) },
  item: { type: 'string' },
  'budget-ms': { type: 'string', default: '15000' },
}});
const budget = Number(values['budget-ms']);
if (!Number.isInteger(budget) || budget < 1 || budget > 15000) throw new Error('budget must be 1..15000 ms');
const ids = values.item ? [values.item] : ['w004','w044','w114','w172','w224','w232'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceHash = path => sha(readFileSync(new URL(path,import.meta.url)));
for (const id of ids) {
  if (!/^w[0-9]{3}$/.test(id)) throw new Error('invalid item id');
  const raw = readFileSync(new URL('../desk/items/' + id + '.json',import.meta.url));
  const { spec, agree, detail } = JSON.parse(raw);
  if (agree !== 2) throw new Error('benchmarks require an open agreement item');
  const [index] = selectSpotSlices(values.base, id, spec.slice_count);
  const record = {
    item: id, tier: detail.tier, slice: index, slices: spec.slice_count, base: values.base,
    budget_ms: budget, threads: 1, node: process.version, platform: platform(), os_release: release(),
    arch: arch(), cpu: cpus()[0]?.model, worker_version: WORKER_VERSION, item_sha256: sha(raw),
    task_sha256: sourceHash('./worker/task.mjs'), lib_sha256: sourceHash('./worker/lib.mjs'),
  };
  const start = performance.now();
  const cpu = process.cpuUsage();
  try {
    const output = computeSlice(spec, index, { deadline: start + budget });
    if (performance.now() > start + budget) throw new BudgetExceededError();
    record.output = output;
    record.slice_sha256 = hashSliceFull(id, WORKER_VERSION, spec.range, index, output);
    record.status = 'complete';
  } catch (err) {
    if (!(err instanceof BudgetExceededError)) throw err;
    record.status = 'deadline';
    process.exitCode = 1;
  }
  const usage = process.cpuUsage(cpu);
  record.wall_ms = +(performance.now() - start).toFixed(3);
  record.cpu_ms = (usage.user + usage.system) / 1000;
  console.log(JSON.stringify(record));
}
