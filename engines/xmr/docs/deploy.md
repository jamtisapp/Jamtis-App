# Deploying the book: a step-by-step runbook (Linux VPS, mainnet)

> **2026-10-20 deployment entry point:** `docs/deploy-team-mainnet.md` provides the
> installable env/unit/proxy package and exact preflight sequence;
> `docs/deploy-owner-inputs.md` lists owner decisions and evidence required.
> Historical no-LP-fee assertions in `docs/mainnet-poc-plan.md` are not valid for
> the current dynamic-LP build. Final money-feature rehearsals and updated
> exact-atomic expectations remain mandatory before funding.

Written 2026-10-19 for the team-only mainnet proof of concept (`docs/mainnet-poc-plan.md`)
plus profiles and chat through the universe social server. It is the infrastructure half of
that plan: the plan says what to test with money, this says how to stand the machines up,
keep them private, back them up, watch them and stop them.

Read with: `docs/mainnet-poc-plan.md` (caps, run, go/no-go, abort), `docs/recovery.md`
(snapshots, restore, rebuild), `docs/accounts.md`, `docs/backed-characters.md`,
`docs/balances.md`, `docs/vault-ceremony.md` (phase 2), `audit/leak-audit.md`, and the
universe server's own `README.md` (`universe-social`).

Where the code forces a choice, the runbook works around it at the firewall or proxy and
says so. Three unsafe defaults this runbook first found were fixed in the server (test
`test/mainnet-defaults.test.js`): the book now listens on `127.0.0.1` unless `HOST` says
otherwise, the on-ramp defaults to off on mainnet and refuses `sim` there, and a missing
operator key file is an error on mainnet instead of a new key.

> **Every command that creates a secret writes it straight into a file.** Never paste a
> secret into a chat, a ticket, a shell history or this repository. The preflight tool
> prints secrets only as a length and an 8-hex fingerprint.

---

## Contents

1. [Who does what](#1-who-does-what)
2. [Machines and layout](#2-machines-and-layout)
3. [OS hardening](#3-os-hardening)
4. [Monero nodes](#4-monero-nodes)
5. [The book's wallet (monero-wallet-rpc)](#5-the-books-wallet-monero-wallet-rpc)
6. [Secrets](#6-secrets)
7. [The book](#7-the-book)
8. [The universe social server](#8-the-universe-social-server)
9. [Reverse proxy and TLS](#9-reverse-proxy-and-tls)
10. [Tor onion service](#10-tor-onion-service)
11. [Preflight](#11-preflight)
12. [Backups and the restore drill](#12-backups-and-the-restore-drill)
13. [Monitoring and alerts](#13-monitoring-and-alerts)
14. [Logs and retention](#14-logs-and-retention)
15. [Go / no-go](#15-go--no-go)
16. [Launch day, in order](#16-launch-day-in-order)
17. [Abort, rollback and incidents](#17-abort-rollback-and-incidents)
18. [Environment variable reference](#18-environment-variable-reference)
19. [Open questions for the owner](#19-open-questions-for-the-owner)

---

## 1. Who does what

| Role | Does | Holds |
|---|---|---|
| **Owner** | rents and pays for both hosts (XMR where possible, privacy registration for the domain, `tasks/mainnet-checklist.md` phase 0); creates the book wallet and writes its seed on paper/metal; approves the plan, seed size, caps and flags in the thread; decides every "open question" below | the book wallet seed (offline); an offline copy of every secret marked "offline copy: owner" in section 6 |
| **Operator** (the dev on the box) | builds the hosts from this runbook; generates the server secrets on the box; runs preflight, the PoC run, backups, drills and monitoring; first responder for every alert | SSH key to both hosts; the operator key and operator token; an offline copy of the operator key and snapshot key |
| **Team traders T1–T4, LP, creator** | run their own wallets and keys for the PoC (`docs/mainnet-poc-plan.md`, Roles) | their own wallets and ed25519 keys |
| **Chat staff** | moderate chat (`UNIVERSE_STAFF` = `TEAM`/`MOD`) | their own universe profile only |
| **Guardians** | **phase 2 only** (public launch): co-sign the 2-of-3 vault (`docs/vault-ceremony.md`). In the PoC there is no vault and no guardian: the reserve is held by the operator alone, and `/api/guardians` says so in those words | nothing in phase 1 |

Two people should be able to do the operator's job. If only one person can, write that
down as a known risk before launch.

## 2. Machines and layout

**Two hosts at two different providers** (checklist: "Backup node URL (second provider)"):

| Host | Runs | Why a separate one |
|---|---|---|
| **A, the book host** | monerod (node 1), monero-wallet-rpc, the book, the universe server, Caddy, Tor | everything users touch |
| **B, the witness host** | monerod (node 2, the quorum's second opinion), the backup target for the sealed mirror and the encrypted database copies, an outside port check | a node run by the same provider and on the same machine is not an independent opinion, and a backup on the same machine is not a backup |

Host choice is the owner's (open question 1). The repository has no provider notes beyond
the checklist's reference to `MONERO-NODE-VPS-GUIDE.txt`, which is not in this repository.
What to look for: accepts XMR, no KYC beyond an email, allows running a Monero node,
unmetered or generous traffic, KVM (not OpenVZ), a datacentre in a jurisdiction the owner is
comfortable with.

**Sizing (inferred, check on the day):** host A: 4 vCPU, 8 GB RAM, 200 GB+ SSD (a pruned
mainnet node is roughly 100 GB and grows; the book, accounts and universe databases are
small; snapshots keep the newest 24). Host B: 2 vCPU, 4 GB RAM, 150 GB+ SSD.

**Users and directories on host A:**

| Unix user | Runs | Owns | Mode |
|---|---|---|---|
| `admin` | your SSH login, sudo | — | — |
| `monero` | monerod | `/var/lib/monero` | 750 |
| `xmrwallet` | monero-wallet-rpc | `/var/lib/xmrpad-wallet` (wallet files), `/etc/xmrpad-wallet` (wallet password, rpc login) | 700 / 700 |
| `xmrpad` | the book | `/var/lib/xmrpad` (databases, snapshots, mirror, media) | 750 |
| `root` | — | `/opt/xmrpad` (code, read-only to `xmrpad`), `/etc/xmrpad` (book env, operator key, allowlist; group `xmrpad`) | 755 / 750 |
| `universe` | the universe server | `/var/lib/universe` (`XP_DB`), `/opt/universe-social` code (root-owned) | 750 |
| `debian-tor` | Tor | `/var/lib/tor/xmrpad` (onion keys) | 700 |
| `caddy` | Caddy | its own state | — |

**Ports on host A:**

| Port | Service | Bound to | Reachable from outside? |
|---|---|---|---|
| 22 (or your choice) | sshd | all | yes, key only |
| 80, 443 | Caddy | all | yes |
| 18080 | monerod p2p | all | optional (helps the network) |
| 18081 | monerod RPC | 127.0.0.1 | **no** |
| 18083 | monero-wallet-rpc | 127.0.0.1 | **never** |
| 5190 | the book | 127.0.0.1 (`HOST`) | **no: loopback plus firewall** |
| 5300 | universe | 127.0.0.1 | no |
| 8081 | Caddy, onion site | 127.0.0.1 | no (Tor only) |
| 51820/udp | WireGuard to host B | all | yes, host B only |

**The book listens on `127.0.0.1` only** (`HOST`, default loopback; preflight fails on any
other value). Anyone who could reach port 5190 directly would skip the proxy and could forge
`X-Forwarded-For`, which the book trusts (`XMRPAD_TRUST_PROXY=on`) to key its rate limits.
Keep the firewall step in section 3 anyway (defence in depth), and section 15 still checks it
from host B.

## 3. OS hardening

Debian 12 or 13, fresh image. On both hosts:

1. **Update and patch automatically.**
   ```sh
   apt update && apt full-upgrade -y
   apt install -y unattended-upgrades ufw chrony curl gnupg rsync jq
   dpkg-reconfigure -plow unattended-upgrades   # security updates only; no automatic reboot
   ```
   Reboots are manual: a reboot is a book restart (section 16 explains what a restart does).
2. **An admin user, SSH keys only.**
   ```sh
   adduser --disabled-password admin && usermod -aG sudo admin
   install -d -m 700 -o admin -g admin /home/admin/.ssh   # then put your public key in authorized_keys
   ```
   `/etc/ssh/sshd_config.d/10-hardening.conf`:
   ```text
   PermitRootLogin no
   PasswordAuthentication no
   KbdInteractiveAuthentication no
   AllowUsers admin
   ```
   `systemctl reload ssh`, and test a second login before closing the first.
3. **Firewall, default deny.** Host A:
   ```sh
   ufw default deny incoming && ufw default allow outgoing
   ufw limit 22/tcp
   ufw allow 80/tcp && ufw allow 443/tcp
   ufw allow 18080/tcp            # optional: monerod p2p
   ufw allow 51820/udp            # WireGuard; restrict to host B's address if it is static
   ufw enable && ufw status verbose
   ```
   Check `IPV6=yes` in `/etc/default/ufw`. Do not install Docker on these hosts: it writes its
   own iptables rules around ufw. Host B: the same, minus 80/443, plus nothing else.
4. **Time.** `timedatectl set-timezone UTC`; chrony is running (`chronyc tracking` shows a
   small offset). Preflight compares the clock with the newest block.
5. **Swap.** A 4 GB swap file helps monerod's first sync on 8 GB of RAM.
6. **Nothing else listening.** `ss -tlnp` should show only the ports in the table above.

## 4. Monero nodes

Download `monerod`/`monero-wallet-rpc` from getmonero.org and **verify the hashes file's
signature and the archive's hash** exactly as `docs/vault-ceremony.md` section 2 describes
(binaryFate's key). Unpack to `/opt/monero`, owned by root.

**Node 1 (host A)** `/etc/monero/monerod.conf`:

```text
data-dir=/var/lib/monero
prune-blockchain=1
sync-pruned-blocks=1
rpc-bind-ip=127.0.0.1
rpc-bind-port=18081
p2p-bind-port=18080
no-igd=1
enable-dns-blocklist=1
log-level=0
max-log-files=2
max-log-file-size=10000000
log-file=/var/lib/monero/monerod.log
```

`/etc/systemd/system/monerod.service`:

```ini
[Unit]
Description=monerod (mainnet)
After=network-online.target
Wants=network-online.target

[Service]
User=monero
Group=monero
ExecStart=/opt/monero/monerod --non-interactive --config-file /etc/monero/monerod.conf
Restart=on-failure
RestartSec=30
TimeoutStopSec=120
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/monero

[Install]
WantedBy=multi-user.target
```

**Node 2 (host B):** the same, except the RPC is reachable from host A over a WireGuard
tunnel only, and restricted:

```text
rpc-restricted-bind-ip=10.66.0.2
rpc-restricted-bind-port=18089
```

(keep `rpc-bind-ip=127.0.0.1`/`18081` for local use). Set up WireGuard with host A as
`10.66.0.1` and host B as `10.66.0.2`, and allow 18089 only on `wg0`
(`ufw allow in on wg0 to any port 18089 proto tcp`). The book then uses
`XMRPAD_DAEMON_URL_2=http://10.66.0.2:18089/json_rpc`.

Why a tunnel and not a URL with a password: the book's daemon client sends no login, and
Node's `fetch` refuses a URL with credentials in it. Plain http across the internet would let
anyone on the path feed the quorum lies; the tunnel stops that.

**Synced before launch.** First sync of a pruned node takes from a day to several days.
`/opt/monero/monerod --rpc-bind-port 18081 status` (or preflight's `daemon 1`/`daemon 2`
rows) must say synchronized, and the two must agree on the block ten below the lower tip.
The book itself refuses to start if either daemon is not on mainnet (nettype gate).

## 5. The book's wallet (monero-wallet-rpc)

The book spends from this wallet. Treat the host as holding the hot wallet's keys, because
it does.

1. **Create it (owner, on host A, as `xmrwallet`).**
   ```sh
   sudo -u xmrwallet sh -c 'umask 077; openssl rand -base64 32 > /etc/xmrpad-wallet/wallet.pass'
   sudo -u xmrwallet /opt/monero/monero-wallet-cli --generate-new-wallet /var/lib/xmrpad-wallet/book \
     --password-file /etc/xmrpad-wallet/wallet.pass --mnemonic-language English \
     --daemon-address 127.0.0.1:18081 --trusted-daemon
   ```
   The owner writes the 25 seed words and the **restore height** on paper or metal, offline,
   never in a file and never only on the VPS (checklist). Then `exit` the CLI.
2. **rpc login, in a config file, not on the command line** (anything on the command line is
   visible to every user through `ps`). `/etc/xmrpad-wallet/wallet-rpc.conf`, mode 600, owner
   `xmrwallet`:
   ```text
   daemon-address=127.0.0.1:18081
   trusted-daemon=1
   wallet-file=/var/lib/xmrpad-wallet/book
   password-file=/etc/xmrpad-wallet/wallet.pass
   rpc-bind-ip=127.0.0.1
   rpc-bind-port=18083
   rpc-login=xmrpad:<the XMRPAD_WALLET_RPC_PASS value, see section 6>
   log-level=0
   max-log-files=2
   log-file=/var/lib/xmrpad-wallet/wallet-rpc.log
   ```
   Never `--disable-rpc-login`, never `--rpc-bind-ip 0.0.0.0` (the README's stagenet
   commands do both; they are for a laptop, not this host).
3. **`--wallet-file`, not `--wallet-dir`.** With `--wallet-dir`, wallet-rpc starts with no
   wallet open and something has to call `open_wallet` (with the password) after every
   restart. The book never does that (only `tools/stagenet-setup.mjs` does), so after a
   wallet-rpc restart the book would stop seeing money. `wallet-file` + `password-file` opens
   the wallet on every start. Keep all wallet files inside `/var/lib/xmrpad-wallet` (mode 700).
4. `/etc/systemd/system/monero-wallet-rpc.service`:
   ```ini
   [Unit]
   Description=monero-wallet-rpc (the book's wallet)
   After=monerod.service
   Wants=monerod.service

   [Service]
   User=xmrwallet
   Group=xmrwallet
   ExecStart=/opt/monero/monero-wallet-rpc --non-interactive --config-file /etc/xmrpad-wallet/wallet-rpc.conf
   Restart=on-failure
   RestartSec=15
   UMask=0077
   NoNewPrivileges=yes
   ProtectSystem=strict
   ProtectHome=yes
   PrivateTmp=yes
   ReadWritePaths=/var/lib/xmrpad-wallet
   ReadOnlyPaths=/etc/xmrpad-wallet

   [Install]
   WantedBy=multi-user.target
   ```
5. **One book per wallet, for ever.** Never point a second book (a rehearsal, a restored copy)
   at this wallet while the live one runs: both would pay the same holders.

## 6. Secrets

Generate on the box, straight into the file that uses it. `$(openssl rand -hex 32)` is
expanded by the shell and never lands in the history.

```sh
install -d -m 750 -o root -g xmrpad /etc/xmrpad
umask 077
# the operator key: a 64-hex ed25519 seed (server/receipts.js loadOperatorKey)
openssl rand -hex 32 > /etc/xmrpad/operator.key
chown xmrpad:xmrpad /etc/xmrpad/operator.key && chmod 400 /etc/xmrpad/operator.key
# the env file (section 7 has the full template); append each generated secret as root
touch /etc/xmrpad/book.env && chown xmrpad:xmrpad /etc/xmrpad/book.env && chmod 400 /etc/xmrpad/book.env
printf 'XMRPAD_OPERATOR_TOKEN=%s\n'  "$(openssl rand -hex 32)" >> /etc/xmrpad/book.env
printf 'XMRPAD_SNAPSHOT_KEY=%s\n'    "$(openssl rand -hex 32)" >> /etc/xmrpad/book.env
printf 'XMRPAD_ACCOUNT_SECRET=%s\n'  "$(openssl rand -hex 32)" >> /etc/xmrpad/book.env
printf 'XMRPAD_WALLET_RPC_PASS=%s\n' "$(openssl rand -hex 32)" >> /etc/xmrpad/book.env
```

The world tokens and the universe secret go in the universe's env file (section 8); the pad's
world token is then copied, once, into `book.env` as `XMRPAD_SOCIAL_TOKEN`
(`grep -o 'pad=[0-9a-f]*' … | cut -d= -f2` piped into the file, never echoed). Copy
`XMRPAD_WALLET_RPC_PASS` into `wallet-rpc.conf`'s `rpc-login=xmrpad:` line the same way.

`book.env` is **400, owned by `xmrpad`**: the book (and preflight, run as `xmrpad`) can read
it, nobody else can, and the book cannot rewrite its own configuration; root edits it.
Preflight fails an env file or key file that has any group or other permission bit.

| Secret | Where on the box | Offline copy | If lost | If leaked |
|---|---|---|---|---|
| Book wallet seed (25 words + restore height) | nowhere in plain text (inside the encrypted wallet file) | **owner**, paper/metal | funds only through the wallet file and its password | move every coin at once to a new wallet; rotate |
| Wallet file password | `/etc/xmrpad-wallet/wallet.pass` | owner | restore from seed | with the wallet file: same as the seed |
| wallet-rpc login (`XMRPAD_WALLET_RPC_PASS`) | `wallet-rpc.conf`, `book.env` | not needed (regenerate) | regenerate both files, restart both | anyone local can spend; regenerate |
| Operator key | `/etc/xmrpad/operator.key` (400, `xmrpad`) | **owner and operator** | a new key signs from then on; announce the new public key; old receipts still verify against the old key | forged receipts, snapshots, halt/resume; it cannot move coins. Rotate and announce |
| Operator token | `book.env` | not needed | regenerate, restart | operator view and signed-action submission over HTTP; regenerate, restart |
| Snapshot key | `book.env` | **owner and operator** | the off-box mirror cannot be opened: a lost machine is then unrecoverable from the mirror | the mirror can be read (every holder's note identifiers); rotate, re-seal |
| Account secret | `book.env` | **owner and operator** | every sealed account blob is unreadable: accounts are lost | with the accounts DB, emails can be linked to trading history; rotate is a migration, plan it |
| `UNIVERSE_SECRET` | universe env | operator | rotate: everyone is signed out, name-tag keys change | session forgery; rotate |
| World tokens (`pad`, `monero`) | universe env; pad token also in `book.env` | not needed | regenerate in both places | a fake site server can join; regenerate |
| Backup passphrase (section 12) | `/etc/xmrpad/backup.pass` | **owner and operator** | database backups cannot be opened | backups readable; rotate |
| Onion service key | `/var/lib/tor/xmrpad/hs_ed25519_secret_key` | operator | a new `.onion` address | someone else can serve your address |
| Telegram bot token (optional) | `book.env`, alert script | not needed | new bot | spam in the team chat |

Rules: no secret in the repository, in a systemd unit file (those are world-readable), on a
command line, or in a log. Distinct values everywhere (preflight fails on reuse).

## 7. The book

1. **Node 24** from nodejs.org, tarball verified against `SHASUMS256.txt.asc`, unpacked to
   `/usr/local`. No package manager repo needed; the book has zero dependencies.
2. **Code.** A clean export (checklist phase 0: one commit, no `tasks/`, `audit/`, stagenet
   logs) unpacked to `/opt/xmrpad/releases/<date>-<commit>`, owned by root, read-only to
   `xmrpad`; `ln -sfn` it to `/opt/xmrpad/current`. Copy `tools/deploy-preflight.mjs` (one file,
   no imports from the repo) to `/opt/xmrpad/ops/` if the export leaves `tools/` out, plus
   `tools/recovery.mjs`, `tools/restore-drill.mjs` and `tools/verify-rules.mjs` (and what they
   import) for the operator only. Nothing outside `web/` is served (`audit/leak-audit.md`).
3. **Data directories.**
   ```sh
   install -d -m 750 -o xmrpad -g xmrpad /var/lib/xmrpad /var/lib/xmrpad/mirror /var/lib/xmrpad/media
   ```
4. **Allowlist** `/etc/xmrpad/allowlist.json` (root:xmrpad 640):
   `{"keys":["<64 hex>", …6],"addresses":["4…", …6]}` (owner, T1–T4, LP).
5. **`/etc/xmrpad/book.env`** (400 `xmrpad`). Seed 0.4 shown; seed 0.1 values in comments.
   Values marked `<generated>` were appended in section 6.

   ```text
   XMRPAD_NETWORK=mainnet
   PORT=5190
   XMRPAD_WALLET=rpc
   XMRPAD_WALLET_RPC_URL=http://127.0.0.1:18083/json_rpc
   XMRPAD_WALLET_RPC_USER=xmrpad
   XMRPAD_WALLET_RPC_PASS=<generated>
   XMRPAD_DAEMON_RPC=http://127.0.0.1:18081/json_rpc
   XMRPAD_DAEMON_URL_2=http://10.66.0.2:18089/json_rpc
   XMRPAD_DB=/var/lib/xmrpad/xmrpad.db
   XMRPAD_DIRECTORY_DB=/var/lib/xmrpad/directory.db
   XMRPAD_ACCOUNTS_DB=/var/lib/xmrpad/accounts.db
   XMRPAD_MEDIA_DIR=/var/lib/xmrpad/media
   XMRPAD_OPERATOR_KEY=/etc/xmrpad/operator.key
   XMRPAD_OPERATOR_TOKEN=<generated>
   XMRPAD_ALLOWLIST_FILE=/etc/xmrpad/allowlist.json
   XMRPAD_OWNER_KEYS=<owner ed25519 public key, 64 hex>
   XMRPAD_MAX_ORDER_ATOMIC=20000000000                 # seed 0.1: 5000000000
   XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC=500000000000   # seed 0.1: 130000000000
   XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC=550000000000     # seed 0.1: 140000000000
   XMRPAD_CONFIRMATIONS=10
   XMRPAD_EXIT_FINALITY=15
   XMRPAD_SNAPSHOT_MIRROR_DIR=/var/lib/xmrpad/mirror   # synced off-box, section 12
   XMRPAD_SNAPSHOT_KEY=<generated>
    XMRPAD_ONRAMP=off                                   # mainnet default; no provider swaps until separately approved
   XMRPAD_BACKED_CHARACTERS=on
   XMRPAD_BACKED_CHARACTERS_MAINNET=i-understand
   XMRPAD_ACCOUNTS=on                                  # owner to confirm (open question 4)
   XMRPAD_ACCOUNT_SECRET=<generated>
   XMRPAD_PUBLIC_ORIGIN=https://<the pad's domain>
   XMRPAD_MAIL=off                                     # open question 5
   XMRPAD_SOCIAL=on
   XMRPAD_SOCIAL_URL=http://127.0.0.1:5300
   XMRPAD_SOCIAL_TOKEN=<the universe pad token>
   # XMRPAD_SOCIAL_TG_URL=https://t.me/<group>
   # Left at their defaults on purpose (preflight checks each):
   #   XMRPAD_BALANCES off, XMRPAD_TRANSFERS_TO_OTHERS off, XMRPAD_PAIR_POOLS off
   #   XMRPAD_BATCH_PAYOUTS off on mainnet, XMRPAD_RULES_NOTICE_HOURS 72 (floor 48)
   #   XMRPAD_TRUST_PROXY on, XMRPAD_LOOPBACK_EXEMPT off, XMRPAD_OPLOG on, XMRPAD_HALT off
   #   every XMRPAD_TEST_* unset (any one refuses to boot on mainnet)
   #   XMRPAD_CREATOR_STUDIO is not read by this build (not built); do not set it
   ```

   **Flags for this launch:**

   | Flag | Go-live | Why |
   |---|---|---|
   | `XMRPAD_BACKED_CHARACTERS` (+ `_MAINNET=i-understand`) | **on** | team-only Liquid NFTs are part of the PoC (plan, "Liquid NFTs") |
   | `XMRPAD_ACCOUNTS` | **on** (owner to confirm) | logins and account protections; fails closed without the secret or an https origin |
   | `XMRPAD_SOCIAL` | **on** | profiles and chat through the universe |
   | `XMRPAD_BALANCES` (+ `_MAINNET`) | **off** unless the owner says so in writing | more custody; legal opinion first (`docs/balances.md`, BAL-1) |
   | `XMRPAD_TRANSFERS_TO_OTHERS` | **off** | BAL-2 |
   | `XMRPAD_PAIR_POOLS` (+ `_MAINNET`) | **off** | proof of concept only |
   | `XMRPAD_ONRAMP` | **off** | `trocador` only after the owner's real-money test (`docs/onramp.md` Phase 2); `sim`/`mock` are refused on mainnet |
   | `XMRPAD_CREATOR_STUDIO` | not built, not read | — |

6. **`/etc/systemd/system/xmrpad.service`:**
   ```ini
   [Unit]
   Description=xmrpad book (mainnet)
   After=network-online.target monerod.service monero-wallet-rpc.service universe-social.service
   Wants=network-online.target monero-wallet-rpc.service universe-social.service

   [Service]
   User=xmrpad
   Group=xmrpad
   WorkingDirectory=/opt/xmrpad/current
   EnvironmentFile=/etc/xmrpad/book.env
   ExecStart=/usr/local/bin/node server/index.js
   Restart=on-failure
   RestartSec=10
   UMask=0077
   LimitNOFILE=65536
   NoNewPrivileges=yes
   ProtectSystem=strict
   ProtectHome=yes
   PrivateTmp=yes
   PrivateDevices=yes
   ProtectKernelTunables=yes
   ProtectKernelModules=yes
   ProtectControlGroups=yes
   RestrictSUIDSGID=yes
   RestrictNamespaces=yes
   RestrictRealtime=yes
   LockPersonality=yes
   SystemCallArchitectures=native
   RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
   ReadWritePaths=/var/lib/xmrpad
   ReadOnlyPaths=/etc/xmrpad

   [Install]
   WantedBy=multi-user.target
   ```
    `ReadOnlyPaths=/etc/xmrpad` adds defence in depth: mainnet already refuses a missing
    operator key rather than generating a new identity. If you turn mail on with Postfix's
   `sendmail`, `NoNewPrivileges=yes` breaks it (postdrop is setgid); use an MTA without setgid
   helpers (msmtp) or drop that line knowingly.

   The book refuses to start (and systemd retries every 10 s) on: a wallet or daemon not on
   mainnet, confirmations below 10/15, rules notice below 48 h, any `XMRPAD_TEST_*`, a flag
   needing its `_MAINNET` acknowledgement. `journalctl -u xmrpad -n 50` says which.

## 8. The universe social server

Separate process, separate user, loopback only. It holds no money and no keys
(`server/social.js` header). The browser never talks to it: the pad forwards profile and chat
routes with the pad's world token and strips everything that identifies the visitor.

1. Code to `/opt/universe-social` (root-owned), state in `/var/lib/universe` (750 `universe`).
2. `/etc/universe/universe.env` (600 `universe`):
   ```text
   NODE_ENV=production
   HOST=127.0.0.1
   PORT=5300
   XP_DB=/var/lib/universe/xp.sqlite
   UNIVERSE_SECRET=<openssl rand -hex 32>
   UNIVERSE_WORLD_TOKENS=pad=<openssl rand -hex 32>,monero=<openssl rand -hex 32>
   UNIVERSE_STAFF=<pid>=TEAM|MOD,<pid>=TEAM|MOD
   # UNIVERSE_MODS=universe=<pid>          optional region moderators
   # UNIVERSE_TRAVEL_KEYS=...               only if Monero World travel tickets are live
   ```
   `NODE_ENV=production` is mandatory: without it, missing secrets are silently generated.
   Staff profile ids come from `GET /api/u/me` after each person signs in once; restart the
   universe after adding them.
3. `/etc/systemd/system/universe-social.service`: the book's unit with
   `User=universe`, `WorkingDirectory=/opt/universe-social`,
   `EnvironmentFile=/etc/universe/universe.env`, `ExecStart=/usr/local/bin/node tools/serve.mjs`,
   `ReadWritePaths=/var/lib/universe`, `ReadOnlyPaths=/etc/universe`.
4. Check: `curl -s http://127.0.0.1:5300/healthz` gives `{"ok":true,"service":"universe"}`.
5. Known limits before a *public* launch are listed in the universe README ("Before a public
   go-live"): sign-in is rate-limited per site, not per visitor (likely blocker at volume);
   single process; no unban route. Fine for a team-only PoC; not fine for a public launch.

## 9. Reverse proxy and TLS

Caddy (automatic TLS, no certbot). `/etc/caddy/Caddyfile`:

```text
{
	# no `email`: the ACME account then carries no address
	# no `log` in any site block: Caddy writes no access log at all
}

<the pad's domain> {
	request_body {
		max_size 1MB
	}
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "no-referrer"
		-Server
		# Onion-Location "http://<onion address>{uri}"   once section 10 is up
	}
	reverse_proxy 127.0.0.1:5190 {
		header_up X-Forwarded-For {remote_host}
		flush_interval -1
	}
}

http://:8081 {
	bind 127.0.0.1
	request_body {
		max_size 1MB
	}
	header {
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "no-referrer"
		-Server
	}
	reverse_proxy 127.0.0.1:5190 {
		header_up X-Forwarded-For {remote_host}
		flush_interval -1
	}
}
```

Why each line:

- **`header_up X-Forwarded-For {remote_host}`.** `server/ratelimit.js` `clientOf` keys rate
  limits on the **last** `X-Forwarded-For` entry when `XMRPAD_TRUST_PROXY=on` (the default),
  else the socket address. Setting the header to exactly the connecting address (replacing,
  not appending to, anything the client sent) makes that last entry the real client. With
  nginx the equivalent is `proxy_set_header X-Forwarded-For $remote_addr;`. The address only
  lives in memory as a per-boot HMAC pseudonym; it is never stored or logged.
- **`flush_interval -1`.** Chat is Server-Sent Events (`/api/chat/stream/…`); buffering would
  hold messages back. The book also sends `X-Accel-Buffering: no` on streams, which nginx
  honours (`proxy_buffering off;` for the same effect explicitly).
- **`max_size 1MB`.** The book's own body cap is 1,000,000 bytes (`readBody`); images are
  smaller (logo 200 KB, banner 400 KB, character art 200 KB). The proxy refuses anything larger
  before it reaches Node.
- **HSTS** without `includeSubDomains`/`preload` until the owner decides the domain's other
  uses. Note: TLS certificates are published in Certificate Transparency logs, so the domain
  is public the moment Caddy gets a certificate.
- **No access logs.** Caddy writes access logs only for site blocks with a `log` directive;
  there is none. For nginx: `access_log off;` and `error_log … crit;` (nginx error lines carry
  client addresses). Check section 14's grep after a day of traffic.
- **No CSP yet.** The book sends no Content-Security-Policy and a strict one has not been
  tested against every page (`tasks/privacy-browser-compat.md` item 10). Add it as
  `Content-Security-Policy-Report-Only` first, check the browser console on every page, then
  enforce.
- The book already sends `X-Content-Type-Options` and `Cache-Control: no-store` on the API,
  and no `Server` banner; `-Server` keeps Caddy's off.

`systemctl reload caddy`, then: `curl -sI https://<domain>/` shows HSTS and no `Server`;
`curl -s https://<domain>/api/health | jq .network` says `"mainnet"`.

## 10. Tor onion service

```sh
apt install -y tor
```

`/etc/tor/torrc`:

```text
HiddenServiceDir /var/lib/tor/xmrpad/
HiddenServicePort 80 127.0.0.1:8081
Log notice syslog
```

`systemctl restart tor`; the address is in `/var/lib/tor/xmrpad/hostname`. Back up
`hs_ed25519_secret_key` offline (operator): losing it means a new address.

What works on the `.onion`, and what does not:

- **Trading works**: every money op is signed by the user's own key in the browser, whatever
  the origin.
- **Chat and profiles work**: they are forwarded by the pad, not by the browser.
- **Accounts do not.** `XMRPAD_PUBLIC_ORIGIN` is one value; it is the WebAuthn rpId and every
  account POST must carry exactly that `Origin` (`docs/accounts.md`). A passkey made on the
  clearnet domain is bound to that domain and cannot be used on the `.onion`, and account
  requests from the `.onion` are refused. Tell users: accounts on the clearnet domain only,
  for now (accounts open question 2).
- **Rate limits are shared.** Every Tor visitor reaches Caddy from 127.0.0.1, so they all
  share one rate-limit bucket. Fine for a team-only PoC. For a public launch, give each Tor
  circuit its own bucket: `HiddenServiceExportCircuitID haproxy` in torrc plus a PROXY-protocol
  listener in front of the onion site (Caddy's `proxy_protocol` listener wrapper, or nginx
  `listen 127.0.0.1:8081 proxy_protocol;` with `proxy_set_header X-Forwarded-For
  $proxy_protocol_addr;`). Validate with `caddy validate` / `nginx -t` on the box before
  relying on it; it is not tested here.
- Plain `http://` is normal for an onion (Tor encrypts end to end); do not add HSTS to it.

## 11. Preflight

`tools/deploy-preflight.mjs` is read-only. Run it as the book's user, before every start and
after every env change:

Use the copyable env in `deploy/team-mainnet/book.env.example`: the annotated block
above is explanatory, not a literal EnvironmentFile (inline comments become values).
`--offline` checks files/env/system with **zero network requests** and reports live
checks SKIP; it is never a launch approval. With balances on, explicit positive
per-balance and aggregate caps are now required. Missing/short wallet RPC login or
an RPC that ignores authentication FAILS on mainnet. Post-start health also FAILS
when new money or payouts are not open, halt state is absent/halted, or solvency
amounts are missing. Overrides do not waive these checks.

```sh
sudo -u xmrpad node /opt/xmrpad/ops/deploy-preflight.mjs \
  --env-file /etc/xmrpad/book.env --seed 0.4
# after the book is up, add: --book-url http://127.0.0.1:5190
# separately as root, cross-check the universe secret/token without changing its permissions:
node /opt/xmrpad/ops/deploy-preflight.mjs \
  --env-file /etc/xmrpad/book.env --universe-env /etc/universe/universe.env --seed 0.4
```

(The universe env file is 600 `universe`; run that part with `sudo` or give the operator a
read path. Preflight never prints a secret, only lengths and fingerprints.)

It prints a PASS / WARN / FAIL / SKIP table and exits 1 on any FAIL. It checks:

- **Network and wallet:** `XMRPAD_NETWORK=mainnet`; `XMRPAD_WALLET=rpc`; wallet-rpc URL on
  loopback, no credentials in it; login user and password both set (or a WARN); node 1 set;
  node 2 set, not the same node, no credentials in the URL, not plain http over the internet.
- **Mainnet guards:** confirmations >= 10, exit finality >= 15 and >= confirmations, rules
  notice >= 48 h, no `XMRPAD_TEST_*`, batching off, all three caps set and non-zero, per order
  <= per market <= book, per-order cap >= the minimum buy, caps equal to the plan's table for
  `--seed 0.4|0.1`, every numeric setting a whole number in range.
- **Flags as intended:** the go-live table in section 7 (override one with
  `--expect NAME=on|off` when the owner decides otherwise); `_MAINNET` acknowledgements present
  when a gated flag is on and absent when it is off; `XMRPAD_ONRAMP` off; `TRUST_PROXY` on;
  `LOOPBACK_EXEMPT` off; `OPLOG` on; `HALT`, `ALLOW_INTEGRATED`, `SYMBOL_EXCLUSIVE` as default;
  unknown `XMRPAD_*` names (typos, `XMRPAD_CREATOR_STUDIO`) as a WARN.
- **Allowlist and owner keys:** the file parses, keys are 64 hex, addresses are mainnet-shaped,
  every owner key is on the allowlist.
- **Secrets:** operator key file exists (so the book will not mint a new one), is a 64-hex
  seed, mode 600/400, and its public key is printed for the record; operator token, snapshot
  key, account secret (decodes to >= 32 bytes), social token long enough; no two secrets
  alike; the env files themselves 600.
- **Files:** DB directory exists and is not readable by others; mirror directory exists (WARN
  if on the same filesystem as the DB: fine only with the off-box sync); paths absolute.
- **Accounts:** an https origin with no path; mail mode valid (WARN when off or spool).
- **Social:** URL https or loopback, no credentials; token set; the universe env is
  production, its secret long enough, it has `pad` and `monero` tokens, the pad token equals
  `XMRPAD_SOCIAL_TOKEN`, it listens on loopback, staff set.
- **Live:** both daemons answer, report mainnet, are synced, are within the tip tolerance and
  have the same block ten below the lower tip; the clock against the newest block (coarse);
  wallet-rpc answers with its login, its primary address is mainnet, it is synced to the node,
  and its balance; the universe `/healthz` and that it accepts the pad token; disk free;
  Node version.
- **With `--book-url`:** the public `/api/health` says mainnet, a real wallet, nettype gate
  ok, both nodes configured and agreeing, the allowlist on, the caps equal to the env,
  solvent, wallet held >= liabilities, and whether the book is halted.
- **Listen address:** PASS when `HOST` is unset or loopback, FAIL otherwise; still confirm the
  firewall from host B (section 15).

During the plan's cap drill (step 11) the caps differ from the table on purpose: run it
without `--seed` then.

## 12. Backups and the restore drill

| What | How | Where | How often |
|---|---|---|---|
| Book: snapshots and ops-log segments | the book itself: hourly online snapshots (`node:sqlite` backup) and segments every 60 s, sealed (AES-256-GCM, `XMRPAD_SNAPSHOT_KEY`) into `XMRPAD_SNAPSHOT_MIRROR_DIR` (`docs/recovery.md` section 2) | `/var/lib/xmrpad/mirror`, then pushed to host B | continuous; push every 5 min |
| Accounts DB | online copy, then `gpg --symmetric` | host B | daily |
| Universe DB (`XP_DB`) | online copy, then `gpg --symmetric` | host B | daily |
| Wallet files | the wallet's own files (already encrypted by the wallet password) | host B | daily |
| Wallet seed | paper/metal | owner | once |
| Secrets | section 6 | owner and operator, offline | on every change |

**Why push instead of mounting host B's disk as the mirror:** a network mount that hangs
would hang the book's writes. The book writes the sealed mirror locally; a timer pushes it.
The loss window is the push interval plus `XMRPAD_OPLOG_EXPORT_MS` (60 s), and `rebuild`
finds anything inside it from the wallet history (`docs/recovery.md`, "What is protected").

**Push timer (host A, as `xmrpad`):** an SSH key whose public half on host B is restricted to
write-only rsync into one directory:

```text
# host B, ~backup/.ssh/authorized_keys
command="rrsync -wo /srv/backup/xmrpad",restrict ssh-ed25519 AAAA… xmrpad-push
```

`/usr/local/sbin/xmrpad-push` (run by `xmrpad-push.timer`, `OnCalendar=*:0/5`):

```sh
#!/bin/sh
set -eu
rsync -a /var/lib/xmrpad/mirror/ backup@10.66.0.2:mirror/
rsync -a /var/lib/xmrpad/dbcopies/ backup@10.66.0.2:dbcopies/
```

No `--delete`: host B keeps every sealed file even if host A is wiped or turns hostile.

**Daily database copies** (`/usr/local/sbin/xmrpad-dbcopy`, root, `OnCalendar=daily`):

```sh
#!/bin/sh
set -eu
d=$(date -u +%Y%m%d)
out=/var/lib/xmrpad/dbcopies; install -d -m 700 -o xmrpad "$out"
copy() { # live SQLite file -> sealed copy, with the online backup API
  node --input-type=module -e "import { DatabaseSync, backup } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1]); await backup(db, process.argv[2]); db.close()" "$1" "$2"
  gpg --batch --yes --pinentry-mode loopback --passphrase-file /etc/xmrpad/backup.pass --symmetric --cipher-algo AES256 -o "$2.gpg" "$2"
  shred -u "$2"
}
copy /var/lib/xmrpad/accounts.db "$out/accounts-$d.db"
copy /var/lib/universe/xp.sqlite "$out/universe-$d.db"
tar -C /var/lib/xmrpad-wallet -cf - book book.keys | gpg --batch --yes --pinentry-mode loopback --passphrase-file /etc/xmrpad/backup.pass --symmetric --cipher-algo AES256 -o "$out/wallet-$d.tar.gpg"
find "$out" -name '*.gpg' -mtime +14 -delete
chown -R xmrpad "$out"
```

(`/etc/xmrpad/backup.pass`: `openssl rand -base64 32`, root 600, offline copy.) The book DB is
not copied this way: the sealed snapshots and segments already are its backup, and they are
the ones `tools/recovery.mjs` can restore and verify.

**Restore drills:**

- **Weekly and after every deploy** (host A, `docs/recovery.md` routine):
  `node tools/restore-drill.mjs --db /var/lib/xmrpad/xmrpad.db --operator-key /etc/xmrpad/operator.key`.
  Exit 0 is good; 1 is an incident; 2 means it could not run.
- **Before launch, on a fresh machine** (plan step 13): only the mirror from host B and the
  offline secrets. `node tools/recovery.mjs restore --to <new.db> --mirror <dir>` with
  `XMRPAD_SNAPSHOT_KEY` set, then `node tools/recovery.mjs rebuild --mirror <dir>` against the
  wallet restored from its seed. A restored book opens with new money frozen and payouts
  paused until its first reconciliation passes. Record the time from start to money moving.
  Never run that restored book against the live wallet while the live book runs (section 5).
- **Accounts and universe copies, monthly:** decrypt one into a scratch directory and run
  `PRAGMA integrity_check` on it with `node:sqlite`; it must answer `ok`. Then shred it.

## 13. Monitoring and alerts

No third-party analytics, no external uptime service that logs visitors. Everything below
runs on the team's own two hosts and reports to the team's own Telegram chat.

**Every 5 minutes on host A** (`xmrpad-watch.timer`, as `xmrpad`):

```sh
#!/bin/sh
# /usr/local/sbin/xmrpad-watch: alert on any preflight FAIL, sending only check names.
out=$(node /opt/xmrpad/ops/deploy-preflight.mjs --env-file /etc/xmrpad/book.env \
      --book-url http://127.0.0.1:5190 --seed 0.4 --json) && exit 0
fails=$(printf '%s' "$out" | jq -r '[.rows[] | select(.status=="FAIL") | .check] | join(", ")')
curl -s --max-time 10 -o /dev/null --data-urlencode "chat_id=$ALERT_CHAT" \
  --data-urlencode "text=xmrpad: FAIL: $fails" "https://api.telegram.org/bot$ALERT_BOT/sendMessage"
```

(`ALERT_BOT`/`ALERT_CHAT` from an `EnvironmentFile` of the timer's service, 400. Use the seed
you chose, and drop `--seed` once the plan's cap drill has lowered the caps.) That one
run covers: both nodes up, synced and agreeing; the wallet synced; the clock; disk; the
universe up; the book's public health (solvent, held >= owed, nodes agree, nettype, caps,
allowlist). It does not alert on WARN rows.

**Read by hand, daily, from the operator view** (token from a header file so it never
appears on a command line):

```sh
printf 'x-operator-token: %s\n' "$(grep ^XMRPAD_OPERATOR_TOKEN= /etc/xmrpad/book.env | cut -d= -f2-)" > /run/user/$(id -u)/op.hdr
curl -s -H @/run/user/$(id -u)/op.hdr http://127.0.0.1:5190/api/health | jq '{recovery: .recovery.ok, freezes: .safety.freezes, mirror: .recovery.snapshots.mirror, exitFee: .exitFee.tier, moneyIn: .safety.newMoneyIn, moneyOut: .safety.moneyOut}'
```

- `recovery.ok` false or `safety.freezes` non-empty: follow `docs/recovery.md`'s freeze table.
- `recovery.snapshots.mirror.problem` set: the mirror is not being written.
- `exitFee.tier` 3 (the constant fallback): both the fee meter and the daemon estimate failed;
  a fault, not a mode (`server/config.js`, FEES).
- Payouts waiting a long time: check wallet unlocked balance and outputs.
- From host B, every hour: `curl -s https://<domain>/api/health | jq .ok` and the onion over
  `torsocks` (an outside view of reachability), and `nc -zvw3 <host A> 5190` must **fail**.
- Disk: monerod grows; preflight fails under 10 GB free on the data and mirror filesystems.

## 14. Logs and retention

- **journald** (`/etc/systemd/journald.conf.d/retention.conf`): `Storage=persistent`,
  `SystemMaxUse=500M`, `MaxRetentionSec=14day`. Book, universe, wallet-rpc and Caddy log here.
- **What the book logs:** startup lines, errors under a request id, counts. No client address,
  no X-Forwarded-For, no account email (`audit/leak-audit.md`; accounts keep only per-process
  HMACs of the limiter's pseudonym, in memory). The social proxy logs nothing.
- **Caddy:** no access log (section 9). Keep the default log level; TLS handshake errors can
  carry addresses at debug level.
- **Tor:** `Log notice syslog`; never `SafeLogging 0`.
- **monerod / wallet-rpc:** `log-level=0`, two files of 10 MB at most. Higher levels log peer
  addresses and transaction details.
- **sshd** logs admin login addresses: that is the admin's own address, kept 14 days.
- **Weekly check** that no visitor address slipped into a log:
  `journalctl --since -7d -u xmrpad -u caddy -u universe-social | grep -Eo '([0-9]{1,3}\.){3}[0-9]{1,3}' | sort -u`
  should list only 127.0.0.1, the WireGuard addresses and the nodes. Anything else: find the
  line and turn that log off.

## 15. Go / no-go

Go only when **every** line is ticked. The money items are the plan's own
(`docs/mainnet-poc-plan.md`, "Go / no-go"); the rest is this runbook's.

From the plan:

- [ ] Stagenet rehearsal (scale 0.25) pass/fail table all green, every fee exact to the atomic unit, every payout seen in the receiving wallet.
- [ ] Payout audit matches for every wallet.
- [ ] Reserve proof verifies from an outside wallet and covers liabilities.
- [ ] Restore drill exits 0; a restored book reopens only after reconciling (fresh box, from host B's mirror).
- [ ] `npm test` green on the exact commit deployed.
- [ ] Seed size chosen (0.4 or 0.1) with its caps; the team accepts it is spent.
- [ ] Liquid NFT stagenet rehearsal (`tools/characters-rehearsal.mjs`) passed; the team accepts NFT backing is locked for good.
- [ ] The owner approved the plan, caps and funding in the thread.

Infrastructure:

- [ ] Both nodes synced, at two providers, agreeing (preflight).
- [ ] `deploy-preflight.mjs --seed <0.4|0.1>` exits 0, then again with `--book-url` once the book runs.
- [ ] From host B: ports 5190, 5300, 18081, 18083 closed on host A (`nc -zvw3 <A> <port>` fails for each); 443 open.
- [ ] `curl -sI https://<domain>/` shows HSTS and no `Server`; `/api/health` public view shows no node URLs, no wallet address.
- [ ] Onion reachable through Tor Browser; trading page loads; chat loads.
- [ ] Mirror files arriving on host B (newest file under 10 minutes old); database copies arriving daily.
- [ ] Every secret marked "offline copy" in section 6 is held offline by the named people, and one of them has read it back.
- [ ] Wallet seed and restore height on paper/metal with the owner.
- [ ] Watch timer running; a deliberate failure (stop node 2 for 6 minutes) produced a Telegram alert, and starting it again cleared it.
- [ ] Log grep (section 14) clean after a day of team traffic.
- [ ] `/rules.json` and `node tools/verify-rules.mjs https://<domain>` pass; recorded: rules version and hash, operator public key, book wallet primary address (plan step 1).
- [ ] Chat staff set (`UNIVERSE_STAFF`) and one moderation action tried.

## 16. Launch day, in order

1. `systemctl start monerod` on both hosts (already running for days), check sync.
2. `systemctl start monero-wallet-rpc`; wait until the wallet height matches the node.
3. `systemctl start universe-social`; `curl -s 127.0.0.1:5300/healthz`.
4. Preflight with `--seed`: zero FAIL.
5. `systemctl start xmrpad`; `journalctl -u xmrpad -n 30` shows the nettype gate line for the
   wallet and **2** daemons, `accounts on`, `social on`, `on-ramp off`.
6. Preflight with `--book-url`: zero FAIL.
7. `systemctl start caddy tor`; the go/no-go infrastructure checks from host B.
8. Run the plan from step 1 (preflight, no money) to step 13, recording each step's figures.

What a book restart does: the book resolves interrupted payouts from the wallet history
before anything else, re-runs the nettype gate, and keeps rules, caps and confirmations
signed. A cap raised in the env is published as a pending rules change and waits the notice
(48–72 h); a cap lowered applies at once. An env halt (`XMRPAD_HALT=on`) needs a restart to
lift.

## 17. Abort, rollback and incidents

**Abort the PoC** (plan, "Abort steps"), in this order:

1. Signed `halt` through `/api/ops/action` with the operator key. If the API is unreachable:
   add `XMRPAD_HALT=on` to `book.env` and `systemctl restart xmrpad` (lifting it needs another
   restart).
2. Confirm `moneyOut` is still open and let every team wallet sell. **Do not stop the book**
   to "be safe": exits, refunds and withdrawals need it running. Never stop wallet-rpc or the
   nodes while holders are owed.
3. Creator claims.
4. Reserve proof and payout audit.
5. Snapshot plus restore drill to preserve the evidence; copy the mirror off host B to a third
   place.
6. Write it up. The seed stays locked in the pool whatever happens.

**Triggers** are the plan's abort table (fee off by one atomic unit, a missing or wrong
payout, a freeze or `solvent: false`, nodes disagreeing for over an hour, a refusal that did
not happen, anything unexplained leaving the wallet). Infrastructure triggers to add:

| Trigger | Do |
|---|---|
| Port 5190, 18081 or 18083 reachable from outside | fix the firewall first; then treat the wallet-rpc login and operator token as exposed and rotate them |
| A secret found in a log, a ticket or the repo | rotate that secret (section 6 says what rotation costs); for the wallet seed: move the funds |
| Host A compromised or suspected | signed halt if possible; the **owner** moves the wallet's funds from the seed on a separate machine to a new wallet; do not reuse host A; rebuild from host B's mirror on a new host; announce |
| Host B lost | the book keeps running on one node only after you remove `XMRPAD_DAEMON_URL_2`, which the plan forbids as a fix ("never remove the second node"): keep payouts paused, stand a new node 2 up |
| Disk full | the book cannot write its log: halt, free space (old journal, monerod logs), never delete anything under `/var/lib/xmrpad` |

**Rolling back a code release:**

1. Before every deploy: signed halt is not needed, but note the ops-log head and confirm the
   newest snapshot is in host B's mirror.
2. Deploy = a new `releases/` directory, then `ln -sfn` and `systemctl restart xmrpad`.
3. Roll back = point `current` at the previous release and restart. **Caveat:** a release that
   changed the database schema may not run the older code against the newer file; that path is
   not tested. If the new release migrated the schema, roll back by restoring the pre-deploy
   snapshot into a new file (`docs/recovery.md`, "The book file is lost") and running `rebuild`
   against the wallet before resuming, never by editing the database.
4. Never delete `data`/`/var/lib/xmrpad`, never run two books against one wallet, never resend a
   payout by hand (`tools/recovery.mjs rebuild` decides what is owed).

## 18. Environment variable reference

Every variable the book's server code reads, found by grepping `server/` for
`process.env`, `env('…')` and every `XMRPAD_*` name. `test/deploy-env-doc.test.js` fails if
the server reads a name that is not in this table, if this table names one the server does
not read, or if `tools/deploy-preflight.mjs` disagrees with either.
"PoC" is what the team-only mainnet launch sets; "default" means leave it unset.

<!-- env-table:start -->
| Variable | Default | PoC (mainnet) | Meaning |
|---|---|---|---|
| `HOST` | `127.0.0.1` | leave unset | address the book listens on; loopback, so only the reverse proxy reaches it (preflight fails on any other value) |
| `PORT` | `5190` | `5190` | HTTP port, on `HOST` |
| `XMRPAD_NETWORK` | `stagenet` | **required** `mainnet` | network; bound into every signed op |
| `XMRPAD_WALLET` | `sim` | **required** `rpc` | `sim` is an in-process fake wallet |
| `XMRPAD_WALLET_RPC_URL` | `http://127.0.0.1:38083/json_rpc` (the stagenet port) | **required** `http://127.0.0.1:18083/json_rpc` | the book's monero-wallet-rpc |
| `XMRPAD_WALLET_RPC_USER` | empty | **required** | wallet-rpc digest login user |
| `XMRPAD_WALLET_RPC_PASS` | empty | **required**, secret | wallet-rpc digest login password |
| `XMRPAD_WALLET_MAX_INFLIGHT` | `16` | default | concurrent wallet-rpc requests (resets measured at ~23) |
| `XMRPAD_DAEMON_RPC` | `http://127.0.0.1:18081/json_rpc` on mainnet | **required** (explicit) | node 1: fee estimate, heights, quorum |
| `XMRPAD_DAEMON_URL_2` | empty (no quorum) | **required** | node 2: payouts pause while the two disagree |
| `XMRPAD_DAEMON_TIP_TOLERANCE` | `3` | default | blocks the two tips may differ |
| `XMRPAD_PAYOUT_TX_BYTES` | `2000` | default | payout size estimate for the exit fee |
| `XMRPAD_BUY_TX_BYTES` | `2100` | default | buyer deposit size estimate for the minimum buy |
| `XMRPAD_CONFIRMATIONS` | `10` | **required** `10` | deposit confirmations; below 10 refuses to boot on mainnet |
| `XMRPAD_EXIT_FINALITY` | `15` | **required** `15` | confirmations before a note may be sold; below 15 refuses to boot |
| `XMRPAD_REFUNDS_PER_HEIGHT` | `4` | default | refunds per market per block |
| `XMRPAD_UNPAID_MARKETS_PER_CLIENT` | `3` | default | unpaid market claims per client pseudonym |
| `XMRPAD_ORDER_TTL_BLOCKS` | `120` | default | blocks an order address stays fillable |
| `XMRPAD_WATCH_MS` | `5000` | default | watcher tick |
| `XMRPAD_HOT_OUTPUTS_TARGET` | `24` | default | hot-wallet outputs kept split (0 to 240) |
| `XMRPAD_HOT_OUTPUT_ATOMIC` | derived | default | size of each split output |
| `XMRPAD_HOT_OUTPUT_FLOOR_ATOMIC` | `10000000000` | default | smallest split output (0.01 XMR) |
| `XMRPAD_BATCH_PAYOUTS` | `off` on mainnet, `on` elsewhere | **off** | multi-destination payouts link holders |
| `XMRPAD_BATCH_MAX` | `15` | default | destinations per batched payout |
| `XMRPAD_OWNER_KEYS` | empty | **required** | owner launch keys (fee waiver, owner terms) |
| `XMRPAD_CREATE_FEE_WAIVERS` | empty | optional | create-fee waiver keys (signed rules) |
| `XMRPAD_CREATE_FEE_TTL_MS` | `86400000` | default | how long an unpaid market holds its ticker |
| `XMRPAD_SYMBOL_EXCLUSIVE` | `on` | default | live tickers block same/lookalike tickers |
| `XMRPAD_PAIR_POOLS` | `off` | **off** | coin-coin pools |
| `XMRPAD_PAIR_POOLS_MAINNET` | empty | unset | `i-understand` needed with pair pools on mainnet |
| `XMRPAD_POOL_LP_FEE` | `on` | **on** | signs the `poolLpFee` rules section: NEW launchpad markets lock the dynamic LP fee (docs/liquidity-pool-fees.md); on a running book it waits out the notice; existing markets never change |
| `XMRPAD_REFERRALS_V2` | `off` | **off** | signs three-tier referral terms; on an existing book activation waits out notice; do not enable before the complete withdrawal/receipt/UI acceptance and funded referral rehearsal |
| `XMRPAD_TERMINAL_ORDERS` | `off` | **off** | server-authoritative resting terminal balance orders; requires balances; keep off until lifecycle, protection, UI and funded acceptance checks pass |
| `XMRPAD_TERMINAL_ORDERS_MAINNET` | unset | unset | mainnet resting orders additionally require `i-understand`; no mainnet activation or public release is approved |
| `XMRPAD_BACKED_CHARACTERS` | `off` | **on** | Liquid NFTs (team-only) |
| `XMRPAD_BACKED_CHARACTERS_MAINNET` | empty | **`i-understand`** | needed with characters on mainnet |
| `XMRPAD_BALANCES` | `off` | **off** unless the owner decides | in-app balances |
| `XMRPAD_BALANCES_MAINNET` | empty | unset | `i-understand` needed with balances on mainnet |
| `XMRPAD_TRANSFERS_TO_OTHERS` | `off` | **off** | balance transfers to other users |
| `XMRPAD_ESCROW_MIN_GOAL_BUYS` | `5` | default | escrow goal floor in minimum buys |
| `XMRPAD_ONRAMP` | `sim` (`off` on mainnet) | **`off`** | on-ramp: `trocador` (real provider, `/api/swap/*`, `docs/onramp.md` Phase 2), `exolix` (refused at boot: adapter not built), `mock` (deterministic stand-in for `/api/swap/*`), `sim` (legacy `/api/onramp/*`), `off`; mainnet defaults to off and refuses `sim` and `mock` |
| `XMRPAD_ONRAMP_TTL_BLOCKS` | `720` | default | extra order life while a swap runs |
| `XMRPAD_ONRAMP_API_KEY` | empty | the owner's Trocador partner key, **required** with `trocador` | sent only server-side in the `API-Key` header; never in a URL, a log or a response |
| `XMRPAD_ONRAMP_URL` | `https://api.trocador.app/` | default, or the onion `http://trocadorfyhlu27aefre5u7zri66gudtzdyelymftvr4yjwcxhfaqsid.onion/api/` with a SOCKS proxy | provider API base; mainnet refuses plain `http` unless it is an onion address |
| `XMRPAD_ONRAMP_SOCKS` | empty (direct) | `127.0.0.1:9050` (Tor) recommended | SOCKS5 proxy for every provider call, by host name (the proxy resolves it); required for an onion URL |
| `XMRPAD_ONRAMP_MIN_KYC` | `B` | default | Trocador `min_kycrating` for on-ramp swaps (A = no KYC … D = may hold funds until verified) |
| `XMRPAD_OFFRAMP_MIN_KYC` | `A` | default | `min_kycrating` for cash-outs (our XMR is the one held if a desk asks for KYC) |
| `XMRPAD_ONRAMP_MARKUP` | `0` | default (`0` = Trocador shares half its commission) | partner markup in percent: `0`, `1`, `1.65`, `2` or `3` (Trocador's docs disagree on the list) |
| `XMRPAD_SWAP_SLIPPAGE_BPS` | `300` | default | floor under a floating-rate quote (`minXmrAtomic` / `minOut`), in basis points |
| `XMRPAD_SWAP_MAX_ATOMIC` | `5000000000000` (5 XMR) | default or lower | most XMR one swap may move, either direction; `0` = no cap |
| `XMRPAD_SWAP_DAY_ATOMIC` | `50000000000000` (50 XMR) | default or lower | most XMR all swaps may move per 24 h, per direction; `0` = no cap |
| `XMRPAD_SOLANA_RPC` | empty (`/api/solana/*` answer 503) | a Solana mainnet RPC URL | the server-side proxy for the browser's blockhash and token-account reads |
| `XMRPAD_SOLANA_USDC_MINT` | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | default | the USDC mint `/api/swap/create` names for USDC-SOL deposits |
| `XMRPAD_CHANGENOW_LINK_ID` | empty (no affiliate id) | the owner's ChangeNOW affiliate `link_id` | "swap from SOL" widget (`docs/onramp.md` Phase 1); public in `/api/health` and the iframe URL; unset, the widget still works and earns nothing |
| `XMRPAD_MAX_ORDER_ATOMIC` | `0` (no cap) | **required** (plan table) | per-order deposit cap |
| `XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC` | `0` (no cap) | **required** (plan table) | per-market cap |
| `XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC` | `0` (no cap) | **required** (plan table) | whole-book cap |
| `XMRPAD_ALLOWLIST_FILE` | empty (open to all) | **required** | team-only allowlist JSON |
| `XMRPAD_HALT` | `off` | `off` (`on` = abort, restart to lift) | env kill switch for new money |
| `XMRPAD_RULES_NOTICE_HOURS` | `72` | default (floor 48 on mainnet) | notice before a rule change that costs users |
| `XMRPAD_OWNER_BALANCE_PK` | empty | operator balance key | hourly, kept platform fees above everything owed (less a 0.01 XMR buffer) move into this balance |
| `XMRPAD_PHASE` | `live` | `test` during a public test phase | `test` signs `phase.mode = test` into the rules and shows a banner on every page; rule changes then apply at once. Leaving it is immediate; entering it from `live` waits out the notice |
| `XMRPAD_TELEGRAM_BOT_TOKEN` | empty | optional, secret | rules-change notices |
| `XMRPAD_TELEGRAM_CHAT_ID` | empty | optional | rules-change notices |
| `XMRPAD_ALLOW_INTEGRATED` | `off` | default | payouts to integrated addresses |
| `XMRPAD_TRUST_PROXY` | `on` | default | key rate limits on the last X-Forwarded-For entry |
| `XMRPAD_LOOPBACK_EXEMPT` | `off` | default | bare loopback skips rate limits (drills only) |
| `XMRPAD_VAULT_ADDRESS` | empty (no vault) | unset (phase 2) | 2-of-3 vault deposit address |
| `XMRPAD_VAULT_RPC` | empty | unset (phase 2) | read-only wallet-rpc of the operator's vault key |
| `XMRPAD_GUARDIANS` | empty | unset (phase 2) | guardian set JSON for `/api/guardians` |
| `XMRPAD_DB` | `data/xmrpad.db` | absolute path | the book database |
| `XMRPAD_DIRECTORY_DB` | `data/directory.db` | absolute path | the site directory database |
| `XMRPAD_MEDIA_DIR` | `data/media` | absolute path | uploaded logos and banners |
| `XMRPAD_PROBE` | on (anything but `off`) | owner's choice | probes listed sites from the server every 15 min |
| `XMRPAD_OPERATOR_KEY` | `data/operator.key` (**created if missing**) | **required**, existing file | operator ed25519 seed: rules, receipts, snapshots, halt |
| `XMRPAD_OPERATOR_TOKEN` | empty (operator HTTP off) | **required**, secret | operator view of `/api/health` and operator routes |
| `XMRPAD_OPLOG` | on (anything but `off`) | default, never `off` | the append-only ops log |
| `XMRPAD_SNAPSHOT_DIR` | `<db dir>/snapshots` | default | plaintext snapshots and segments |
| `XMRPAD_SNAPSHOT_EVERY_MS` | `3600000` | default | snapshot interval |
| `XMRPAD_SNAPSHOT_MIRROR_DIR` | empty (no mirror) | **required** | sealed copies for off-box backup |
| `XMRPAD_SNAPSHOT_KEY` | empty (nothing mirrored) | **required**, secret | seals the mirror |
| `XMRPAD_OPLOG_EXPORT_MS` | `60000` | default | ops-log segment export interval |
| `XMRPAD_RECONCILE_STATE_MS` | `600000` | default | full state replay interval |
| `XMRPAD_RECONCILE_LEDGER_MS` | `60000` | default | amount-column check interval |
| `XMRPAD_ACCOUNTS` | `off` | **on** (owner to confirm) | logins and account protections |
| `XMRPAD_ACCOUNT_SECRET` | empty (accounts stay off) | **required** with accounts, secret | >= 32 bytes hex/base64; root of account sealing |
| `XMRPAD_PUBLIC_ORIGIN` | `http://localhost:$PORT` | **required** with accounts: `https://<domain>` | WebAuthn origin and rpId |
| `XMRPAD_ACCOUNTS_DB` | `data/accounts.db` | absolute path | accounts database (not in the ops log) |
| `XMRPAD_MAIL` | `off` on mainnet (`sendmail` if `XMRPAD_SENDMAIL` set) | owner's choice | account mail transport |
| `XMRPAD_MAIL_SPOOL` | `data/mail-spool` | unset | spool directory (plaintext .eml) |
| `XMRPAD_MAIL_FROM` | `xmrpad <no-reply@host>` | optional | From header |
| `XMRPAD_SENDMAIL` | empty | with `XMRPAD_MAIL=sendmail` | sendmail binary path |
| `XMRPAD_SENDMAIL_ARGS` | `["-i"]` | optional | sendmail arguments, JSON array |
| `XMRPAD_SOCIAL` | `off` | **on** | profiles and chat via the universe server |
| `XMRPAD_SOCIAL_URL` | empty (social stays off) | **required** `http://127.0.0.1:5300` | universe base URL; http only on loopback |
| `XMRPAD_SOCIAL_TOKEN` | empty (social stays off) | **required**, secret | the universe `pad` world token |
| `XMRPAD_SOCIAL_TG_URL` | empty (hidden) | optional | `https://t.me/<name>` in the chat footer |
| `XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC` | unset | **must be unset** | test override; refuses to boot on mainnet |
| `XMRPAD_TEST_CREATE_FEE_ATOMIC` | unset | **must be unset** | test override; refuses to boot on mainnet |
| `XMRPAD_TEST_PAIR_FEE_ATOMIC` | unset | **must be unset** | test override; refuses to boot on mainnet |
| `XMRPAD_TEST_CHAR_MIN_PRICE_ATOMIC` | unset | **must be unset** | test override; refuses to boot on mainnet |
| `XMRPAD_TEST_MIN_BUY_ATOMIC` | unset | **must be unset** | test override; refuses to boot on mainnet |
| `XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS` | unset | **must be unset** | test override; refuses to boot on mainnet |
| `XMRPAD_TEST_CREATOR_TRANSFER_DELAY_SECONDS` | unset | **must be unset** | test override; refuses to boot on mainnet |
<!-- env-table:end -->

**Unsafe or surprising defaults found while building this list** (no code changed; each is
covered by the env file above and by a preflight FAIL):

- `XMRPAD_ONRAMP`: defaults to `off` on mainnet, and the simulated providers (`sim`, `mock`)
  are refused there (fixed after this runbook found it defaulting to `sim` everywhere). Set
  `off` explicitly until the owner's small real-money test of `trocador` passes
  (`docs/onramp.md`, Phase 2 "Owner test").
- `XMRPAD_OPERATOR_KEY`: on mainnet a missing file stops the book (fixed; it used to create a
  new key, silently giving the book a new identity). Preflight also fails on a missing file,
  and the unit's read-only `/etc/xmrpad` is kept as a second guard.
- `XMRPAD_WALLET_RPC_URL` defaults to the stagenet port; the nettype gate would catch a wrong
  wallet, but set it explicitly.
- `PORT` / `HOST`: the book binds `HOST`, loopback by default (see section 2).
- Numeric settings parsed with `Number()` and not range-checked by the server (for example
  `XMRPAD_WATCH_MS=abc` becomes `NaN`): preflight range-checks every one that is set.

The universe server reads its own variables (`NODE_ENV`, `HOST`, `PORT`, `XP_DB`,
`UNIVERSE_SECRET`, `UNIVERSE_WORLD_TOKENS`, `UNIVERSE_TRAVEL_KEYS`, `UNIVERSE_MODS`,
`UNIVERSE_STAFF`, `DEV_SECRETS_FILE`); its README is the reference for those.

## 19. Open questions for the owner

1. **Hosts.** Which provider for host A and which (different) one for host B? Paid in XMR?
   Jurisdiction?
2. **Domain.** The pad's domain (privacy registration), and whether `includeSubDomains` HSTS is
   fine for it. Is the `.onion` published from day one (an `Onion-Location` header)?
3. **Seed size.** 0.4 or 0.1 XMR (decides the caps and preflight's `--seed`).
4. **Accounts at go-live.** On (this runbook's assumption) or off? With accounts on and mail
   off, email sign-in and unlock links are refused; passkeys and seed sign-in work.
5. **Mail.** Off, or a local MTA (which then sees every address it sends to)?
6. **Who holds which secret offline.** Section 6 names owner and operator for the operator key,
   snapshot key, account secret and backup passphrase. Is there a second operator? Where are the
   offline copies kept (two places, not one)?
7. **Monero World.** The universe also serves Monero World (`monero` world token). Does that site
   run on host A (the universe must stay on loopback, README item 9), or does it need a tunnel?
8. **`XMRPAD_PROBE`.** The book probes listed directory sites from host A every 15 minutes
   (outbound requests show those sites the host's address). Keep it, or `off` for the PoC?
9. **Rules-change Telegram notices** (`XMRPAD_TELEGRAM_*`): wanted for the PoC? The book then
   contacts Telegram from host A.
10. **Per-circuit rate limits on the `.onion`** before a public launch (section 10): worth the
    extra proxy setup, or accept one shared bucket for Tor users?
