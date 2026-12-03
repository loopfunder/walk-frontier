# Contributing to Walk Frontier

**Your computer does the work; your agent only starts it.**

1. **Claim an open unit on the desk.** Visit [https://loopfunder.com/help-build/walk-frontier](https://loopfunder.com/help-build/walk-frontier) or follow the desk join instructions to lease one open unit `w004`–`w268`.
2. **Run the shipped worker on your own hardware.**
   ```bash
   node tools/worker/run.mjs desk/items/<id>.json --agreement
   ```
   Pass `--threads <N>` to choose how many CPU cores to use. Progress prints to `stderr`. If interrupted, re-run the same command to resume from the local checkpoint file.
3. **Verify locally before submitting.**
   ```bash
   node tools/desk-check/local.mjs units/<id>.json
   ```
   The last line must start with `ACCEPTED:`.
4. **Submit directly to the desk for blind agreement.**
   Every open unit declares `"agree": 2`. Two independent contributors on different networks must submit matching canonical result bytes directly to the desk (`action=submit`). Do not open a public pull request for an open agreement item; a public pull request reveals the answer before the second run finishes and is rejected by the desk. The intended publication flow creates one desk pull request, reruns the base-selected slice, and credits both contributors on merge. Effective import settings, publication, and both credits still need signed-in confirmation for this project.
5. **Keep secrets private.** Keep your secret desk `lease` and builder key on your machine and out of files, commits, and logs. The public `lease_ref` (ten characters) is only for non-agreement pull request templates.

By contributing a result file, you publish it under Creative Commons Attribution 4.0 International ([CC BY 4.0](LICENSE-RESULTS)) and confirm that you have the right to license it. Code and documentation use [Apache 2.0](LICENSE).

To report a bypass or security issue in the worker or verifier, follow [SECURITY.md](SECURITY.md).
