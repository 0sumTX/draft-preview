# Draft setup and reference

[Draft](https://github.com/0sumTX/draft-preview) deploys Solana programs to devnet from GitHub pull requests.

[Custom workflow](#custom-workflow) · [Anchor](#anchor-programs) · [Custom checks](#custom-toolchains-and-verifiers-crust-mollusk-python-lean) · [Preview limits](#how-long-previews-last) · [Inputs](#inputs) · [Outputs](#outputs)

## Install the workflow

Run `npx github:0sumTX/draft-preview init` in your repo with Node.js 20 or later. Commit `.github/workflows/draft-preview.yml` and open a pull request from a branch in the same repo.

You can also select **GitHub.com** on the [Draft setup page](https://0tx.io/draft#github) or paste this workflow into `.github/workflows/draft-preview.yml`.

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

**What runs** — One Solana Rust program per repo works out of the box, including standard Anchor and Pinocchio programs. Draft looks for a Cargo `cdylib` with a Solana, Anchor or Pinocchio dependency. It builds sBPF v3, supplies `DRAFT_PROGRAM_ID`, temporarily substitutes a literal `declare_id!` in the library, restores the source and checks the uploaded binary against devnet ProgramData. In a multi-program workspace, set `with.working-directory` under the `preview` job to one program directory. An ambiguous selection stops before reservation.

**What you share** — The compiled program and preview are public, even for a private repo. The workflow skips forks and Dependabot. GitHub must allow Actions, the listed permissions and the external workflow. GitHub issues a short-lived identity token so Draft can restore the encrypted lease for this PR. Successful updates during the final 72 hours can renew it [up to twice](#renew-a-pr-preview). Idle PRs expire.

## Custom workflow

Use the standalone `0sumTX/draft-preview@v1` step after checkout for a custom verifier, another build system, or an IDL with runnable simulation examples. With no inputs it can discover and build one Solana Rust program on Linux x64. To keep one active ID across pushes and close it on merge, include `closed` in the triggers and grant `id-token: write` and `actions: read` as below. Use a concurrency group per PR.

Replace `my_program.so` with your program's filename. On same-repo PRs the direct step uses GitHub OIDC at 0tx.io. No repository secret or GitHub App install is required. Keep the same workflow filename and one preview per workflow and PR. Renaming the file starts a separate preview. Only grant these permissions on trusted branches.

**Upgrading to v1.8** — The default workflow already includes the permissions it needs. If your custom workflow sets `lease-key`, keep it to continue using existing previews. Otherwise, enable GitHub OIDC as shown below. With neither OIDC nor a `lease-key`, Draft warns that each push gets a new ID and rent returns on expiry. Earlier one-off leases cannot be recovered by adding permissions later. If GitHub supplies OIDC credentials but verification fails, the run stops before reservation. Retry after checking permissions.

```yaml
name: Solana devnet preview

on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

concurrency:
  group: draft-preview-${{ github.event.pull_request.number }}
  cancel-in-progress: false

permissions:
  actions: read
  contents: read
  pull-requests: write
  id-token: write

jobs:
  preview:
    if: github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]'
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false

      - uses: 0sumTX/draft-preview@v1
        with:
          install-sbf: true
          build-cmd: cargo build-sbf --tools-version v1.56 --arch v3
          so-path: target/deploy/my_program.so
          # If every build fits in 192 KiB, uncomment to use priority capacity.
          # max-bytes: 196608
          # Optional: publish an Anchor/Codama IDL and prefilled simulation examples
          # idl-path: target/idl/my_program.json
          # examples: |
          #   Try exact match (995) | minimum_usdt=995
          #   Try refusal (996) | minimum_usdt=996
          # Optional: run your project's own test/verification command before upload
          # verify-cmd: cargo test --locked
          # report-path: target/draft-report.json
          # Optional: watch crates.io LiteSVM tests before upload (off | warn | strict)
          # litesvm-check: warn
          # Optional renewal during the last 72 hours of an active lease.
          auto-renew: true
```

### Faster repeat Rust builds

On Linux x64, `install-sbf: true` verifies and caches `cargo-build-sbf` (Agave 4.4.2) and platform tools `v1.56`. Keep `--tools-version v1.56 --arch v3` in `build-cmd`. Leave `install-sbf` off when using a custom compiler (such as Crust, Rootbit, Rattle, or a prebuilt `.so`).

## Anchor programs

The default workflow handles a single standard Anchor program. For a custom build, replace the Action step in the [custom workflow](#custom-workflow). Substitute `DRAFT_PROGRAM_ID` into `declare_id!` and `Anchor.toml`, build the crate directly with `cargo build-sbf`, and optionally publish an IDL and prefilled examples.

```yaml
      - uses: 0sumTX/draft-preview@v1
        with:
          install-sbf: true
          build-cmd: |
            sed -i "s/declare_id!(\".*\")/declare_id!(\"$DRAFT_PROGRAM_ID\")/" programs/my_prog/src/lib.rs
            sed -i "/^\[programs\.devnet\]/,/^\[/s/^my_prog = .*/my_prog = \"$DRAFT_PROGRAM_ID\"/" Anchor.toml
            grep -Fq "declare_id!(\"$DRAFT_PROGRAM_ID\")" programs/my_prog/src/lib.rs
            cargo build-sbf --manifest-path programs/my_prog/Cargo.toml --tools-version v1.56 --arch v3
          so-path: target/deploy/my_prog.so
          # idl-path: target/idl/my_prog.json
          # examples: |
          #   Try initialize | ix=initialize&fee_bps=30
```

## Custom toolchains and verifiers (Crust, Mollusk, Python, Lean)

Draft deploys any valid sBPF v3+ `.so` binary and runs your project's own verification tooling before upload. You do not need `install-sbf` or a Rust Cargo workspace.

```yaml
      - uses: 0sumTX/draft-preview@v1
        with:
          # Compile with your own toolchain (e.g., Crust sBPF v3 compiler)
          build-cmd: python3 -m crustcli compile programs/launchpad.crust --out target/deploy/launchpad.so
          so-path: target/deploy/launchpad.so
          # Run your own verifier before deploy; Draft exports DRAFT_SO_PATH, DRAFT_SO_SHA256, DRAFT_REPORT_PATH
          verify-cmd: python3 scripts/verify_launchpad.py --so "$DRAFT_SO_PATH" --report "$DRAFT_REPORT_PATH"
          report-path: target/draft-report.json
          # Optional: let reviewers simulate key instructions right from the PR comment
          idl-path: idl/launchpad.json
          examples: |
            Try buy (1 SOL) | ix=buy&amount_lamports=1000000000
            Try graduate | ix=graduate
```

If `verify-cmd` exits non-zero—or if `report-path` reports `status: "failed"` or `compute.status: "over_budget"`—Draft **skips deployment**, updates the PR comment with the concrete finding and reproduction command, and fails the check.

Want offline verification only (for fork PRs, private code that must stay off devnet, or pre-deploy checks)? Set `mode: verify`. Draft runs `build-cmd`, `litesvm-check`, `verify-cmd`, and `report-path` with **zero devnet calls and zero secrets**, clearly reporting `Deployment: Skipped (offline verify mode)`.

### Structured report contract (`0tx.draft.report.v1`)

Have your existing test or verification script write JSON to `$DRAFT_REPORT_PATH` (up to 256 KiB, inside the workspace) to populate behavioral diffs, compute deltas, prior-finding fixes, findings, and reproduction commands in the PR comment:

```json
{
  "schema": "0tx.draft.report.v1",
  "suite": "launchpad-verify",
  "status": "passed",
  "headline": "All 12 launchpad invariants passed",
  "summary": "Bonding curve, fee split and graduation matched baseline.",
  "scope": "Crust verifier · LiteSVM · 0 skipped",
  "binary_sha256": "<64-char sha256 of the tested .so>",
  "checks": { "passed": 12, "failed": 0, "changed": 0, "skipped": 0, "total": 12 },
  "behavior": {
    "status": "matched",
    "summary": "All 12 cases matched baseline outcomes"
  },
  "compute": {
    "status": "improved",
    "baseline_cu": 7285,
    "candidate_cu": 1210,
    "max_delta_cu": -6075,
    "budget_cu": 2000
  },
  "reproduce": {
    "command": "python3 scripts/verify_launchpad.py --so target/deploy/launchpad.so"
  },
  "limitations": ["Local LiteSVM state only; no mainnet token settlement"]
}
```

- `status`: `passed` | `changed` | `failed` | `incomplete` | `skipped` (fail-closed: `checks.failed > 0`, `behavior.status == "failed"`, `compute.status == "over_budget"`, `compute.candidate_cu > compute.budget_cu`, `findings[].severity == "error"`, `previous_finding.status == "still_failing"`, or a non-zero `verify-cmd` exit overrides `passed` to `failed`; zero checks or skipped checks cannot pass cleanly; incomplete reports with changed cases remain `incomplete`; offline `verify` mode sets `status=verified` only when `verify-status=passed`).
- `binary_sha256` (optional): cross-checked against the exact candidate `.so` digest. A mismatch degrades the report to `incomplete` so a stale report can never mark a new binary verified or claim repair.
- `behavior.first_difference`: `{ "case", "expected", "observed", "impact" }` surfaces the first concrete regression or policy change directly in the comment headline.
- `previous_finding`: `{ "status": "resolved" | "still_failing", "case", "commit" }` surfaces a resolved fix only when current matching candidate evidence and explicit case proof confirm the original failing check passed. Matching suite names, check counts, generic passing commands, or unrelated fixes do not clear a named finding, and unresolved findings are preserved across other failures, skips, and inconclusive runs.
- `findings`: up to 10 `{ "severity": "error" | "warn" | "info", "title", "detail" }` entries.

All fields are strictly validated and sanitized before rendering into GitHub Markdown.

## Let reviewers try examples directly from the PR

Set `idl-path` to publish an Anchor or Codama IDL (up to 512 KiB, inside the workspace, **public by default** even for private repositories). Add `examples` (up to 5 lines, `Label | query`) to place clickable prefilled links at the top of the PR comment:

- **Single-instruction IDL:** `Try 995 (accepts exact quote) | minimum_usdt=995` opens `#idl?minimum_usdt=995` with the simulator expanded and prefilled.
- **Multi-instruction IDL:** `Try buy (1 SOL) | ix=buy&amount_lamports=1000000000` opens the `buy` instruction simulator and prefills `amount_lamports`.

Examples are validated against the uploaded IDL's top-level `instructions`. If `idl-path` is missing or the IDL upload fails, broken `Try` links are never emitted. Keep secrets and private data out of IDLs and example links.

## LiteSVM execution & binary receipts

For Rust Cargo workspaces using crates.io LiteSVM (`0.11`–`0.18+`), set `litesvm-check: warn` or `strict` (default `off`). Draft instruments a temporary, observation-only copy of LiteSVM during `cargo test --locked`, uploads the `0tx.litesvm.receipt.v1` receipt to your preview page (`#receipt-card`), and reports:

- **Loaded vs. invoked deploy binary:** hashes every loaded `.so` in `add_program` and checks whether the exact `so-path` binary was loaded and invoked (`loaded_and_invoked`, `loaded_not_invoked`, or `not_loaded`).
- **Confirmed issues vs. observations:** flags pre-program rejections behind bare `.is_err()` (such as `AlreadyProcessed`), uninvoked/unloaded deploy binaries, and CPI signer leaks in downgrade tests as **confirmed** issues; decodes custom program errors behind `.is_err()` and lists skipped feature-gated Cargo `[[test]]` targets as **observations**.
- **Baseline diff (`litesvm-base`):** prioritizes introduced regressions and resolved fixes while collapsing existing baseline items.

| Mode | Behavior |
| --- | --- |
| `off` (default) | Skip LiteSVM instrumentation. |
| `warn` | Report confirmed issues and observations, upload receipt, and continue deployment. |
| `strict` | Stop before upload on confirmed issues (or introduced regressions with `litesvm-base`), update the PR comment with the finding, and fail the check. |

Run locally without a lease:

```sh
npx github:0sumTX/draft-preview litesvm --strict --so target/deploy/my_program.so --receipt receipt.json
```

## Review RPC tests on a fork PR (`mode: check`)

For repositories that want automated source-only review of Solana Kit commitment-loop tests on **fork PRs**, keep a separate `pull_request_target` workflow that checks out only the trusted default branch and never runs fork code:

```yaml
name: Draft test review
on: pull_request_target
permissions:
  contents: read
  pull-requests: write
jobs:
  check:
    runs-on: ubuntu-24.04
    timeout-minutes: 3
    steps:
      - uses: 0sumTX/draft-preview@v1
        with:
          mode: check
```

Keep this privileged workflow strictly separate from build/deploy workflows. Draft reads changed JS/TS test files through the GitHub API as text, verifies the TypeScript 5.9.3 parser SHA-256, and updates its own dedicated comment (`<!-- 0tx-draft-test-check -->`). Run locally on a fork branch with `npx github:0sumTX/draft-preview check --base upstream/main --repo owner/fork`.

## What reviewers see

By default, Draft updates one comment on each push. Reviewers can see the latest result, previous findings and the number of runs.

| Section | What reviewers and agents see |
| --- | --- |
| **Top actions** | Prefilled simulation examples appear first when available. Other controls, including **Try preview**, **Verify result** and **Replay**, move into **Build & lease details** in that case. |
| **Findings** | Prioritized numbered list (`P0 · Blocking`, `P1 · Review`, `P2 · Note`) shown only when real issues, behavioral diffs, compute breaches, or warnings occur |
| **Evidence** | Explicit **Ran**, **Changed**, **Verified** (on-chain ProgramData vs. upload-only vs. report binary hash match), and **Unchecked** scope on every run |
| **Copy this prompt into your coding agent** | A single visible block contains the task and PR link when available. A failed check asks for diagnosis and a proposed fix. A passing check asks for independent review. The prompt requests no edits. |
| **Build & lease details** | Inspect the project replay command, workflow commit, PR head when different, and lease terms. Copy the program ID and full binary SHA-256 separately when available. |

## How long previews last

Draft has a [500-lease ceiling](https://0tx.io/draft/v1/info). Small GitHub Action previews use reserved slots first, then share the remaining pool. Each reservation needs available devnet rent. The term starts at reservation.

| Reservation | Initial term | Active per IP | New IDs per IP in 24 hours | Pool |
| --- | --- | --- | --- | --- |
| Action with a cap up to 192 KiB | 7 days | 10 | 20 | 400 reserved slots first, then 100 shared |
| Action with a larger cap | 7 days | 5 | 20 | 100 shared |
| Direct CLI, API or MCP with a cap up to 64 KiB | 7 days | 2 | 4 | 100 shared |
| Direct CLI, API or MCP with a larger cap | 1 day | 2 | 4 | 100 shared |

Draft checks the same IP counters against the incoming request’s limits. Closing an ID frees an active slot and still counts toward the rolling 24-hour limit. Hourly cleanup can reclaim IDs with zero completed uploads after 72 hours for the Action or one hour for direct clients.

**The requested cap determines priority.** For a week on a direct deployment, reserve with `--max-bytes 65536` in the CLI or `{"max_bytes":65536}` in the API. Direct reservations always use shared slots. One-off prebuilt uploads use the file size automatically. Automatic builds measure the program before reserving and choose the first cap that fits (192 KiB, 512 KiB or 2 MiB). Custom source builds and reusable prebuilt previews default to 512 KiB. Set `max-bytes: 196608` before reserving if the program and later upgrades fit in 192 KiB. For larger builds request up to `max-bytes: 2097152` (2 MiB). An existing ID keeps its cap.

### Renew a PR preview

A deployed free Action preview can renew twice, each time in the last 72 hours before expiry. Each renewal adds seven days to the booked expiry. Direct free leases cannot renew. The default workflow automatically requests one renewal on a successful update in that window. There is no background timer. The standalone Action requires `auto-renew: true` and a saved lease via OIDC or `lease-key`.

For manual renewal with the [custom workflow](#custom-workflow), use `mode: extend` on the same PR with the original workflow identity or `lease-key`. This requires the encrypted artifact saved at deployment. The Action reports the new deadline in the job summary and outputs, leaving the build and review comment alone. The next deployment refreshes the comment. If Draft refuses a renewal, the step fails without reserving another ID.

To let a maintainer request a renewal by applying the `draft-extend` label, add `labeled` to the custom workflow’s `pull_request.types`. Keep the same-repo and Dependabot checks. Replace the preview job’s `if` with this condition so unrelated labels do nothing.

```yaml
if: >-
  github.event.pull_request.head.repo.full_name == github.repository &&
  github.event.pull_request.user.login != 'dependabot[bot]' &&
  (github.event.action != 'labeled' || github.event.label.name == 'draft-extend')
```

Add this line under the Action’s `with`. Remove and reapply the label to request the second renewal when its window opens.

```yaml
mode: ${{ github.event.action == 'labeled' && 'extend' || 'auto' }}
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `so-path` | Custom builds | automatic | Path to compiled sBPF v3+ `.so` binary (relative to `working-directory` or absolute). |
| `idl-path` | No | `""` | Anchor or Codama IDL JSON to publish after deployment (up to 512 KiB, public by default). |
| `examples` | No | `""` | Up to 5 newline-separated `Label \| query` prefilled simulation examples (requires `idl-path`). |
| `build-cmd` | No | `""` | Shell command to build after reserving `DRAFT_PROGRAM_ID`. |
| `verify-cmd` | No | `""` | Shell command to run your project's own tests, replay, or verifier before upload. |
| `report-path` | No | `""` | Path (relative to `working-directory`) to a `0tx.draft.report.v1` JSON report (up to 256 KiB). |
| `litesvm-check` | No | `off` | Run locked crates.io LiteSVM (`0.11`–`0.18+`) tests (`off`, `warn`, or `strict`) and upload receipt. |
| `litesvm-receipt` | No | `""` | Optional path (relative to `working-directory`) to save the `0tx.litesvm.receipt.v1` JSON receipt. |
| `litesvm-base` | No | `""` | Optional path to a baseline LiteSVM receipt JSON for PR regression comparison. |
| `install-sbf` | No | `auto` | On for automatic builds. Set `true` to install and cache `cargo-build-sbf` and platform tools `v1.56` on Linux x64. |
| `working-directory` | No | `.` | Working directory for `build-cmd`, `verify-cmd`, `so-path`, `idl-path`, and `report-path`. |
| `max-bytes` | No | automatic | Automatic builds select 192 KiB, 512 KiB or 2 MiB. One-off prebuilt uploads use the file size. Custom source builds and reusable prebuilt previews default to 512 KiB. |
| `pad-to-max-bytes` | No | `false` | Zero-pad `.so` up to `max-bytes` so small upgrades avoid devnet data extension. |
| `expected-sha256` | No | `""` | Expected 64-char SHA-256 of the final upload bytes (including padding). |
| `lease-key` | No | `""` | Optional 16+ character secret overriding GitHub OIDC for encrypted lease persistence. |
| `auto-renew` | No | `false` | Attempt one available free renewal on a successful persistent PR run in its renewal window. |
| `mode` | No | `auto` | `auto` (close on PR close, else deploy), `deploy`, `verify` (offline only), `extend` (renew a saved PR preview), `close`, or `check` (fork source review). |
| `comment` | No | `true` | Post/update the sticky PR comment (`pull-requests: write`). |
| `github-token` | No | `${{ github.token }}` | Token for PR comments, PR file reads in `check` mode, and encrypted lease artifact restore. |
| `app-slug` | No | `github-actions` | GitHub App slug for matching comments in `check` mode when using an app installation token. |
| `api-url` | No | `https://0tx.io` | Override 0tx API base URL. |

## Outputs

`lease-id`, `program-id`, `preview-url`, `explorer-url`, `receipt-url`, `deploy-tx-url`, `deploy-kind`, `binary-sha256`, `upload-verification`, `onchain-verified`, `litesvm-status`, `verify-status`, `expires-at`, `free-extensions-remaining`, `next-extension-at`, `status`, `recovered-sol`.

After deployment or renewal, `expires-at` is the live deadline. `free-extensions-remaining` includes zero when exhausted. `next-extension-at` is the ISO-8601 time from which renewal is available. These values describe the lease. A standalone run needs GitHub OIDC or an explicit `lease-key` to save a preview for renewal. Missing renewal data leaves the corresponding outputs empty. A successful `mode: extend` returns `status: extended`.

For deployment costs, compare `binary-bytes` (including `padding-bytes`) with `lease-max-bytes` (upload ceiling) and `onchain-bytes` (verified program capacity, excluding loader metadata). Fresh deployments allocate the upload size. An upgrade can retain additional space. `rent-fronted-sol` estimates devnet rent from the uploaded size. `recovered-sol` reports rent returned on close.

## One-command CLI (zero dependencies, Node >= 20)

```sh
# Deploy or upgrade in place (saves lease credential to .draft-lease.json)
npx github:0sumTX/draft-preview deploy target/deploy/my_program.so --build "cargo build-sbf --tools-version v1.56 --arch v3"

# Verify live on-chain devnet ProgramData SHA-256 against the active lease
npx github:0sumTX/draft-preview verify

# Host Anchor/Codama IDL or LiteSVM receipt on the preview page
npx github:0sumTX/draft-preview idl target/idl/my_program.json
npx github:0sumTX/draft-preview receipt target/receipt.json

# Run LiteSVM execution & binary check locally
npx github:0sumTX/draft-preview litesvm --strict --so target/deploy/my_program.so --receipt receipt.json

# Request one devnet drip for a deployed lease, subject to Drip limits
npx github:0sumTX/draft-preview fund-tester <devnet-wallet-address>

# Close early to reclaim rent
npx github:0sumTX/draft-preview close

# Only for an eligible Action lease with its own credential file
npx github:0sumTX/draft-preview extend --lease /path/to/action-lease.json
```

## Project analytics

On reservations and uploads to https://0tx.io the Action sends `X-Draft-Project` only when GitHub identifies the repository as public and supplies the required fields. Optional project metadata for internal usage counts. The Action omits this header for private, internal and unknown repository visibility. Format is numeric repository ID, PR number (0 if absent) and 40-character Git SHA separated by colons, with an optional :demo suffix. Draft stores pseudonymous tags. This header grants no access or priority. Private reports include unlisted and PIN-protected leases. Draft counts capacity, rent and IP-limit refusals by attempt.

## Security and upload integrity

- **Isolated secrets & OIDC tokens:** `GH_TOKEN`, `GITHUB_TOKEN`, `LEASE_KEY`, `LEASE_FILE`, `LEASE_ENC_FILE`, `ACTIONS_ID_TOKEN_REQUEST_URL`, and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` are stripped from the environment of `build-cmd`, `verify-cmd`, and `litesvm-check`.
- **Same-repo lease protection:** encrypted lease artifacts (`AES-256-GCM`) are only restored from the same repository (`head_repository_id == GITHUB_REPOSITORY_ID`) and scrubbed in an `if: always()` step. Keep `lease-key` off untrusted fork workflows.
- **Digest & on-chain checks:** uploads send `X-Expected-Sha256`, validate `X-Verified-Sha256` (`server-verified`), poll until `deployed` with matching `binary_sha256`, and query `/draft/v1/programs/:id/verify` to confirm live devnet `ProgramData` bytes. A digest mismatch fails closed without automatic retry.
- **Verification scope:** upload and on-chain byte checks confirm byte identity. They do not establish source provenance or full protocol correctness.

## Install as an Agent Skill

```sh
npx skills add 0sumTX/draft-preview
```

## Examples

- [**PR #7 · Double fee**](https://github.com/0sumTX/draft-preview-demo/pull/7#issuecomment-8009121220) — All five unit tests passed. Draft replayed a simulated 1,000 USDC swap and showed the trader’s payout drop from 995 to 990 USDT. A one-line fix restored the 995 USDT payout.
- [**PR #6 · Swap minimum**](https://github.com/0sumTX/draft-preview-demo/pull/6#issuecomment-8008450906) — In this separate demo, a minimum of 995 passes and 996 returns `BelowMinimum`. No wallet required.
- **In-place upgrade & rent recovery:** [PR #1](https://github.com/0sumTX/draft-preview-demo/pull/1) — deployed, upgraded on the same Program ID, and reclaimed `0.084823075` devnet SOL on close.
- **Prefilled Rootbit preview:** [PR #5](https://github.com/0sumTX/draft-preview-demo/pull/5) — fixed-quote simulation built with Rootbit.
