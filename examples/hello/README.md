# Same Solana upgrade. Different CLI.

With `ExtendProgram` disabled on a local validator, **CLI 4.4.2 left the old build in place**. CLI 4.5.2 installed the upgrade. Draft read back the program bytes after each attempt.

| `solana program deploy` | `ExtendProgram` allowed | `ExtendProgram` disabled |
| --- | --- | --- |
| 4.4.2 | ✅ Larger build | ❌ Original remains |
| 4.4.2 with `--no-auto-extend` | ✅ Larger build | ✅ Larger build |
| 4.5.2 | ✅ Larger build | ✅ Larger build |

**Why the result changed** · [Anza changed the CLI](https://github.com/anza-xyz/agave/pull/15899) to skip the separate extension when automatic resizing is active. The middle row tests that one change on the older CLI.

**What we tested** · The same two builds of a [Hello test program](src/lib.rs). We enlarged its embedded table to 300,000 bytes to force the program to grow from 15,960 to 315,944 bytes. Draft compared the installed bytes with both builds.

**Try it** · Run `solana --version` in the job that ships your program. Confirm automatic resizing is active on your target cluster before relying on it. [Rehearse your own upgrade](../../GUIDE.md#rehearse-a-solana-rule-change) and test the application afterward.

**Scope** · Six fresh local Agave 4.5.2 validators, each with automatic resizing (SIMD-0433) enabled and 5 local SOL. Only `ExtendProgram` removal (SIMD-0685) changed between columns. These runs leave cluster activation and application behavior unchecked.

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
