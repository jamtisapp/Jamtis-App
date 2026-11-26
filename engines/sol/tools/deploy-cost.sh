#!/bin/bash
# Exact SOL needed to deploy the vault at its current size, with no upgrade headroom.
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
ROOT=/mnt/c/Users/shies/Documents/CodeProjects/monerochan-launchpad
SIZE=$(stat -c %s $ROOT/target/deploy/mcp_vault.so)
rent() { solana rent "$1" -u mainnet-beta --lamports 2>/dev/null | awk '/Rent-exempt minimum/ {print $3}'; }
BUF=$(rent $((SIZE + 37)))
PD=$(rent $((SIZE + 45)))
PROG=$(rent 36)
echo "binary $SIZE bytes"
echo "buffer      $BUF"
echo "programdata $PD"
echo "program     $PROG"
TOTAL=$((BUF + PD + PROG))
echo "peak lamports $TOTAL  (= $(echo "scale=6; $TOTAL/1000000000" | bc) SOL) plus transaction fees"
echo "deployer balance $(solana balance 5eab3STwMcvdBhbCkkWu3Eshydi5F6zjG6qyDVeSSFSJ -u mainnet-beta --lamports)"