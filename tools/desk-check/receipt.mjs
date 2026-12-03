import { createHash } from 'node:crypto';
import { extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isProtected, isSafePath, loadProject, matchSlot, readBaseJson, readBoundedFile, safeText } from './lib/common.mjs';

export function verifyReceipt({ out, project, gate }) {
  if (!gate || isSafePath(gate.path) || isProtected(project, gate.path)) throw new Error('invalid gate receipt path');
  const match = matchSlot(project, gate.path);
  if (!match || match.itemId !== gate.item_id) throw new Error('invalid gate receipt item');
  if (gate.kind === 'remove' && gate.file === undefined && gate.bytes === undefined && gate.sha256 === undefined) {
    return match.itemId;
  }
  if (gate.kind !== 'add' || gate.file !== `submission${extname(gate.path)}` ||
      !Number.isSafeInteger(gate.bytes) || gate.bytes < 1 || gate.bytes > match.slot.max_bytes ||
      typeof gate.sha256 !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/.test(gate.sha256)) {
    throw new Error('invalid gate receipt contents');
  }
  const bytes = readBoundedFile(join(out, gate.file), gate.bytes, { nonExecutable: true });
  if (bytes.length !== gate.bytes || createHash('sha256').update(bytes).digest('hex') !== gate.sha256) {
    throw new Error('extracted submission does not match the recorded byte count and digest');
  }
  return match.itemId;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { out: { type: 'string' }, project: { type: 'string' } } });
    if (!values.out || !values.project) throw new Error('receipt verification requires --out and --project');
    const project = loadProject(values.project);
    const gate = readBaseJson(join(values.out, 'gate.json'), { unsignedIntegers: false });
    verifyReceipt({ out: values.out, project, gate });
  } catch (error) {
    console.log(`REJECTED: ${safeText(error.message)}`);
    process.exitCode = 1;
  }
}
