# Solana devnet previews & LiteSVM receipts for pull requests

Open a pull request and get a live Solana program in a GitHub comment — plus an optional LiteSVM execution & binary receipt that verifies the exact `.so` binary was loaded, invoked, and tested honestly before upload. Draft covers the rent. Reviewers can try supported instructions in the browser without a wallet.

[Try the swap demo](https://github.com/0sumTX/draft-preview-demo/pull/3#issuecomment-7885209730) · [Add the workflow](#quick-start-copy-into-githubworkflowsdraft-previewyml)

The Action runs your build with `DRAFT_PROGRAM_ID`, deploys the sBPF v3 binary and updates one PR comment. No funded CI wallet, RPC key or 0tx account required.

- Set `litesvm-check: warn` or `strict` to watch LiteSVM during `cargo test --locked` and emit a machine-readable execution & binary receipt (`0tx.litesvm.receipt.v1`).
- Set `idl-path` to publish an interface and let reviewers simulate supported instructions.
- Set `lease-key` to keep the same program ID across pushes and reclaim rent when the PR closes. Without it, each run gets a fresh preview that expires automatically.

## Quick start (copy into `.github/workflows/draft-preview.yml`)

Replace `my_program.so` with your program's filename. This workflow runs on branches in the same repo. Only use a lease key on branches you trust.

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
          # Optional: watch LiteSVM tests before upload (off | warn | strict)
          # litesvm-check: warn
          # Optional: set a random 32-byte secret (`openssl rand -hex 32`) to
          # upgrade the same Program ID across commits and reclaim rent on PR close.
          # Omit for zero-secret ephemeral previews (rent auto-reclaims on expiry).
          lease-key: ${{ secrets.DRAFT_PREVIEW_KEY }}
```

### Faster repeat builds

In v1.2.1 and later, `install-sbf: true` replaces the separate Solana CLI install for this native Rust build. On Linux x64, Draft verifies the downloaded archives and caches only `cargo-build-sbf` and platform tools v1.56. Each push still runs your build. Closing the PR skips setup.

Keep `--tools-version v1.56 --arch v3` in the build command. If your workflow already installs a compiler or uses a prebuilt binary, leave `install-sbf` off. The option does not install Anchor or the full Solana CLI.

## Anchor programs

This example builds one crate from the workspace root. Replace `my_prog` with your program name. It sets the literal `declare_id!` and the existing devnet entry in `Anchor.toml`, then calls Cargo directly. This keeps Anchor from replacing the reserved ID or passing a conflicting tools version.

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
          lease-key: ${{ secrets.DRAFT_PREVIEW_KEY }}
```

## LiteSVM execution & binary receipts (v1.3)

In v1.3.0 and later, `litesvm-check` runs locked Rust tests for workspaces using crates.io LiteSVM (`0.11`–`0.18+`) with a temporary, observation-only Cargo path override and emits a machine-readable JSON receipt (`0tx.litesvm.receipt.v1`) alongside a concise PR summary:

- **Loaded vs. invoked deploy binary:** hashes every user-loaded `.so` in `add_program` and checks whether the deployed `so-path` binary was loaded and invoked in at least one transaction (`loaded_and_invoked`, `loaded_not_invoked`, or `not_loaded`).
- **Confirmed issues vs. observations:** pre-program rejections behind bare `.is_err()` (such as `AlreadyProcessed`), unloaded/uninvoked deploy binaries, and signer-downgrade tests that still forward `is_signer` across a non-self CPI are reported as **confirmed** issues. Program errors behind bare `.is_err()` (decoded via workspace Rust error enums or an IDL) and unexecuted feature-gated Cargo `[[test]]` targets are reported as **observations** until compared against a baseline.
- **PR regression diff (`litesvm-base` / `--base`):** compares against an approved baseline receipt to prioritize introduced regressions (`refusal_drift`, `cpi_privilege_escalation`, `test_coverage_regression`) and resolved fixes while collapsing unchanged existing findings.

| Mode | Behavior |
| --- | --- |
| `off` (default) | Skip this check. |
| `warn` | Report confirmed issues and observations and continue upload. |
| `strict` | Stop before upload on confirmed issues (or introduced regressions when `litesvm-base` is set). Observations do not block. |

Both enabled modes run `cargo test --locked` in `working-directory` after the build. Keep compilation in `build-cmd`. Failed tests, unsupported workspaces, missing observations and changed upload bytes stop either mode.

To run standalone without a devnet lease:

```sh
npx github:0sumTX/draft-preview litesvm --strict --so target/deploy/my_program.so --receipt receipt.json
```

Pass `--base base-receipt.json` to diff against an approved baseline, `--idl target/idl/my_program.json` to decode custom error codes from an IDL, `--manifest-only` to audit Cargo `[[test]]` target execution in non-LiteSVM workspaces, or `-- <cargo test args>` to forward Cargo filters. The CLI exits `2` on blocking confirmed issues in `--strict` mode and `1` on failed tests or incomplete checks.

Draft verifies structural anchors before patching a temporary copy of LiteSVM and leaves project tests, the registry source and lockfile unchanged. It never records transaction payloads, account data or secrets. Observing that a binary was loaded and invoked does not establish full branch coverage or protocol correctness.

## Let reviewers try an instruction

If you use the Anchor example above, install your project's Anchor CLI and append these commands to `build-cmd` to generate the IDL.

```sh
mkdir -p target/idl
anchor idl build --program-name my_prog --out target/idl/my_prog.json
```

In v1.2.0 and later, add this line under `with` to publish the matching interface description (IDL). It is **public by default**, even for a private GitHub repository.

```yaml
idl-path: target/idl/my_prog.json
```

The Action reads only the selected file after the build. It accepts an Anchor or Codama JSON file up to 512 KiB inside the checkout. A missing or invalid file stops the run before the binary upload. After the binary is live, the Action uploads the IDL even when the binary is unchanged. If the service refuses the IDL, the step fails and the PR comment reports that the program is live but the IDL upload failed.

With one top-level instruction, **Simulate** opens its form. Share a link ending in `#idl?index=3` to fill an argument named `index`. Use only public example values. With multiple instructions, pick one from the list. Supply any required accounts, then click **Run Simulation** to inspect logs without sending a transaction. Nested Codama interfaces can be hosted but the simulator reads top-level instructions only. Omitting `idl-path` skips the upload and leaves any previously hosted IDL in place.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `so-path` | On deploy | `""` | Path to compiled sBPF v3 `.so` binary (relative to `working-directory` or absolute). |
| `idl-path` | No | `""` | IDL JSON to publish after deployment. Relative paths resolve from `working-directory`. |
| `build-cmd` | No | `""` | Shell command to build after reserving `DRAFT_PROGRAM_ID`. |
| `litesvm-check` | No | `off` | Run locked LiteSVM (`0.11`–`0.18+`) tests with `warn` or `strict` before upload to emit an execution + binary receipt. |
| `litesvm-receipt` | No | `""` | Optional path (relative to `working-directory`) to save the `0tx.litesvm.receipt.v1` JSON receipt. |
| `litesvm-base` | No | `""` | Optional path to a baseline receipt JSON for PR regression comparison. |
| `install-sbf` | No | `false` | Set up the cached sBPF compiler for `build-cmd` on Linux x64. Requires Cargo and rustup. |
| `working-directory` | No | `.` | Working directory for `build-cmd`, `so-path` and `idl-path`. |
| `max-bytes` | No | server default | Reserve size upper bound in bytes (smaller values reserve less pool rent). |
| `pad-to-max-bytes` | No | `false` | Zero-pad `.so` up to `max-bytes` so small upgrades avoid devnet data extension. |
| `expected-sha256` | No | `""` | Expected digest of the final upload bytes (including padding). |
| `lease-key` | No | `""` | Optional 16+ char secret (AES-256-GCM) to persist lease state across commits for in-place upgrades and early close. |
| `mode` | No | `auto` | `auto` (close when PR closes, else deploy), `deploy`, or `close`. |
| `comment` | No | `true` | Post/update a sticky PR comment (`pull-requests: write`). |
| `github-token` | No | `${{ github.token }}` | Token for PR comments and encrypted artifact restore on deploy or close. |
| `api-url` | No | `https://0tx.io` | Override 0tx API base URL. |

## Outputs

`lease-id`, `program-id`, `preview-url`, `explorer-url`, `deploy-tx-url`, `deploy-kind`, `binary-sha256`, `upload-verification`, `litesvm-status`, `expires-at`, `status`, `recovered-sol`.

Use `preview-url` to link a deployed or unchanged program from another step. Closing a lease leaves it empty.

## One-command CLI (zero dependencies)

Use Node 20 or later. The local build below needs `cargo-build-sbf` on your path.

```sh
# Run locked LiteSVM tests and emit an execution + binary receipt
npx github:0sumTX/draft-preview litesvm --strict --so target/deploy/my_program.so --receipt receipt.json

# Deploy or upgrade in place (saves lease credential to .draft-lease.json)
npx github:0sumTX/draft-preview deploy target/deploy/my_program.so --build "cargo build-sbf --tools-version v1.56 --arch v3"

# Host Anchor/Codama IDL publicly with CORS
npx github:0sumTX/draft-preview idl target/idl/my_program.json

# Request one drip for a deployed lease, subject to Drip limits
npx github:0sumTX/draft-preview fund-tester <devnet-wallet-address>

# Extend up to 30 days or close early to reclaim rent
npx github:0sumTX/draft-preview extend
npx github:0sumTX/draft-preview close
```

The CLI retries `428 pow_required` once before expiry. It reports funding only with a `devnet_tx` signature for the requested devnet address and [Drip amount](https://0tx.io/drip/v1/stats). On `delivery_pending`, 0tx retries the transfer. Check the balance before requesting again.

## Upload integrity

The CLI and Action hash the exact upload bytes (including optional padding) and send `X-Expected-Sha256`. A matching `X-Verified-Sha256` on HTTP 202 is reported as `server-verified`. An absent echo is reported as `status-only` for compatibility with older servers; an unchanged deployment is `unchanged-status-only`. A present but invalid echo, rejected upload, or missing/mismatching final `binary_sha256` fails the operation without automatic upload retry.

For reproducible builds, supply the digest of the final upload payload, including any padding. The CLI accepts `--expected-sha256 <64 hex characters>`. The Action accepts `expected-sha256` and exposes `upload-verification`.

With a prebuilt file and an expected digest, the Action checks the bytes before lease lookup or reservation and again before upload. A build using `build-cmd` can depend on `DRAFT_PROGRAM_ID`, so the Action reserves first and checks the completed build. A matching digest adds **Matched expected SHA-256** to the PR comment. Omitting the digest skips the comparison with an earlier build.

These checks compare local bytes with service-reported hashes; they do not establish independent on-chain identity, build reproducibility, provenance, or formal correctness. On acknowledgement or status mismatch, inspect the lease before any manual retry.

## Install as an Agent Skill

```sh
npx skills add 0sumTX/draft-preview
```

## Examples

In the [swap PR](https://github.com/0sumTX/draft-preview-demo/pull/3#issuecomment-7885209730), choose **Simulate**. Click **Run Simulation** with a minimum of `995`, then try `996`. The first matches the quote and succeeds. The second exceeds it and fails as expected.

In [PR #2](https://github.com/0sumTX/draft-preview-demo/pull/2), choose **Simulate**. Run `check_score` with `42` and then `43`. Only the second score should beat the record. Check the comment for the current lease expiry.
