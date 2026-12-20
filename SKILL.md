---
name: draft-preview
description: Deploy and upgrade Solana programs on devnet with 0 SOL in GitHub Actions or via CLI (0tx.io/draft). Use when setting up Solana devnet PR deploys, uploading Anchor IDLs, or funding a devnet test wallet without holding SOL.
---

# 0tx draft — 0-SOL Solana Devnet Deploys (GitHub Action + CLI)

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

For interactive previews, use v1.2.0 or later. Set `idl-path` under `with` only when the project wants to publish an IDL. For example, `idl-path: target/idl/my_program.json` selects the file relative to `working-directory`. It must be inside the workspace and at most 512 KiB. Hosted interfaces are public by default.

The Action uploads it after the program is live, including on unchanged builds. A nonempty top-level `instructions` array enables **Simulate** in the PR comment. If the IDL upload fails, the step fails and the program stays deployed.

## One-command CLI (zero npm dependencies, Node >= 20)

```sh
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

The CLI in this checkout retries `428 pow_required` once before expiry. It reports funding only with a `devnet_tx` signature for the requested devnet address and [Drip amount](https://0tx.io/drip/v1/stats). On `delivery_pending`, 0tx retries the transfer. Check the balance before requesting again.

Full HTTP API spec: `https://0tx.io/draft/llms.txt` · `https://0tx.io/draft/openapi.json`.
