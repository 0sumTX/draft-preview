# `X-Expected-Sha256`: upload integrity for program deploys

Draft 0.1, 2026-12-15. The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## Purpose

A client that uploads a program binary (an sBPF `.so`) to a deploy service says, in one header, which bytes it means to deploy. The service refuses the upload before any irreversible work if the body does not match. After the deploy, anyone can check the same hash against the chain.

The hash is the one a reproducible-build pipeline already records: plain `sha256sum` of the ELF file. Build receipts, upload checks and on-chain checks all compare one value.

Out of scope: who built the binary (provenance), signatures, and payment. The header gives integrity only.

## 1. Request header

```
X-Expected-Sha256: <64 hex characters>
```

- The value is the SHA-256 of the exact request body octets, hex-encoded. Servers MUST accept upper or lower case and MUST compare case-insensitively. Clients SHOULD send lower case.
- Whitespace around the value is ignored. Anything else, such as a `sha256:` prefix, base64, or a length other than 64, is malformed.
- The header applies to uploads of raw binary bodies (`Content-Type: application/octet-stream`). On a request without a body it MUST be ignored.
- The header is optional. Without it the upload behaves exactly as it does today.
- The body MUST be sent with identity encoding. A server that receives `Content-Encoding` other than `identity` together with this header MUST reject the request (§3), because the hash covers the bytes that will be deployed, not a compressed form of them.

## 2. Server behaviour

When the header is present and well formed, the server:

1. MUST compute SHA-256 over the complete received body before it reserves a buffer, fronts rent, consumes an upload slot, settles a payment, or queues a deploy.
2. MUST reject the request on mismatch (§3). A rejected upload MUST NOT consume an upload slot or change the deployed program.
3. On success, MUST echo the verified value in the response:
   ```
   X-Verified-Sha256: <lower-case hex>
   ```
   The echo is how a client tells "verified" apart from "header ignored by a server that does not know it".
4. SHOULD record the value with the deploy and expose it as `binary_sha256` in the status resource. It MUST equal the hash of the bytes actually written to the chain.
5. If the service resumes partial buffer writes across retries, it MUST key the resume on the expected hash. A retry with a different hash MUST discard the partial buffer and start again.

A server MAY advertise support in its public info resource, for example:

```json
{ "upload_verification": { "expected_sha256_header": true } }
```

## 3. Errors

Error bodies follow the service's existing JSON shape (`error`, `message`, `docs`).

| HTTP | `error` | When |
|---|---|---|
| 400 | `invalid_expected_sha256` | The header is malformed (§1). |
| 400 | `unsupported_content_encoding` | Non-identity `Content-Encoding` was sent with the header. |
| 422 | `sha256_mismatch` | The body is well formed but its hash differs. The response MUST include `expected` and `actual` (both lower-case hex) and `bytes` (body length). |

A service whose error table already uses 400 for every body problem MAY return 400 `sha256_mismatch` instead of 422. Clients MUST treat either as the same error.

## 4. Client behaviour

1. Compute the hash from the file that will be sent, not from a value carried over from an earlier step. If the CI receipt for the build records a hash, compare it with the file's hash before uploading and stop on a difference.
2. Send the header.
3. If the response carries `X-Verified-Sha256` equal to the expected value, the upload was verified by the server.
4. If the echo is missing, the server did not verify. The client MUST NOT report the upload as verified. It MUST fall back to step 5 and SHOULD say that it did.
5. After deploy, read the status resource and compare `binary_sha256`. Where it can reach an RPC node, the client SHOULD also run the chain check in §5. That is the only check that does not trust the service.
6. On any mismatch after deploy, the client SHOULD stop, report both hashes, and offer to close or roll back the lease. It MUST NOT retry silently.

## 5. Chain check

For a program deployed with the upgradeable BPF loader (`BPFLoaderUpgradeab1e11111111111111111111111`):

1. Read the program account. Its data names the programdata account.
2. Read the programdata account. Its first 45 bytes are the loader header: a 4-byte state tag, an 8-byte slot, and a 1-byte option tag followed by a 32-byte upgrade authority.
3. Take the `n` bytes after the header, where `n` is the uploaded body length. The account can be longer than `n` because a deploy may reserve room for upgrades.
4. SHA-256 of those `n` bytes MUST equal the expected value.

Other loaders, such as loader-v4, use a different header layout. An implementation MUST read the loader that owns the account and use that loader's header size. Nothing here has been run against a devnet RPC node yet. Test §5 before relying on it.

## 6. Security notes

- The hash proves integrity, not authorship. The upload is still authenticated by the service's own credential (for 0tx.io/draft, the lease secret). Provenance comes from the build receipt: commit, toolchain, ELF hash.
- The echo and `binary_sha256` are reported by the same service that deployed the program. A client that does not trust the service MUST rely on §5.
- Replaying a request with the same body and hash is harmless. It is an ordinary re-upload under the service's existing rules.

## 7. Test vectors

| Input | SHA-256 |
|---|---|
| ASCII `abc` (3 bytes) | `ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad` |
| `p_agent_registry.so`, built for `Hy2UTS9mQq6AySLEwqVygAApiSTsgXdo9PnMhCLz3Qkq` (4,360 bytes, sBPF v3) | `fe72e08869018f512fd75c41583b599fb9ea9a915e06d4cb347db91f51652983` |

The second vector is the binary deployed through 0tx.io/draft on 2026-12-15 (lease `drf_551aacf00ba1b6f4`, expires 2026-12-22). 0tx's status resource reported the same `binary_sha256`, checked after the fact without the header.

## 8. Example

```sh
SO=target/deploy/p_agent_registry.so
HASH=$(sha256sum "$SO" | cut -d' ' -f1)
curl -sS -D - -X PUT "https://<service>/v1/programs/<lease_id>" \
  -H "Authorization: Bearer $LEASE_SECRET" \
  -H "Content-Type: application/octet-stream" \
  -H "X-Expected-Sha256: $HASH" \
  --data-binary @"$SO"
# verified:  202 Accepted + X-Verified-Sha256: <HASH>
# ignored:   202 Accepted, no echo -> fall back to §4.5
# mismatch:  422 {"error":"sha256_mismatch","expected":"...","actual":"...","bytes":4360}
```

0tx.io/draft implements this header and documents it in its `llms.txt` (checked 2026-12-15: 422 `sha256_mismatch` with `expected`, `actual`, `bytes`; 400 `invalid_expected_sha256`; `X-Verified-Sha256` echoed on 202). The example above uses a placeholder host.

## 9. Relation to RFC 9530

RFC 9530 defines `Content-Digest`, for example `Content-Digest: sha-256=:<base64>:`. A server MAY accept it as an equivalent of this header. This spec uses a separate hex header because build receipts, `sha256sum`, explorers and CI logs all print hex, so every check in the pipeline compares the same string.

## Open points

These were written without the Stage 5 devnet broker spec or the existing `X-Expected-Sha256` code in view. Check each against them:

- The mismatch status code (422, or 400 to match an existing table).
- Whether an echo header already exists under another name.
- Whether the broker deploys with the upgradeable loader or loader-v4. That decides the header offset in §5.
- Whether the hash should also be bound into the reserve step, so a lease can only ever accept one hash. That is stricter and suits receipted deploys rather than iteration.
