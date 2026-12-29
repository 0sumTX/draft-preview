## Draft · The proposed upgrade works without ExtendProgram

With `ExtendProgram` disabled, the reference command left the original build in place. The proposed command installed the new build.

| Upgrade command | `ExtendProgram` allowed | `ExtendProgram` disabled |
| --- | --- | --- |
| Reference | ✅ Installed | ❌ Failed · original remains |
| Proposed | ✅ Installed | ✅ Installed |

The reference used `ExtendProgram`. For this runtime, use `Upgrade` directly to grow the program.

**Local rehearsal** · 15,960 → 315,944 bytes · [SIMD-0685](https://solana.com/upgrades/simpler-program-deploys) · Activation unchecked

Draft checked installation only. Run application tests separately.

[See the measured run](https://github.com/0sumTX/draft-preview/actions/runs/52597775820/attempts/1) · [Compare the commands](upgrade.sh) · [Read the CI check](../../.github/workflows/ci.yml)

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
