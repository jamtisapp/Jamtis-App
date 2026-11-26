# Independent witness node package

Purpose: provide `XMRPAD_DAEMON_URL_2` from a different provider, account, region,
network path, and peer view than primary book host. This node holds no wallet and no funds.

## Provider boundary

- Use a separate provider account and separate operator login from primary host.
- Connect book and witness through a private overlay. Do not expose RPC to public internet.
- Provider firewall: allow TCP `18089` only from book host's private overlay IP; deny all others.
- Keep P2P `18080` public. Do not use primary node as exclusive peer.
- Do not copy book database, wallet files, operator key, snapshot key, or environment to this host.

## Reproducible install outline

1. Download exact Monero release named in `docs/vault-ceremony.md`. Verify its published
   SHA-256 and signature on an offline/admin workstation. Install verified `monerod` only as
   `/usr/local/bin/monerod`.
2. Create system user `monero`, directory `/var/lib/xmrpad-witness` mode `0700`, and
   `/etc/xmrpad-witness` mode `0755`.
3. Copy `monerod.conf.example` to `/etc/xmrpad-witness/monerod.conf`; replace
   `PRIVATE_OVERLAY_IP`. Copy `witness.env.example` to `witness.env`.
4. Install `monerod-witness.service`, run `systemd-analyze verify` against it, then enable it.
5. Confirm provider and host firewalls from an unrelated host (connection refused) and book
   host (reachable).
6. After sync, probe from book host:

   ```sh
   node deploy/witness-node/probe.mjs \
     --url http://PRIVATE_OVERLAY_IP:18089/json_rpc --allow-remote
   ```

7. Set `XMRPAD_DAEMON_URL_2` on book host only after probe passes. Restart through normal
   change control and confirm `/api/health` reports quorum configured and agreeing.

`restricted-rpc` reduces exposed methods; network isolation remains mandatory. A second node
does not help if both nodes share provider, credentials, DNS, NAT, exclusive peers, or disk.
