import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProtected, loadProject, matchSlot, readBaseJson } from '../desk-check/lib/common.mjs';
import { readLocalSlot } from '../desk-check/local.mjs';
import { requireAccepted } from '../desk-check/final.mjs';

// Check each entry against the rest of the current catalogue using the same
// project judge that serves the contributor. Keep the site's index schema.
export async function buildRegistry({ root, project, config, check, build }) {
  const catalog = join(root, config.catalog);
  if (!lstatSync(catalog).isDirectory()) throw new Error('catalogue must be a directory');
  if (config.index !== `${config.catalog}/index.json`) throw new Error('index path must be in the catalogue');
  const index = lstatSync(join(root, config.index), { throwIfNoEntry: false });
  if (index && !index.isFile()) throw new Error('index must be a regular file');
  for (const name of readdirSync(catalog).sort()) {
    const path = `${config.catalog}/${name}`;
    if (path === config.index || name === '.gitkeep' || name === '.gitignore') continue;
    if (isProtected(project, path) || !matchSlot(project, path)) throw new Error(`unexpected catalogue entry ${path}`);
    try {
      const submission = readLocalSlot(root, join(root, path), project);
      requireAccepted(await check(submission), config.stage, submission.itemId);
    } catch (error) {
      throw new Error(`${path}: ${error.message}`);
    }
  }
  return build();
}

export async function runRegistry(build) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const project = loadProject(join(root, 'desk/project.json'));
  const config = readBaseJson(join(root, 'desk/kit.json'));
  const { runTemplateCheck: check } = await import('../desk-check/template-check.mjs');
  return buildRegistry({ root, project, config, check, build });
}
