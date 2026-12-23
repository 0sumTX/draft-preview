---
name: draft-preview
description: Deploy, verify, and review Solana programs on devnet with 0 SOL in GitHub Actions or via CLI (0tx.io/draft). Use when setting up Solana devnet PR previews, prefilled simulation examples, custom verification reports, LiteSVM receipts, or funding a devnet tester wallet.
---

# 0tx draft — Solana PR Previews & Verification (GitHub Action + CLI)

Deploy, verify on-chain, and review Solana sBPF v3+ programs on devnet with **0 SOL, no funded CI wallet, no RPC key, and no 0tx account**, backed by [0tx.io/draft](https://0tx.io/draft).

## GitHub Actions (one canonical Action: `0sumTX/draft-preview@v1`)

Start with the [complete workflow](https://github.com/0sumTX/draft-preview#quick-start-copy-into-githubworkflowsdraft-previewyml) for same-repo PRs. On Linux x64 with Cargo and rustup, `install-sbf: true` installs and caches `cargo-build-sbf` and platform tools `v1.56`. Omit `install-sbf` for custom toolchains (such as Crust, Rootbit, Rattle, or prebuilt `.so` files).

```yaml
- uses: 0sumTX/draft-preview@v1
  with:
    install-sbf: true
    build-cmd: cargo build-sbf --tools-version v1.56 --arch v3
    so-path: target/deploy/my_program.so
    lease-key: ${{ secrets.DRAFT_PREVIEW_KEY }} # optional: upgrades same ID & reclaims rent on PR close
```

New free previews from this Action default to **72 hours from reservation**. Check `expires-at` for the deadline. Reusing an ID does not restart the clock. Rerun after expiry to get a new ID. The CLI keeps the regular API term.

A deployed free lease can renew twice for seven days each in the final 72 hours of each term. Previous renewals count. Existing expiry dates stand. Check `free_extensions_remaining` and `next_extension_at` in [lease status](https://0tx.io/draft/llms.txt). An upgrade does not reset either limit.

One-off prebuilt Action previews default to the uploaded file size. Source builds and reusable IDs default to 1 MiB. For a larger build, set `max-bytes: 2097152` in the Action or `--max-bytes 2097152` in the CLI before reserving. Existing IDs keep their original cap across pushes and renewals.

### Opt-in capabilities

- **Anchor programs:** substitute `DRAFT_PROGRAM_ID` into `declare_id!` and `[programs.devnet]` in `Anchor.toml`, then build the crate with `cargo build-sbf` ([Anchor example](https://github.com/0sumTX/draft-preview#anchor-programs)).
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

# Renew a deployed lease in its final 72 hours or close early to reclaim rent
npx github:0sumTX/draft-preview extend
npx github:0sumTX/draft-preview close
```

Full HTTP API spec: `https://0tx.io/draft/llms.txt` · `https://0tx.io/draft/openapi.json`.
