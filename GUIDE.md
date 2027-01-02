# Draft setup and reference

Check your release scripts, rehearse a Solana upgrade or add a live devnet preview to a pull request.

[Check a repo](#check-a-checkout) · [Compare upgrades](#compare-release-commands) · [Install the workflow](#install-the-workflow) · [Custom workflow](#custom-workflow) · [Anchor](#anchor-programs) · [Custom checks](#custom-toolchains-and-verifiers-crust-mollusk-python-lean) · [Preview limits](#how-long-previews-last) · [Inputs](#inputs) · [Outputs](#outputs)

<a name="check-a-checkout"></a>

## Check your release scripts

From the root of your Git repo, run the following with Node.js 20 or later.

```sh
npx @0tx/cli
```

With no arguments, Draft shows up to eight locations per review check in the working tree, including nested projects. When an applicable static `maxSupportedTransactionVersion: 0` reader is found, the default command keeps the verdict separate (`SCANNED` or `INCOMPLETE` unless another check triggers `REVIEW`) and prints a concise `RPC · v0 limit` advisory naming the first file, line, count and tailored v1 test. If matches are omitted, run it in a narrower directory. Use `npx @0tx/cli preflight` for full RPC reader locations, decoder caveats, reference locations, CLI pins, future format changes and the recorded demo command. Use `npx @0tx/cli --help` for the command list.

`REVIEW` means a pattern deserves inspection. `SCANNED` means no action was suggested in the files checked. A partial scan shows the skipped count and why the first eight files were skipped. `INCOMPLETE` indicates missing coverage without a finding. None of these results verifies runtime compatibility.

For Rust tests, Draft looks for a locally constructed LiteSVM and a final `assert!(result.is_err())` on a direct transaction send. It checks for repeated signing expressions using the same instruction builder, payer, signers and latest blockhash lookup. Different runtime values can produce different transactions. Helpers and other assertion shapes can be missed. [Run the instrumented tests](#litesvm-execution--binary-receipts) to see the actual rejection.

Run `npx @0tx/cli --version` or `npx @0tx/cli -v` to see the installed version. The download needs network access. The scan stays local. Draft reads source files and build headers without running your scripts, uploading files, connecting to a cluster or changing the checkout. Exit 0 means the scan ran. Invalid arguments or a failed Git listing return 2.

**Read the status beside each SIMD.** ● Live means the change was active on both mainnet and devnet at the snapshot date. ◐ shows how many rollout steps were active. ○ marks an inactive change, a proposal or work in development. The label applies to the named change. For example, ○ Not live beside `ExtendProgram` removal means the removal was inactive.

The Jan 1, 2027 PT snapshot uses finalized mainnet slot `488783536` and devnet slot `539641761` for v1 transactions, all five rent steps and `ExtendProgram` removal. The proposal and development labels follow the Solana Foundation pages below. A proposed change may never activate. Confirm your target cluster before changing a release.

| What Draft found | What to do next |
| --- | --- |
| `solana program extend` | If `ExtendProgram` is disabled, this step can fail before the new build is installed. Check [automatic resizing and removal](https://solana.com/upgrades/simpler-program-deploys) separately. |
| `solana program deploy` or a CLI version | Run `solana --version` inside the release job. Rehearse that exact command with a larger build. |
| `maxSupportedTransactionVersion: 0` on a block or transaction read | [v1 transactions](https://solana.com/upgrades/larger-transaction-sizes) are live on devnet and mainnet (SIMD-0385). A v0 limit can reject a v1 read with RPC error `-32015`. Test the reader with a limit of 1 on both versions. Verify that your installed SDK decodes the responses and the app displays the expected data. |
| `maxSupportedTransactionVersion: 1` on a block or transaction read | [v2 transactions](https://solana.com/upgrades/post-quantum-transaction-signing) are in development (SIMD-0759). Replay a v2 response before raising the limit. The scan cannot check decoding or cluster activation. |
| Fixed rent rate | [Rent changes in stages](https://solana.com/upgrades/reduced-rent) (SIMD-0437). Compare the deposit with `getMinimumBalanceForRentExemption(dataLength)` for the same account size on your target cluster. Keep any safety margin separate. |
| Code that builds v0 transactions | [v0 removal](https://solana.com/upgrades/transaction-v0-removal) is proposed with no activation date (SIMD-0741). Try the same instructions in v1 with lookup table addresses inlined. Check the serialized size and account count. Keep historical v0 decoding. |
| A program in `target/deploy/*.so` | Confirm the release build uses sBPF v3 or later for Draft uploads. A header alone cannot establish that the program runs. |

**No matches?** Confirm which CLI ships the release. A source scan leaves runtime compatibility open. [Rehearse your upgrade](#rehearse-a-solana-rule-change) to see which bytes get installed.

### When a transaction lands but the logs disappear

Draft flagged a v0 limit on our preview page. We tested its `getTransaction` request with the first v0 and first v1 transaction from [devnet slot 538551047](https://explorer.solana.com/block/538551047?cluster=devnet). With a limit of 0, the v0 logs appeared and the v1 read returned `-32015`. With a limit of 1, both showed logs and fees.

To check your reader, keep the signatures and RPC endpoint fixed and change only the limit. Verify the fields your app displays. A reader that only fetches its own v0 transactions may need no change. Draft finds the literal setting offline. It does not fetch or replay transactions during a scan.

### See a recorded upgrade

```sh
npx @0tx/cli preflight --demo
```

This displays [six recorded local runs](examples/hello/) without reading your repo. With automatic resizing enabled and `ExtendProgram` disabled, the default deploy on CLI 4.4.2 left the original build in place. Using `--no-auto-extend` on 4.4.2 or switching to 4.5.2 installed the larger build. [Anza changed the CLI](https://github.com/anza-xyz/agave/pull/15899) to skip the extra extension when automatic resizing is active. [A separate comparison](https://github.com/0sumTX/draft-preview/actions/runs/52618004898) reproduced the default failure on 4.3.2.

### What the scan covers

Start with the file and line. Draft uses paths and direct Rust test attributes to identify tests, fixtures and examples. It keeps those compatibility matches in the detailed report as reference material. LiteSVM checks still highlight problems in the tests themselves. A path is a clue about usage. Check the actual release job, especially when shipping an example or a build that shares code with tests.

Draft parses JavaScript and TypeScript locally, including JSX and TSX. It follows named Solana imports, aliases and simple same-file constants. A Kit call such as `build({ version })` can surface even when the import was renamed. Dynamic values, cross-file wrappers and runtime overrides can hide a match. Draft does not execute your code or load your compiler configuration.

Draft flags `maxSupportedTransactionVersion` in JS and TypeScript when it can connect the options to a block or transaction read. It recognizes `getBlock`, `getTransaction`, their parsed and batch variants, JSON-RPC `getBlock` and `getTransaction` objects, and literal method names passed to `rpc`, `rpcCall`, `rpcRequest`, `_rpcRequest`, `request` or `read`. It follows simple same-file `const` options and object spreads while treating unresolved or nested unresolved spreads conservatively. For `getBlock` and `getParsedBlock`, calls whose effective `transactionDetails` is statically verified `"none"` or `"signatures"` stay quiet because those modes succeed at limit `0` on mixed v1 blocks; `"full"`, `"accounts"`, omitted (defaulting to `"full"`), dynamic values and potentially overridden spreads remain visible. Tests, type tests, fixtures, examples, docs, demos and smoke/e2e/localnet paths appear under `Reference only` in `preflight`. Because a static v0 cap alone cannot prove that v1 traffic reaches a reader, bare `npx @0tx/cli` reports it as an informational line instead of triggering `REVIEW`; full locations and decoder caveats appear in `preflight`. Standalone settings, transaction sizing and builder options alone produce no reader warning. Custom wrappers and dynamic methods can hide reads.

`embedded JS` marks JavaScript parsed inside a `String.raw` template. Line numbers refer to the original file. Draft leaves interpolated values unknown and skips fragments it cannot parse as JavaScript. A match alone cannot establish that a script runs in a browser.

Draft parses Rust syntax offline. It recognizes nested imports such as `use solana_message::{v0::Message as Wire}` followed by `Wire::try_compile(...)`, local type aliases and simple integer products. It marks `#[cfg(test)]` and `#[test]` code separately. Draft skips relevant files it cannot parse and reports partial coverage. It does not run Cargo, expand macros, evaluate build flags or resolve types across files. A name match alone cannot prove that a transaction is sent.

In JavaScript, TypeScript and Rust, Draft looks for numeric rates named like `RENT_LAMPORTS_PER_BYTE` and `LAMPORTS_PER_BYTE_YEAR`, and simple rent formulas such as `(size + 128) * 6960`. A named rate or deposit alone appears under reference details. A calculation using account size and a fixed rate warrants review. Annual rates, per-byte rates and total deposits have different units. For a Rust constant named `RENT_MINIMUM_FOR_EMPTY_ACCOUNT`, compare the total with `getMinimumBalanceForRentExemption(0)`. A fixed estimate may include deliberate headroom. Draft does not query the cluster or calculate a replacement rate.

For v0 builders, Draft recognizes `createTransactionMessage({ version: 0 })`, `.compileToV0Message()`, `MessageV0.compile()` and Rust `v0::Message::try_compile` or `MessageV0::try_compile` calls. A match shows where a message is built. It cannot tell whether the app sends it. RPC version limits and historical decoders alone do not trigger this advisory.

Draft recognizes literal commands in shell scripts, YAML and Makefiles, including common global options before or after `program`. Examples include `-u mainnet`, `-um`, `--url "$RPC"` and `--url=https://example.invalid`. Draft joins backslash continuations and equally indented lines in simple folded YAML run steps. Blank lines and indentation changes end the fold. The reported line is where the command starts. The report omits option values. Version hints include literal Solana and Agave settings, Anchor.toml, versioned installer commands and direct curl downloads of Solana CLI archives from Agave’s GitHub releases. Check which CLI your deploy step runs. A build job may use a different version.

The scan reads tracked and non-ignored untracked files below the current directory. It also checks local program headers even if Git ignores them. Draft marks partial coverage when it skips files, including links and oversized or unreadable files. It checks up to 3,000 source files, 512 KiB each and 24 MiB total, and shows up to eight results per section. Pins with a known failure in the local demo and program headers that need attention appear before routine matches in their sections. Run from a narrower directory for more detail.

Draft marks partial coverage when a candidate JavaScript or TypeScript file fails to parse. Unused code and text-based matches in scripts or Rust can mislead. Verify the reported path before changing a release.

## Compare release commands

**Did your change break the upgrade, or did it already fail?** Supply the old and new commands. Draft runs each with the same two builds on fresh local validators, first with `ExtendProgram` allowed and then disabled.

Use an isolated runner with Agave 4.5.2. Both trusted scripts must use [Draft’s temporary validator and authority](#rehearse-a-solana-rule-change).

```sh
npx @0tx/cli runtime old.so larger.so \
  --base 'bash ci/previous-upgrade.sh' --test 'bash ci/upgrade.sh' --fail-on-regression
```

Draft compares the commands you provide. It does not check out another Git revision. Without a reference, Draft reports the outcome without attributing a regression.

| Result under the same rule | Meaning |
| --- | --- |
| New regression | The old command installed the upgrade and the new command failed. Losing a previously installed candidate also counts when both commands exit nonzero and the new command leaves the original in place. |
| Existing failure | Both commands failed. The cause can differ. |
| Fixed | The old command failed and the new one installed the upgrade. |
| Unchanged | Both commands installed the upgrade successfully. |
| Comparison incomplete | A command was missing, was interrupted or exited successfully without a verified install. |

Check both the exit code and the installed bytes. A command can fail after installing the build. JSON reports expose `runtime.comparisons` with `workflow` (null for an unnamed command), `allowed` and `disabled`. Values are `regression`, `existing`, `fixed`, `unchanged` or `inconclusive`.

**To block new regressions**, pass `--fail-on-regression` and a `--base` for each workflow. A new local regression exits 1 even if the rule is inactive or activation is unchecked. Without the flag, a failure limited to an unobserved rule can remain advisory. Failures under both rules or the observed active rule still fail. Incomplete command evidence exits 2 unless a failure takes precedence.

For GitHub Actions, use `0sumTX/draft-preview@v1.14.4` and put the same flags in the `runtime` command in `verify-cmd`.

## Install the workflow

Run `npx @0tx/cli init` in your repo with Node.js 20 or later. Commit `.github/workflows/draft-preview.yml` and open a pull request from a branch in the same repo.

You can also select **GitHub.com** on the [Draft setup page](https://0tx.io/draft#github) or paste this workflow into `.github/workflows/draft-preview.yml`.

```yaml
name: Draft preview
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]
permissions:
  contents: read
  actions: read
  pull-requests: write
  id-token: write
jobs:
  preview:
    uses: 0sumTX/draft-preview/.github/workflows/preview.yml@v1
```

**What runs** — One Solana Rust program per repo works out of the box, including standard Anchor and Pinocchio programs. Draft looks for a Cargo `cdylib` with a Solana, Anchor or Pinocchio dependency. It builds sBPF v3, supplies `DRAFT_PROGRAM_ID`, temporarily substitutes a literal `declare_id!` in the library, restores the source and checks the uploaded binary against devnet ProgramData. In a multi-program workspace, set `with.working-directory` under the `preview` job to one program directory. An ambiguous selection stops before reservation.

**What you share** — The compiled program and preview are public, even for a private repo. The workflow skips forks and Dependabot. GitHub must allow Actions, the listed permissions and the external workflow. GitHub issues a short-lived identity token so Draft can restore the encrypted lease for this PR. Successful updates during the final 72 hours can renew it [up to twice](#renew-a-pr-preview). Idle PRs expire.

## Custom workflow

Use the standalone `0sumTX/draft-preview@v1` step after checkout for a custom verifier, another build system, or an IDL with runnable simulation examples. With no inputs it can discover and build one Solana Rust program on Linux x64. To keep one active ID across pushes and close it on merge, include `closed` in the triggers and grant `id-token: write` and `actions: read` as below. Use a concurrency group per PR.

Replace `my_program.so` with your program's filename. On same-repo PRs the direct step uses GitHub OIDC at 0tx.io. No repository secret or GitHub App install is required. Keep the same workflow filename and one preview per workflow and PR. Renaming the file starts a separate preview. Only grant these permissions on trusted branches.

**Upgrading to v1.8** — The default workflow already includes the permissions it needs. If your custom workflow sets `lease-key`, keep it to continue using existing previews. Otherwise, enable GitHub OIDC as shown below. With neither OIDC nor a `lease-key`, Draft warns that each push gets a new ID and rent returns on expiry. Earlier one-off leases cannot be recovered by adding permissions later. If GitHub supplies OIDC credentials but verification fails, the run stops before reservation. Retry after checking permissions.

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
  id-token: write

jobs:
  preview:
    if: github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]'
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 2
          persist-credentials: false

      - uses: 0sumTX/draft-preview@v1
        with:
          install-sbf: true
          build-cmd: cargo build-sbf --tools-version v1.56 --arch v3
          so-path: target/deploy/my_program.so
          # If every build fits in 192 KiB, uncomment to use priority capacity.
          # max-bytes: 196608
          # Optional: publish an Anchor/Codama IDL and prefilled simulation examples
          # idl-path: target/idl/my_program.json
          # examples: |
          #   Try exact match (995) | minimum_usdt=995
          #   Try refusal (996) | minimum_usdt=996
          # Optional: run your project's own test/verification command before upload
          # verify-cmd: cargo test --locked
          # report-path: target/draft-report.json
          # Optional: watch crates.io LiteSVM tests before upload (off | warn | strict)
          # litesvm-check: warn
          # Optional renewal during the last 72 hours of an active lease.
          auto-renew: true
```

### Faster repeat Rust builds

On Linux x64, `install-sbf: true` verifies and caches `cargo-build-sbf` (Agave 4.4.2) and platform tools `v1.56`. Keep `--tools-version v1.56 --arch v3` in `build-cmd`. Leave `install-sbf` off when using a custom compiler (such as Crust, Rootbit, Rattle, or a prebuilt `.so`).

## Anchor programs

The default workflow handles a single standard Anchor program. For a custom build, replace the Action step in the [custom workflow](#custom-workflow). Substitute `DRAFT_PROGRAM_ID` into `declare_id!` and `Anchor.toml`, build the crate directly with `cargo build-sbf`, and optionally publish an IDL and prefilled examples.

```yaml
      - uses: 0sumTX/draft-preview@v1
        with:
          install-sbf: true
          build-cmd: |
            sed -i "s/declare_id!(\".*\")/declare_id!(\"$DRAFT_PROGRAM_ID\")/" programs/my_prog/src/lib.rs
            sed -i "/^\[programs\.devnet\]/,/^\[/s/^my_prog = .*/my_prog = \"$DRAFT_PROGRAM_ID\"/" Anchor.toml
            grep -Fq "declare_id!(\"$DRAFT_PROGRAM_ID\")" programs/my_prog/src/lib.rs
            cargo build-sbf --manifest-path programs/my_prog/Cargo.toml --tools-version v1.56 --arch v3
          so-path: target/deploy/my_prog.so
          # idl-path: target/idl/my_prog.json
          # examples: |
          #   Try initialize | ix=initialize&fee_bps=30
```

## Compare Anchor event layouts

Check whether a candidate program and a consumer still agree on the events the consumer declares. Choose the reader IDL from the version the application actually uses. A newer IDL in the program repo can hide a downstream mismatch. [See the six Chainlink comparisons.](examples/chainlink/)

From the application workspace, run the CLI with Node.js 20+. The comparison runs locally. The first invocation of `npx` downloads Draft.

```sh
npx @0tx/cli events programs/market/src/events.rs client/idl/market.json
```

For GitHub Actions, add this step after checkout. Adjust both paths relative to `working-directory`. Use the direct Action from v1.11.0 onward. The reusable preview workflow does not accept these inputs.

```yaml
- uses: 0sumTX/draft-preview@v1.14.4
  with:
    mode: verify
    comment: "false"
    event-source: programs/market/src/events.rs
    reader-idl: client/idl/market.json
```

The job summary shows the first difference, the number of reader events compared and fixed sizes when known. For a sticky PR comment, enable `comment` and grant `pull-requests: write` in a trusted job. In verify mode from v1.14.3, each event source and reader IDL path pair gets its own comment. Keep those paths stable to update that thread. This check keeps the files local. The summary and comment may include event and field names, types and sizes.

- **Candidate.** Use one complete file of plain `#[event]` structs with built-in types, arrays, `Vec` and `Option`. For split definitions, macros, custom discriminators or referenced structs, generate a fresh Anchor IDL from the candidate and use that JSON as `event-source`. Two stale IDLs can agree.
- **Scope.** Draft compares reader events by name, discriminator bytes and ordered Borsh fields, including nested structs. Extra program events are allowed. Fixed byte counts include the discriminator. A match covers the supplied declarations only. It cannot confirm which binary or IDL is deployed, whether a program emits an event, or how the application decodes it.
- **Results.** CLI exits 0 for a match, 1 for a mismatch and 2 for incomplete evidence. The Action fails on mismatch or incomplete evidence, even with a passing test command. Missing files, the same file on both sides, different explicit program addresses, ambiguous identifiers, unsupported types such as enums, or an empty reader yield incomplete evidence. A confirmed mismatch takes priority when another event is unsupported.
- **Deployment.** `mode: verify` skips the lease and upload. In deploy mode the check runs after build and tests, before binary upload. A lease can already be reserved. Only `idl-path` publishes an IDL.

## Rehearse a Solana rule change

[See the pinned Ubuntu job](.github/workflows/ci.yml) for a complete run with two builds of the bundled Hello program. The default preview workflow skips this check.

Will your release command still install a larger build with `ExtendProgram` disabled? Draft runs the same upgrade with [SIMD-0685](https://solana.com/upgrades/simpler-program-deploys) off and on. Add a reference command to compare two deployment tools. Both use the same pair of program binaries. You supply the commands and their provenance. Draft does not check out another revision.

Use Node 20+, Bash, `solana-keygen` and `solana-test-validator` from Agave 4.5.2 on an isolated runner. This example also uses the matching `solana` CLI. Run from a checkout containing this Action and your two builds.

```bash
upgrade='solana -u "$DRAFT_RPC_URL" -k "$ANCHOR_WALLET" program deploy "$DRAFT_SO_PATH" --program-id "$DRAFT_PROGRAM_ID" --use-rpc'
node cli.mjs runtime old.so larger.so --test "$upgrade" --cluster devnet
```

Replace `--test "$upgrade"` with `--test 'bash ci/upgrade.sh'` to exercise your actual tooling. Optionally add `--base 'bash ci/previous-upgrade.sh'`. Rerun the command on a schedule to recheck a fixed release as activation changes. No schedule runs by default.

### Check several upgrade paths

A dashboard and a release script can upgrade the same program differently. Give each path a name and a command to see both in one PR review. The following example compares the dashboard against an earlier version and also checks the release script.

```bash
node cli.mjs runtime old.so larger.so \
  --workflow "Release script" --test 'bash ci/release.sh' \
  --workflow Dashboard --base 'bash ci/previous-dashboard.sh' --test 'bash ci/dashboard.sh' \
  --balance-sol 3 --cluster devnet
```

- Begin each group with `--workflow`. Give it one `--test` and optionally one `--base`. Draft runs up to eight groups in order, using two fresh validators per command. Choose distinct, public names of up to 48 ASCII letters, digits, single spaces, underscores, hyphens or dots between digits. Start with a letter or digit. Names are case-insensitive for uniqueness. Draft runs only the paths you supply.
- All paths share the builds and cluster observation. The most serious proposed result leads the review, in order of failed, incomplete, changed and passed. A passing path cannot hide a failure in another path. A reference is a comparison, so its own nonzero exit alone does not fail the proposed change.
- Optional `--balance-sol` sets the temporary payer's balance on every local ledger. Draft checks it over RPC before running each command. Use a positive decimal SOL amount with at most nine decimal places, up to 9007199.254740991 SOL. Omit it for the validator's default mint. For a fixed balance, each available ending balance is a confirmed read. Rent, refunds and transfers can all affect it. A successful run shows that balance sufficed for this case. It does not establish the minimum balance or a fee saving.

**Explain a refusal.** A failing command can write one JSON object to the per-run file at `DRAFT_DIAGNOSTIC_PATH` before returning its usual nonzero exit. For example, if your client rejects the upgrade for insufficient funds, write its actual upfront requirement in integer lamports.

```js
import { writeFileSync } from "node:fs";
if (result.reason === "no_funds" && process.env.DRAFT_DIAGNOSTIC_PATH) {
  writeFileSync(process.env.DRAFT_DIAGNOSTIC_PATH, JSON.stringify({
    reason: "no_funds", requiredLamports: result.cost
  }));
}
```

Use `{"reason":"no_funds"}` if the amount is unknown. The other supported values are `{"reason":"extend_rejected"}` and `{"reason":"unsupported_sbpf"}`. Supply only the fields shown, up to 512 bytes. Draft ignores invalid or missing files, raw command output and explanations from successful or interrupted commands. It labels the reason as client-reported. Only the exit, installed bytes and configured rule checks decide the result.

### Interpret the result

- **Inputs.** Supply two workspace files within the Loader v3 size limit. The second must be larger. Set `DRAFT_PROGRAM_ID` for programs with a fixed address. Otherwise the pilot uses Draft's local test address.
- **Each run.** A fresh local ledger starts with the old binary at that address and SIMD-0433 active. Draft checks the gates and starting bytes through RPC. The command has two minutes to upgrade and confirm. A pass requires exit zero and an exact match with the candidate bytes in ProgramData. Draft looks for a successful top-level `ExtendProgram` in the last four transactions for that address. Silence about that instruction proves nothing.
- **Command environment.** Bash receives the local URL in `DRAFT_RPC_URL`, `SOLANA_RPC_URL` and `ANCHOR_PROVIDER_URL`, a temporary local authority file in `ANCHOR_WALLET`, the program address in `DRAFT_PROGRAM_ID` and a copy of the candidate in `DRAFT_SO_PATH`. Use these inputs explicitly. Only `PATH` is inherited. Each run has a temporary home and shares the project working directory. Draft suppresses command output because some tools print signer recovery material. Use trusted commands and disposable runners. This is not a sandbox.
- **After a failure.** Each cell shows the command exit and the bytes observed on that ledger. `exit 1, original installed` means the original build was still present. `exit 1, candidate installed` means the new bytes landed and the command still failed. Check the remaining steps before retrying. `other bytes` matches neither build. `bytes unknown` means the read could not establish the contents. Interrupted commands stay incomplete.
- **Before release.** Check SIMD-0433 on the target cluster with a read-only lookup. If active, rehearse direct `Upgrade` against the local validator at `DRAFT_RPC_URL` and run application tests on the upgraded build. Automatic resizing lets you drop the separate extension before SIMD-0685 removes `ExtendProgram`.
- **Activation.** Omit `--cluster` for local evidence only. With `devnet` or `mainnet-beta`, Draft reads the public RPC genesis hash and two feature accounts at finalized commitment. The lookup sends no binaries, program addresses or transactions. Draft still supplies a local RPC URL to each upgrade command. Draft reports resizing and removal separately at the observed slot. It selects a matching local result only when resizing is active and the removal state is known. Approval and rollout dates never establish activation. Other local defaults may differ from the target cluster.

| Candidate result | Draft report | CLI exit |
| --- | --- | --- |
| Exact install under both rules | Passed | 0 |
| Command failed only under the other rule, or one rule failed and no cluster was requested | Changed · advisory | 0 |
| Requested cluster has resizing inactive or either activation is unknown | Incomplete · no confirmed match | 0 |
| Command failed under the observed rule or under both rules | Failed | 1 |
| Missing command, exit zero without matching bytes or setup failure | Incomplete | 2 |

If you require positive evidence in CI, check that the Action output `verify-status` is `passed`. An advisory or an unavailable cluster observation can return zero. A failure under both rules takes precedence over missing activation. A reference command failure alone never blocks the candidate. These observations cover the supplied upgrade commands. They do not verify app behavior, multisig execution or general cluster compatibility.

**PR review.** Use a trusted same-repo job after checkout with Agave already on `PATH`. The existing [report contract](#structured-report-contract-0txdraftreportv1) puts the result in the Draft review. Use a fresh report filename inside the workspace. Use `comment: false` for a job summary only. The standalone CLI also writes a GitHub step summary when no report path is set.

```yaml
- uses: 0sumTX/draft-preview@v1.14.4
  with:
    mode: verify
    so-path: larger.so
    report-path: runtime-report.json
    verify-cmd: >-
      node "$GITHUB_ACTION_PATH/cli.mjs" runtime old.so "$DRAFT_SO_PATH"
      --workflow "Release script" --test 'bash ci/release.sh'
      --workflow Dashboard --test 'bash ci/dashboard.sh' --cluster devnet
```

## When a test disappears

Draft flags these changes in the PR comment, job summary and a GitHub warning.

- **Tests removed or renamed** compares test declarations in the PR base and the checked-out merge commit. It works on the first push. Moving a test between supported files keeps the name. Renaming or skipping a test can hide its old name. Review the base file and line before deciding whether coverage was lost.
- **Focused tests** flags new filters such as `it.only` and `describe.only`. Check whether the runner skipped the rest of the suite. Draft also recognizes common Rust `#[ignore]` attributes, commented-out tests and literal `skip: true` options in JS/TS.
- **No longer tested** compares execution on earlier pushes of this PR. For example, Draft can still see `Withdraw` fail as expected while the successful withdrawal has disappeared. An inconclusive rerun keeps the warning as **Coverage still unconfirmed** until a complete run observes the missing outcome.

The reusable workflow checks out both parents automatically. For a custom PR checkout use `fetch-depth: 2` on the merge commit, or fetch enough history to find the merge base when checking out the head directly. Draft reads committed files under `working-directory`. It looks for common Rust `#[test]` and `#[tokio::test]` functions and direct `it` and `test` calls with literal names in JS/TS test files. It uses the existing checksum-pinned TypeScript parser for those files. Generated tests, changed assertions and duplicate names can escape detection. Missing Git history, more than 50 relevant files, blobs over 512 KiB or a parser error can make source comparison unavailable.

Runtime comparison requires [Surfpool](#run-existing-tests-on-surfpool) and a previous Draft comment on this PR for the same workflow, job, directory, binary path and mode. If you also verify events, keep both input paths the same. Draft tracks up to 64 named instruction and outcome pairs per review, plus program-wide success and rejection. Exceeding that limit across pushes keeps comparison incomplete for the rest of that review. A new PR starts fresh.

Draft reads Anchor-style labels from the PR program's own log frames. Without labels it can still distinguish success from rejection. If a missing label could explain a missing outcome, Draft reports an incomplete comparison. A call cannot prove which assertion exercised an instruction.

Coverage warnings set `coverage-warning=true` and turn otherwise passing verification into `incomplete`. If GitHub cannot read comment history, Surfpool verification is incomplete. If GitHub cannot save a comment, the job summary and outputs keep the computed verdict. A preview can still deploy. A failing check still blocks the upload. For a strict merge policy require `verify-status=passed` and `coverage-warning=false`.

## Run existing tests on Surfpool

Add one input under the preview job's `with` block. Use your existing local RPC test command.

```yaml
    with:
      surfpool-test: node tests/swap.mjs
```

Draft starts a fresh offline Surfpool 1.12.0 on the runner. It loads the exact upload bytes at the reserved devnet program ID, reads them back, runs the command, and checks the bytes again after success. A startup error, a nonzero exit or a byte mismatch stops the upload. The existing preview stays at its previous revision.

The PR and job summary separate the command result, byte checks and observed calls to the PR program ID. For example, a passing test can exercise both a valid swap and an expected rejection.

| Scope | Measured result |
| --- | --- |
| **Ran** | Test command passed on Surfpool · `Swap minimum` · 2/2 passed |
| **PR program** | 2 calls observed · 1 succeeded (118 CU) · 1 rejected (108 CU) |

**Program invocation unconfirmed** means Draft saw no completed call to this ID. **Only rejections observed** means every observed call to this ID failed. Both leave `verify-status=incomplete` even with a passing report. Expected rejection tests can still deploy a preview. Check that a success case uses `DRAFT_PROGRAM_ID`. A failed command or blocking report still takes priority.

Draft reads runtime logs from the local HTTP RPC during the test. For confirmed submissions it requests transaction history through version 1. It counts completed invocations, including nested calls, in `simulateTransaction`, failed preflights and confirmed `sendTransaction` results. It shows the highest observed compute units (CU) per call separately for successes and rejections. A parent call can include work done by other programs. Repeated simulations count separately. These measurements describe the local run only.

Coverage is limited to traffic through Draft's RPC. Draft forwards larger messages but skips tracing requests over 256 KiB and responses over 2 MiB. It checks up to 64 distinct submitted signatures at command exit. Missing logs, pending transactions, other transports and other RPC endpoints can leave calls unobserved. Tests can change the local environment. A call alone cannot establish what the test asserted.

For a PR comment that explains which case failed, add `report-path: target/draft-report.json` beside `surfpool-test` and have the test write a [Draft report](#structured-report-contract-0txdraftreportv1) to `DRAFT_REPORT_PATH`. Both inputs work in the reusable workflow.

- **Project settings.** In `working-directory/txtx.yml`, Draft reads `environments.localnet.rpc_api_url` or `svm_api_url` with Ruby's safe YAML loader. Use HTTP on `localhost` or `127.0.0.1`, port 1024–65534. The default is `127.0.0.1:8899`. Leave the port and the next WebSocket port available.
- **Your tests.** Point the client at `DRAFT_RPC_URL`, `ANCHOR_PROVIDER_URL` or `SOLANA_RPC_URL` and use `DRAFT_PROGRAM_ID`. Seed any accounts the test needs. Draft starts without a remote RPC, project Runbooks or signing configuration. It runs your command in the normal job environment with the same credential exclusions as `verify-cmd`. The command itself can still access the network. Avoid commands that start another validator or redeploy.
- **Workflow.** Use Linux x64, such as `ubuntu-24.04`. Choose either `surfpool-test` or `verify-cmd`. Both support `report-path` and the same build variables. Use the [custom workflow](#custom-workflow) to install project dependencies before the Draft step. For `mode: verify`, supply `so-path` and set the step's `DRAFT_PROGRAM_ID` environment variable to the program's public address. This mode skips the devnet lease and upload.

### Compute diagnosis

With `surfpool-test`, Draft shows the costliest observed successful call when it can add a name or a cost breakdown. Later pushes surface the biggest increase among matching calls, even if the suite's peak stays flat. When none increased, Draft shows the biggest drop. Unchanged totals and breakdowns stay out of the table.

| Scope | Measured result |
| --- | --- |
| **Compute** | `SwapYForX` · 1,620 → 1,941 CU (+321 CU vs `1111111`) · +3 log lines (est. +300 CU) |

In this example the runtime measured 321 additional CU. The three extra log lines suggest where to start looking. Rerun with the same account state and check which logs clients rely on before changing them. This observation never blocks deployment. Set a [report budget](#structured-report-contract-0txdraftreportv1) to block on an overrun.

- **Comparison.** The first passing run with eligible calls in the same PR comment sets the reference. Draft tracks up to 64 message keys per run. Each needs a unique successful top-level call to the PR program. Draft matches base64 legacy and v0 transactions by RPC method and serialized message, excluding signatures and recent blockhash. Repeats, changed addresses or inputs, and unsupported formats get no delta. Account contents, lookup table contents and execution context can differ.
- **Costs.** A direct cross-program invocation (CPI) includes its own children. Draft counts that cost once. If a child lacks a CU reading, the total is unknown. For the calling program's own `Program log:` lines, Draft estimates the larger of 100 CU and the UTF-8 message length per entry using the [Agave logging rules](https://github.com/anza-xyz/agave/blob/v4.3.2/syscalls/src/logging.rs) and [default costs](https://github.com/anza-xyz/agave/blob/v4.3.2/program-runtime/src/execution_budget.rs#L198-L210). The estimate excludes formatting, events emitted as `Program data:` and child logs. No source or syscall tracing runs.
- **Agent output.** `surfpool-diagnosis` is empty without a usable sample. Otherwise parse the JSON below. `name` requires a label. `cpi_cu` can be null. A first or unmatched run has only `current`. A missing delta means no comparison. The comment stores short message digests and measurements, never the packet or raw log text.

```json
{
  "current": { "name": "SwapYForX", "cu": 1941, "cpis": 0, "cpi_cu": 0, "logs": 3, "estimated_log_cu": 300 },
  "baseline": { "cu": 1620, "cpis": 0, "cpi_cu": 0, "logs": 0, "estimated_log_cu": 0 },
  "baseline_commit": "111111111111",
  "delta_cu": 321
}
```

### Account conflicts

Ten swaps on separate pools can all pass and use identical compute while their client starts requesting write access to the same account. Draft highlights new conflicts in the PR comment and job summary. Check the account in the compiled transaction, including any other instructions that use it. If the account only needs read access, correct the client and rerun the same tests.

Draft compares successful transactions from `surfpool-test` against the first eligible passing run in the same PR review. Two transactions conflict when both reference an account and at least one requests write access. Draft counts each pair once, including conflicts from a shared fee payer. If that payer already made a pair conflict, adding another shared write adds zero new conflicts for that pair.

- **Matching.** Draft compares unique transactions present in both runs. The RPC method, message version, payer, signers, account set, programs, instruction data and ordered account references must match. Draft resolves account indices to addresses before comparing permissions. A writable flag can reorder the address list. The [CU comparison](#compute-diagnosis) still requires matching permissions.
- **Account access unchecked.** Draft compares base64 legacy and v0 transactions with static addresses. A successful packet with a v1 prefix is counted separately. Draft can still compare the matched legacy and v0 pairs. For example, if 10 transactions match and the eleventh uses v1, the 45 pairs cover only the first 10. Draft does not infer account access or a compute delta for the v1 transaction.
- **Unchecked requests.** Match each number to the order Draft read `sendTransaction` and `simulateTransaction` requests, starting at 1. Both methods share the sequence, including requests for other programs. Draft lists up to 64 gaps in the review and writes any additional ones to the job log. A missing transaction status or missing logs leave the trace incomplete. Unconfirmed requests stay out of the successful transaction count.
- **Limits.** Other unreadable packets, address lookup tables, a partial trace, unavailable history or more than 64 successful transactions prevent comparison. Draft needs a prior baseline and at least two unique matches. Use distinct, stable test payers and pools to exercise independent swaps.
- **Meaning.** This advisory describes requested account access among observed transactions. It measures neither throughput nor confirmation time. It leaves verification and deployment decisions unchanged.

Check `surfpool-contention-skipped` for the number of observed successful transactions with unreadable account access. It includes v1 packets and is empty without a Surfpool run. A zero count alone does not establish a comparison. Parse `surfpool-contention` only when nonempty. Zero new conflicts means a comparison ran on the matched pairs. `new_conflicts` and `removed_conflicts` track individual pairs, so both can be positive even when the totals match. The optional `example` gives the one-based instruction and account positions of a shared account. The reference commit appears when available.

```json
{
  "matched_transactions": 10,
  "matched_pairs": 45,
  "baseline_conflicts": 0,
  "current_conflicts": 45,
  "new_conflicts": 45,
  "removed_conflicts": 0,
  "baseline_commit": "010101010101",
  "example": { "instruction": 1, "account": 2 }
}
```

## Custom toolchains and verifiers (Crust, Mollusk, Python, Lean)

Draft deploys any valid sBPF v3+ `.so` binary and runs your project's own verification tooling before upload. You do not need `install-sbf` or a Rust Cargo workspace.

```yaml
      - uses: 0sumTX/draft-preview@v1
        with:
          # Compile with your own toolchain (e.g., Crust sBPF v3 compiler)
          build-cmd: python3 -m crustcli compile programs/launchpad.crust --out target/deploy/launchpad.so
          so-path: target/deploy/launchpad.so
          # Run your own verifier before deploy; Draft exports DRAFT_SO_PATH, DRAFT_SO_SHA256, DRAFT_REPORT_PATH
          verify-cmd: python3 scripts/verify_launchpad.py --so "$DRAFT_SO_PATH" --report "$DRAFT_REPORT_PATH"
          report-path: target/draft-report.json
          # Optional: let reviewers simulate key instructions right from the PR comment
          idl-path: idl/launchpad.json
          examples: |
            Try buy (1 SOL) | ix=buy&amount_lamports=1000000000
            Try graduate | ix=graduate
```

If `verify-cmd` or `surfpool-test` exits nonzero, or the report indicates failure or a compute budget overrun, Draft **skips deployment** and fails the check. The PR comment includes any finding and reproduction command supplied in the report.

If the command exits nonzero and a report for the exact candidate explicitly says `incomplete`, Draft can show the missing input in the PR. The job still fails with `status=failed`. The output `verify-status=incomplete` tells you to restore the missing evidence and rerun. A failed assertion or exceeded budget still takes precedence.

Want offline verification only (for fork PRs, private code that must stay off devnet, or pre-deploy checks)? Set `mode: verify`. Draft runs `build-cmd`, `litesvm-check`, `verify-cmd`, and `report-path` with **zero devnet calls and zero secrets**, clearly reporting `Deployment: Skipped (offline verify mode)`.

### Can we reinstall the previous build?

Optionally set `rollback-receipt: target/nightly.json` alongside `so-path`. Supply a trusted Nightly `0tx.drill.receipt.v1` containing `0tx.exact_rollback.v1`. Draft reads it after `verify-cmd` in deploy or verify mode. A PR can supply arbitrary JSON. Review its provenance and independently confirm the referenced program and baseline before relying on the result.

The comment shows **Exact rollback blocked** when the supplied offline Loader-v3 test installed this candidate and rejected the prior sBPF v0–2 build under SIMD-0500. A successful restore describes code only. Missing, unreadable, inconsistent or mismatched evidence shows **Exact rollback unconfirmed**. Omit the input to hide the note. The note never changes the test verdict or blocks the preview. Draft makes no mainnet calls for this check and cannot establish current deployment, signing approvals, rent, or compatibility with accounts written after release.

### Structured report contract (`0tx.draft.report.v1`)

Have your existing test or verification script write JSON to `$DRAFT_REPORT_PATH` (up to 256 KiB, inside the workspace) to populate behavioral diffs, compute deltas, prior-finding fixes, findings, and reproduction commands in the PR comment:

```json
{
  "schema": "0tx.draft.report.v1",
  "suite": "launchpad-verify",
  "status": "passed",
  "headline": "All 12 launchpad invariants passed",
  "summary": "Bonding curve, fee split and graduation matched baseline.",
  "scope": "Crust verifier · LiteSVM · 0 skipped",
  "binary_sha256": "<64-char sha256 of the tested .so>",
  "checks": { "passed": 12, "failed": 0, "changed": 0, "skipped": 0, "total": 12 },
  "behavior": {
    "status": "matched",
    "summary": "All 12 cases matched baseline outcomes"
  },
  "compute": {
    "status": "improved",
    "baseline_cu": 7285,
    "candidate_cu": 1210,
    "max_delta_cu": -6075,
    "budget_cu": 2000
  },
  "reproduce": {
    "command": "python3 scripts/verify_launchpad.py --so target/deploy/launchpad.so"
  },
  "limitations": ["Local LiteSVM state only; no mainnet token settlement"]
}
```

- `status`: `passed` | `changed` | `failed` | `incomplete` | `skipped` (fail-closed: `checks.failed > 0`, `behavior.status == "failed"`, `compute.status == "over_budget"`, `compute.candidate_cu > compute.budget_cu`, `findings[].severity == "error"`, `previous_finding.status == "still_failing"`, or a non-zero `verify-cmd` exit overrides `passed` to `failed`; zero checks or skipped checks cannot pass cleanly; incomplete reports with changed cases remain `incomplete`; offline `verify` mode sets `status=verified` only when `verify-status=passed`).
- `binary_sha256` (optional): cross-checked against the exact candidate `.so` digest. A mismatch degrades the report to `incomplete` so a stale report can never mark a new binary verified or claim repair.
- **Contradictory evidence cannot prove a repair.** An otherwise passing report becomes `incomplete` and the prior finding stays open. Explicit changes still require review. Failures still block uploads. An incomplete report alone allows a devnet preview.
- `behavior.first_difference` describes the first difference with `case`, `expected`, `observed` and `impact`. A difference contradicts a `matched` result. For `unchecked` behavior, Draft shows the difference and marks verification `incomplete` unless a failure takes precedence.
- `compute.status` must agree with the measurements. For a reported pair, `improved` requires a lower candidate value. A changed pair or a nonzero per-case delta contradicts `unchanged`. A candidate measurement or delta contradicts `unmeasured`.
- Draft saves the original `compute.budget_cu` with an open budget finding. To resolve it, report a measured `compute.candidate_cu` at or below both the original and current budgets. If either budget or the measurement is missing, the finding stays open.
- Use a stable `suite` name. Draft tracks `vault/withdraw` and `vault-v2/withdraw` independently, including each original budget and commit. A repair requires a named suite matching the saved report finding. Older findings without a suite remain open because Draft cannot identify which suite ran.
- `compute.max_delta_cu` is the largest signed difference in CU (candidate minus baseline). When supplied, `compute.worst_case` should identify that same case. The percentage beside the CU pair compares the two reported values. Label any separate per-transaction statistic in the summary.
- `previous_finding`: `{ "status": "resolved" | "still_failing", "case", "commit" }` surfaces a resolved fix only when current matching candidate evidence and explicit case proof confirm the original failing check passed. Matching suite names, check counts, generic passing commands, or unrelated fixes do not clear a named finding, and unresolved findings are preserved across other failures, skips, and inconclusive runs.
- `findings`: up to 10 `{ "severity": "error" | "warn" | "info", "title", "detail" }` entries.

All fields are strictly validated and sanitized before rendering into GitHub Markdown.

## Let reviewers try examples directly from the PR

Set `idl-path` to publish an Anchor or Codama IDL (up to 512 KiB, inside the workspace, **public by default** even for private repositories). Add `examples` (up to 5 lines, `Label | query`) to place clickable prefilled links at the top of the PR comment:

- **Single-instruction IDL:** `Try 995 (accepts exact quote) | minimum_usdt=995` opens `#idl?minimum_usdt=995` with the simulator expanded and prefilled.
- **Multi-instruction IDL:** `Try buy (1 SOL) | ix=buy&amount_lamports=1000000000` opens the `buy` instruction simulator and prefills `amount_lamports`.

Examples are validated against the uploaded IDL's top-level `instructions`. If `idl-path` is missing or the IDL upload fails, broken `Try` links are never emitted. Keep secrets and private data out of IDLs and example links.

## LiteSVM execution & binary receipts

### Run locally

Start in the directory where `cargo test --locked` works. If the project's `Cargo.toml` is in `anchor/`, run `cd anchor` first. Use Node.js 20 or later and a Cargo workspace with one locked crates.io version of LiteSVM (`0.11`–`0.18+`). Build the program first if your tests expect a compiled binary.

```sh
npx @0tx/cli litesvm --strict
```

Draft runs your existing Cargo tests with a temporary copy of LiteSVM that records execution. The local check leaves the source and lockfile intact and uploads nothing. Your project's own build scripts and tests still run.

If a passing test accepted `AlreadyProcessed` before the program ran, check whether you meant to send a new transaction. In LiteSVM, call `svm.expire_blockhash()` before getting the next blockhash and signing again. Assert the specific program error you expect. For a deliberate duplicate, assert `TransactionError::AlreadyProcessed` directly.

| Exit | Meaning |
| --- | --- |
| `0` | Tests passed and nothing blocked the run. Check any observations. Without `--strict`, confirmed findings are advisory too. |
| `1` | Setup, compilation, tests or the check itself failed. |
| `2` | Strict mode found a blocking issue. With `--base`, existing findings alone do not block. |

To verify the exact build and save local evidence, replace the path with your program's binary. Compare a later run with the receipt from the base revision.

```sh
npx @0tx/cli litesvm --strict --so target/deploy/my_program.so --receipt base.json
npx @0tx/cli litesvm --strict --so target/deploy/my_program.so --base base.json
```

Moving an assertion within a test keeps the same finding when the file, test and error match. Draft can recognize a repaired duplicate when the retry invokes the same loaded program and directly asserts its specific custom error. If the check goes through a helper or several calls fail, review the changed error manually.

Pass Cargo arguments after `--`, for example `npx @0tx/cli litesvm --strict -- --offline` with cached dependencies. Without LiteSVM, `--manifest-only` can check Cargo test targets, but cannot trace transactions. A passing run covers the checks and calls observed in that run.

### Run in GitHub Actions

Set `litesvm-check: warn` or `strict` (default `off`). With a preview, the Action can upload the `0tx.litesvm.receipt.v1` receipt to the preview page (`#receipt-card`). The report includes these checks.

- **Loaded vs. invoked deploy binary:** hashes every loaded `.so` in `add_program` and checks whether the exact `so-path` binary was loaded and invoked (`loaded_and_invoked`, `loaded_not_invoked`, or `not_loaded`).
- **Confirmed issues vs. observations:** flags pre-program rejections behind bare `.is_err()` (such as `AlreadyProcessed`), uninvoked/unloaded deploy binaries, and CPI signer leaks in downgrade tests as **confirmed** issues; decodes custom program errors behind `.is_err()` and lists skipped feature-gated Cargo `[[test]]` targets as **observations**.
- With `litesvm-base`, Draft prioritizes introduced regressions and resolved findings. A prior finding tracked by test name stays open while that test still has an active finding.

| Mode | Behavior |
| --- | --- |
| `off` (default) | Skip LiteSVM instrumentation. |
| `warn` | Report confirmed issues and observations, upload receipt, and continue deployment. |
| `strict` | Stop before upload on confirmed issues (or introduced regressions with `litesvm-base`), update the PR comment with the finding, and fail the check. |

## Review RPC tests on a fork PR (`mode: check`)

For repositories that want automated source-only review of Solana Kit commitment-loop tests on **fork PRs**, keep a separate `pull_request_target` workflow that checks out only the trusted default branch and never runs fork code:

```yaml
name: Draft test review
on: pull_request_target
permissions:
  contents: read
  pull-requests: write
jobs:
  check:
    runs-on: ubuntu-24.04
    timeout-minutes: 3
    steps:
      - uses: 0sumTX/draft-preview@v1
        with:
          mode: check
```

Keep this privileged workflow strictly separate from build/deploy workflows. Draft reads changed JS/TS test files through the GitHub API as text, verifies the TypeScript 5.9.3 parser SHA-256, and updates its own dedicated comment (`<!-- 0tx-draft-test-check -->`). Run locally on a fork branch with `npx @0tx/cli check --base upstream/main --repo owner/fork`.

## What reviewers see

By default, Draft updates one comment on each push. Separate Surfpool jobs keep separate comments so they can run in parallel without overwriting each other's history. In verify mode with event checks, changing the source or reader path starts fresh history, including any combined Surfpool results. The first event verification after upgrading to v1.14.3 also starts a new thread. Check the earlier comment for unresolved findings.

**PR history unavailable.** When commenting is enabled on a PR, Draft checks the previous review before declaring success. An empty search is a normal first run. If the lookup times out, lacks permission, stops at the page limit or finds unreadable evidence, otherwise passing checks return `verify-status=incomplete`. Offline verification also returns `status=incomplete`. Draft leaves the original comment untouched. Restore read access or recover the original evidence and rerun. If only the comment update fails after a successful read, the job summary and outputs keep the computed verdict.

With `comment: false`, Draft evaluates the current run without looking up PR history. A history read failure does not change upload policy. Verification failures still block uploads and an incomplete review alone still allows a devnet preview.

**Finding history incomplete.** A comment keeps up to five distinct open findings. If a sixth would be lost, Draft keeps the first five and records the overflow. A failure still blocks the upload. Otherwise passing checks now give `verify-status=incomplete` and can still produce a devnet preview. Resolving the saved five, increasing the check count or reopening the PR cannot prove which other checks failed.

**Restoring verification requires a fresh review.** Recover every affected suite, case and original budget from trusted run logs. Rerun all affected checks on the exact candidate without skips. Confirm the expected behavior and measure each compute case against both its original and current limits. If any evidence is missing, keep the review incomplete. Once a maintainer has verified the full results, link them in a fresh PR for the same candidate and run the complete checks there. The new review can pass. The original comment keeps its warning because Draft cannot reconstruct omitted findings from a later report.

| Section | What reviewers and agents see |
| --- | --- |
| **Top actions** | Prefilled simulation examples appear first when available. Other controls, including **Try preview**, **Verify result** and **Replay**, move into **Build & lease details** in that case. |
| **Findings** | Prioritized numbered list (`P0 · Blocking`, `P1 · Review`, `P2 · Note`) shown only when real issues, behavioral diffs, compute breaches, or warnings occur |
| **Evidence** | Runtime comparisons lead with the installation result under each rule. Expand the command details for exit codes and hashes. Preview-only and matched event reviews also fold their evidence. Other checks show explicit **Ran**, **Changed**, **Verified** (on-chain ProgramData vs. upload-only vs. report binary hash match), and **Unchecked** scope on every run |
| **Copy this prompt into your coding agent** | Expand **Review with a coding agent** for the task and PR link when available. A failed check asks for diagnosis and a proposed fix. A passing check asks for independent review. The prompt requests no edits. |
| **Build & lease details** | Inspect the project replay command, workflow commit, PR head when different, and lease terms. Copy the program ID and full binary SHA-256 separately when available. |

## How long previews last

Draft has a [500-lease ceiling](https://0tx.io/draft/v1/info). Small GitHub Action previews use reserved slots first, then share the remaining pool. Each reservation needs available devnet rent. The term starts at reservation.

| Reservation | Initial term | Active per IP | New IDs per IP in 24 hours | Pool |
| --- | --- | --- | --- | --- |
| Action with a cap up to 192 KiB | 7 days | 10 | 20 | 400 reserved slots first, then 100 shared |
| Action with a larger cap | 7 days | 5 | 20 | 100 shared |
| Direct CLI, API or MCP with a cap up to 64 KiB | 7 days | 2 | 4 | 100 shared |
| Direct CLI, API or MCP with a larger cap | 1 day, up to 7 with activity | 2 | 4 | 100 shared |

Draft checks the same IP counters against the incoming request’s limits. Closing an ID frees an active slot and still counts toward the rolling 24-hour limit. Hourly cleanup can reclaim IDs with zero completed uploads after 72 hours for the Action or one hour for direct clients.

Larger direct leases start at one day. Two successful devnet transactions invoking the program at least an hour apart during that day automatically extend it to seven days total from reservation. Draft checks hourly. Read `expires_at` for the current deadline. The next CLI deploy shows the extension when it refreshes your saved expiry, even if the binary is unchanged.

**The requested cap determines priority.** For a week on a direct deployment, reserve with `--max-bytes 65536` in the CLI or `{"max_bytes":65536}` in the API. Direct reservations always use shared slots. One-off prebuilt uploads use the file size automatically. Automatic builds measure the program before reserving and choose the first cap that fits (192 KiB, 512 KiB or 2 MiB). Custom source builds and reusable prebuilt previews default to 512 KiB. Set `max-bytes: 196608` before reserving if the program and later upgrades fit in 192 KiB. For larger builds request up to `max-bytes: 2097152` (2 MiB). An existing ID keeps its cap.

### Renew a PR preview

A deployed free Action preview can renew twice, each time in the last 72 hours before expiry. Each renewal adds seven days to the booked expiry. Direct free leases cannot renew manually. The default workflow automatically requests one renewal on a successful update in that window. There is no background timer. The standalone Action requires `auto-renew: true` and a saved lease via OIDC or `lease-key`.

For manual renewal with the [custom workflow](#custom-workflow), use `mode: extend` on the same PR with the original workflow identity or `lease-key`. This requires the encrypted artifact saved at deployment. The Action reports the new deadline in the job summary and outputs, leaving the build and review comment alone. The next deployment refreshes the comment. If Draft refuses a renewal, the step fails without reserving another ID.

To let a maintainer request a renewal by applying the `draft-extend` label, add `labeled` to the custom workflow’s `pull_request.types`. Keep the same-repo and Dependabot checks. Replace the preview job’s `if` with this condition so unrelated labels do nothing.

```yaml
if: >-
  github.event.pull_request.head.repo.full_name == github.repository &&
  github.event.pull_request.user.login != 'dependabot[bot]' &&
  (github.event.action != 'labeled' || github.event.label.name == 'draft-extend')
```

Add this line under the Action’s `with`. Remove and reapply the label to request the second renewal when its window opens.

```yaml
mode: ${{ github.event.action == 'labeled' && 'extend' || 'auto' }}
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `so-path` | Custom builds | automatic | Path to compiled sBPF v3+ `.so` binary (relative to `working-directory` or absolute). |
| `event-source` | No | `""` | Candidate Anchor events Rust file or freshly generated IDL, up to 512 KiB inside the workspace. Requires `reader-idl`. |
| `reader-idl` | No | `""` | Consumer Anchor IDL JSON, up to 512 KiB inside the workspace. Requires `event-source`. |
| `idl-path` | No | `""` | Anchor or Codama IDL JSON to publish after deployment (up to 512 KiB, public by default). |
| `examples` | No | `""` | Up to 5 newline-separated `Label \| query` prefilled simulation examples (requires `idl-path`). |
| `build-cmd` | No | `""` | Shell command to build after reserving `DRAFT_PROGRAM_ID`. |
| `verify-cmd` | No | `""` | Shell command to run your project's own tests, replay, or verifier before upload. |
| `surfpool-test` | No | `""` | [Run a test command on a fresh offline Surfpool](#run-existing-tests-on-surfpool) before upload. Also supported in the reusable workflow. |
| `report-path` | No | `""` | Path (relative to `working-directory`) to a `0tx.draft.report.v1` JSON report (up to 256 KiB). |
| `rollback-receipt` | No | `""` | Path inside the workspace to a Nightly Drill receipt, up to 256 KiB. Adds an independent, advisory offline reinstall result. |
| `litesvm-check` | No | `off` | Run locked crates.io LiteSVM (`0.11`–`0.18+`) tests (`off`, `warn`, or `strict`) and upload receipt. |
| `litesvm-receipt` | No | `""` | Optional path (relative to `working-directory`) to save the `0tx.litesvm.receipt.v1` JSON receipt. |
| `litesvm-base` | No | `""` | Optional path to a baseline LiteSVM receipt JSON for PR regression comparison. |
| `install-sbf` | No | `auto` | On for automatic builds. Set `true` to install and cache `cargo-build-sbf` and platform tools `v1.56` on Linux x64. |
| `working-directory` | No | `.` | Working directory for `build-cmd`, `verify-cmd`, `surfpool-test`, `so-path`, `idl-path`, `report-path` and `rollback-receipt`. |
| `max-bytes` | No | automatic | Automatic builds select 192 KiB, 512 KiB or 2 MiB. One-off prebuilt uploads use the file size. Custom source builds and reusable prebuilt previews default to 512 KiB. |
| `pad-to-max-bytes` | No | `false` | Zero-pad `.so` up to `max-bytes` so small upgrades avoid devnet data extension. |
| `expected-sha256` | No | `""` | Expected 64-char SHA-256 of the final upload bytes (including padding). |
| `lease-key` | No | `""` | Optional 16+ character secret overriding GitHub OIDC for encrypted lease persistence. |
| `auto-renew` | No | `false` | Attempt one available free renewal on a successful persistent PR run in its renewal window. |
| `mode` | No | `auto` | `auto` (close on PR close, else deploy), `deploy`, `verify` (offline only), `extend` (renew a saved PR preview), `close`, or `check` (fork source review). |
| `comment` | No | `true` | Post/update the sticky PR comment (`pull-requests: write`). |
| `github-token` | No | `${{ github.token }}` | Token for PR comments, PR file reads in `check` mode, and encrypted lease artifact restore. |
| `app-slug` | No | `github-actions` | GitHub App slug for matching comments in `check` mode when using an app installation token. |
| `api-url` | No | `https://0tx.io` | Override 0tx API base URL. |

## Outputs

The direct Action returns `event-layout` as JSON with `status` (`matched`, `mismatch`, `incomplete`), `compared`, `total` and, where available, the first difference (`path`, `reason`, `program`, `reader`, `programBytes`, `readerBytes`). The output is empty when the check did not run. Other checks also contribute to `verify-status`.

`lease-id`, `program-id`, `preview-url`, `explorer-url`, `receipt-url`, `deploy-tx-url`, `deploy-kind`, `binary-sha256`, `upload-verification`, `onchain-verified`, `litesvm-status`, `verify-status`, `coverage-warning`, `surfpool-invocations`, `surfpool-max-cu`, `surfpool-diagnosis`, `surfpool-contention`, `surfpool-contention-skipped`, `expires-at`, `free-extensions-remaining`, `next-extension-at`, `status`, `recovered-sol`.

The reusable workflow exposes `verify-status`, `coverage-warning`, `surfpool-invocations`, `surfpool-max-cu`, [`surfpool-diagnosis`](#compute-diagnosis), [`surfpool-contention`](#account-conflicts) and `surfpool-contention-skipped`. Check the conflict outputs separately from test coverage. Baseline data may be unavailable. The invocation count is zero when a command ran without an observed call and empty when it never ran. The maximum is the highest measured CU for a single call, including rejections. It stays empty when no CU reading is available.

After deployment or renewal, `expires-at` is the live deadline. `free-extensions-remaining` includes zero when exhausted. `next-extension-at` is the ISO-8601 time from which renewal is available. These values describe the lease. A standalone run needs GitHub OIDC or an explicit `lease-key` to save a preview for renewal. Missing renewal data leaves the corresponding outputs empty. A successful `mode: extend` returns `status: extended`.

For deployment costs, compare `binary-bytes` (including `padding-bytes`) with `lease-max-bytes` (upload ceiling) and `onchain-bytes` (verified program capacity, excluding loader metadata). Fresh deployments allocate the upload size. An upgrade can retain additional space. `rent-fronted-sol` estimates devnet rent from the uploaded size. `recovered-sol` reports rent returned on close.

## One-command CLI (zero npm dependencies, Node >= 20)

```sh
# Check this Git checkout without running its code
npx @0tx/cli

# Deploy or upgrade in place (saves lease credential to .draft-lease.json)
npx @0tx/cli deploy target/deploy/my_program.so --build "cargo build-sbf --tools-version v1.56 --arch v3"

# Verify live on-chain devnet ProgramData SHA-256 against the active lease
npx @0tx/cli verify

# Host Anchor/Codama IDL or LiteSVM receipt on the preview page
npx @0tx/cli idl target/idl/my_program.json
npx @0tx/cli receipt target/receipt.json

# Run LiteSVM execution & binary check locally
npx @0tx/cli litesvm --strict --so target/deploy/my_program.so --receipt receipt.json

# Request one devnet drip for a deployed lease, subject to Drip limits
npx @0tx/cli fund-tester <devnet-wallet-address>

# Close early to reclaim rent
npx @0tx/cli close

# Only for an eligible Action lease with its own credential file
npx @0tx/cli extend --lease /path/to/action-lease.json
```

## Project analytics

On reservations and uploads to https://0tx.io the Action sends `X-Draft-Project` only when GitHub identifies the repository as public and supplies the required fields. Optional project metadata for internal usage counts. The Action omits this header for private, internal and unknown repository visibility. Format is numeric repository ID, PR number (0 if absent) and 40-character Git SHA separated by colons, with an optional :demo suffix. Draft stores pseudonymous tags. This header grants no access or priority. Private reports include unlisted and PIN-protected leases. Draft counts capacity, rent and IP-limit refusals by attempt.

## Security and upload integrity

- **Isolated secrets & OIDC tokens.** Draft removes `GH_TOKEN`, `GITHUB_TOKEN`, `LEASE_KEY`, `LEASE_FILE`, `LEASE_ENC_FILE`, `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` from the environment of `build-cmd`, `verify-cmd`, `surfpool-test` and `litesvm-check`.
- **Same-repo lease protection:** encrypted lease artifacts (`AES-256-GCM`) are only restored from the same repository (`head_repository_id == GITHUB_REPOSITORY_ID`) and scrubbed in an `if: always()` step. Keep `lease-key` off untrusted fork workflows.
- **Digest & on-chain checks:** uploads send `X-Expected-Sha256`, validate `X-Verified-Sha256` (`server-verified`), poll until `deployed` with matching `binary_sha256`, and query `/draft/v1/programs/:id/verify` to confirm live devnet `ProgramData` bytes. A digest mismatch fails closed without automatic retry.
- **Verification scope:** upload and on-chain byte checks confirm byte identity. They do not establish source provenance or full protocol correctness.

## Install as an Agent Skill

```sh
npx skills add 0sumTX/draft-preview
```

## Examples

- [**PR #7 · Double fee**](https://github.com/0sumTX/draft-preview-demo/pull/7#issuecomment-8009121220) — All five unit tests passed. Draft replayed a simulated 1,000 USDC swap and showed the trader’s payout drop from 995 to 990 USDT. A one-line fix restored the 995 USDT payout.
- [**PR #6 · Swap minimum**](https://github.com/0sumTX/draft-preview-demo/pull/6#issuecomment-8008450906) — In this separate demo, a minimum of 995 passes and 996 returns `BelowMinimum`. No wallet required.
- **In-place upgrade & rent recovery:** [PR #1](https://github.com/0sumTX/draft-preview-demo/pull/1) — deployed, upgraded on the same Program ID, and reclaimed `0.084823075` devnet SOL on close.
- **Prefilled Rootbit preview:** [PR #5](https://github.com/0sumTX/draft-preview-demo/pull/5) — fixed-quote simulation built with Rootbit.
