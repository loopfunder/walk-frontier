#!/usr/bin/env node
// Generic work-unit partition generator. Calls the project's task.partitionProblem()
// to partition the search space into tiered work units (with blind agreement agree: 2),
// validates every item against the desk contract, and writes desk/items/<id>.json.
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { validateWorkUnitItem } from './desk-check/work-unit.mjs';

export async function generateUnits({
  root,
  taskModuleUrl,
  check = false,
} = {}) {
  const repoRoot = resolve(root || fileURLToPath(new URL('../', import.meta.url)));
  const resolvedTaskUrl = taskModuleUrl
    ? (taskModuleUrl.startsWith('file://') ? taskModuleUrl : pathToFileURL(resolve(taskModuleUrl)).href)
    : new URL('./worker/task.mjs', import.meta.url).href;
  const task = await import(resolvedTaskUrl);
  if (typeof task.partitionProblem !== 'function') {
    throw new Error('task module must export partitionProblem()');
  }
  const { seeds = [], units = [] } = await task.partitionProblem();
  const all = [
    ...seeds.map((item) => ({ item, isSeed: true })),
    ...units.map((item) => ({ item, isSeed: false })),
  ];
  if (all.length === 0) throw new Error('partitionProblem() returned no items');

  const seenIds = new Set();
  const seenSlots = new Set();
  for (const { item, isSeed } of all) {
    const errors = validateWorkUnitItem(item, { isSeed });
    if (errors.length > 0) {
      throw new Error(`invalid generated item ${item?.item_id ?? '(unknown)'}: ${errors.join('; ')}`);
    }
    if (seenIds.has(item.item_id)) throw new Error(`duplicate item_id ${item.item_id}`);
    if (seenSlots.has(item.slot_path)) throw new Error(`duplicate slot_path ${item.slot_path}`);
    seenIds.add(item.item_id);
    seenSlots.add(item.slot_path);
  }
  if (typeof task.verifyPartition === 'function') {
    const partErr = task.verifyPartition({ seeds, units });
    if (partErr) throw new Error(`partition verification failed: ${partErr}`);
  }

  const itemsDir = join(repoRoot, 'desk', 'items');
  mkdirSync(itemsDir, { recursive: true });

  const desiredFiles = new Map();
  for (const { item } of all) {
    desiredFiles.set(`${item.item_id}.json`, `${JSON.stringify(item, null, 2)}\n`);
  }

  const existingFiles = new Set(readdirSync(itemsDir).filter((f) => f.endsWith('.json')));
  const drifted = [];

  for (const [name, content] of desiredFiles) {
    const filePath = join(itemsDir, name);
    let current = null;
    if (existingFiles.has(name)) {
      current = readFileSync(filePath, 'utf8');
    }
    if (current !== content) {
      drifted.push(name);
      if (!check) writeFileSync(filePath, content, { mode: 0o644 });
    }
  }
  for (const stale of existingFiles) {
    if (!desiredFiles.has(stale)) {
      drifted.push(`stale:${stale}`);
      if (!check) unlinkSync(join(itemsDir, stale));
    }
  }

  return {
    seedCount: seeds.length,
    openCount: units.length,
    totalCount: all.length,
    changed: drifted.length,
    drifted,
  };
}

async function main() {
  try {
    const { values } = parseArgs({
      options: {
        root: { type: 'string' },
        task: { type: 'string' },
        check: { type: 'boolean' },
      },
    });
    const res = await generateUnits({
      root: values.root,
      taskModuleUrl: values.task,
      check: values.check === true,
    });
    if (values.check && res.changed > 0) {
      console.error(`desk/items is out of date (${res.changed} differences: ${res.drifted.slice(0, 5).join(', ')})`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `desk/items: ${res.totalCount} units (${res.seedCount} seeds, ${res.openCount} open)` +
      (res.changed === 0 ? ' (unchanged)' : ` (${res.changed} updated)`),
    );
  } catch (error) {
    console.error(`MAKE-UNITS ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
