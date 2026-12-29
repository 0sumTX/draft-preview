## Draft · With ExtendProgram disabled, only the proposed command installed the larger build

The reference used `ExtendProgram` when allowed and left the original in place with `ExtendProgram` disabled. The proposed command installed the exact new bytes both times.

| Upgrade command | `ExtendProgram` allowed | `ExtendProgram` disabled |
| --- | --- | --- |
| Reference | ✅ Installed | ❌ Failed · original remains |
| Proposed | ✅ Installed | ✅ Installed |

**Local Agave 4.5.2** · 15,960 → 315,944 bytes · Installation only. Run application tests separately.

Automatic resizing ([SIMD-0433](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0433-loader-v3-set-program-data-to-elf-length.md)) was enabled in every local run. [SIMD-0685](https://solana.com/upgrades/simpler-program-deploys) removes the separate `ExtendProgram` instruction.

**Target cluster** · Activation unchecked

**Next step** · Confirm automatic resizing on the target cluster. With resizing active, you can switch to direct `Upgrade` before removal.

[Original measurements](https://github.com/0sumTX/draft-preview/actions/runs/52597775820/attempts/1) · [Compare the commands](upgrade.sh) · [Read the CI check](../../.github/workflows/ci.yml)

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

This example runs locally. Add `--cluster devnet` to read finalized activation separately. [Use your own deployment command](../../GUIDE.md#rehearse-a-solana-rule-change).
