---
name: draft-preview
description: Deploy and upgrade Solana programs on devnet with 0 SOL in GitHub Actions or via CLI (0tx.io/draft), and verify LiteSVM test runs with execution and binary receipts.
---

# 0tx draft — 0-SOL Solana Devnet Deploys & LiteSVM Receipts (GitHub Action + CLI)

Deploy and upgrade Solana sBPF v3 programs on devnet with **0 SOL, no funded CI wallet, no RPC key, and no 0tx account**, backed by [0tx.io/draft](https://0tx.io/draft).

## GitHub Actions (per-PR devnet deploys)

Start with the [complete workflow](https://github.com/0sumTX/draft-preview#quick-start-copy-into-githubworkflowsdraft-previewyml) for same-repo PRs. On Linux x64 with Cargo and rustup, v1.2.1+ can install and cache the compiler for the build step. Keep the explicit platform tools version. Omit `install-sbf` if the repo provides its own compiler. Anchor projects still need their Anchor toolchain.

```yaml
- uses: 0sumTX/draft-preview@v1
  with:
    install-sbf: true
    build-cmd: cargo build-sbf --tools-version v1.56 --arch v3
    so-path: target/deploy/my_program.so
    lease-key: ${{ secrets.DRAFT_PREVIEW_KEY }} # optional: upgrades same ID & reclaims rent on PR close
```

For Anchor, follow the [workspace example](https://github.com/0sumTX/draft-preview#anchor-programs). Use the reserved `DRAFT_PROGRAM_ID` in `declare_id!` and the devnet entry in `Anchor.toml`. Build the crate directly with `cargo build-sbf`, then use `anchor idl build` if the preview needs an interface.

For a prebuilt program already tested in CI, point `so-path` at those exact bytes and pass their SHA-256 to `expected-sha256`. Leave `build-cmd` empty. The Action checks the digest before reserving and again before uploading. Use its `preview-url` output to share the deployed or unchanged build.

For interactive previews, use v1.2.0 or later. Set `idl-path` under `with` only when the project wants to publish an IDL. For example, `idl-path: target/idl/my_program.json` selects the file relative to `working-directory`. It must be inside the workspace and at most 512 KiB. Hosted interfaces are public by default.

The Action uploads it after the program is live, including on unchanged builds. A nonempty top-level `instructions` array enables **Simulate** in the PR comment. If the IDL upload fails, the step fails and the program stays deployed.

For trusted Rust workspaces with crates.io LiteSVM (`0.11`–`0.18+`), v1.3.0+ accepts [`litesvm-check: warn` or `strict`](README.md#litesvm-execution--binary-receipts-v13) (default `off`), plus optional `litesvm-receipt` and `litesvm-base` paths. Both run locked tests with a temporary observation-only LiteSVM override, distinguish loaded vs. invoked deploy binaries, separate confirmed issues (pre-program rejections behind bare `is_err()`, uninvoked/unloaded deploy binaries, CPI signer leaks in downgrade tests, or baseline regressions) from observations (decoded program errors behind `is_err()`, unexecuted feature-gated Cargo `[[test]]` targets), and write a machine-readable `0tx.litesvm.receipt.v1` JSON receipt. Strict mode blocks upload only on confirmed issues (or introduced regressions when `litesvm-base` is provided). Failed tests, incomplete checks or changed upload bytes stop either mode. Observing that a binary was loaded and invoked does not establish complete test coverage.

## One-command CLI (zero npm dependencies, Node >= 20)

```sh
# Run locked LiteSVM tests and emit an execution + binary receipt
npx github:0sumTX/draft-preview litesvm --strict --so target/deploy/my_program.so --receipt receipt.json

# Deploy or upgrade in place (saves lease to .draft-lease.json)
npx github:0sumTX/draft-preview deploy target/deploy/my_program.so --build "cargo build-sbf --tools-version v1.56 --arch v3"

# Host Anchor/Codama IDL publicly with CORS
npx github:0sumTX/draft-preview idl target/idl/my_program.json

# Request one drip for a deployed lease, subject to Drip limits
npx github:0sumTX/draft-preview fund-tester <devnet-wallet-address>

# Extend lease (up to 30 days) or close early to reclaim rent
npx github:0sumTX/draft-preview extend
npx github:0sumTX/draft-preview close
```

The CLI retries `428 pow_required` once before expiry. It reports funding only with a `devnet_tx` signature for the requested devnet address and [Drip amount](https://0tx.io/drip/v1/stats). On `delivery_pending`, 0tx retries the transfer. Check the balance before requesting again.

Full HTTP API spec: `https://0tx.io/draft/llms.txt` · `https://0tx.io/draft/openapi.json`.
