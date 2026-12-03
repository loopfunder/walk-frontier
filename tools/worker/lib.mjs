// Shared pure helpers for deterministic work-unit execution, slicing, digests,
// checkpointing, and spot-check slice selection. Node 22 stdlib only, no network.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SCHEMA_VERSION = 1;
export const SLICE_DIGEST_BYTES = 8; // 64-bit truncated SHA-256 per slice (16 lowercase hex chars)
export const SLICE_DIGEST_HEX_LEN = SLICE_DIGEST_BYTES * 2;
export const MAX_SLICE_COUNT = 6144; // fits comfortably inside the 64 KiB desk file limit in base64
export const HEX64_RE = /^[0-9a-f]{64}$/;
export const HEX16_RE = /^[0-9a-f]{16}$/;
export const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
export const SHA_RE = /^[0-9a-f]{40,64}$/;
export const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/;

export const TIER_SPEC = Object.freeze({
  starter: Object.freeze({ coreMinutes: 5, points: 1, defaultSlices: 64 }),
  standard: Object.freeze({ coreMinutes: 60, points: 12, defaultSlices: 512 }),
  showcase: Object.freeze({ coreMinutes: 480, points: 96, defaultSlices: 4096 }),
});

export class BudgetExceededError extends Error {
  constructor(message = 'too large to verify: work budget exceeded') {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

// Deterministic canonical JSON with sorted object keys. Rejects non-finite
// numbers, BigInt (must be serialized explicitly as decimal strings), and undefined.
export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJson: non-finite number');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (t === 'bigint') throw new Error('canonicalJson: BigInt must be serialized as a decimal string');
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (t === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      if (value[k] === undefined) throw new Error(`canonicalJson: undefined value for key ${k}`);
      parts.push(`${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`canonicalJson: unsupported type ${t}`);
}

export function deepEqual(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

// Full 256-bit SHA-256 hex for one slice's deterministic output.
export function hashSliceFull(unitId, workerVersion, range, sliceIndex, sliceOutput) {
  if (!Number.isSafeInteger(sliceIndex) || sliceIndex < 0) {
    throw new Error(`invalid slice index: ${sliceIndex}`);
  }
  const h = createHash('sha256');
  h.update('work-unit-slice-v1\0');
  h.update(String(unitId));
  h.update('\0');
  h.update(String(workerVersion));
  h.update('\0');
  h.update(canonicalJson(range));
  h.update('\0');
  h.update(String(sliceIndex));
  h.update('\0');
  h.update(canonicalJson(sliceOutput));
  return h.digest('hex');
}

export function hashSliceShort(unitId, workerVersion, range, sliceIndex, sliceOutput) {
  return hashSliceFull(unitId, workerVersion, range, sliceIndex, sliceOutput).slice(0, SLICE_DIGEST_HEX_LEN);
}

// Packs an array of 16-hex (or 64-hex) slice digests into a single canonical base64 string.
export function packSliceDigests(digests) {
  if (!Array.isArray(digests) || digests.length === 0 || digests.length > MAX_SLICE_COUNT) {
    throw new Error(`slice_digests must have 1..${MAX_SLICE_COUNT} entries`);
  }
  const buf = Buffer.allocUnsafe(digests.length * SLICE_DIGEST_BYTES);
  for (let i = 0; i < digests.length; i++) {
    const d = digests[i];
    if (typeof d !== 'string' || (!HEX16_RE.test(d) && !HEX64_RE.test(d))) {
      throw new Error(`invalid slice digest at index ${i}`);
    }
    buf.write(d.slice(0, SLICE_DIGEST_HEX_LEN), i * SLICE_DIGEST_BYTES, SLICE_DIGEST_BYTES, 'hex');
  }
  return buf.toString('base64');
}

// Unpacks and strictly validates a base64-encoded slice digest table.
export function unpackSliceDigests(encoded, expectedCount) {
  if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length % 4 !== 0 || !BASE64_RE.test(encoded)) {
    throw new Error('slice_digests must be a canonical base64 string');
  }
  if (!Number.isSafeInteger(expectedCount) || expectedCount < 1 || expectedCount > MAX_SLICE_COUNT) {
    throw new Error(`invalid expected slice count: ${expectedCount}`);
  }
  const buf = Buffer.from(encoded, 'base64');
  const expectedBytes = expectedCount * SLICE_DIGEST_BYTES;
  if (buf.length !== expectedBytes) {
    throw new Error(`slice_digests decoded to ${buf.length} bytes, expected ${expectedBytes} (${expectedCount} slices)`);
  }
  if (buf.toString('base64') !== encoded) {
    throw new Error('slice_digests is not canonical base64');
  }
  const out = new Array(expectedCount);
  for (let i = 0; i < expectedCount; i++) {
    out[i] = buf.subarray(i * SLICE_DIGEST_BYTES, (i + 1) * SLICE_DIGEST_BYTES).toString('hex');
  }
  return out;
}

// Running digest chaining unit identity, worker version, range, every slice digest, and final result.
export function computeRunningDigest({ unitId, workerVersion, range, sliceDigestsB64, result, sliceSummaries }) {
  const h = createHash('sha256');
  h.update(sliceSummaries === undefined ? 'work-unit-v1\0' : 'work-unit-v2\0');
  h.update(String(unitId));
  h.update('\0');
  h.update(String(workerVersion));
  h.update('\0');
  h.update(canonicalJson(range));
  h.update('\0');
  if (sliceSummaries !== undefined) {
    h.update(sliceSummaries);
    h.update('\0');
  }
  h.update(String(sliceDigestsB64));
  h.update('\0');
  h.update(canonicalJson(result));
  return h.digest('hex');
}

// Deterministically selects `count` distinct slice indices in [0, sliceCount)
// from (baseSha, unitId) using unbiased rejection sampling over SHA-256.
export function selectSpotSlices(baseSha, unitId, sliceCount, count = 1) {
  if (typeof baseSha !== 'string' || !SHA_RE.test(baseSha)) {
    throw new Error('spot check requires a 40-to-64-char lowercase hex base commit SHA');
  }
  if (typeof unitId !== 'string' || !unitId.length) throw new Error('unitId is required');
  if (!Number.isSafeInteger(sliceCount) || sliceCount < 1 || sliceCount > MAX_SLICE_COUNT) {
    throw new Error(`invalid sliceCount: ${sliceCount}`);
  }
  const want = Math.max(1, Math.min(sliceCount, count));
  const limit = Math.floor(0x1_0000_0000 / sliceCount) * sliceCount;
  const chosen = [];
  const seen = new Set();
  for (let attempt = 0; chosen.length < want; attempt++) {
    const hash = createHash('sha256')
      .update(`spot-check-v1\0${baseSha}\0${unitId}\0${attempt}`)
      .digest();
    for (let off = 0; off + 4 <= hash.length && chosen.length < want; off += 4) {
      const n = hash.readUInt32BE(off);
      if (n >= limit) continue;
      const idx = n % sliceCount;
      if (!seen.has(idx)) {
        seen.add(idx);
        chosen.push(idx);
      }
    }
  }
  return chosen;
}

export function round3(n) {
  return Math.round(n * 1000) / 1000;
}

export function buildResultObject({ unitId, workerVersion, range, result, sliceDigestsB64, sliceSummaries, measured = null }) {
  const digest = computeRunningDigest({ unitId, workerVersion, range, sliceDigestsB64, result, sliceSummaries });
  return {
    schema_version: sliceSummaries === undefined ? SCHEMA_VERSION : 2,
    unit_id: unitId,
    worker_version: workerVersion,
    range,
    result,
    digest,
    slice_digests: sliceDigestsB64,
    ...(sliceSummaries === undefined ? {} : { slice_summaries: sliceSummaries }),
    measured: measured === null ? null : {
      wall_seconds: round3(measured.wall_seconds),
      core_seconds: round3(measured.core_seconds),
      threads: measured.threads,
    },
  };
}

export function serializeResult(resultObj) {
  return `${JSON.stringify(resultObj, null, 2)}\n`;
}

// Canonical bytes submitted to blind-agreement items (agree >= 2): strips per-machine
// timing so two independent machines produce bit-for-bit identical SHA-256 hashes.
export function canonicalAgreementText(resultObj) {
  return serializeResult({ ...resultObj, measured: null });
}

export function canonicalAgreementBytes(resultObj) {
  return Buffer.from(canonicalAgreementText(resultObj), 'utf8');
}

export function defaultCheckpointPath(unitFile) {
  return `${unitFile}.checkpoint.json`;
}

export function saveJsonAtomic(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${randomUUID()}.json`);
  try {
    writeFileSync(tmp, typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`, { mode: 0o644 });
    renameSync(tmp, filePath);
  } finally {
    try { unlinkSync(tmp); } catch { /* already renamed or absent */ }
  }
}

export function loadCheckpoint(checkpointPath, expected) {
  try {
    const info = statSync(checkpointPath);
    if (!info.isFile()) return null;
    const raw = JSON.parse(readFileSync(checkpointPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || raw.schema_version !== SCHEMA_VERSION) return null;
    if (raw.unit_id !== expected.unitId || raw.worker_version !== expected.workerVersion) return null;
    if (raw.slice_count !== expected.sliceCount || !deepEqual(raw.range, expected.range)) return null;
    if (!raw.slices || typeof raw.slices !== 'object') return null;
    const completed = new Map();
    for (const [k, v] of Object.entries(raw.slices)) {
      const idx = Number(k);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= expected.sliceCount) continue;
      if (!v || typeof v !== 'object' || typeof v.digest !== 'string' || !HEX16_RE.test(v.digest)) continue;
      // Re-verify the stored slice digest against the stored slice output to guard against corrupted checkpoints.
      const check = hashSliceShort(expected.unitId, expected.workerVersion, expected.range, idx, v.output);
      if (check !== v.digest) continue;
      completed.set(idx, {
        output: v.output,
        digest: v.digest,
        cpuMicros: Number.isFinite(v.cpuMicros) && v.cpuMicros >= 0 ? v.cpuMicros : 0,
      });
    }
    return {
      completed,
      priorWallMs: Number.isFinite(raw.elapsed_wall_ms) && raw.elapsed_wall_ms >= 0 ? raw.elapsed_wall_ms : 0,
      priorCpuMicros: Number.isFinite(raw.elapsed_cpu_micros) && raw.elapsed_cpu_micros >= 0 ? raw.elapsed_cpu_micros : 0,
    };
  } catch {
    return null;
  }
}
