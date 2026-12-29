# Draft

## Try Draft in a minute

From a Solana Git checkout with Node 20+ run

```sh
npx --yes github:0sumTX/draft-preview#test/runtime-compat compat
```

Get file and line hints for upgrade scripts, CLI version pins and RPC version limits, plus sBPF versions for local builds. After download, the check stays local. It needs no wallet, build or validator. [See coverage and limits](GUIDE.md#check-a-checkout).

**No project handy?** Compare the recorded outcomes from six local upgrades anywhere.

```sh
npx --yes github:0sumTX/draft-preview#test/runtime-compat compat --demo
```

This test branch also [compares a proposed release command with a reference](GUIDE.md#compare-release-commands). A regression in one workflow stays visible even when another is fixed.

**Live previews for Solana pull requests**

Draft deploys your program to devnet and posts a link in the pull request. Reviewers can try it without a local build.

**0 SOL. No wallet. No secrets to configure.**

[See the preview comment on rat-sdk →](https://github.com/fwmu/rat-sdk/pull/1#issuecomment-8028001628)

**Same program, same `solana program deploy`. With `ExtendProgram` disabled, CLI 4.4.2 leaves the old build in place. 4.5.2 installs the new one.**

[See all six local runs and the one-flag control →](examples/hello/) · [Rehearse your own release command](GUIDE.md#rehearse-a-solana-rule-change)

**45 checks passed. A successful Solana write could still show up as `ABORTED`.**

[Replay the one-byte mismatch Chainlink fixed →](examples/chainlink/) · [Check your own reader IDL](GUIDE.md#compare-anchor-event-layouts)

<a name="quick-start-copy-into-githubworkflowsdraft-previewyml"></a>

## Add Draft

Run this in your repo with Node.js 20 or later.

```sh
npx github:0sumTX/draft-preview init
```

Commit the workflow, then open a pull request from a branch in the same repo. Push a fix and the active preview updates at the same address.

**The preview and compiled program are public**, even if your repo is private. For public repositories, the Action sends the repository ID, PR number and commit SHA to 0tx.io for [project analytics](GUIDE.md#project-analytics).

<a name="custom-workflow"></a><a name="anchor-programs"></a>

[View the workflow](https://github.com/0sumTX/draft-preview/blob/v1/draft-preview.yml) · [Custom workflows](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#custom-workflow)

## Add your own checks

**Which upgrade paths break when Solana changes?** [Run your release commands under both local rules](GUIDE.md#check-several-upgrade-paths) and see which ones installed the exact larger build. A separate extension can fail while a direct upgrade succeeds. [See the measured comparison](examples/hello/) and [rerun it in CI](.github/workflows/ci.yml). Opt in with `runtime` on v1.12.0 or later.

**All tests passed. Did a test disappear?** Draft [flags missing test names](GUIDE.md#when-a-test-disappears) on the first PR push. On later pushes it can also flag a successful withdrawal that dropped out of the Surfpool run, even if the rejection test still passes.

Already test on Surfpool? Set [`surfpool-test`](GUIDE.md#run-existing-tests-on-surfpool) to your local test command. Draft runs it against the PR build before uploading to devnet. The review counts successful and rejected calls and shows peak compute units for each group. If Draft sees only rejections or no calls to the PR program, verification stays incomplete even when the tests pass.

**Why did this swap cost 321 more CU?** In our test, Draft spotted three extra log lines worth an estimated 300 CU. [Compute diagnosis](GUIDE.md#compute-diagnosis) runs automatically with Surfpool and compares matching calls across pushes.

**Ten swaps passed. Same payout. Same CU.** One shared account changed from read-only to writable. All 45 swap pairs now [request conflicting access](GUIDE.md#account-conflicts). Draft points to the account to review.

**Five tests passed. The trader still paid the fee twice.**

In our demo, a custom check replayed a swap before deployment. The trader received 990 USDT instead of 995. After the fix, the same check confirmed the full payout.

<a name="custom-toolchains-and-verifiers-crust-mollusk-python-lean"></a>

[See the failing check and the fix →](https://github.com/0sumTX/draft-preview-demo/pull/7#issuecomment-8009121220)

## How previews work

- **Build** · The default workflow builds one Solana Rust program. It works with Anchor and Pinocchio. Forks and Dependabot are skipped.
- **Verify** · Draft checks that the program on devnet matches the build. You choose which tests to run before deployment.
- **Close** · A preview lasts seven days by default. Merge or close the pull request and Draft reclaims the devnet SOL.

<a name="preview-capacity-and-renewals"></a><a name="renew-a-pr-preview"></a><a name="inputs"></a><a name="outputs"></a>

[Setup guide](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md) · [Preview limits and renewals](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#how-long-previews-last) · [Inputs](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#inputs) · [Outputs](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#outputs)
