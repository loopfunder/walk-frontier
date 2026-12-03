// Local and registry verification adapter using the kit's work-unit verifier.
import { join } from 'node:path';
import { checkUnitFile, unitVerdict } from './work-unit.mjs';

export async function runTemplateCheck({ file, itemId, root, baseSha }) {
  const result = await checkUnitFile(file, {
    itemId,
    specsDir: join(root, 'desk', 'items'),
    baseSha,
  });
  return unitVerdict(itemId, result);
}
