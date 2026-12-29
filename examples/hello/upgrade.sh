#!/usr/bin/env bash
# Both paths install the same build on Draft's disposable local validator.
set -euo pipefail
[[ "$DRAFT_RPC_URL" =~ ^http://127\.0\.0\.1:[0-9]+$ ]]
cli=solana
if [[ ${1:-} == previous ]]; then
  cli=solana-4.4.2
  shift
elif [[ ${1:-} == 4.3.2 ]]; then
  cli=solana-4.3.2
  shift
fi
client=("$cli" -u "$DRAFT_RPC_URL" -k "$ANCHOR_WALLET")
if [[ ${1:-} == extend ]]; then
  shift
  growth=$(( $(wc -c < "$DRAFT_SO_PATH") - $(wc -c < target/small/draft_hello.so) ))
  "${client[@]}" program extend "$DRAFT_PROGRAM_ID" "$growth"
fi
"${client[@]}" program deploy "$DRAFT_SO_PATH" --program-id "$DRAFT_PROGRAM_ID" --use-rpc "$@"
