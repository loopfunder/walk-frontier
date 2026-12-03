// Worker thread entrypoint for parallel deterministic slice execution.
// Node 22 stdlib only, no network, no randomness.
import { parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { hashSliceShort } from './lib.mjs';

const { taskModuleUrl, unitId, workerVersion, spec } = workerData;
const task = await import(taskModuleUrl);

parentPort.on('message', async (msg) => {
  if (!msg || msg.type === 'exit') {
    parentPort.close();
    return;
  }
  const { sliceIndex } = msg;
  try {
    const t0 = performance.now();
    const output = await task.computeSlice(spec, sliceIndex);
    const wallMs = performance.now() - t0;
    const digest = hashSliceShort(unitId, workerVersion, spec.range, sliceIndex, output);
    parentPort.postMessage({ ok: true, sliceIndex, output, digest, wallMs });
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      sliceIndex,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
