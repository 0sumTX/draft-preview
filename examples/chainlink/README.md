# 45 checks passed. The reader expected one more byte.

A successful Solana write could show up as `ABORTED`. Chainlink [diagnosed the mismatch and repaired the schema](https://github.com/smartcontractkit/chainlink-solana/pull/1720). Would the app pick up the fix?

**The same 104-byte layout disagreed with the old dependency and matched the new one.** The app needed [a change in a second repository](https://github.com/smartcontractkit/capabilities/pull/976/files).

[Run a check on your own PR](#check-your-own-pr) · [Add a devnet preview](../../README.md#add-draft)

## Reproduce it

Use Node.js 20+ and internet access to GitHub. No account, wallet or package install required. The [original example for v1.10.1](https://github.com/0sumTX/draft-preview/tree/5f30bbb0cca221ab591a8cceb7c9697f1809ef35/examples/chainlink) used a custom script.

```sh
git clone --depth 1 https://github.com/0sumTX/draft-preview.git
cd draft-preview
node examples/chainlink/replay.mjs
```

Each row runs Draft on just two files. The first four rows use the Rust event declarations and reader IDL from the same revision. The last two use the IDL selected by the downstream app.

```text
Revision        Compared   Draft    Reader pin    First difference
Before #1505    6/6        passed   856d933c8b11  –
#1505 head      6/6        failed   429ae9b6e0a2  ReportProcessed.result (104 vs 105 bytes)
Before #1720    6/6        failed   b7fdf709945b  ReportProcessed.result (104 vs 105 bytes)
#1720 head      6/6        passed   96bae4dab06b  –
Before #976     6/6        failed   90043607d911  ReportProcessed.result (104 vs 105 bytes)
#976 head       6/6        passed   e10a401a98b1  –

## Draft · Event layout mismatch · `ReportProcessed.result`
All six results reproduced, including three expected failures.
```

- [Chainlink Solana #1505](https://github.com/smartcontractkit/chainlink-solana/pull/1505) removed a final boolean from `ReportProcessed`. The embedded reader schema still expected it. The checked-in IDL was byte-for-byte identical on both sides of the PR. All [45 check runs](https://github.com/smartcontractkit/chainlink-solana/pull/1505/checks) passed.
- [#1720](https://github.com/smartcontractkit/chainlink-solana/pull/1720) updated that schema. The last two rows keep this program layout fixed and compare the contracts versions declared in [the old](https://github.com/smartcontractkit/capabilities/blob/ee12b107bfe3c9ac2414fedd6d21b2d77ff3c72d/chain_capabilities/solana/go.mod#L17) and [new](https://github.com/smartcontractkit/capabilities/blob/4771956e04022b7c0e84d3317145c6d7cf437eea/chain_capabilities/solana/go.mod#L17) `go.mod`. The app also changed its log filter.

We built this comparison after Chainlink diagnosed and fixed the issue. [The replay](replay.mjs) downloads pinned files as data and checks both dependency pins. The [layout checker](../../event-layout.mjs) gets no event names, field names or expected sizes. The replay asserts those values **after** Draft returns its verdict. The byte counts include the discriminator. No Chainlink code runs and no requests go to Solana. The result cannot establish which version ran in production.

## Check your own PR

The replay exits successfully when it reproduces all six historical outcomes, including the three expected failures. Keep it out of your merge checks.

[Configure the event check](../../GUIDE.md#compare-anchor-event-layouts) with the candidate program and the exact IDL your consumer loads. To try it locally from the root of a Chainlink Solana checkout, point Node at the local Draft checkout.

```sh
node ../draft-preview/cli.mjs events contracts/programs/keystone-forwarder/src/events.rs contracts/idl/keystone_forwarder.json
```

On #1505 the command exits 1. On #1720 it exits 0. If the reader is pinned in another repo, supply that pinned IDL instead.
