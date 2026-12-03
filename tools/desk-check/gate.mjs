// Trusted base-branch gate. The merge tree is read as data.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  isSafePath, isProtected, matchSlot, decodeUtf8, loadProject, readBaseJson,
  FileLimitError, readBoundedFile, writeJson, finish, safeText, summary,
} from './lib/common.mjs';

export const MAX_CHANGE_BYTES = 203;
const changeBudgetError = `change list too large to verify (max ${MAX_CHANGE_BYTES} bytes); submit exactly one slot file`;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?![\s\S])/;
const regular = (entry) => entry?.type === 'blob' && entry.mode === '100644';
const reject = (reason) => ({ ok: false, reason });

export function readChangeList(file) {
  try {
    return readBoundedFile(file, MAX_CHANGE_BYTES, { allowEmpty: true });
  } catch (error) {
    if (error instanceof FileLimitError) throw new Error(changeBudgetError);
    throw error;
  }
}

export function parseNameStatusZ(input) {
  const length = typeof input === 'string' ? Buffer.byteLength(input) : input?.length;
  if (!Number.isInteger(length)) throw new Error('missing change list');
  if (length > MAX_CHANGE_BYTES) throw new Error(changeBudgetError);
  const raw = Buffer.isBuffer(input) ? input.toString('latin1') : input;
  if (typeof raw !== 'string') throw new Error('bad change list');
  if (!raw.length) return [];
  if (!raw.endsWith('\0')) throw new Error('name-status must be NUL terminated (use -z)');
  const parts = raw.slice(0, -1).split('\0');
  const changes = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    if (!/^[ACDMRTUX][0-9]{0,3}(?![\s\S])/.test(status)) throw new Error('unexpected name-status token');
    const paths = /^[RC]/.test(status) ? 2 : 1;
    if (i + paths > parts.length || parts.slice(i, i + paths).includes('')) throw new Error('truncated name-status');
    changes.push({ status, path: parts[i + paths - 1] });
    i += paths;
  }
  return changes;
}

export function verifyMerge({ commit, parents }, { base, head, merge }) {
  if (![base, head, merge].every((oid) => typeof oid === 'string' && oidPattern.test(oid)) ||
      commit !== merge || !Array.isArray(parents) || parents.length !== 2 || parents[0] !== base || parents[1] !== head) {
    throw new Error('the fetched merge commit and its two parents must match this event');
  }
}

const repoPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}(?![\s\S])/;
export function checkRemover(project, { authorId, headRepo, baseRepo, headRef } = {}, itemId) {
  if (!Number.isSafeInteger(project.desk_bot_id) || project.desk_bot_id <= 0 ||
      typeof authorId !== 'string' || authorId !== String(project.desk_bot_id)) {
    return 'a removal needs the desk author id configured as desk_bot_id';
  }
  if (typeof baseRepo !== 'string' || !repoPattern.test(baseRepo) || headRepo !== baseRepo) {
    return 'a removal head repository must match its base repository';
  }
  const prefix = `desk/remove-${itemId}-`;
  if (typeof headRef !== 'string' || !headRef.startsWith(prefix) ||
      !/^[0-9a-f]{8}(?![\s\S])/.test(headRef.slice(prefix.length))) {
    return `removal branch must be desk/remove-${itemId}-<8 lowercase hex>`;
  }
  return null;
}

export function evaluateGate({ project, nameStatus, title, pr, git, seedIds = [], expectedRevision }) {
  let changes;
  try {
    changes = parseNameStatusZ(nameStatus);
  } catch (error) {
    return reject(`could not read the change list (${error.message})`);
  }
  if (expectedRevision !== undefined && (!oidPattern.test(expectedRevision) || git.revision() !== expectedRevision)) {
    return reject('the fetched merge revision must match this event');
  }
  if (!changes.length) return reject('the pull request changes no files');
  if (changes.length !== 1) return reject('the pull request must change exactly one file');
  const [{ status, path }] = changes;
  if (status !== 'A' && status !== 'D') return reject(`the file must be added, not changed (git status ${status})`);
  const unsafe = isSafePath(path);
  if (unsafe) return reject(`bad path: ${unsafe}`);
  if (isProtected(project, path)) return reject(`path ${path} is protected`);
  const match = matchSlot(project, path);
  if (!match) return reject(`not a slot this project accepts: ${path}`);

  if (status === 'D') {
    const reason = checkRemover(project, pr, match.itemId);
    if (reason) return reject(reason);
    if (git.baseEntryAt ? !regular(git.baseEntryAt(path)) : !git.existsOnBase(path)) {
      return reject('the removal must delete a regular file on base');
    }
    if (git.entryAt(path)) return reject('the file is still in the merge commit');
    return { ok: true, kind: 'remove', path, ...match };
  }

  if (seedIds.includes(match.itemId)) return reject(`creator seed slot ${match.itemId} is reserved`);
  if (title !== match.itemId) return reject(`pull request title must be exactly ${match.itemId} (got "${safeText(title, 80)}")`);
  const entry = git.entryAt(path);
  if (!regular(entry)) return reject('the submission must be a regular file (mode 100644)');
  if (git.existsOnBase(path)) return reject(`path ${path} already exists on the base branch`);
  const max = match.slot.max_bytes;
  let size;
  try {
    size = git.size(entry.oid);
  } catch {
    return reject(`could not read the blob size (max ${max} bytes)`);
  }
  if (size === 0) return reject('file is empty');
  if (!Number.isSafeInteger(size) || size < 0 || size > max) return reject(`file is too large (max ${max} bytes)`);
  const bytes = git.read(entry.oid, max);
  if (!Buffer.isBuffer(bytes) || bytes.length !== size) return reject('file size does not match its blob');
  const decoded = decodeUtf8(bytes);
  if (decoded.reason) return reject(decoded.reason);
  return { ok: true, kind: 'add', path, bytes, ...match };
}

export function gitLookup(gitDir, run = execFileSync) {
  const git = (args, maxBuffer = 1024, overflow = 'Git output exceeded its budget') => {
    try {
      const result = run('git', ['--git-dir', gitDir, '--literal-pathspecs', ...args], {
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1' },
        maxBuffer, timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (result.length > maxBuffer) throw new Error(overflow);
      return result;
    } catch (error) {
      if (error.code === 'ENOBUFS' || error.message === overflow) throw new Error(overflow);
      throw new Error(`could not inspect merge repository (${args[0]})`);
    }
  };
  const lsTree = (rev, path) => {
    const output = git(['ls-tree', '-z', '--full-tree', rev, '--', path]).toString('latin1');
    if (!output) return null;
    const match = /^([0-7]{6}) (blob|tree|commit) ([a-f0-9]{40,64})\t([^\0]+)\0(?![\s\S])/.exec(output);
    if (!match || match[4] !== path || !oidPattern.test(match[3])) throw new Error('unexpected tree entry');
    return { mode: match[1], type: match[2], oid: match[3] };
  };
  return {
    revision: () => git(['rev-parse', '--verify', 'HEAD']).toString().trim(),
    snapshot: () => {
      const [commit, ...parents] = git(['show', '--no-notes', '-s', '--format=%H %P', 'HEAD']).toString().trim().split(' ');
      return { commit, parents };
    },
    changeList: () => git(['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=none',
      'HEAD^1', 'HEAD', '--'], MAX_CHANGE_BYTES, changeBudgetError),
    entryAt: (path) => lsTree('HEAD', path),
    baseEntryAt: (path) => lsTree('HEAD^1', path),
    existsOnBase: (path) => lsTree('HEAD^1', path) !== null,
    size: (oid) => {
      const size = git(['cat-file', '-s', oid]).toString().trim();
      if (!/^\d+$/.test(size)) throw new Error('invalid blob size');
      return Number(size);
    },
    read: (oid, max) => git(['cat-file', 'blob', oid], max),
  };
}

function main() {
  let out;
  try {
    const options = Object.fromEntries(['repo', 'name-status', 'project', 'out', 'kit', 'base', 'head', 'merge'].map(
      (key) => [key, { type: 'string' }],
    ));
    const { values } = parseArgs({ options });
    out = values.out;
    if (!values.repo || !values.project || !out) throw new Error('gate requires --repo, --project and --out');
    const project = loadProject(values.project);
    const git = gitLookup(values.repo);
    let nameStatus, seedIds;
    if (values['name-status'] && !values.kit &&
        !values.base && !values.head && !values.merge) {
      // Retain the offline manifest entry point used by legacy CLI tests.
      nameStatus = readChangeList(values['name-status']);
    } else {
      if (values['name-status'] || !values.kit || !values.base || !values.head || !values.merge) {
        throw new Error('the gate requires a kit and all three event revisions');
      }
      const config = readBaseJson(values.kit);
      if (!Array.isArray(config.seedIds) || !config.seedIds.every((id) => typeof id === 'string')) {
        throw new Error('desk/kit.json: seedIds must be a list');
      }
      seedIds = config.seedIds;
      verifyMerge(git.snapshot(), values);
      nameStatus = git.changeList();
    }
    const { PR_TITLE, PR_AUTHOR_ID, PR_HEAD_REPO, PR_BASE_REPO, PR_HEAD_REF } = process.env;
    const result = evaluateGate({ project, nameStatus, title: PR_TITLE, seedIds, git,
      pr: { authorId: PR_AUTHOR_ID, headRepo: PR_HEAD_REPO, baseRepo: PR_BASE_REPO, headRef: PR_HEAD_REF } });
    if (!result.ok) throw new Error(result.reason);
    const gate = { kind: result.kind, path: result.path, item_id: result.itemId, groups: result.groups };
    if (result.kind === 'add') {
      gate.file = `submission${extname(result.path)}`;
      gate.bytes = result.bytes.length;
      gate.sha256 = createHash('sha256').update(result.bytes).digest('hex');
      writeFileSync(join(out, gate.file), result.bytes, { flag: 'wx' });
    }
    writeJson(out, 'gate.json', gate);
    console.log(`GATE OK: ${gate.kind === 'remove' ? 'removal of ' : ''}${gate.path} -> ${gate.item_id}`);
    return 0;
  } catch (error) {
    const reason = safeText(error.message);
    summary(`### desk-check: rejected\n\n    ${reason}`);
    return finish(out, { stage: 'gate', accepted: false, reason });
  }
}

if (import.meta.main) process.exitCode = main();
