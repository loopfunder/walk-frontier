# Security

## Repository check threat model

Pull request files, paths, modes, and titles are untrusted. The read-only `desk-check` workflow checks out the event base commit and reads the merge commit strictly as data. It runs `gate.mjs`, `receipt.mjs`, `work-unit.mjs`, and `final.mjs` from the base checkout.

- The gate requires one new regular non-executable UTF-8 JSON blob (`mode 100644`) in a valid `units/w###.json` slot, at most 65,536 bytes, with the exact item id as the pull request title.
- Item ranges, slice counts, and the worker implementation come strictly from the base checkout, never from the pull request.
- The verifier parses submitted JSON with `parseStrictJson` (bounded size and depth, no duplicate keys, no prototype keys) and never executes data from the submission.
- Layer 2 re-runs a slice chosen deterministically from `SHA-256(base_sha, unit_id)` inside a strict 15-second verification budget (inside the 20-second runner limit). Exceeding the budget rejects the submission.
- Layer 3 requires two independent blind-agreement submissions (`agree: 2`) from distinct handles and networks before the desk publishes the pull request.

## Contributor hardware safety

Because contributors run this repository's worker on their own machines, the worker is intentionally minimal and auditable:

- **Zero dependencies**: Node 22 standard library only, no `node_modules`, no `package.json` install or lifecycle scripts.
- **No network and no shell**: `tools/worker/` never imports `http`, `https`, `net`, `tls`, `dns`, `dgram`, `child_process`, or `fetch`.
- **Pinned and readable**: small, plain ES modules (`lib.mjs`, `thread-entry.mjs`, `run.mjs`, `task.mjs`, `known.mjs`) pinned to `WORKER_VERSION` and verifiable against the base commit before running.
- **Optional OS/Node sandbox**: contributors can run the worker with Node's permission model restricting filesystem access to the repository directory and checkpoint file only:
  ```bash
  node --experimental-permission --allow-fs-read=. --allow-fs-write=./units --allow-fs-write=./desk/items \
    tools/worker/run.mjs desk/items/w004.json --agreement
  ```

## Removals

Only the project creator can request a removal through the desk. The gate requires a single regular-file deletion at a unit slot, authored by the configured `desk_bot_id` from a `desk/remove-<item>-<8 lowercase hex>` branch of this repository.

## Reporting privately

Use GitHub's private vulnerability reporting under **Security**, or contact `@msanchezgrice` directly with the affected path, input, expected result, and actual result.
