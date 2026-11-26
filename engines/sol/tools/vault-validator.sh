#!/bin/bash
# Throwaway local validator with the vault loaded as an UPGRADEABLE program, so
# init's upgrade-authority check runs exactly as it will on mainnet.
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
ROOT=/mnt/c/Users/shies/Documents/CodeProjects/monerochan-launchpad
PID=$(solana-keygen pubkey $ROOT/target/deploy/mcp_vault-keypair.json)
AUTH_KEY=$ROOT/target/test-upgrade-authority.json
[ -f "$AUTH_KEY" ] || solana-keygen new --no-bip39-passphrase --silent -o "$AUTH_KEY" >/dev/null
AUTH=$(solana-keygen pubkey "$AUTH_KEY")
pkill -f solana-test-validator 2>/dev/null; sleep 1
rm -rf /tmp/mcp-ledger
nohup solana-test-validator --reset --quiet --ledger /tmp/mcp-ledger \
  --upgradeable-program $PID $ROOT/target/deploy/mcp_vault.so $AUTH \
  --rpc-port 8899 > /tmp/mcp-validator.log 2>&1 &
for i in $(seq 1 40); do
  if solana -u http://127.0.0.1:8899 cluster-version >/dev/null 2>&1; then echo "validator up, program $PID, upgrade authority $AUTH"; exit 0; fi
  sleep 1
done
echo "validator failed"; tail -20 /tmp/mcp-validator.log