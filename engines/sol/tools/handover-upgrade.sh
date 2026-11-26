#!/bin/bash
# Hand the program's upgrade authority to the Squads multisig vault.
# The vault is a PDA and cannot sign, so the new-authority signer check is skipped;
# the address was proven to be vault #0 of Squads multisig BfhaqGQ… (2 of 3) first.
set -e
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
ROOT=/mnt/c/Users/shies/Documents/CodeProjects/monerochan-launchpad
KEY="$HOME/.config/solana/monerochanpad-deployer.json"
RPC=$(grep -E '^SOLANA_RPC_URL=' "$ROOT/.env" | head -1 | cut -d= -f2- | tr -d '\r')
solana program set-upgrade-authority 3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4 \
  --upgrade-authority "$KEY" \
  --new-upgrade-authority Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17 \
  --skip-new-upgrade-authority-signer-check \
  --keypair "$KEY" -u "$RPC" 2>&1 | grep -v api-key
echo "--- on chain:"
solana program show 3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4 -u "$RPC" 2>&1 | grep -E 'Authority|Program Id'