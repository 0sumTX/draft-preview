# Draft note to @0sumTX (not sent)

The first version of this note proposed an `X-Expected-Sha256` header. 0tx.io/draft already implements it, so that proposal is withdrawn. This is the replacement.

## Short version (fits one X post)

@0sumTX shipped a Pinocchio program to devnet via 0tx.io/draft with 0 SOL, first try. Tried X-Expected-Sha256 too: wrong hash gets 422 sha256_mismatch, echo on success, upgrade in place worked. Our draft-preview fork now reports which hash check ran: <link>

## Longer version (DM or reply)

Hey, we used 0tx.io/draft to put a small Pinocchio program on devnet with no SOL, then upgraded it in place. Preview: https://0tx.io/draft/p/Hy2UTS9mQq6AySLEwqVygAApiSTsgXdo9PnMhCLz3Qkq

We tested the digest lock live: a wrong hash returned 422 `sha256_mismatch` with `expected`, `actual` and `bytes` and queued nothing, a malformed one returned 400 `invalid_expected_sha256`, and a correct one echoed `X-Verified-Sha256` on the 202. `binary_sha256` in status matched our local ELF hash.

One small thing: our client only counts the echo as verification, so it stays correct against servers that ignore the header. If an `/info` flag advertised support, clients could skip that guess.

Fork with the client change and a short spec: <link>. Happy to test anything you want exercised.
