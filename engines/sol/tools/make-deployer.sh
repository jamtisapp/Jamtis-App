#!/bin/bash
# Create the Monerochanpad deployer keypair on this machine only.
# --silent keeps the seed phrase off the terminal, so it never lands in a log or chat.
# Refuses to overwrite an existing key, so a re-run can never destroy a funded wallet.
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
KEY="$HOME/.config/solana/monerochanpad-deployer.json"
mkdir -p "$(dirname "$KEY")"
if [ -f "$KEY" ]; then
  echo "EXISTS (not overwritten)"
else
  solana-keygen new --no-bip39-passphrase --silent -o "$KEY" >/dev/null 2>&1
  chmod 600 "$KEY"
  echo "CREATED"
fi
echo "path: $KEY"
echo "address: $(solana-keygen pubkey "$KEY")"
echo "balance: $(solana balance "$(solana-keygen pubkey "$KEY")" -u mainnet-beta 2>&1)"