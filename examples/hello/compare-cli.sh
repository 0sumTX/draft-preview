#!/usr/bin/env bash
# Hold the validator and the two programs fixed. Only the deploy client or its flag changes.
set -euo pipefail
cd "$(dirname "$0")"
solana-4.4.2 --version | grep -E ' 4\.4\.2( |$)'
solana --version | grep -E ' 4\.5\.2( |$)'
solana-test-validator --version | grep -E ' 4\.5\.2( |$)'
node ../../cli.mjs runtime target/small/draft_hello.so target/big/draft_hello.so \
  --workflow "Solana CLI 4.4.2" --test 'bash upgrade.sh previous' \
  --workflow "4.4.2 --no-auto-extend" --test 'bash upgrade.sh previous --no-auto-extend' \
  --workflow "Solana CLI 4.5.2" --test 'bash upgrade.sh' --balance-sol 5
