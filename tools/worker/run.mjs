#!/usr/bin/env node
// Deterministic, resumable, multi-threaded work-unit runner.
// Node 22 standard library only. No network, no clock or randomness in the result.
import { availableParallelism } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import {
  SCHEMA_VERSION,
  buildResultObject,
  defaultCheckpointPath,
  hashSliceShort,
  loadCheckpoint,
  packSliceDigests,
  round3,
  saveJsonAtomic,
  serializeResult,
} from './lib.mjs';

const DEFAULT_TASK_URL = new URL('./task.mjs', import.meta.url).href;
const THREAD_ENTRY_URL = new URL('./thread-entry.mjs', import.meta.url);

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0.0s';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  if (m < 60) return `${m}m${String(s).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, '0')}m`;
}

export async function runWorker({
  unitFile,
  outPath,
  threads,
  checkpointPath,
  agreement = false,
  keepCheckpoint = false,
  quiet = false,
  taskModuleUrl = DEFAULT_TASK_URL,
  maxSlicesToRun = Infinity, // used by tests to simulate mid-run interruption cleanly
  stderr = process.stderr,
} = {}) {
  if (!unitFile) throw new Error('unit file path is required');
  const resolvedUnit = resolve(unitFile);
  const unit = JSON.parse(readFileSync(resolvedUnit, 'utf8'));
  if (!unit || typeof unit !== 'object' || typeof unit.item_id !== 'string' || !unit.spec) {
    throw new Error(`invalid unit item file: ${unitFile}`);
  }
  const unitId = unit.item_id;
  const spec = unit.spec;
  const sliceCount = spec.slice_count;
  if (!Number.isSafeInteger(sliceCount) || sliceCount < 1) {
    throw new Error(`unit ${unitId}: spec.slice_count must be a positive integer`);
  }

  const task = await import(taskModuleUrl);
  const evidenceUrl = new URL('./slice-evidence.mjs', taskModuleUrl);
  const evidence = existsSync(fileURLToPath(evidenceUrl)) ? await import(evidenceUrl.href) : null;
  const workerVersion = task.WORKER_VERSION;
  if (typeof workerVersion !== 'string' || !workerVersion.length) {
    throw new Error('task module must export WORKER_VERSION');
  }
  if (typeof task.computeSlice !== 'function' || typeof task.foldSlices !== 'function') {
    throw new Error('task module must export computeSlice and foldSlices');
  }

  const hostCores = Math.max(1, availableParallelism());
  let threadCount = threads === undefined ? Math.min(hostCores, sliceCount) : Number(threads);
  if (!Number.isSafeInteger(threadCount) || threadCount < 1) {
    throw new Error('--threads must be a positive integer');
  }
  if (threadCount > hostCores) {
    if (!quiet) stderr.write(`[${unitId}] requested ${threadCount} threads; capping honestly to ${hostCores} host cores\n`);
    threadCount = hostCores;
  }

  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const finalOut = outPath
    ? resolve(outPath)
    : (typeof unit.slot_path === 'string'
      ? (isAbsolute(unit.slot_path) ? unit.slot_path : join(repoRoot, unit.slot_path))
      : resolve(`${unitId}.result.json`));
  if (evidence?.historicSeeds?.has(unitId) && finalOut === resolve(repoRoot, 'units', unitId + '.json')) {
    throw new Error('historical seed is archived; use --out to reproduce it in a separate file');
  }
  const ckptFile = checkpointPath ? resolve(checkpointPath) : defaultCheckpointPath(resolvedUnit);

  const resumed = loadCheckpoint(ckptFile, {
    unitId,
    workerVersion,
    range: spec.range,
    sliceCount,
  });

  const completed = resumed ? resumed.completed : new Map();
  const priorWallMs = resumed ? resumed.priorWallMs : 0;
  const priorCpuMicros = resumed ? resumed.priorCpuMicros : 0;

  const pending = [];
  for (let i = 0; i < sliceCount; i++) {
    if (!completed.has(i)) pending.push(i);
  }

  if (!quiet) {
    stderr.write(
      `[${unitId}] worker v${workerVersion} | slices ${completed.size}/${sliceCount}` +
      (completed.size > 0 ? ' (resumed)' : '') +
      ` | threads=${Math.min(threadCount, Math.max(1, pending.length))}/${hostCores} cores` +
      (agreement ? ' | agreement-canonical' : '') + '\n',
    );
  }

  const runStart = performance.now();
  // process.cpuUsage() aggregates all worker_threads in this process; measuring
  // once from the parent avoids double-counting across threads.
  const runCpuStart = process.cpuUsage();
  const currentTotalCpuMicros = () => {
    const d = process.cpuUsage(runCpuStart);
    return priorCpuMicros + d.user + d.system;
  };
  let lastCheckpointAt = runStart;
  let lastProgressAt = 0;
  let newlyDone = 0;
  let interrupted = false;

  const persistCheckpoint = () => {
    const slicesObj = {};
    for (const [idx, entry] of completed.entries()) {
      slicesObj[idx] = entry;
    }
    saveJsonAtomic(ckptFile, {
      schema_version: SCHEMA_VERSION,
      unit_id: unitId,
      worker_version: workerVersion,
      range: spec.range,
      slice_count: sliceCount,
      elapsed_wall_ms: priorWallMs + (performance.now() - runStart),
      elapsed_cpu_micros: currentTotalCpuMicros(),
      slices: slicesObj,
    });
    lastCheckpointAt = performance.now();
  };

  const reportProgress = (force = false) => {
    if (quiet) return;
    const now = performance.now();
    if (!force && now - lastProgressAt < 500) return;
    lastProgressAt = now;
    const done = completed.size;
    const pct = ((done / sliceCount) * 100).toFixed(1);
    const wallSec = (priorWallMs + (now - runStart)) / 1000;
    const coreSec = currentTotalCpuMicros() / 1e6;
    const eta = newlyDone > 0 && done < sliceCount
      ? ((now - runStart) / 1000) * ((sliceCount - done) / newlyDone)
      : 0;
    stderr.write(
      `[${unitId}] ${done}/${sliceCount} (${pct}%) | wall ${formatDuration(wallSec)} | core ${formatDuration(coreSec)}` +
      (done < sliceCount && newlyDone > 0 ? ` | eta ${formatDuration(eta)}` : '') + '\n',
    );
  };

  const activeThreads = Math.min(threadCount, Math.max(1, pending.length));
  const workers = [];
  const onSignal = () => {
    interrupted = true;
    persistCheckpoint();
    for (const w of workers) w.terminate().catch(() => {});
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    if (pending.length > 0 && maxSlicesToRun > 0) {
      if (activeThreads === 1) {
        // Single-threaded direct execution.
        for (const sliceIndex of pending) {
          if (interrupted || newlyDone >= maxSlicesToRun) break;
          const output = await task.computeSlice(spec, sliceIndex);
          const digest = hashSliceShort(unitId, workerVersion, spec.range, sliceIndex, output);
          completed.set(sliceIndex, { output, digest });
          newlyDone++;
          if (performance.now() - lastCheckpointAt >= 2000 || newlyDone >= maxSlicesToRun) {
            persistCheckpoint();
          }
          reportProgress(completed.size === sliceCount);
          // Synchronous slices otherwise keep signal handlers from running between slices.
          await yieldToEventLoop();
        }
      } else {
        // Multi-threaded execution using real Node worker_threads.
        await new Promise((resolveRun, rejectRun) => {
          let cursor = 0;
          let inFlight = 0;
          let settled = false;

          const finish = (err) => {
            if (settled) return;
            settled = true;
            for (const w of workers) {
              try { w.postMessage({ type: 'exit' }); } catch { /* ignore */ }
            }
            if (err) rejectRun(err);
            else resolveRun();
          };

          const dispatchNext = (worker) => {
            if (settled || interrupted || newlyDone + inFlight >= maxSlicesToRun || cursor >= pending.length) {
              if (inFlight === 0) finish();
              return;
            }
            const sliceIndex = pending[cursor++];
            inFlight++;
            worker.postMessage({ sliceIndex });
          };

          for (let i = 0; i < activeThreads; i++) {
            const worker = new Worker(THREAD_ENTRY_URL, {
              workerData: { taskModuleUrl, unitId, workerVersion, spec },
            });
            workers.push(worker);
            worker.on('message', (msg) => {
              inFlight--;
              if (!msg || !msg.ok) {
                persistCheckpoint();
                finish(new Error(`slice ${msg?.sliceIndex}: ${msg?.error ?? 'worker failed'}`));
                return;
              }
              completed.set(msg.sliceIndex, {
                output: msg.output,
                digest: msg.digest,
              });
              newlyDone++;
              if (performance.now() - lastCheckpointAt >= 2000 || newlyDone >= maxSlicesToRun) {
                persistCheckpoint();
              }
              reportProgress(completed.size === sliceCount);
              dispatchNext(worker);
            });
            worker.on('error', (err) => {
              persistCheckpoint();
              finish(err);
            });
            dispatchNext(worker);
          }
        });
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
  }

  if (interrupted || completed.size < sliceCount) {
    persistCheckpoint();
    if (!quiet) {
      stderr.write(`[${unitId}] paused at ${completed.size}/${sliceCount} slices; checkpoint saved to ${ckptFile}\n`);
    }
    return { completed: false, slicesDone: completed.size, sliceCount, checkpointPath: ckptFile };
  }

  // Deterministic slice ordering 0 .. sliceCount-1 (independent of thread schedule).
  const orderedOutputs = new Array(sliceCount);
  const orderedDigests = new Array(sliceCount);
  for (let i = 0; i < sliceCount; i++) {
    const entry = completed.get(i);
    if (!entry) throw new Error(`missing slice ${i}`);
    orderedOutputs[i] = entry.output;
    orderedDigests[i] = entry.digest;
  }

  const foldedResult = task.foldSlices(spec, orderedOutputs);
  const historical = !evidence || Boolean(evidence.historicSeeds?.has(unitId));
  const sliceSummaries = historical ? undefined : evidence.packSummaries(spec, orderedOutputs);
  const sliceDigestsB64 = historical ? packSliceDigests(orderedDigests) : evidence.commitSliceDigests(orderedDigests);
  const wallSeconds = (priorWallMs + (performance.now() - runStart)) / 1000;
  const coreSeconds = currentTotalCpuMicros() / 1e6;

  const measuredActual = {
    wall_seconds: round3(wallSeconds),
    core_seconds: round3(coreSeconds),
    threads: activeThreads,
  };
  const resultObj = buildResultObject({
    unitId,
    workerVersion,
    range: spec.range,
    result: foldedResult,
    sliceDigestsB64,
    sliceSummaries,
    measured: agreement ? null : measuredActual,
  });

  saveJsonAtomic(finalOut, serializeResult(resultObj));
  if (!keepCheckpoint && existsSync(ckptFile)) {
    try { unlinkSync(ckptFile); } catch { /* ignore */ }
  }
  if (!quiet) {
    stderr.write(
      `[${unitId}] DONE -> ${finalOut} | digest ${resultObj.digest.slice(0, 16)}... | ` +
      `wall ${measuredActual.wall_seconds}s | core ${measuredActual.core_seconds}s (${activeThreads} threads)\n`,
    );
  }
  return {
    completed: true,
    outPath: finalOut,
    result: resultObj,
    measured: measuredActual,
    checkpointPath: ckptFile,
  };
}

async function main() {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        out: { type: 'string' },
        threads: { type: 'string' },
        checkpoint: { type: 'string' },
        agreement: { type: 'boolean' },
        'keep-checkpoint': { type: 'boolean' },
        quiet: { type: 'boolean' },
      },
    });
    if (positionals.length !== 1) {
      throw new Error(
        'usage: node tools/worker/run.mjs <unit-file> [--out <path>] [--threads <n>] [--checkpoint <path>] [--agreement]',
      );
    }
    const res = await runWorker({
      unitFile: positionals[0],
      outPath: values.out,
      threads: values.threads === undefined ? undefined : Number(values.threads),
      checkpointPath: values.checkpoint,
      agreement: values.agreement === true,
      keepCheckpoint: values['keep-checkpoint'] === true,
      quiet: values.quiet === true,
    });
    if (!res.completed) process.exitCode = 130;
  } catch (error) {
    process.stderr.write(`WORKER ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
