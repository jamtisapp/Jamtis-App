#!/bin/bash
# Deploy mcp-vault to mainnet. Reads the RPC URL from .env without printing it.
# --max-len 64000 reserves ~21 KB of room for future upgrades within the 0.6 SOL budget.
set -e
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
ROOT=/mnt/c/Users/shies/Documents/CodeProjects/monerochan-launchpad
KEY="$HOME/.config/solana/monerochanpad-deployer.json"
RPC=$(grep -E '^SOLANA_RPC_URL=' "$ROOT/.env" | head -1 | cut -d= -f2- | tr -d '\r')
[ -n "$RPC" ] || { echo "no SOLANA_RPC_URL in .env"; exit 1; }
echo "deployer $(solana-keygen pubkey $KEY), balance $(solana balance -k $KEY -u "$RPC")"
solana program deploy "$ROOT/target/deploy/mcp_vault.so" \
  --program-id "$ROOT/target/deploy/mcp_vault-keypair.json" \
  --keypair "$KEY" --upgrade-authority "$KEY" \
  --max-len 64000 --with-compute-unit-price 20000 \
  -u "$RPC" 2>&1 | grep -vE 'api-key' | tail -8
echo "--- on chain:"
solana program show 3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4 -u "$RPC" 2>&1 | grep -vE 'api-key'
echo "balance after: $(solana balance -k $KEY -u "$RPC")"