---
name: draft-preview
description: Deploy, verify, and review Solana programs on devnet with 0 SOL in GitHub Actions or via CLI (0tx.io/draft). Use when setting up Solana devnet PR previews, prefilled simulation examples, custom verification reports, LiteSVM receipts, or funding a devnet tester wallet.
---

# Draft

Deploy, verify on-chain, and review Solana sBPF v3+ programs on devnet with **0 SOL, no funded CI wallet, no RPC key, and no 0tx account**, backed by [0tx.io/draft](https://0tx.io/draft).

## GitHub Actions (one canonical Action: `0sumTX/draft-preview@v1`)

For one Solana Rust program, run `npx github:0sumTX/draft-preview init` in the repository or [add Draft from GitHub](https://0tx.io/draft#github). Commit `.github/workflows/draft-preview.yml`. The [reusable workflow](https://github.com/0sumTX/draft-preview/blob/v1/draft-preview.yml) handles installation, program discovery, the program ID, sBPF v3 builds, public devnet deployment, on-chain verification and the PR comment. It reuses encrypted lease state via GitHub OIDC, attempts eligible renewals on updates and closes on PR close. No account or repository secret required. Forks and Dependabot are skipped. A private repository still produces a public devnet preview.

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

New free Action previews start with seven days. [Check live limits](https://0tx.io/draft/v1/info). Of 500 slots, 400 are reserved for GitHub Action previews capped at 192 KiB or less. Those previews can also use the 100 shared slots. Every reservation needs available devnet rent. The active limit per IP is 10 for small Action requests and 5 for larger ones. Both allow 20 starts per rolling 24 hours. Direct CLI, API and MCP leases get seven days for caps up to 64 KiB (`max_bytes: 65536`), otherwise one day. Both use shared slots with 2 active, 4 starts and no free renewals. IP counters are shared. IDs with zero uploads qualify for hourly cleanup after 72 hours for the Action or one hour for direct clients.

One-off prebuilt previews use the file size. Automatic builds select 192 KiB, 512 KiB or 2 MiB after measuring the program. Custom source builds and reusable prebuilt previews default to 512 KiB. Set `max-bytes: 196608` for priority if this build and future upgrades fit, or request up to `2097152` bytes (2 MiB) before reserving. An existing ID keeps its cap.

Check `expires-at`, `free-extensions-remaining` and `next-extension-at`. A deployed free Action preview can renew twice for seven days each, in the final 72 hours of each term. For manual renewal in a custom workflow use [`mode: extend`](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#renew-a-pr-preview) on the same PR with the original workflow identity or `lease-key` and saved artifact. Renewal updates the summary and outputs. On refusal, check the live deadline and window. A push checks the live deadline before replacing the ID.

### Opt-in capabilities

- **Anchor programs:** substitute `DRAFT_PROGRAM_ID` into `declare_id!` and `[programs.devnet]` in `Anchor.toml`, then build the crate with `cargo build-sbf` ([Anchor example](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#anchor-programs)).
- **Interactive simulation & prefilled examples:** set `idl-path` (Anchor or Codama JSON <= 512 KiB inside the workspace, public by default) and optional `examples` (up to 5 lines of `Label | arg=val` or `Label | ix=name&arg=val`). Examples are validated against top-level IDL instructions and shown as clickable links at the top of the PR comment.
- **Custom build & verification harnesses (Crust, Mollusk, Python, Lean, Anchor tests):** set `verify-cmd` (receives `DRAFT_PROGRAM_ID`, `DRAFT_SO_PATH`, `DRAFT_SO_SHA256`, `DRAFT_SO_BYTES`, `DRAFT_REPORT_PATH` with all GitHub/lease secrets stripped) and optional `report-path` (`0tx.draft.report.v1` JSON <= 256 KiB). Failing commands, `status: "failed"`, or `compute.status: "over_budget"` skip deployment, update the PR comment with the finding and repro command, and fail the check.
- **Offline verification (`mode: verify`):** run `build-cmd`, `verify-cmd`, `litesvm-check`, and `report-path` without reserving a devnet lease or requiring secrets (useful for fork PRs or private code).
- **LiteSVM execution & binary receipts (`litesvm-check: warn | strict`):** runs locked crates.io LiteSVM (`0.11`–`0.18+`) tests, verifies the deployed `.so` was loaded and invoked, optionally diffs against `litesvm-base`, and uploads the `0tx.litesvm.receipt.v1` JSON to the preview page (`#receipt-card`, output `receipt-url`).
- **Prebuilt digest pin:** pass `expected-sha256` with `so-path` (and no `build-cmd`) to check the exact payload bytes before reserving a lease and again before uploading.
- **Live on-chain verification:** after deployment, the Action calls `/draft/v1/programs/:id/verify` and reports `onchain-verified` (`true`/`false`), failing closed on a ProgramData digest mismatch.
- **Fork RPC test source review (`mode: check`):** keep in a separate `pull_request_target` workflow on the trusted default branch; reads PR JS/TS test files via GitHub API without checking out or executing fork code.

## One-command CLI (zero npm dependencies, Node >= 20)

```sh
# Deploy or upgrade in place (saves lease to .draft-lease.json)
npx github:0sumTX/draft-preview deploy target/deploy/my_program.so --build "cargo build-sbf --tools-version v1.56 --arch v3"

# Check live on-chain ProgramData SHA-256 against the active lease
npx github:0sumTX/draft-preview verify

# Host Anchor/Codama IDL or LiteSVM receipt publicly with CORS
npx github:0sumTX/draft-preview idl target/idl/my_program.json
npx github:0sumTX/draft-preview receipt target/receipt.json

# Run LiteSVM check or fork RPC source check locally
npx github:0sumTX/draft-preview litesvm --strict --so target/deploy/my_program.so --receipt receipt.json
npx github:0sumTX/draft-preview check --base upstream/main --repo owner/fork

# Request one devnet drip for a deployed lease, subject to Drip limits
npx github:0sumTX/draft-preview fund-tester <devnet-wallet-address>

# Close early to reclaim rent
npx github:0sumTX/draft-preview close

# Only for an eligible Action lease with its own credential file
npx github:0sumTX/draft-preview extend --lease /path/to/action-lease.json
```

Full HTTP API spec: `https://0tx.io/draft/llms.txt` · `https://0tx.io/draft/openapi.json`.
