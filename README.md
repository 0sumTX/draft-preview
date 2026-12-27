# Draft

**Live previews for Solana pull requests**

Draft deploys your program to devnet and posts a link in the pull request. Reviewers can try it without a local build.

**0 SOL. No wallet. No secrets to configure.**

[See the preview comment on rat-sdk →](https://github.com/fwmu/rat-sdk/pull/1#issuecomment-8028001628)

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
