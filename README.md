# 0tx draft · Solana Devnet PR Preview Action

Drop-in GitHub Action that gives every Solana pull request a live devnet program preview with **0 SOL, no funded CI wallet, no RPC key, and no 0tx account**:

- Reserves a devnet Program ID from [0tx.io/draft](https://0tx.io/draft) (pooled rent, automatically reclaimed on close or expiry).
- Exports `DRAFT_PROGRAM_ID` and runs your `build-cmd` (native `cargo build-sbf` or Anchor).
- Uploads the compiled sBPF v3 `.so` binary and waits for devnet confirmation.
- Posts and updates a single sticky PR comment (`<!-- 0tx-draft-preview -->`) with the Program ID, Solana Explorer link, deploy/upgrade transaction, binary hash, and lease expiry.
- On subsequent pushes (when `lease-key` is set), upgrades the **same** Program ID in place. On PR close/merge, tears down the lease and reports the devnet SOL reclaimed.

Zero npm dependencies—runs directly on Node 20/24 shipped with GitHub runners.

## Quick start (copy into `.github/workflows/draft-preview.yml`)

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
      - uses: actions/checkout@v4
        with:
          persist-credentials: false

      - name: Install Solana CLI (Agave 3.1.14)
        if: github.event.action != 'closed'
        run: |
          curl --fail --silent --show-error --location https://release.anza.xyz/v3.1.14/install -o "$RUNNER_TEMP/agave-install.sh"
          sh "$RUNNER_TEMP/agave-install.sh"
          echo "$HOME/.local/share/solana/install/active_release/bin" >> "$GITHUB_PATH"

      - uses: 0sumTX/draft-preview@v1
        with:
          build-cmd: cargo build-sbf --arch v3
          so-path: target/deploy/my_program.so
          # Optional: set a random 32-byte secret (`openssl rand -hex 32`) to
          # upgrade the same Program ID across commits and reclaim rent on PR close.
          # Omit for zero-secret ephemeral previews (rent auto-reclaims on expiry).
          lease-key: ${{ secrets.DRAFT_PREVIEW_KEY }}
```

## Anchor programs

Inject `$DRAFT_PROGRAM_ID` into `declare_id!` and `Anchor.toml` inside `build-cmd` before running `anchor build`:

```yaml
      - uses: 0sumTX/draft-preview@v1
        with:
          build-cmd: |
            sed -i "s/declare_id!(\".*\")/declare_id!(\"$DRAFT_PROGRAM_ID\")/" programs/my_prog/src/lib.rs
            anchor build -- --arch v3
          so-path: target/deploy/my_prog.so
          lease-key: ${{ secrets.DRAFT_PREVIEW_KEY }}
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `so-path` | On deploy | `""` | Path to compiled sBPF v3 `.so` binary (relative to `working-directory` or absolute). |
| `build-cmd` | No | `""` | Shell command to build after reserving `DRAFT_PROGRAM_ID`. |
| `working-directory` | No | `.` | Working directory for `build-cmd` and relative `so-path`. |
| `max-bytes` | No | server default | Reserve size upper bound in bytes (smaller values reserve less pool rent). |
| `pad-to-max-bytes` | No | `false` | Zero-pad `.so` up to `max-bytes` so small upgrades avoid devnet data extension. |
| `lease-key` | No | `""` | Optional 16+ char secret (AES-256-GCM) to persist lease state across commits for in-place upgrades and early close. |
| `mode` | No | `auto` | `auto` (close when PR closes, else deploy), `deploy`, or `close`. |
| `comment` | No | `true` | Post/update a sticky PR comment (`pull-requests: write`). |
| `github-token` | No | `${{ github.token }}` | Token for PR comments and encrypted artifact restore. |
| `api-url` | No | `https://0tx.io` | Override 0tx API base URL. |

## Outputs

`lease-id`, `program-id`, `explorer-url`, `deploy-tx-url`, `deploy-kind`, `binary-sha256`, `expires-at`, `status`, `recovered-sol`.

## One-command CLI (zero dependencies)

Run straight from GitHub with Node >= 20—no npm install, no funded wallet:

```sh
# Deploy or upgrade in place (saves lease credential to .draft-lease.json)
npx github:0sumTX/draft-preview deploy target/deploy/my_program.so --build "cargo build-sbf --arch v3"

# Host Anchor/Codama IDL publicly with CORS
npx github:0sumTX/draft-preview idl target/idl/my_program.json

# Fund one devnet test wallet (0.1 SOL) for this deployed lease (shares drip limits)
npx github:0sumTX/draft-preview fund-tester <devnet-wallet-address>

# Extend up to 30 days or close early to reclaim rent
npx github:0sumTX/draft-preview extend
npx github:0sumTX/draft-preview close
```

## Upload-time hash check (`X-Expected-Sha256`)

Every binary `PUT` carries `X-Expected-Sha256: <hex sha256 of the body>`. A server that implements [the header spec](docs/X-Expected-Sha256.md) hashes the body first, rejects a mismatch with `sha256_mismatch` before any buffer write, and echoes `X-Verified-Sha256`.

0tx.io/draft implements and documents this header (see its `llms.txt`; checked live on 2026-12-15: a wrong hash got `422 sha256_mismatch`, a malformed one `400 invalid_expected_sha256`, a correct one the `X-Verified-Sha256` echo). The client still never assumes verification: it counts only an echo, so it stays correct against a server that ignores the header. Outcomes:

| Server behaviour | Result | `hash-verification` output |
| --- | --- | --- |
| Echoes the matching hash | verified on upload, then re-checked against `binary_sha256` | `upload+status` |
| No echo (header ignored) | checked after deploy against `binary_sha256` only | `status` |
| Echoes a different hash | stops before polling | n/a, fails |
| `sha256_mismatch` | stops, names both hashes | n/a, fails |

The PR comment and CLI output say which of the two checks ran. Neither is a chain check: both rely on the service's own report. Section 5 of the spec describes the check that does not.

## Install as an Agent Skill

```sh
npx skills add 0sumTX/draft-preview
```

## Live example

See [0sumTX/draft-preview-demo](https://github.com/0sumTX/draft-preview-demo) ([PR #1](https://github.com/0sumTX/draft-preview-demo/pull/1)) for a verified end-to-end run of `0sumTX/draft-preview@v1` deploying, upgrading in place on the same Program ID, and reclaiming `0.084823075` devnet SOL on PR close.
