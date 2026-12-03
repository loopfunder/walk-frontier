#!/usr/bin/env node
// Trusted base-branch work-unit verifier (Layer 1 type & consistency check +
// Layer 2 deterministic spot check bound to base commit SHA, within a 20 s budget).
// Node 22 standard library only. Never executes contributed data.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ITEM_ID_RE,
  FileLimitError,
  decodeUtf8,
  finish,
  isSafePath,
  readBaseJson,
  readBoundedFile,
  safeText,
} from './lib/common.mjs';
import { StrictJsonError, parseStrictJson } from './lib/strict-json.mjs';
import {
  BudgetExceededError,
  HEX64_RE,
  SCHEMA_VERSION,
  SHA_RE,
  TIER_SPEC,
  computeRunningDigest,
  deepEqual,
  hashSliceShort,
  selectSpotSlices,
  unpackSliceDigests,
} from '../worker/lib.mjs';

const DEFAULT_EVIDENCE_URL = new URL('../worker/slice-evidence.mjs', import.meta.url);
const defaultEvidence = existsSync(fileURLToPath(DEFAULT_EVIDENCE_URL))
  ? await import(DEFAULT_EVIDENCE_URL.href)
  : null;

export const STAGE = 'work-unit';
export const MAX_RESULT_BYTES = 65536;
export const DEFAULT_SPOT_BUDGET_MS = 15_000; // comfortably inside GitHub's 20-second check budget
export const LOCAL_FALLBACK_BASE_SHA = '0'.repeat(40);

const TOTAL_CHECK_BUDGET_MS = 20_000;

const RESULT_KEYS = new Set([
  'schema_version',
  'unit_id',
  'worker_version',
  'range',
  'result',
  'digest',
  'slice_digests',
  'measured',
]);
const MEASURED_KEYS = new Set(['wall_seconds', 'core_seconds', 'threads']);
const DETAIL_TIERS = new Set(['starter', 'standard', 'showcase']);
const EFFORT_MODELS = new Set(['light', 'standard', 'heavy']);
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const MARKUP_RE = /<\s*[A-Za-z!/?]/;

function fail(errors) {
  return { ok: false, errors: Array.isArray(errors) ? errors : [String(errors)] };
}

export function validateMeasured(measured) {
  if (measured === null) return null;
  if (!measured || typeof measured !== 'object' || Array.isArray(measured)) {
    return 'measured must be null or an object { wall_seconds, core_seconds, threads }';
  }
  for (const key of Object.keys(measured)) {
    if (!MEASURED_KEYS.has(key)) return `measured has unknown field "${key}"`;
  }
  for (const key of MEASURED_KEYS) {
    if (!Object.hasOwn(measured, key)) return `measured is missing "${key}"`;
  }
  if (typeof measured.wall_seconds !== 'number' || !Number.isFinite(measured.wall_seconds) ||
      measured.wall_seconds < 0 || measured.wall_seconds > 1e7) {
    return 'measured.wall_seconds must be a finite number between 0 and 1e7';
  }
  if (typeof measured.core_seconds !== 'number' || !Number.isFinite(measured.core_seconds) ||
      measured.core_seconds < 0 || measured.core_seconds > 1e7) {
    return 'measured.core_seconds must be a finite number between 0 and 1e7';
  }
  if (!Number.isSafeInteger(measured.threads) || measured.threads < 1 || measured.threads > 4096) {
    return 'measured.threads must be an integer between 1 and 4096';
  }
  const maxPlausibleCore = (measured.wall_seconds + 1) * measured.threads * 1.15;
  if (measured.core_seconds > maxPlausibleCore) {
    return 'measured.core_seconds exceeds physically plausible wall_seconds * threads bound';
  }
  return null;
}

// Validates a base-branch work-unit item file against Layer 3 (blind agreement)
// and desk-detail.js constraints.
export function validateWorkUnitItem(item, { isSeed = false } = {}) {
  const errors = [];
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return ['item must be a JSON object'];
  }
  if (typeof item.item_id !== 'string' || !ITEM_ID_RE.test(item.item_id)) {
    errors.push('item_id is invalid');
  }
  if (typeof item.title !== 'string' || item.title.trim().length < 1 || item.title.trim().length > 120) {
    errors.push('title must be 1..120 characters');
  }
  if (typeof item.brief !== 'string' || item.brief.length < 1 || item.brief.length > 12000) {
    errors.push('brief must be 1..12000 characters');
  }
  if (typeof item.acceptance !== 'string' || item.acceptance.length < 1 || item.acceptance.length > 8000) {
    errors.push('acceptance must be 1..8000 characters');
  }
  if (item.check_kind !== 'auto') {
    errors.push('work-unit items must use check_kind "auto"');
  }
  if (!isSeed) {
    if (!Number.isSafeInteger(item.agree) || item.agree < 2 || item.agree > 5) {
      errors.push('open work-unit items must declare blind agreement (agree: 2..5)');
    }
  }
  if (!item.spec || typeof item.spec !== 'object' || Array.isArray(item.spec)) {
    errors.push('spec must be an object');
  } else {
    if (item.spec.range === undefined || item.spec.range === null) {
      errors.push('spec.range is required');
    }
    if (!Number.isSafeInteger(item.spec.slice_count) || item.spec.slice_count < 1) {
      errors.push('spec.slice_count must be a positive integer');
    }
  }
  const d = item.detail;
  if (!d || typeof d !== 'object' || Array.isArray(d)) {
    errors.push('detail object is required');
  } else {
    if (!DETAIL_TIERS.has(d.tier)) errors.push('detail.tier must be starter, standard or showcase');
    if (typeof d.summary !== 'string' || [...d.summary.trim()].length < 20 || [...d.summary.trim()].length > 600 ||
        CONTROL_RE.test(d.summary) || MARKUP_RE.test(d.summary)) {
      errors.push('detail.summary must be plain one-line text, 20..600 characters');
    }
    if (!d.effort || typeof d.effort !== 'object' || Array.isArray(d.effort)) {
      errors.push('detail.effort is required');
    } else {
      if (!Number.isSafeInteger(d.effort.minutes) || d.effort.minutes < 1 || d.effort.minutes > 600) {
        errors.push('detail.effort.minutes must be an integer 1..600');
      }
      if (!EFFORT_MODELS.has(d.effort.model)) {
        errors.push('detail.effort.model must be light, standard or heavy');
      }
      if (typeof d.effort.why !== 'string' || [...d.effort.why].length < 1 || [...d.effort.why].length > 200 ||
          CONTROL_RE.test(d.effort.why) || MARKUP_RE.test(d.effort.why)) {
        errors.push('detail.effort.why must be plain text, 1..200 characters');
      } else if (!/\bcore-minutes?\b|\bcore-hours?\b/i.test(d.effort.why) || !/\b(?:CPU|GPU)\b/.test(d.effort.why)) {
        errors.push('detail.effort.why must state core-minutes (or core-hours) and CPU or GPU');
      }
    }
    if (Array.isArray(d.needs)) {
      if (d.needs.length < 1 || d.needs.length > 8) errors.push('detail.needs must have 1..8 lines');
      for (const line of d.needs) {
        if (typeof line !== 'string' || [...line].length < 1 || [...line].length > 120 ||
            CONTROL_RE.test(line) || MARKUP_RE.test(line)) {
          errors.push('each detail.needs line must be plain text, 1..120 characters');
        }
      }
    }
    if (!isSeed && DETAIL_TIERS.has(d.tier)) {
      const expectedPts = TIER_SPEC[d.tier].points;
      if (item.points !== expectedPts) {
        errors.push(`points (${item.points}) must be proportional to tier cost (${d.tier} -> ${expectedPts})`);
      }
    }
  }
  return errors;
}

export function loadUnitItem(specsDir, itemId) {
  if (!ITEM_ID_RE.test(itemId)) throw new Error(`invalid item id: ${itemId}`);
  const itemPath = join(specsDir, `${itemId}.json`);
  if (!existsSync(itemPath)) throw new Error(`unknown work unit ${itemId} on base branch`);
  const item = readBaseJson(itemPath, { unsignedIntegers: false });
  if (!item || typeof item !== 'object' || item.item_id !== itemId || !item.spec) {
    throw new Error(`base item ${itemId} is missing a valid spec`);
  }
  return item;
}

export async function checkUnitText(text, {
  expectedId,
  item,
  task,
  baseSha = LOCAL_FALLBACK_BASE_SHA,
  skipSpotCheck = false,
  spotBudgetMs = DEFAULT_SPOT_BUDGET_MS,
  explicitSlices = null,
  totalDeadline = performance.now() + TOTAL_CHECK_BUDGET_MS,
  evidence = defaultEvidence,
} = {}) {
  if (typeof text !== 'string' || text.length === 0) return fail('result file is empty');
  if (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) {
    return fail(`result file exceeds ${MAX_RESULT_BYTES} bytes`);
  }

  let parsed;
  try {
    parsed = parseStrictJson(text, { maxDepth: 10, maxLength: MAX_RESULT_BYTES, unsignedIntegers: false });
  } catch (error) {
    if (error instanceof StrictJsonError) return fail(`invalid JSON: ${error.message}`);
    throw error;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('result file must be a JSON object');
  }
  const historicalHash = evidence?.historicSeeds?.get(expectedId ?? parsed.unit_id);
  const useEvidence = Boolean(evidence) && !historicalHash;
  const keys = useEvidence ? new Set([...RESULT_KEYS, 'slice_summaries']) : RESULT_KEYS;
  for (const key of Object.keys(parsed)) {
    if (!keys.has(key)) return fail(`unknown field "${key}"`);
  }
  for (const key of keys) {
    if (!Object.hasOwn(parsed, key)) return fail(`missing required field "${key}"`);
  }

  // Layer 1: Schema, identity, range, worker version, slice digests, consistency, running digest.
  if (/"schema_version"\s*:\s*-?[0-9]+(?:\.[0-9]+|[eE][+-]?[0-9]+)/.test(text)) {
    return fail('schema_version must be a canonical integer literal');
  }
  const version = useEvidence ? 2 : SCHEMA_VERSION;
  if (parsed.schema_version !== version) {
    return fail(`unsupported schema_version ${parsed.schema_version} (expected ${version})`);
  }
  if (typeof parsed.unit_id !== 'string' || !ITEM_ID_RE.test(parsed.unit_id)) {
    return fail('unit_id must be a valid item identifier');
  }
  if (expectedId && parsed.unit_id !== expectedId) {
    return fail(`result is for unit ${parsed.unit_id}, not slot ${expectedId}`);
  }
  if (!item || !item.spec) {
    return fail(`missing base spec for unit ${parsed.unit_id}`);
  }
  if (parsed.unit_id !== item.item_id) return fail('unit_id differs from the trusted item id');
  if (typeof parsed.worker_version !== 'string' || parsed.worker_version !== task.WORKER_VERSION) {
    return fail(`stale or unknown worker_version "${safeText(parsed.worker_version, 40)}" (current is "${task.WORKER_VERSION}")`);
  }
  if (!deepEqual(parsed.range, item.spec.range)) {
    return fail('range does not match the unit spec on the base branch');
  }
  const measuredErr = validateMeasured(parsed.measured);
  if (measuredErr) return fail(measuredErr);

  const sliceCount = item.spec.slice_count;
  if (typeof parsed.slice_digests !== 'string') return fail('invalid slice digest table');
  if (typeof parsed.digest !== 'string' || !HEX64_RE.test(parsed.digest)) {
    return fail('digest must be a 64-character lowercase hex SHA-256 string');
  }

  // Task-specific structural and arithmetic consistency check.
  if (typeof task.verifyResultConsistency === 'function') {
    const consistencyErr = task.verifyResultConsistency(item.spec, parsed.result);
    if (consistencyErr) {
      return fail(Array.isArray(consistencyErr) ? consistencyErr : [consistencyErr]);
    }
  }

  if (useEvidence && typeof parsed.slice_summaries !== 'string') return fail('invalid slice summaries');
  const expectedRunningDigest = computeRunningDigest({
    unitId: parsed.unit_id,
    workerVersion: parsed.worker_version,
    range: parsed.range,
    sliceDigestsB64: parsed.slice_digests,
    result: parsed.result,
    sliceSummaries: useEvidence ? parsed.slice_summaries : undefined,
  });
  if (parsed.digest !== expectedRunningDigest) {
    return fail('running digest does not match unit_id, worker_version, range, slice_digests, and result');
  }

  let unpackedDigests;
  let rows;
  try {
    if (historicalHash) {
      if (createHash('sha256').update(text).digest('hex') !== historicalHash) {
        return fail('historical seed differs from its archived bytes');
      }
      unpackedDigests = unpackSliceDigests(parsed.slice_digests, sliceCount);
    } else if (useEvidence) {
      rows = evidence.unpackSummaries(item.spec, parsed.slice_summaries);
      unpackedDigests = evidence.indexedDigests(parsed.unit_id, parsed.worker_version, item.spec, rows);
      if (evidence.commitSliceDigests(unpackedDigests) !== parsed.slice_digests) {
        return fail('slice digest table does not match the committed summaries');
      }
      if (!deepEqual(task.foldSlices(item.spec, rows), parsed.result)) {
        return fail('aggregate does not match the committed slice summaries');
      }
    } else {
      unpackedDigests = unpackSliceDigests(parsed.slice_digests, sliceCount);
    }
  } catch (error) {
    return fail(error.message);
  }

  // Layer 2: Deterministic spot check bound to base commit SHA inside the time budget.
  const spotChecked = [];
  let spotMs = 0;
  if (!skipSpotCheck) {
    if (!SHA_RE.test(baseSha)) {
      return fail('spot check requires a valid base commit SHA');
    }
    const spotCount = Number.isSafeInteger(item.spec.spot_check_slices) && item.spec.spot_check_slices >= 1
      ? item.spec.spot_check_slices : 1;
    const indices = Array.isArray(explicitSlices) && explicitSlices.length > 0
      ? explicitSlices
      : selectSpotSlices(baseSha, parsed.unit_id, sliceCount, spotCount);

    const t0 = performance.now();
    const deadline = Math.min(t0 + spotBudgetMs, totalDeadline);
    try {
      for (const sliceIndex of indices) {
        if (performance.now() > deadline) {
          throw new BudgetExceededError(`too large to verify: exceeded ${spotBudgetMs} ms spot-check budget`);
        }
        const recomputed = await task.computeSlice(item.spec, sliceIndex, { deadline });
        if (performance.now() > deadline) {
          throw new BudgetExceededError(`too large to verify: exceeded ${spotBudgetMs} ms spot-check budget`);
        }
        const recomputedDigest = hashSliceShort(
          parsed.unit_id,
          task.WORKER_VERSION,
          item.spec.range,
          sliceIndex,
          recomputed,
        );
        if (recomputedDigest !== unpackedDigests[sliceIndex] || (rows && !deepEqual(rows[sliceIndex], recomputed))) {
          return fail(
            `spot check failed on slice #${sliceIndex}: expected digest ${recomputedDigest}, got ${unpackedDigests[sliceIndex]}`,
          );
        }
        spotChecked.push(sliceIndex);
      }
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        return fail(error.message);
      }
      throw error;
    }
    spotMs = Math.round(performance.now() - t0);
  }

  if (!skipSpotCheck && performance.now() > totalDeadline) {
    return fail('too large to verify: exceeded total check budget');
  }
  const taskSummary = typeof task.formatSummary === 'function'
    ? task.formatSummary(item.spec, parsed.result)
    : `digest ${parsed.digest.slice(0, 12)}`;
  const spotNote = skipSpotCheck
    ? 'layer-1 verified'
    : `spot slice ${spotChecked.map((s) => `#${s}`).join(',')} verified in ${spotMs}ms`;

  return {
    ok: true,
    unitId: parsed.unit_id,
    data: parsed,
    spotChecked,
    spotMs,
    summary: `${parsed.unit_id} (${taskSummary} | ${spotNote})`,
  };
}

export async function checkUnitFile(filePath, {
  itemId,
  specsDir,
  taskModuleUrl,
  baseSha = LOCAL_FALLBACK_BASE_SHA,
  skipSpotCheck = false,
  spotBudgetMs = DEFAULT_SPOT_BUDGET_MS,
  explicitSlices = null,
} = {}) {
  const totalDeadline = performance.now() + TOTAL_CHECK_BUDGET_MS;
  let bytes;
  try {
    bytes = readBoundedFile(filePath, MAX_RESULT_BYTES, { nonExecutable: true, allowEmpty: false });
  } catch (error) {
    if (error instanceof FileLimitError) return fail(`too large to verify: file exceeds ${MAX_RESULT_BYTES} bytes`);
    return fail(error instanceof Error ? error.message : String(error));
  }
  const decoded = decodeUtf8(bytes);
  if (decoded.reason) return fail(decoded.reason);

  let item;
  try {
    item = loadUnitItem(specsDir, itemId);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  const resolvedTaskUrl = taskModuleUrl
    ? (taskModuleUrl.startsWith('file://') ? taskModuleUrl : pathToFileURL(resolve(taskModuleUrl)).href)
    : new URL('../worker/task.mjs', import.meta.url).href;
  const task = await import(resolvedTaskUrl);
  const evidenceUrl = new URL('./slice-evidence.mjs', resolvedTaskUrl);
  const evidence = existsSync(fileURLToPath(evidenceUrl)) ? await import(evidenceUrl.href) : null;

  return checkUnitText(decoded.text, {
    expectedId: itemId,
    item,
    task,
    baseSha,
    skipSpotCheck,
    spotBudgetMs,
    explicitSlices,
    totalDeadline,
    evidence,
  });
}

export function unitVerdict(itemId, result) {
  if (result.ok) {
    return { stage: STAGE, accepted: true, item_id: itemId, summary: result.summary };
  }
  return { stage: STAGE, accepted: false, item_id: itemId, reason: result.errors[0] };
}

async function main() {
  let out;
  try {
    const { values } = parseArgs({
      options: {
        gate: { type: 'string' },
        existing: { type: 'string' },
        specs: { type: 'string' },
        base: { type: 'string' },
        out: { type: 'string' },
        task: { type: 'string' },
        'budget-ms': { type: 'string' },
      },
    });
    out = values.out;
    if (!values.gate || !values.specs || !out) {
      throw new Error('work-unit check requires --gate, --specs and --out');
    }
    const gate = readBaseJson(values.gate, { unsignedIntegers: false });
    if (!gate || typeof gate.item_id !== 'string' || !ITEM_ID_RE.test(gate.item_id) ||
        !['add', 'remove'].includes(gate.kind) || isSafePath(gate.path) ||
        !gate.path.endsWith(`/${gate.item_id}.json`)) {
      throw new Error('invalid gate receipt');
    }
    if (gate.kind === 'remove') {
      if (gate.file !== undefined || gate.bytes !== undefined || gate.sha256 !== undefined) {
        throw new Error('invalid removal gate receipt');
      }
      return finish(out, {
        stage: STAGE,
        accepted: true,
        item_id: gate.item_id,
        summary: `${gate.item_id} (authorized removal)`,
      });
    }
    if (gate.file !== 'submission.json' ||
        !Number.isSafeInteger(gate.bytes) || gate.bytes < 1 || gate.bytes > MAX_RESULT_BYTES ||
        typeof gate.sha256 !== 'string' || !HEX64_RE.test(gate.sha256)) {
      throw new Error('invalid gate receipt contents');
    }
    const submissionPath = join(out, 'submission.json');
    const receiptBytes = readBoundedFile(submissionPath, gate.bytes, { nonExecutable: true, allowEmpty: false });
    if (receiptBytes.length !== gate.bytes ||
        createHash('sha256').update(receiptBytes).digest('hex') !== gate.sha256) {
      throw new Error('extracted submission does not match the recorded byte count and digest');
    }
    const baseSha = values.base || process.env.EVENT_BASE || LOCAL_FALLBACK_BASE_SHA;
    const budgetMs = values['budget-ms'] ? Number(values['budget-ms']) : DEFAULT_SPOT_BUDGET_MS;
    const result = await checkUnitFile(submissionPath, {
      itemId: gate.item_id,
      specsDir: values.specs,
      taskModuleUrl: values.task,
      baseSha,
      spotBudgetMs: Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : DEFAULT_SPOT_BUDGET_MS,
    });
    return finish(out, unitVerdict(gate.item_id, result));
  } catch (error) {
    return finish(out, {
      stage: STAGE,
      accepted: false,
      reason: safeText(error instanceof Error ? error.message : String(error)),
    });
  }
}

if (import.meta.main) process.exitCode = await main();
