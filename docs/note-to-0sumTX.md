# Draft note to @0sumTX (not sent)

## Short version (fits one X post)

@0sumTX shipped a Pinocchio program to devnet via 0tx.io/draft with 0 SOL, first try. Your binary_sha256 matched our local ELF hash exactly. Idea: optional X-Expected-Sha256 on the upload PUT, so a mismatch is rejected before buffer writes. Spec: <link>

## Longer version (DM or reply)

Hey, we used 0tx.io/draft today to put a small Pinocchio program on devnet with no SOL. It reserved, built, uploaded and deployed in one pass. Preview: https://0tx.io/draft/p/Hy2UTS9mQq6AySLEwqVygAApiSTsgXdo9PnMhCLz3Qkq

Our pipeline builds each program twice, compares the ELF hashes and records the hash in a receipt. Your status endpoint already exposes `binary_sha256`, and it matched ours (`fe72e088…2983`). So the after-the-fact check works today.

One small proposal: an optional `X-Expected-Sha256` header on `PUT /draft/v1/programs/:id`.

- Hash the body before any buffer write. Reject a mismatch with 4xx and consume no upload slot.
- Echo `X-Verified-Sha256` on the 202, so a client can tell "verified" from "header ignored".
- Without the header, nothing changes, so it is backwards compatible.

Spec with error codes and test vectors: <link>. Happy to send a client-side check or test against it if useful.
