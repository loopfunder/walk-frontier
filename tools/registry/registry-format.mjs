// Registry formatter for Walk Frontier: runs tools/assemble.mjs and generates SVG thumbnails.
import { fileURLToPath } from 'node:url';
import { assembleUnits } from '../assemble.mjs';
import { writeThumbnails } from '../make-thumbs.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export async function main() {
  const check = process.argv.includes('--check');
  const useHistory = !process.argv.includes('--no-history');
  const { assembled, changed } = await assembleUnits({
    root: ROOT,
    useHistory,
    check,
  });
  writeThumbnails(assembled, { root: ROOT, check });
  console.log(
    `units/index.json: ${assembled.accepted.length} accepted blocks, ` +
    `${assembled.openSlots.length} open units${changed ? '' : ' (unchanged)'}`,
  );
}
