# Walk Frontier verification and CPU calibration

| Tier | Open blocks | Walk lengths | Target CPU cost (estimated) | Slices | Points |
| --- | ---: | --- | --- | ---: | ---: |
| Starter | 110 | 27–30 | ~5 core-minutes (target; w004 measured 4.29–6.14 core-min across two hosts) | 64 | 1 |
| Standard | 110 | 31–33 | ~1 core-hour (target; single-slice samples extrapolate ~0.8–1.1 core-h) | 512 | 12 |
| Showcase | 45 | 33–34 | ~8 core-hours (target; single-slice samples extrapolate ~6.1–7.4 core-h; no full run yet) | 4,096 | 96 |

The worker assigns expanded prefixes to slices by index modulo the slice count. This distributes work from different branches across slices. Actual cost depends on the continuations in the assigned range, CPU architecture, thread count, and host load.

## Measured cross-host agreement and cost evidence

- **Starter `w004` (n=27, 64 slices, 211,911,027,372 walks) — two independent complete runs agreed bit-for-bit:**
  - Windows x64, Node 24.22.1, 1 thread: **257.362 s wall / 257.437 s CPU (4.29 core-minutes)**.
  - Darwin arm64, Node 22.23.4, 6 threads under concurrent host load: **130.489 s wall / 368.189 s CPU (6.14 core-minutes)**.
  - Both runs in `--agreement` mode produced identical 2,145-byte canonical schema-2 output (`SHA-256 3279e8bf7fd233c3d12e117bda76c1a7c10f66c30635aec45cadf5300bdd5afb`, running digest `655c07e36599f236b090a0bc4ad3daa4aab1173403b7c2c06872378568ce8999`).
- **Standard (`w114`, `w172`) and Showcase (`w224`, `w232`)**: Single-slice Windows x64 samples measured 6.17–6.91 s CPU/slice for Standard and 5.30–5.53 s CPU/slice for Showcase. Complete full-unit runs for Standard and Showcase and hosted GitHub runner timings remain unmeasured in this repository; displayed tier hours are nominal targets rather than guarantees.

## What the checker establishes

The trusted base supplies the geometry and verifier. Every open result commits to exact slice summaries. The checker reconstructs each indexed digest, verifies the digest table, and requires the exact fold to equal every reported aggregate field. It reruns the slice selected from the base revision and compares all its output fields. A self-consistent error confined to an unsampled slice can survive one check. Independent blind agreement supplies the additional replication requirement. The three archived seeds retain their original exact file identity and schema.

## Bounded runner measurement

On an independent Node 22 runner, use a single process and record one JSON line for each of the six published sample configurations.

```sh
node tools/measure-unit-cost.mjs > walk-cost.jsonl
```

The default synthetic base is forty zeros. Pass `--base` with a lowercase 40-character revision to select another reproducible sample. Pass `--item w224` for one item and `--budget-ms` for a shorter diagnostic. Each row records the selected index, host, source identity, wall time, process CPU time, and completion or deadline. A complete row also contains exact outputs and their full digest. The process exits nonzero if any sample misses its deadline. A completed slice measures a sample. Full-unit tier costs require a complete run and actual process CPU and elapsed time.

Spec 31 targets a 20-second hosted check with a 15-second slice deadline. The file verifier also checks a 20-second elapsed deadline that starts before reading the result and base item. The original build recorded successful samples and the December 1 review recorded deadline failures under CPU contention. Hosted verification requires the revised end-to-end check and a fresh, complete passing open witness for each tier. Build timings and a bounded local result do not establish hosted runtime or worst case.

## Blind agreement evidence

Each of the 265 open item files declares `agree: 2`. The build review reported that import could omit this setting. Signed-in evidence must show the effective imported quorum for the actual project and slots, a first contributor held pending, and a matching submission from a second independent handle and network in the same round. Record the two matching byte hashes or a service receipt for their equality, the publication pull request and base revision, the hosted verdict and duration, the merged result and both contributors' credit. Verify the published world displays that result. Keep leases and network identifiers private.
