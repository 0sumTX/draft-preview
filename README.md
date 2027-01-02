# Draft

From the root of your Solana Git repo, run this with Node.js 20 or later.

```sh
npx @0tx/cli
```

Draft checks the files in your checkout and points to code worth reviewing. It can flag a LiteSVM test that accepts any error or a rent estimate that multiplies account size by a fixed rate, and notes JS/TS RPC readers capped at v0 with a concise advisory pointing to `preflight`. It runs locally without a build, wallet or upload.

**REVIEW** points to a location to check. **SCANNED** means no review blocker was found in the files checked (a static RPC v0 limit is shown as an informational line rather than a `REVIEW` verdict, since a literal cap alone does not establish v1 traffic). **INCOMPLETE** means coverage is missing. A source check alone cannot tell you what executed. Use `npx @0tx/cli --help` to see the other commands.

## Did your passing test reach the program?

If you already run Rust tests with LiteSVM, try this in the directory where you run `cargo test` (often `anchor/`). Use Node.js 20 or later. Build your program first if your tests load a compiled `.so`.

```sh
npx @0tx/cli litesvm --strict
```

For example, a test that expects a second deposit to fail can pass because LiteSVM rejected a duplicate transaction before the vault ran again. Draft points to the test line and suggests a fix. The check runs locally without a wallet or deployment.

Add `--so target/deploy/my_program.so` to check whether the tests loaded and invoked that exact build. [See prerequisites, exit codes and CI options](https://github.com/0sumTX/draft-preview/blob/v1.14.4/GUIDE.md#litesvm-execution--binary-receipts).

## Check your release scripts

Run this from the root of a Solana Git repo with Node.js 20 or later.

```sh
npx @0tx/cli preflight
```

The detailed report includes deploy commands, CLI pins, rent calculations, v0 transaction builders and RPC version limits. Tests, examples, docs, fixtures and protocol constants stay under reference details instead of appearing in the default RPC advisory. Block reads statically verified as `transactionDetails: "none"` or `"signatures"` stay quiet. Each SIMD label shows the rollout stage from a dated mainnet and devnet snapshot. If you have a local build, it reads the sBPF version too. Your files stay local. No wallet, build or validator required.

**Found a deploy step?** Run `solana --version` in that job. The version you have locally can differ from the one that ships your program. [See what the scan covers](GUIDE.md#check-a-checkout).

**Missing transaction logs?** A v1 transaction can land even when the app reading it gets an RPC error. [See how we checked Draft’s own viewer](GUIDE.md#when-a-transaction-lands-but-the-logs-disappear).

## Same upgrade. Different CLI.

With `ExtendProgram` disabled on a local validator, Solana CLI **4.4.2 left the old build in place**. CLI **4.5.2 installed the upgrade**. Draft checked the bytes after each attempt.

See the recorded results anywhere, even outside a repo.

```sh
npx @0tx/cli preflight --demo
```

[See all six runs](examples/hello/) · [Rehearse your own upgrade](GUIDE.md#rehearse-a-solana-rule-change) · [Compare two release commands](GUIDE.md#compare-release-commands)

<a name="quick-start-copy-into-githubworkflowsdraft-previewyml"></a>

## Add Draft

Give reviewers a link to try your program on devnet. No wallet, SOL or repository secrets required.

```sh
npx @0tx/cli init
```

Commit the workflow and open a pull request from the same repo. Push a fix and Draft updates the preview at the same address.

**The preview and compiled program are public**, even for private repos. For public repos, Draft sends the repository ID, PR number and commit SHA to 0tx.io for [project analytics](GUIDE.md#project-analytics).

<a name="custom-workflow"></a><a name="anchor-programs"></a>

[See a PR review](https://github.com/fwmu/rat-sdk/pull/1#issuecomment-8028001628) · [View the workflow](draft-preview.yml) · [Custom workflows](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#custom-workflow)

## Add your own checks

| What do you need to know? | What Draft can show |
| --- | --- |
| Did this change break the upgrade? | [Compare the old and new commands](GUIDE.md#compare-release-commands) on the same builds. Use `--fail-on-regression` to block a new failure. |
| Will the reader decode this event? | [Replay the one-byte mismatch Chainlink fixed](examples/chainlink/) or [check your own reader](GUIDE.md#compare-anchor-event-layouts). |
| Did a passing test disappear? | [Find missing test names](GUIDE.md#when-a-test-disappears) and successful calls that dropped out of a Surfpool run. |
| Did the tests exercise the PR build? | [Run your Surfpool tests](GUIDE.md#run-existing-tests-on-surfpool) before deployment. Draft counts successful and rejected calls. Verification stays incomplete if none succeed. |
| Why did the same swap cost 321 more CU? | In our example, [three extra log lines](GUIDE.md#compute-diagnosis) accounted for an estimated 300 CU. |
| Can these swaps still run in parallel? | A single account became writable. [All 45 pairs](GUIDE.md#account-conflicts) now compete for it. |

<a name="custom-toolchains-and-verifiers-crust-mollusk-python-lean"></a>

**Five tests passed. The trader still paid the fee twice.** In our [swap demo](https://github.com/0sumTX/draft-preview-demo/pull/7#issuecomment-8009121220), a custom check caught a duplicate fee. After the fix the trader received 995 USDT instead of 990.

## How previews work

- **Build** · The default workflow builds one Solana Rust program. It works with Anchor and Pinocchio. Forks and Dependabot are skipped.
- **Verify** · Draft checks that the program on devnet matches the build. You choose which tests to run before deployment.
- **Close** · A preview lasts seven days by default. Merge or close the pull request and Draft reclaims the devnet SOL.

<a name="preview-capacity-and-renewals"></a><a name="renew-a-pr-preview"></a><a name="inputs"></a><a name="outputs"></a>

[Setup guide](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md) · [Preview limits and renewals](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#how-long-previews-last) · [Inputs](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#inputs) · [Outputs](https://github.com/0sumTX/draft-preview/blob/main/GUIDE.md#outputs)
