# CLAWD Proof Before Deployment

This fork integrates the verified Lean Solana Client action at `52b2f72502d4a709e5e02dad90941e2196b8536e` and the CLAWD action suite at `1d058e6f0c0fe487fefccecde1c3c87ad0375b4c`. The existing 0tx deployment action remains a separate operation.

## Reusable verification-only action

After merging, pin the reviewed fork commit in place of RELEASE_SHA:

```yaml
- uses: Solizardking/draft-preview/clawd-verify@RELEASE_SHA
  id: proof
  with:
    proof-files: formal/YourProgram.lean
    artifact-path: target/deploy/my_program.so
    expected-sha256: ${{ steps.trusted_build.outputs.sha256 }}
    native-fixtures: 'true'
```

Caller checks out source first with read-only permissions, no secrets, on an isolated Linux x86-64 runner. The source files must be standalone Lean. Lean elaboration can execute code; do not use privileged PR workflows. The action snapshots exact artifact and proof bytes before and after Lean checks; records the checkout commit, source digests, artifact digest, client pin, toolchain and run metadata. An optional caller-provided digest must match before checking. The digest must come from a trusted external source if it is to establish independent identity. Receipt is unsigned and does not establish that proofs describe the binary, reproducibility, chain identity, AXIOM/HADES certification or permission to deploy. Custom axioms need separate audit. Do not treat untrusted runner outputs as authorization.

The workflow runs a synthetic fixture test and mismatch rejection automatically. The optional manual build example invokes the existing CLAWD install-solana-verify and verified-build actions using their pinned image mapping. It produces build evidence, not a two-build reproducibility proof. No deployment, RPC writes, funding or signer actions are invoked. The original upstream deployment action accepts expected-sha256; if later explicitly authorized, pass the independently reviewed digest of exact final upload bytes (disable padding or bind padded bytes). Its service echo is not independent on-chain evidence.

## Licensing

Upstream MIT license and previous grants are preserved. New integration code is contributed under the repository's current MIT license; this does not import or license any separately proprietary CLAWD implementation. The unrelated closed npm candidate is not merged here.

## Two-build evidence candidate

After merging, manually dispatch `clawd-reproducible-build.yml` on the reviewed main commit. Two separate hosted runner jobs build the same locked source revision with the configured pinned verified-build image and no solana-verify executable cache. The comparison job rehashes and byte-compares both ELF files, checks source/run/config metadata, and passes the agreed hash to the existing Lean receipt action. Download `clawd-two-build-evidence` only from a successful run. A match is observed reproducibility under this specific configuration, not independent human review, full compiler correctness, or permission to deploy. The existing example devnet preview workflow is separate and unchanged. No automatic deployment is part of this workflow.

```sh
gh workflow run clawd-reproducible-build.yml --repo Solizardking/draft-preview --ref main
```
