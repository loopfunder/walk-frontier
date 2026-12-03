// Helpers shared by every desk check. Trusted code: it runs from the BASE
// branch checkout, never from the pull request.
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseStrictJson } from './strict-json.mjs';

// Same patterns as the desk server (spec 02).
export const ITEM_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const HANDLE_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
// Conservative whitelist for any path a pull request may add.
export const PATH_RE = /^[A-Za-z0-9._/-]{1,200}$/;

const PROJECT_KEYS = new Set(['slug', 'check_name', 'slots', 'protected', 'licence', 'note', 'desk_bot_id']);
const SLOT_KEYS = new Set(['pattern', 'item_id', 'max_bytes', 'description']);

export function loadProject(path) {
  const project = readBaseJson(path, { unsignedIntegers: false });
  validateProject(project);
  return project;
}

export function validateProject(project) {
  if (!project || typeof project !== 'object' || Array.isArray(project)) throw new Error('project.json must be an object');
  for (const k of Object.keys(project)) if (!PROJECT_KEYS.has(k)) throw new Error(`project.json: unknown key ${k}`);
  if (typeof project.slug !== 'string' || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(project.slug)) throw new Error('project.json: bad slug');
  if (project.check_name !== 'desk-check') throw new Error('project.json: check_name must be desk-check');
  if (!Array.isArray(project.slots) || project.slots.length === 0) throw new Error('project.json: slots must be a non-empty array');
  for (const slot of project.slots) {
    if (!slot || typeof slot !== 'object' || Array.isArray(slot)) throw new Error('project.json: slot must be an object');
    for (const k of Object.keys(slot)) if (!SLOT_KEYS.has(k)) throw new Error(`project.json: unknown slot key ${k}`);
    if (typeof slot.pattern !== 'string' || !slot.pattern.startsWith('^') || !slot.pattern.endsWith('$')) {
      throw new Error('project.json: slot pattern must be anchored with ^ and $');
    }
    new RegExp(slot.pattern); // throws on a bad pattern
    if (typeof slot.item_id !== 'string' || slot.item_id.length === 0) throw new Error('project.json: slot item_id template required');
    if (!Number.isInteger(slot.max_bytes) || slot.max_bytes < 1 || slot.max_bytes > 1048576) throw new Error('project.json: slot max_bytes must be 1..1048576');
  }
  if (!Array.isArray(project.protected) || !project.protected.every((g) => typeof g === 'string')) throw new Error('project.json: protected must be a list of globs');
  // The GitHub user id of the desk's App. Only it may open a removal; without it no removal passes.
  if (project.desk_bot_id !== undefined && !(Number.isSafeInteger(project.desk_bot_id) && project.desk_bot_id > 0)) {
    throw new Error('project.json: desk_bot_id must be a positive integer');
  }
}

// Returns null when the path is safe, otherwise a one-line reason.
export function isSafePath(path) {
  if (typeof path !== 'string' || path.length === 0) return 'path is empty';
  if (PATH_RE.exec(path)?.[0] !== path) return 'path has characters outside A-Z a-z 0-9 . _ / - or is longer than 200';
  if (path.includes('..')) return 'path contains ..';
  if (path.startsWith('/')) return 'path starts with /';
  const parts = path.split('/');
  if (parts.some((p) => p.length === 0)) return 'path has an empty segment';
  if (parts.some((p) => p === '.' || p.startsWith('-'))) return 'path segment starts with -';
  return null;
}

// Minimal glob: ** matches across segments, * within one segment.
export function globMatch(glob, path) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
    } else if (c === '*') {
      re += '[^/]*';
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`).test(path);
}

export function isProtected(project, path) {
  return project.protected.some((g) => globMatch(g, path));
}

// Finds the slot a path belongs to and derives the item id from the file name
// using the slot's named capture groups, e.g. "{spec}-{lang}-{name}".
export function matchSlot(project, path) {
  for (const slot of project.slots) {
    const m = new RegExp(slot.pattern).exec(path);
    if (!m || m[0] !== path) continue;
    const groups = m.groups ?? {};
    let missing = false;
    const itemId = slot.item_id.replace(/\{([a-z_]+)\}/g, (_, name) => {
      if (typeof groups[name] !== 'string') missing = true;
      return groups[name] ?? '';
    });
    if (missing || ITEM_ID_RE.exec(itemId)?.[0] !== itemId) return null;
    return { slot, itemId, groups };
  }
  return null;
}

// Strips anything that could break a log line or start a GitHub workflow
// command (those only take effect at the start of a line).
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u061c\u200e-\u200f\u2028-\u202e\u2066-\u2069]/g;

export function safeText(value, max = 200) {
  const s = String(value ?? '')
    .replace(CONTROL_RE, ' ')
    .replace(/`/g, "'");
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

export function writeJson(dir, name, value) {
  writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
}

// Writes the verdict for the final step and prints the one-line result.
export function finish(dir, verdict) {
  if (dir) writeJson(dir, 'verdict.json', verdict);
  if (verdict.accepted) console.log(`ACCEPTED: ${safeText(verdict.summary ?? verdict.item_id ?? '')}`);
  else console.log(`REJECTED: ${safeText(verdict.reason)}`);
  return verdict.accepted ? 0 : 1;
}

// Appends markdown to the GitHub job summary when running in Actions.
export function summary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, `${markdown}\n`);
}

// Strict UTF-8 check. Returns { text } or { reason }.
export function decodeUtf8(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { reason: 'file starts with a byte order mark' };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { reason: 'file is not valid UTF-8' };
  }
  if (text.includes('\u0000')) return { reason: 'file contains a NUL character' };
  return { text };
}

export class FileLimitError extends Error {}

// Read on one descriptor and probe at most one byte past the caller's limit.
export function readPrefix(path, limit, { nonExecutable = false } = {}) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ELOOP') throw new Error('expected a regular file, not a symlink (ELOOP)');
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error('file must be a regular file');
    if (nonExecutable && (info.mode & 0o111)) throw new Error('file must be non-executable');
    const bytes = Buffer.alloc(limit);
    let used = 0;
    while (used < limit) {
      const count = readSync(fd, bytes, used, limit - used, null);
      if (count === 0) break;
      used += count;
    }
    return bytes.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

// Keep the reader names used by existing type checkers.
export function readBoundedFile(path, limit, labelOrOptions = {}, options = {}) {
  const label = typeof labelOrOptions === 'string' ? labelOrOptions + ' ' : '';
  const { nonExecutable, rejectExecutable, allowEmpty = true } =
    typeof labelOrOptions === 'string' ? options : labelOrOptions;
  const bytes = readPrefix(path, limit + 1, { nonExecutable: nonExecutable || rejectExecutable });
  if (bytes.length > limit) throw new FileLimitError(`${label}too large to verify (max ${limit} bytes)`);
  if (!allowEmpty && bytes.length === 0) throw new Error('file is empty');
  return bytes;
}

export function readRegularBytes(path, limit, label) {
  try {
    return readBoundedFile(path, limit, label, { allowEmpty: true });
  } catch (error) {
    if (error instanceof FileLimitError) throw new FileLimitError(`${label} exceeds ${limit.toLocaleString('en-US')} bytes`);
    throw error;
  }
}
export const readLimitedFile = readBoundedFile;
export const readBytes = readBoundedFile;
export const boundedBytes = readBoundedFile;
export function readBoundedBytes(path, limit) {
  try {
    return readBoundedFile(path, limit, { allowEmpty: true });
  } catch (error) {
    if (error instanceof FileLimitError) throw new FileLimitError(`file exceeds ${limit} bytes`);
    throw error;
  }
}

export function readBounded(path, maxBytes, { checkMode = false } = {}) {
  return readBoundedFile(path, maxBytes, { nonExecutable: checkMode, allowEmpty: true });
}

export function readBaseJson(path, { unsignedIntegers = true } = {}) {
  const decoded = decodeUtf8(readBoundedFile(path, 65536, 'base configuration'));
  if (decoded.reason) throw new Error(decoded.reason);
  return parseStrictJson(decoded.text, { maxDepth: 12, unsignedIntegers });
}
