#!/usr/bin/env bash
# Both paths install the same build on Draft's disposable local validator.
set -euo pipefail
[[ "$DRAFT_RPC_URL" =~ ^http://127\.0\.0\.1:[0-9]+$ ]]
client=(solana -u "$DRAFT_RPC_URL" -k "$ANCHOR_WALLET")
if [[ ${1:-} == extend ]]; then
  growth=$(( $(wc -c < "$DRAFT_SO_PATH") - $(wc -c < target/small/draft_hello.so) ))
  "${client[@]}" program extend "$DRAFT_PROGRAM_ID" "$growth"
fi
"${client[@]}" program deploy "$DRAFT_SO_PATH" --program-id "$DRAFT_PROGRAM_ID" --use-rpc
