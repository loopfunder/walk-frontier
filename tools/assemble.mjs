#!/usr/bin/env node
// Generic work-unit assembler: validates every accepted unit file in the
// catalogue, folds their verified results into the published whole via
// task.assembleResults(), and writes <catalog>/index.json.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ITEM_ID_RE, loadProject, readBaseJson } from './desk-check/lib/common.mjs';
import { checkUnitText, loadUnitItem } from './desk-check/work-unit.mjs';
import { addedCredit, credit } from './registry/history.mjs';

export async function assembleUnits({
  root,
  taskModuleUrl,
  catalog,
  useHistory = true,
  spotCheck = false,
  baseSha,
  check = false,
} = {}) {
  const repoRoot = resolve(root || fileURLToPath(new URL('../', import.meta.url)));
  const project = loadProject(join(repoRoot, 'desk', 'project.json'));
  const kitPath = join(repoRoot, 'desk', 'kit.json');
  const kit = existsSync(kitPath) ? readBaseJson(kitPath) : { catalog: catalog || 'units', seedIds: [] };
  const catalogName = catalog || kit.catalog || 'units';
  const seedSet = new Set(kit.seedIds ?? []);
  const catalogDir = join(repoRoot, catalogName);
  const specsDir = join(repoRoot, 'desk', 'items');

  const resolvedTaskUrl = taskModuleUrl
    ? (taskModuleUrl.startsWith('file://') ? taskModuleUrl : pathToFileURL(resolve(taskModuleUrl)).href)
    : new URL('./worker/task.mjs', import.meta.url).href;
  const task = await import(resolvedTaskUrl);

  const unitFiles = readdirSync(catalogDir)
    .filter((f) => f.endsWith('.json') && f !== 'index.json' && ITEM_ID_RE.test(f.slice(0, -5)))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const accepted = [];
  for (const file of unitFiles) {
    const id = file.slice(0, -5);
    const item = loadUnitItem(specsDir, id);
    const text = readFileSync(join(catalogDir, file), 'utf8');
    const verified = await checkUnitText(text, {
      expectedId: id,
      item,
      task,
      baseSha,
      skipSpotCheck: !spotCheck,
    });
    if (!verified.ok) {
      throw new Error(`${catalogName}/${file}: ${verified.errors[0]}`);
    }
    const record = useHistory ? addedCredit(`${catalogName}/${file}`, repoRoot) : {};
    const author = credit(record, project.desk_bot_id) ?? (seedSet.has(id) ? 'Loopfunder' : 'unknown');
    accepted.push({
      id,
      file,
      author,
      isSeed: seedSet.has(id),
      item,
      data: verified.data,
    });
  }

  const occupied = new Set(accepted.map((u) => u.id));
  const openItems = [];
  for (const file of readdirSync(specsDir).sort((a, b) => a.localeCompare(b, 'en'))) {
    if (!file.endsWith('.json')) continue;
    const id = file.slice(0, -5);
    if (!ITEM_ID_RE.test(id) || occupied.has(id)) continue;
    const item = readBaseJson(join(specsDir, file), { unsignedIntegers: false });
    openItems.push({ id, item });
  }

  const assembled = typeof task.assembleResults === 'function'
    ? task.assembleResults(accepted, openItems, { seedIds: [...seedSet] })
    : {
      version: 1,
      worker_version: task.WORKER_VERSION,
      generated_by: 'tools/assemble.mjs',
      accepted: accepted.map((u) => ({
        id: u.id,
        title: u.item.title,
        tier: u.item.detail?.tier ?? 'starter',
        points: u.item.points,
        author: u.author,
        isSeed: u.isSeed,
        range: u.data.range,
        result: u.data.result,
        digest: u.data.digest,
        measured: u.data.measured,
      })),
      openSlots: openItems.map(({ id, item }) => ({
        id,
        title: item.title,
        points: item.points,
        agree: item.agree ?? 1,
        spec: item.spec,
        detail: item.detail,
      })),
    };

  const indexPath = join(catalogDir, 'index.json');
  const next = `${JSON.stringify(assembled, null, 2)}\n`;
  let previous = null;
  if (existsSync(indexPath)) previous = readFileSync(indexPath, 'utf8');

  if (check) {
    if (next !== previous) {
      throw new Error(`${catalogName}/index.json is out of date`);
    }
    return { assembled, changed: false, indexPath };
  }
  if (next !== previous) writeFileSync(indexPath, next, { mode: 0o644 });
  return { assembled, changed: next !== previous, indexPath };
}

async function main() {
  try {
    const { values } = parseArgs({
      options: {
        root: { type: 'string' },
        task: { type: 'string' },
        catalog: { type: 'string' },
        check: { type: 'boolean' },
        'no-history': { type: 'boolean' },
        'spot-check': { type: 'boolean' },
        base: { type: 'string' },
      },
    });
    const res = await assembleUnits({
      root: values.root,
      taskModuleUrl: values.task,
      catalog: values.catalog,
      check: values.check === true,
      useHistory: values['no-history'] !== true,
      spotCheck: values['spot-check'] === true,
      baseSha: values.base,
    });
    const count = res.assembled.accepted?.length ?? res.assembled.units?.length ?? 0;
    console.log(`index: ${count} accepted units${res.changed ? '' : ' (unchanged)'}`);
  } catch (error) {
    console.error(`ASSEMBLE ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
