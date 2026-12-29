# Same program, same deploy command. Does the CLI version matter?

With `ExtendProgram` disabled, **Solana CLI 4.4.2 leaves the old build installed**. CLI 4.5.2 installs the larger one. Draft checks the program bytes after every attempt.

| `solana program deploy` | `ExtendProgram` allowed | `ExtendProgram` disabled |
| --- | --- | --- |
| 4.4.2 | ✅ Larger build | ❌ Original remains |
| 4.4.2 with `--no-auto-extend` | ✅ Larger build | ✅ Larger build |
| 4.5.2 | ✅ Larger build | ✅ Larger build |

**What to change** · Check the CLI pinned in your release job. [Agave changed how deploy handles growth](https://github.com/anza-xyz/agave/pull/15899). Try the newer client with your actual upgrade. The middle row isolates the older client's extension step. Skipping that step relies on automatic resizing.

**Scope** · Six fresh local Agave 4.5.2 validators, automatic resizing (SIMD-0433) active throughout, 5 local SOL per attempt. Only removal of `ExtendProgram` (SIMD-0685) changes between columns. Cluster activation and application behavior are unchecked.

[Compare the commands](compare-cli.sh) · [Inspect the assertions](../../.github/workflows/ci.yml) · [Test your own release job](../../GUIDE.md#check-several-upgrade-paths)

### Reproduce the six runs

Use Node 20+, the Solana build tools, Agave 4.5.2 and the 4.4.2 `solana` binary on PATH as `solana-4.4.2`. From this directory run

```bash
cargo build-sbf --arch v3 --tools-version v1.56 --sbf-out-dir target/small
cargo build-sbf --arch v3 --tools-version v1.56 --features big --sbf-out-dir target/big
bash compare-cli.sh
```

An offline difference is an advisory. CI separately asserts all six exits and installed builds. For a single-client control, the following example uses only 4.5.2 and adds an explicit extension to the reference command.

---

## Draft · ✅ Proposed upgrade installed as expected with ExtendProgram disabled

**Goal** · Install the exact larger build under both rules (15,960 → 315,944 bytes).

| Upgrade command | `ExtendProgram` allowed | `ExtendProgram` disabled |
| --- | --- | --- |
| Reference | ✅ Installed | ❌ Failed · original remains |
| Proposed | ✅ Installed | ✅ Installed |

The reference used `ExtendProgram` when allowed. With `ExtendProgram` disabled, the reference failed to replace the original build.

**Local Agave 4.5.2** · Automatic resizing ([SIMD-0433](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0433-loader-v3-set-program-data-to-elf-length.md)) was enabled in every local run. It lets direct `Upgrade` grow the program even before [SIMD-0685](https://solana.com/upgrades/simpler-program-deploys) removes `ExtendProgram`.

**Target cluster** · Activation unchecked

**Untested** · Application behavior and upgrades without automatic resizing.

**Before release**

1. Check SIMD-0433 activation on the target cluster with a read-only lookup.
2. If active, rehearse direct `Upgrade` locally without the separate extension.
3. Run application tests locally on the upgraded build.

[Original measurements](https://github.com/0sumTX/draft-preview/actions/runs/52602788920/attempts/1) · [Compare the commands](upgrade.sh) · [Read the CI check](../../.github/workflows/ci.yml)

---

### What changed?

Draft started each attempt with the same original Hello program and the same larger build on a fresh local validator. The reference ran `solana program extend` before `solana program deploy`. The proposed command skipped the separate extension. Draft checked which program bytes were installed after each attempt.

### Reproduce the comparison

From this directory, use Agave 4.5.2 and Node 20 or newer with the Solana build tools installed.

```bash
cargo build-sbf --arch v3 --tools-version v1.56 --sbf-out-dir target/small
cargo build-sbf --arch v3 --tools-version v1.56 --features big --sbf-out-dir target/big
node ../../cli.mjs runtime target/small/draft_hello.so target/big/draft_hello.so \
  --base 'bash upgrade.sh extend' --test 'bash upgrade.sh'
```

Add `--cluster devnet` for a read-only activation check. Both upgrade commands still run on local validators. [Use your own deployment command](../../GUIDE.md#rehearse-a-solana-rule-change).
