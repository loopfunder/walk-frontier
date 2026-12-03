import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  decodeUtf8, finish, isProtected, isSafePath, loadProject, matchSlot, FileLimitError, readBoundedFile, safeText,
} from './lib/common.mjs';

export function readLocalSlot(root, file, project) {
  const path = relative(root, file).split(sep).join('/');
  const bad = isSafePath(path);
  if (bad) throw new Error(`bad path: ${bad}`);
  const match = matchSlot(project, path);
  if (isProtected(project, path)) throw new Error(`path ${path} is protected`);
  if (!match) throw new Error(`not a slot path this project accepts: ${path}`);
  let current = root;
  const parts = path.split('/');
  for (const [i, segment] of parts.entries()) {
    current = join(current, segment);
    const st = lstatSync(current);
    if (st.isSymbolicLink()) throw new Error('the slot path must not contain a symlink');
    if (i < parts.length - 1 && (!st.isDirectory() || existsSync(join(current, '.git')))) {
      throw new Error('the slot path must not traverse a submodule or non-directory');
    }
    if (i === parts.length - 1 && !st.isFile()) throw new Error('the slot must be a regular file');
  }
  if (realpathSync(file) !== join(realpathSync(root), path)) throw new Error('the file resolved outside its slot path');
  let bytes;
  try {
    bytes = readBoundedFile(file, match.slot.max_bytes, { nonExecutable: true });
  } catch (error) {
    if (error instanceof FileLimitError) throw new Error(`too large to verify: file exceeds ${match.slot.max_bytes} bytes`);
    throw error;
  }
  if (!bytes.length) throw new Error('file is empty');
  const decoded = decodeUtf8(bytes);
  if (decoded.reason) throw new Error(decoded.reason);
  return { root, file, path, itemId: match.itemId, groups: match.groups, text: decoded.text };
}

async function main() {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { docker: { type: 'boolean' }, base: { type: 'string' } },
    });
    if (positionals.length !== 1) throw new Error('usage: node tools/desk-check/local.mjs <slot file> [--base <sha>] [--docker]');
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const submission = readLocalSlot(root, resolve(positionals[0]), loadProject(join(root, 'desk/project.json')));
    const { runTemplateCheck } = await import('./template-check.mjs');
    console.log(`Slot: ${submission.path} | Pull request title must be exactly: ${submission.itemId}`);
    return finish(null, await runTemplateCheck({
      ...submission,
      baseSha: values.base,
      docker: values.docker === true,
    }));
  } catch (error) {
    return finish(null, { accepted: false, reason: safeText(error.message) });
  }
}

if (import.meta.main) process.exitCode = await main();
