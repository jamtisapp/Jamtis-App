# Community Monero node and P2Pool roadmap

Status: **coming soon, after the private Moonero MVP is proven**. This is not a
dependency of the launchpad launch.

## Purpose

Run public Monero infrastructure that helps people verify the chain and mine
through P2Pool without placing public traffic beside Moonero's custody systems.

```text
Money VPS
└── private pruned node + wallet + book

Witness VPS
└── private pruned node + encrypted recovery copies

Community VPS
├── public archival node
├── restricted public RPC
└── P2Pool and P2Pool Mini
```

The money and witness nodes remain private and pruned. The community node is a
separate machine, provider and security boundary. It never receives a wallet
seed, operator key, platform database, backup key or user balance.

## What it provides

- A public Monero node for wallets that choose to use it.
- A complete archival copy of the chain, subject to available storage.
- P2Pool and P2Pool Mini endpoints for miners using their own hardware.
- Beginner instructions for verifying releases, choosing a payout address and
  checking shares independently.
- Public uptime, version, synchronization and donation-cost reports.
- Reproducible, open-source service and firewall configuration.

Miners keep their own payout addresses and receive protocol payouts directly.
Moonero does not pool, custody or redistribute mining rewards.

## Minimum host

- A provider separate from the money and witness providers.
- 8–16 GB RAM.
- At least 500 GB NVMe storage, with a documented expansion path.
- High or unmetered bandwidth.
- Ubuntu 24.04 LTS or another pinned, supported distribution.
- Provider terms that explicitly permit a public Monero node and P2Pool.

Mining does not run on rented VPS CPUs. The server supplies node and P2Pool
coordination; community members mine on hardware they control.

## Funding boundary

If community donations fund the server, publish the monthly invoice, received
amount, spending and remaining balance. Donations buy no ownership, yield,
allocation, priority, token or promise of returns. Excess funds remain reserved
for documented infrastructure costs or are handled under a policy published
before donations open.

## Phases and evidence

### 1. Reproducible package

- Pinned Monero and P2Pool releases with upstream signatures and hashes.
- System users, systemd units, firewall rules and restricted RPC configuration.
- Automated checks for synchronization, disk headroom and stale software.

Done when a fresh disposable host can reproduce the same configuration and all
local validation checks pass.

### 2. Private burn-in

- Sync the archival chain.
- Run P2Pool and P2Pool Mini without advertising them.
- Measure disk growth, bandwidth, CPU, memory and recovery time.
- Exercise upgrade, restart and corrupted-copy recovery procedures.

Done after at least seven continuous days with no unexplained outage and with a
successful restore on a fresh host.

### 3. Public node

- Open Monero P2P and restricted public RPC only.
- Publish the hostname, onion address if provided, version and health page.
- Enforce connection, bandwidth and abuse limits without logging wallet queries.

Done when outside checks confirm unrestricted administrative RPC remains closed
and the public endpoint exposes no custody infrastructure.

### 4. Community P2Pool

- Publish P2Pool and P2Pool Mini connection instructions.
- Test with a team-owned miner before inviting community miners.
- Publish how miners independently verify shares and payouts.

Done when a test miner receives a protocol payout directly to its own Monero
address and the server has never held that miner's keys or rewards.

## Stop conditions

Do not open the service when storage headroom falls below 25%, either private
security node depends on it, provider terms are unclear, monitoring is not
running, or the public node can reach any wallet, book, operator or backup-key
service.
