---
name: draft-preview
description: Check whether passing LiteSVM tests reached a Solana program, review release scripts, compare local upgrades and create devnet previews on GitHub pull requests.
---

# Draft

**Start in the Git repo root.** Run `npx @0tx/cli` with Node.js 20+. It reads local files, including nested Rust projects, without building, running tests or uploading. Report the relevant locations, what to check and any skipped files. A source match is a lead. Treat test fixtures, examples, CLI pins and rent definitions as context. Keep findings about LiteSVM test behavior separate from application compatibility. Only claim a runtime failure after observing it. An exit code of 0 means the scan completed.

**Check a passing Rust test.** Run `npx @0tx/cli litesvm --strict` from the Cargo workspace (often `anchor/`) with Node.js 20+, one locked crates.io LiteSVM version and the build your tests require. Add `--so target/deploy/my_program.so` to verify a specific binary. This local command runs the project's tests without deploying or uploading. Report the source line, whether execution reached the program and the observed error. Exit 1 means the check or tests failed. Exit 2 means strict mode blocked a finding. Separate advisory observations from blockers. [See examples](GUIDE.md#litesvm-execution--binary-receipts).

**Check a release.** Run `npx @0tx/cli preflight` from the project root. Report the file and line, what could fail and the next check. Verify the CLI with `solana --version` in the release job. For v0 RPC limits, check whether the reader needs v1 and verify that the installed SDK can decode both versions before recommending a change. Quote the snapshot date and networks with SIMD status. A partial rollout has active and pending steps. A proposal carries no activation guarantee. A scan cannot confirm current activation, establish a runtime failure or clear a release. Note any skipped files. Use `npx @0tx/cli preflight --demo` only for recorded results.

**Check rent and transaction builders.** Compare fixed rent estimates with `getMinimumBalanceForRentExemption` for the same data length on the target cluster (SIMD-0437). Preserve any intended margin. Report v0 construction as an advisory about proposed removal (SIMD-0741). Test a v1 equivalent with addresses inlined and preserve historical v0 decoding. The scan verifies neither submission nor activation.

**Check the source path.** Start with the reported file and line. Draft labels tests and fixtures by path and recognizes direct Rust test attributes. Treat a fixed empty-account deposit as a total in lamports. Compare it with `getMinimumBalanceForRentExemption(0)`. Rust macros and cross-file aliases can hide calls. Confirm a call runs in the release before treating it as a shipping risk. For `embedded JS`, inspect the browser script inside `String.raw`. The offline scan follows simple same-file constants and import aliases. Dynamic values and cross-file wrappers can hide matches. Report partial coverage when files were skipped.

**Check transaction readers.** Draft looks for version limits on recognizable block and transaction reads. `getBlock`/`getParsedBlock` calls statically verified as `transactionDetails: "none"` or `"signatures"` stay quiet; `"full"`, `"accounts"`, omitted, dynamic and potentially overridden spreads stay visible. Non-production paths (tests, type tests, fixtures, examples, docs, demos, e2e/smoke/localnet) appear under `Reference only` in `preflight`. In bare mode, a static v0 cap produces a concise `RPC · v0 limit` advisory without triggering `REVIEW`; full locations and decoder caveats appear in `preflight`. A builder setting alone produces no RPC warning. Custom wrappers may go undetected. A v0 RPC limit can reject v1 reads with `-32015` (SIMD-0385). Test a limit of 1 with both versions. Treat v1 limits as a separate v2 readiness check (SIMD-0759). A source match alone cannot establish a failed transaction or a decoder failure.

**Compare upgrades.** Use [runtime with a reference](GUIDE.md#compare-release-commands) to distinguish new regressions, existing failures and fixes. Run trusted commands on an isolated local validator. Check the installed bytes even if the command failed. Use `--fail-on-regression` with `--base` for each workflow to block new local regressions regardless of activation.

Deploy, verify on-chain, and review Solana sBPF v3+ programs on devnet with **0 SOL, no funded CI wallet, no RPC key, and no 0tx account**, backed by [0tx.io/draft](https://0tx.io/draft).

## GitHub Actions (one canonical Action: `0sumTX/draft-preview@v1`)

For one Solana Rust program, run `npx @0tx/cli init` in the repository or [add Draft from GitHub](https://0tx.io/draft#github). Commit `.github/workflows/draft-preview.yml`. The [reusable workflow](https://github.com/0sumTX/draft-preview/blob/v1/draft-preview.yml) handles installation, program discovery, the program ID, sBPF v3 builds, public devnet deployment, on-chain verification and the PR comment. It reuses encrypted lease state via GitHub OIDC, attempts eligible renewals on updates and closes on PR close. No account or repository secret required. Forks and Dependabot are skipped. A private repository still produces a public devnet preview.

```yaml
name: Draft preview
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]
permissions:
  contents: read
  actions: read
  pull-requests: write
  id-token: write
jobs:
  preview:
    uses: 0sumTX/draft-preview/.github/workflows/preview.yml@v1
```

For a workspace with multiple program crates, choose one using `with.working-directory` under the `preview` job. For another toolchain, custom checks or a public IDL, use the [standalone Action](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#custom-workflow) after checkout. Grant `id-token: write` and `actions: read` on same-repo PRs or set `lease-key` for persistence. Include the `closed` trigger and use `auto-renew: true` for automatic renewal.

New free Action previews start with seven days. [Check live limits](https://0tx.io/draft/v1/info). Of 500 slots, 400 are reserved for GitHub Action previews capped at 192 KiB or less. Those previews can also use the 100 shared slots. Every reservation needs available devnet rent. The active limit per IP is 10 for small Action requests and 5 for larger ones. Both allow 20 starts per rolling 24 hours. Direct CLI, API and MCP leases get seven days for caps up to 64 KiB (`max_bytes: 65536`). Larger direct leases start at one day. Two successful devnet transactions invoking the program at least an hour apart during that day automatically extend it to seven days total from reservation. Draft checks hourly. Read `expires_at` for the current deadline. Both use shared slots with 2 active, 4 starts and no manual free renewals. IP counters are shared. IDs with zero uploads qualify for hourly cleanup after 72 hours for the Action or one hour for direct clients.

One-off prebuilt previews use the file size. Automatic builds select 192 KiB, 512 KiB or 2 MiB after measuring the program. Custom source builds and reusable prebuilt previews default to 512 KiB. Set `max-bytes: 196608` for priority if this build and future upgrades fit, or request up to `2097152` bytes (2 MiB) before reserving. An existing ID keeps its cap.

Check `expires-at`, `free-extensions-remaining` and `next-extension-at`. A deployed free Action preview can renew twice for seven days each, in the final 72 hours of each term. For manual renewal in a custom workflow use [`mode: extend`](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#renew-a-pr-preview) on the same PR with the original workflow identity or `lease-key` and saved artifact. Renewal updates the summary and outputs. On refusal, check the live deadline and window. A push checks the live deadline before replacing the ID.

### Opt-in capabilities

- **[Runtime compatibility](GUIDE.md#rehearse-a-solana-rule-change).** Run `npx @0tx/cli runtime old.so larger.so --test 'bash upgrade.sh'` with trusted local commands and Agave 4.5.2. For several paths, repeat `--workflow "Name" --test "command"` with an optional `--base` per group. Use `--balance-sol 3` to set the local payer balance. Each command must use `DRAFT_RPC_URL` and confirm the upgrade. Report each workflow's exit and installed bytes. Keep [client-reported reasons](GUIDE.md#check-several-upgrade-paths) separate from confirmed balances. Use `--cluster devnet` or `--cluster mainnet-beta` for a read-only check of finalized activation. A zero exit can include an advisory or an unknown rollout. Look for `verify-status: passed` for a complete pass.

- **[Anchor event layouts](GUIDE.md#compare-anchor-event-layouts).** Run `npx @0tx/cli events <events.rs|fresh-program.json> <reader.json>` in the application workspace or set `event-source` and `reader-idl` on the direct Action from v1.11.0 onward. Use the exact IDL the consumer loads. In verify mode from v1.14.3 each event source and reader IDL path pair keeps its own PR comment. Changing paths starts a new history. Report the first difference or incomplete comparison. A match covers the declared layouts only. Runtime decoding requires a separate test.

- **Anchor programs:** substitute `DRAFT_PROGRAM_ID` into `declare_id!` and `[programs.devnet]` in `Anchor.toml`, then build the crate with `cargo build-sbf` ([Anchor example](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#anchor-programs)).
- **Interactive simulation & prefilled examples:** set `idl-path` (Anchor or Codama JSON <= 512 KiB inside the workspace, public by default) and optional `examples` (up to 5 lines of `Label | arg=val` or `Label | ix=name&arg=val`). Examples are validated against top-level IDL instructions and shown as clickable links at the top of the PR comment.
- **Custom build & verification harnesses (Crust, Mollusk, Python, Lean, Anchor tests):** set `verify-cmd` (receives `DRAFT_PROGRAM_ID`, `DRAFT_SO_PATH`, `DRAFT_SO_SHA256`, `DRAFT_SO_BYTES`, `DRAFT_REPORT_PATH` with all GitHub/lease secrets stripped) and optional `report-path` (`0tx.draft.report.v1` JSON <= 256 KiB). Failing commands, `status: "failed"`, or `compute.status: "over_budget"` skip deployment, update the PR comment with the finding and repro command, and fail the check.
- **Offline verification (`mode: verify`):** run `build-cmd`, `verify-cmd`, `litesvm-check`, and `report-path` without reserving a devnet lease or requiring secrets (useful for fork PRs or private code).
- **[Missing coverage](GUIDE.md#when-a-test-disappears).** If `coverage-warning` is true, inspect the missing test name, new focus filter or missing Surfpool outcome. Find equivalent coverage or propose restoring the original assertions. A name change alone cannot establish that a behavior is untested. Check `verify-status` separately. Unavailable PR history, partial traces or lost labels can leave verification incomplete without a coverage warning.
- **Existing Surfpool tests.** Set [`surfpool-test`](GUIDE.md#run-existing-tests-on-surfpool) to the project's local RPC test command. Use `DRAFT_RPC_URL` and `DRAFT_PROGRAM_ID`. Draft starts an offline Surfpool using the local port from `txtx.yml`, checks the loaded program bytes and stops the upload on failure. Runbooks and signer settings stay unused. Omit `verify-cmd` when using this input. Report `verify-status`, `surfpool-invocations` and `surfpool-max-cu` separately. A passing command with only rejections or no observed calls to the PR program stays incomplete. The preview can still deploy. An empty CU measurement means unknown.
- **[Compute diagnosis](GUIDE.md#compute-diagnosis).** When `surfpool-diagnosis` is nonempty, parse its JSON. Report the successful call's CU and optional `delta_cu` against the first comparable passing run on this PR. Direct CPI totals include descendants. Logging CU is an estimate. Reproduce increases with the same account state and preserve behavior, events and coverage. Missing comparisons are unknown. This output is advisory.
- **[Account conflicts](GUIDE.md#account-conflicts).** Report `surfpool-contention-skipped` when positive. It counts successful transactions with unreadable account access, including v1. Inspect unchecked request numbers in the review and job log. Missing status or logs leave the trace incomplete. Parse nonempty `surfpool-contention` JSON for the matched subset only. Report `new_conflicts` out of `matched_pairs` separately from `removed_conflicts`. Check every instruction using the shared account before suggesting read-only access. The optional `example` positions start at one. An empty output means no comparison. This advisory cannot predict throughput.
- **Optional rollback note.** With `so-path`, set `rollback-receipt` to a trusted Nightly Drill receipt in the workspace (up to 256 KiB). The comment identifies the tested baseline and flags a blocked reinstall independently of test results. Missing or mismatched evidence stays unconfirmed. This checks code only. Never infer safe recovery from a successful reinstall.
- **LiteSVM execution & binary receipts (`litesvm-check: warn | strict`):** runs locked crates.io LiteSVM (`0.11`–`0.18+`) tests, verifies the deployed `.so` was loaded and invoked, optionally diffs against `litesvm-base`, and uploads the `0tx.litesvm.receipt.v1` JSON to the preview page (`#receipt-card`, output `receipt-url`).
- **Prebuilt digest pin:** pass `expected-sha256` with `so-path` (and no `build-cmd`) to check the exact payload bytes before reserving a lease and again before uploading.
- **Live on-chain verification:** after deployment, the Action calls `/draft/v1/programs/:id/verify` and reports `onchain-verified` (`true`/`false`), failing closed on a ProgramData digest mismatch.
- **Fork RPC test source review (`mode: check`):** keep in a separate `pull_request_target` workflow on the trusted default branch; reads PR JS/TS test files via GitHub API without checking out or executing fork code.

## One-command CLI (zero npm dependencies, Node >= 20)

```sh
# Deploy or upgrade in place (saves lease to .draft-lease.json)
npx @0tx/cli deploy target/deploy/my_program.so --build "cargo build-sbf --tools-version v1.56 --arch v3"

# Check live on-chain ProgramData SHA-256 against the active lease
npx @0tx/cli verify

# Host Anchor/Codama IDL or LiteSVM receipt publicly with CORS
npx @0tx/cli idl target/idl/my_program.json
npx @0tx/cli receipt target/receipt.json

# Run LiteSVM check or fork RPC source check locally
npx @0tx/cli litesvm --strict --so target/deploy/my_program.so --receipt receipt.json
npx @0tx/cli check --base upstream/main --repo owner/fork

# Request one devnet drip for a deployed lease, subject to Drip limits
npx @0tx/cli fund-tester <devnet-wallet-address>

# Close early to reclaim rent
npx @0tx/cli close

# Only for an eligible Action lease with its own credential file
npx @0tx/cli extend --lease /path/to/action-lease.json
```

Full HTTP API spec: `https://0tx.io/draft/llms.txt` · `https://0tx.io/draft/openapi.json`.
