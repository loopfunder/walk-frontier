# Walk Frontier Result Format

One contribution is one small UTF-8 JSON file at `units/<id>.json` (at most 65,536 bytes), produced by running the repository's deterministic worker `tools/worker/run.mjs` on the base item file `desk/items/<id>.json`.

## Running the worker

```bash
# Produce the canonical file for blind-agreement submission (agree: 2):
node tools/worker/run.mjs desk/items/w004.json --agreement --threads 4

# Optional local run that records measured wall-clock and core-seconds in the file:
node tools/worker/run.mjs desk/items/w004.json --threads 4
```

Progress, core count, and measured wall-clock and core-seconds always print to `stderr`. Completed slices are saved atomically to `<unit-file>.checkpoint.json` (configurable via `--checkpoint <path>`). Re-running the same command after an interruption resumes cleanly from the last completed slice and produces the exact same output.

## Open result format

Open slots w004–w268 require schema version 2. The worker algorithm remains version 1.0.0. Range, slice boundaries, per-slice hash function, and checkpoints retain their original definitions. An existing complete checkpoint can regenerate the new result. An old digest-only open result requires its checkpoint or a fresh run.

Each result contains exactly `schema_version`, `unit_id`, `worker_version`, `range`, `result`, `digest`, `slice_digests`, `slice_summaries`, and `measured`. The range must equal the base item's range. The result contains the walk length, three exact decimal strings for walks, squared-displacement sum and adjacent-origin endpoints, plus integer maximum squared displacement and expanded-prefix count.

The ordered summary table is lossless. Its eight lowercase hexadecimal header digits give four field widths in bits. Fields appear in little-endian bit order, in increasing slice index. Pairs of printable characters encode successive 13-bit groups, high radix-91 digit first. The alphabet is ASCII 32–126 excluding the double quote, backslash, less-than and greater-than signs. The final group's unused bits are zero and each column uses its minimum sufficient width.

The fields represent walk count, squared-displacement sum, adjacent-origin endpoints and the rank of the maximum squared displacement. The verifier derives expanded-prefix count per slice from the base geometry and strided partition. The all-straight walk has multiplicity four and is restored separately in the slice containing the first prefix. The remaining walks have multiplicity eight. For odd lengths, subtracting one from each walk's squared displacement leaves a multiple of four. The rank is the zero-based index in the sorted list containing zero and all squared distances reachable by an endpoint of the given parity within the length's Manhattan radius.

Each indexed slice hash uses the first eight bytes of SHA-256 over the NUL-separated domain `work-unit-slice-v1`, unit id, worker version, canonical range JSON, decimal slice index and canonical JSON of the reconstructed slice. For 64 and 512 slices, `slice_digests` holds the ordered hash bytes in base64. For 4,096 slices, it holds SHA-256 of those ordered bytes in lowercase hexadecimal. The lossless summaries travel in the same file, so the checker can rebuild every indexed hash and compare the table commitment within the 65,536-byte slot limit.

The outer digest hashes the NUL-separated domain `work-unit-v2`, unit id, worker version, canonical range JSON, encoded summary table, encoded digest table or table commitment, and canonical result JSON. The verifier folds the decoded rows with integer sums and a maximum and requires exact equality to the submitted result. It derives the spot index from the base revision and unit id and compares both the recomputed output and its indexed digest under a 15-second deadline.

Agreement submissions use `measured: null` and the worker's deterministic serialization. Timing from stderr is a separate measurement. The local checker also accepts measured runs. Two contributors must independently generate identical submitted bytes for a blind round to match.

## Archived calibration files

The original three result files remain schema version 1. The verifier requires the exact archived file hash as well as the original range, digest and spot checks. The original w001 example, including its real digest and last prefix `0122`, is in `units/w001.json`. Use `--out` with a separate path to reproduce calibration work.

## Local verification

```bash
node tools/desk-check/local.mjs units/w004.json
node tools/check-witness-capacity.mjs
```

The capacity check bounds serialized result size for every shipped open block using prefix geometry, published small counts and a nine-step endpoint enumeration. It does not run a complete open unit.
