# 45 checks passed. The reader expected one more byte.

A successful Solana write could show up as `ABORTED`. Chainlink [diagnosed the mismatch and repaired the schema](https://github.com/smartcontractkit/chainlink-solana/pull/1720). Would the app pick up the fix?

**The same 104-byte event failed with the old dependency and matched the new one.** The app needed [a change in a second repository](https://github.com/smartcontractkit/capabilities/pull/976/files).

[Run a check on your own PR](#check-your-own-pr) · [Add a devnet preview](../../README.md#add-draft)

## Reproduce it

Use Node.js 20+, Bash and internet access to GitHub. No account, wallet or package install required.

```sh
git clone --depth 1 https://github.com/0sumTX/draft-preview.git
cd draft-preview
node examples/chainlink/replay.mjs
```

Output from Draft v1.10.1 with this example. Both size columns are in bytes.

```text
ReportProcessed    Program  Reader  Draft    Contracts revision
Before #1505       105      105     passed   856d933c8b11
#1505 head         104      105     failed   429ae9b6e0a2
Before #1720       104      105     failed   b7fdf709945b
#1720 head         104      104     passed   96bae4dab06b
Before #976        104      105     failed   90043607d911
#976 head          104      104     passed   e10a401a98b1

## Draft · The program and reader disagree on the final result flag.
All six results reproduced, including three expected failures.
```

- [Chainlink Solana #1505](https://github.com/smartcontractkit/chainlink-solana/pull/1505) removed a final boolean from `ReportProcessed`. The embedded reader schema still expected it. All [45 check runs](https://github.com/smartcontractkit/chainlink-solana/pull/1505/checks) passed.
- [#1720](https://github.com/smartcontractkit/chainlink-solana/pull/1720) updated that schema. The last two rows keep this program layout fixed and compare the contracts versions declared in [the old](https://github.com/smartcontractkit/capabilities/blob/ee12b107bfe3c9ac2414fedd6d21b2d77ff3c72d/chain_capabilities/solana/go.mod#L17) and [new](https://github.com/smartcontractkit/capabilities/blob/4771956e04022b7c0e84d3317145c6d7cf437eea/chain_capabilities/solana/go.mod#L17) `go.mod`. The app also changed its log filter.

We wrote this [custom layout check](event.mjs) after the repairs. [The replay](replay.mjs) reads pinned GitHub files as data and runs Draft locally in verify mode. It compares the Rust fields with the reader’s IDL, including the eight-byte event discriminator. It never runs Chainlink code or contacts Solana. This cannot establish which version ran in production.

## Check your own PR

The replay exits successfully when all six historical outcomes reproduce, **including the three expected failures**. Keep it out of your merge checks.

Compare your candidate with the reader your users depend on. Add this step after checkout and setup in a Linux job. Replace the example command with your own test that exits nonzero on a mismatch.

```yaml
- uses: 0sumTX/draft-preview@9ab60a8f414e336848396a8332155b14a90443f8 # v1.10.1
  with:
    mode: verify
    comment: "false"
    verify-cmd: node scripts/check-event.mjs
```

This step writes a job summary and skips deployment. For a checker like [event.mjs](event.mjs), add `report-path: draft-report.json` and write a [custom report](../../GUIDE.md#custom-toolchains-and-verifiers-crust-mollusk-python-lean) to `DRAFT_REPORT_PATH`. Draft reads the verdict from that report. To show the difference on the PR, [enable comments](../../GUIDE.md#custom-workflow) with `comment: "true"` and `pull-requests: write`.
