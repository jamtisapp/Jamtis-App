# The vault ceremony: setting up and using the 2-of-3 multisig vault

This runbook is for the three people who hold the vault's keys: the **operator** and **two
guardians** (A and B). It covers making the vault, checking it, backing it up, spending from it,
keeping it in sync, and what to do when someone is gone.

Why the vault exists (`server/custody.js`): the book keeps only a working float in the
operator's hot wallet. Everything above the float is swept to this vault. Any two of the three
key holders can move money out of the vault. One alone cannot, and that includes the operator.

Written for **monero-wallet-cli v0.18.5.4** (the latest release on 16 Oct 2026). Every command
and output quoted here was checked against the v0.18.5.x source (`src/simplewallet/simplewallet.cpp`,
`src/multisig/`). See `audit/xmr-wizard-review.md` for the file and line references. If you use
a newer release, read its release notes for multisig changes first.

> **Rules for the whole ceremony.** Nobody ever sends anyone a seed, a wallet file or a
> password. The setup messages go **only to the other two key holders**, over a private,
> end-to-end encrypted channel, never in a group with anyone else, never by email, never in a
> screenshot. The first message contains your **private view key**.

## Credit

Cheese (@CheeseXMR) built the XMR Multisig Wizard, a stateless page that walks a group through
this ceremony. It shaped this runbook's structure. We reviewed it at commit
[`0ea58643c6788837f46af0dd5e14ecd2dfd5c930`](https://github.com/xCheeseDev/xmr-wizard/tree/0ea58643c6788837f46af0dd5e14ecd2dfd5c930)
(17 Oct 2026 UTC). It has no licence, so we link to it and do not copy it.

At that commit it predates the current CLI. It expects `MultisigV1…` strings and has no
`exchange_multisig_keys` step, so **follow this runbook, not the wizard**. The full list is in
`audit/xmr-wizard-review.md`. Never load a live web page during a real-money ceremony: a page
can change between the review and the moment you use it.

## 1. What each person needs

- **A computer you control**: ideally a dedicated laptop or a fresh OS install used for
  nothing else. Turn on full-disk encryption and install OS updates. Remove remote-access
  tools, clipboard managers and cloud sync from the wallet folder. Do not run screen recording.
- **Offline is better, within limits.** The key-exchange steps never touch the network. Our
  drills, though, ran with a node connected, and spending always needs one. Keep the machine
  offline except when the wallet has to reach a node.
- **A Monero node**: your own `monerod` if you can, otherwise a node you trust, over Tor if
  possible. A remote node sees your IP address and when your wallet asks about transactions.
- **A private channel to the other two**: an end-to-end encrypted chat that only the three of
  you are in (for example a Signal group with disappearing messages), able to send text and
  small files.
- **About an hour, all three together, on a voice or video call.** The setup has to be done in
  one sitting: see "Keep the wallet open" below.
- **Backup media**: two encrypted USB sticks, or paper and a safe place. See section 5.

## 2. Download monero-wallet-cli and verify it

Download only from getmonero.org. Before running anything, check two things: that `hashes.txt`
is signed by binaryFate's GPG key, and that your download matches the hash listed in it.

binaryFate's key fingerprint is:

```
81AC 591F E9C4 B65C 5806  AFC3 F0AF 4D46 2A0B DF92
```

(This is the issuer fingerprint inside the signature on `hashes.txt`, read on 16 Oct 2026. It
also matches `utils/gpg_keys/binaryfate.asc` in the Monero repository.)

### Linux

```sh
curl -LO https://raw.githubusercontent.com/monero-project/monero/v0.18.5.4/utils/gpg_keys/binaryfate.asc
gpg --show-keys binaryfate.asc          # the fingerprint must be the one above
gpg --import binaryfate.asc
curl -LO https://www.getmonero.org/downloads/hashes.txt
gpg --verify hashes.txt                 # must say: Good signature from "binaryFate <binaryfate@getmonero.org>"
curl -LO https://downloads.getmonero.org/cli/monero-linux-x64-v0.18.5.4.tar.bz2
sha256sum monero-linux-x64-v0.18.5.4.tar.bz2
grep monero-linux-x64-v0.18.5.4.tar.bz2 hashes.txt   # the two hashes must be identical
tar xjf monero-linux-x64-v0.18.5.4.tar.bz2
```

### Windows (PowerShell, with Gpg4win installed)

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/monero-project/monero/v0.18.5.4/utils/gpg_keys/binaryfate.asc -OutFile binaryfate.asc
gpg --show-keys binaryfate.asc
gpg --import binaryfate.asc
Invoke-WebRequest https://www.getmonero.org/downloads/hashes.txt -OutFile hashes.txt
gpg --verify hashes.txt
Invoke-WebRequest https://downloads.getmonero.org/cli/monero-win-x64-v0.18.5.4.zip -OutFile monero-win-x64-v0.18.5.4.zip
(Get-FileHash .\monero-win-x64-v0.18.5.4.zip -Algorithm SHA256).Hash.ToLower()
Select-String -Path hashes.txt -Pattern monero-win-x64-v0.18.5.4.zip
Expand-Archive .\monero-win-x64-v0.18.5.4.zip
```

(`certutil -hashfile monero-win-x64-v0.18.5.4.zip SHA256` gives the same hash.)

### macOS (with `brew install gnupg` or GPG Suite)

```sh
curl -LO https://raw.githubusercontent.com/monero-project/monero/v0.18.5.4/utils/gpg_keys/binaryfate.asc
gpg --show-keys binaryfate.asc
gpg --import binaryfate.asc
curl -LO https://www.getmonero.org/downloads/hashes.txt
gpg --verify hashes.txt
curl -LO https://downloads.getmonero.org/cli/monero-mac-armv8-v0.18.5.4.tar.bz2   # Intel Macs: monero-mac-x64-…
shasum -a 256 monero-mac-armv8-v0.18.5.4.tar.bz2
grep monero-mac-armv8-v0.18.5.4.tar.bz2 hashes.txt
tar xjf monero-mac-armv8-v0.18.5.4.tar.bz2
```

For a cross-check, here are the hashes in the signed `hashes.txt` on 16 Oct 2026. The signed
file is the authority, not this page:

| File | SHA-256 |
|------|---------|
| monero-linux-x64-v0.18.5.4.tar.bz2 | `ba2928962c101b609434bf8c1b43ad59ebe96c5525977284ca599d8bf0f02d10` |
| monero-win-x64-v0.18.5.4.zip | `1ccac3b476ba75bf6dfdfa848f6520a79b64cdf3457a160eaa0dad82d5a2a042` |
| monero-mac-armv8-v0.18.5.4.tar.bz2 | `d457de7c8a1ad42e3232fdea6d9f9003be9652143fb8f719c1fc906aa6b4917b` |
| monero-mac-x64-v0.18.5.4.tar.bz2 | `9fefa7f5f7ae60fbd8d0ad18842b76c56ed161eca4ffb4f8b5f4800e5033b146` |

`gpg --verify` also warns that the key "is not certified with a trusted signature". That warning
is normal. The fingerprint check above is what counts. If the signature is **BAD** or the hashes
differ, stop and tell the others.

## 3. Make a fresh wallet (each person, before the call)

Each of you makes a brand-new wallet that has never received anything. Use your own name in the
file name. Mainnet node port is 18081. For a stagenet rehearsal, add `--stagenet` and use port
38081.

```sh
monero-wallet-cli --generate-new-wallet vault-guardianA --daemon-address <node>:18081
```

- Choose a strong password. You will type it at almost every step.
- The wallet shows a 25-word seed. **This is not the vault backup.** It is the base key that
  your vault key is built from. Treat it as secret as the multisig seed in section 5: if a
  co-signer ever learned it, they could rebuild your share and spend alone. Either store it as
  carefully as the multisig seed, or destroy it once your multisig seed backup is checked.
  Never send it to anyone.
- Do not send any Monero to this wallet. The CLI refuses to make a multisig from a wallet that
  has been used ("This wallet has been used before").

Then, in the same wallet:

```
set enable-multisig-experimental 1
```

It asks for your password. Without this setting, every multisig command fails with "multisig is
disabled".

Then, still before the call:

```
set ask-password 0
```

**Do not skip this.** In the stagenet ceremony (`docs/stagenet-run.md`), with the default
`ask-password 2` and the wallet reopened for each round, the last exchange round failed on all
three wallets with "Failed to derive public key", and those wallets could not be repaired:
changing the setting afterwards did not help. With `ask-password 0` set before
`prepare_multisig`, the same close-and-reopen flow worked (checked on two separate trios: 0
succeeded, 2 failed). The wallet file stays encrypted with your password either way; the setting
only stops the CLI re-locking the keys in memory between commands. You can set it back to 2
once the vault is ready.

## 4. The ceremony (all three on the call)

### Keep the wallet open

Open `monero-wallet-cli` before step 1 and, to be safe, **do not close it until step 4 says the
wallet is ready**. On v0.18.5.1 the final round can fail with "Failed to derive public key". The
stagenet ceremony traced that to `ask-password 2` (section 3), not to closing the wallet:
closing and reopening between rounds worked with `ask-password 0`. Keeping it open costs
nothing and covers any other cause (see also monero-project/monero#9595, not independently
verified). If it happens anyway, start again with three fresh wallets (section 3).

Do not trust any address the wallet shows before step 4. After `make_multisig` it shows a
placeholder (`51sLpF8fWaK1111…` on stagenet), and after the first exchange a real-looking
address that is not final. Fund only after all three print "successfully created" with the
same address.

### Who sends what

Label every message with the round and your name ("R1 from A"). Rounds 2 and 3 both start with
`MultisigxV2Rn`, and mixing them up is the easiest mistake to make.

| Round | Command (each person) | Prints | Send to | Sensitivity |
|-------|-----------------------|--------|---------|-------------|
| 1 | `prepare_multisig` | `MultisigxV2R1…` | the other two only | **Secret**: contains your private view key |
| 2 | `make_multisig 2 <R1 from other #1> <R1 from other #2>` | "Another step is needed", then `MultisigxV2Rn…` | the other two only | Private: co-signers only |
| 3 | `exchange_multisig_keys <R2 from other #1> <R2 from other #2>` | "Another step is needed", then a new `MultisigxV2Rn…` | the other two only | Private: co-signers only |
| 4 | `exchange_multisig_keys <R3 from other #1> <R3 from other #2>` | "Multisig wallet has been successfully created. Current wallet type: 2/3", then "Multisig address: …" | nobody: read it aloud (next step) | Public |

Notes:

- `2` in `make_multisig 2` is the threshold, the number of signatures a spend needs.
- In each round, paste the two strings you received, not your own. The order of the two does
  not matter.
- Copy each string whole, as one line. A truncated string fails with an error. If one fails,
  ask for it again rather than editing it.
- For 2-of-3, the current wallet needs exactly **two** `exchange_multisig_keys` rounds after
  `make_multisig`. The source rule is N − M + 1 = 2 key-exchange rounds, plus one verification
  round. If round 4 still says "Another step is needed", stop: someone pasted strings from the
  wrong round.
- These setup strings are not public, whatever other guides say. Once the vault is made, delete
  them from the chat.

### Check the address: all three must match

1. Each person runs `address` and reads out the first 8 and the last 8 characters, in turn, on
   the call. Each person checks against the address in **their own** CLI, not against a pasted
   copy.
2. The operator also runs the offline check with the three addresses, as each person reported
   them:

   ```sh
   node tools/vault-ceremony-check.mjs --network mainnet \
     --address <operator's> --address <guardian A's> --address <guardian B's>
   ```

   It checks that each address is a valid Monero address for the network (base58 and checksum),
   that it is a standard address, that all three are identical, and that the vault is 2-of-3. It
   takes **public addresses only**, and it refuses (without printing back) anything that looks
   like a seed, a private key, a key field or a full kex message. If you want, also add the
   **prefix and length** of each kex message, never the message itself:
   `--kex 1:MultisigxV2R1:<length> …` for round 1 and `--kex 2:MultisigxV2Rn:<length>`,
   `--kex 3:…` for the rounds after. It then checks that each round has one message per person
   with the right prefix.
3. If anything differs: **do not fund it.** Start again with fresh wallets.
4. Before real money goes in, run a small test cycle: send a small amount to the vault, sync
   (section 6), spend it back with two signers (section 7), and sync again.

The final address goes into `XMRPAD_VAULT_ADDRESS`, which also appears as `custody.vaultAddress`
in the signed rules. A change to it waits out the rules notice period.

## 5. Back up your own key (each person)

Each person backs up **their own** multisig wallet. Nobody holds a copy of anyone else's.

1. In the finished multisig wallet, run `seed` (or `encrypted_seed` to add a passphrase). It
   prints your **multisig seed**. This is a long hex string, not 25 words: from the wallet2
   layout it is about 600 hex characters for 2-of-3. It contains your spend share, the vault's
   private view key and your multisig key shares. Anyone holding two of the three multisig seeds
   can spend the vault.
2. Run `restore_height` and write the number down next to the seed.
3. Copy the wallet files (`vault-guardianA` and `vault-guardianA.keys`) to the encrypted backup
   media. The `.keys` file is protected by your wallet password, so store the password
   separately.
4. Keep two copies in two places. Paper works too, but copying 600 hex characters by hand is
   error-prone. If you use paper, have someone read it back to you, or test-restore from it.

To restore (on a fresh machine):

```sh
monero-wallet-cli --restore-multisig-wallet --generate-new-wallet vault-guardianA-restored \
  --restore-height <height> --daemon-address <node>:18081
```

It asks "Specify multisig seed". Paste the hex. If you used `encrypted_seed`, also give the
passphrase. Then run `set enable-multisig-experimental 1`, `refresh`, and a full sync with the
others (section 6) before you sign anything. *This restore path comes from the source code. It
has not yet been run in our drills. The stagenet run should prove it (section 10).*

## 6. Keep the vault in sync

A multisig wallet cannot tell on its own which of its outputs have been spent. The key holders
have to swap "multisig info". Without that, a spend cannot be built (`transfer` fails), the
balance looks too high, and the book's reading of the vault overstates it (`custody.observeVault`
says so).

Each person, in their multisig wallet:

```
refresh
export_multisig_info ms-guardianA-2026-10-16
```

This writes a **file**. It does not print a string. Send the file to the other two over the
private channel. Each person then imports the files from the others:

```
import_multisig_info ms-operator-2026-10-16 ms-guardianB-2026-10-16
```

2-of-3 needs at least one other file. Import every file you have.

**When to sync**

- before every spend (required),
- after every spend, so every wallet knows what left,
- and at least **once a month** even if nothing moved, because the book keeps sweeping new money
  in and every new output needs a sync before it can be spent. The reserves page flags a sync
  older than 31 days.

After each sync, the operator records the date (the sync files and their contents are not sent
to the book):

```sh
node tools/ops-action.mjs vault-sync "*" "operator + guardian A + guardian B exchanged multisig info"
```

This signs a `vault-sync` operator action. It changes nothing in the book. Its time is published
as the vault's "last multisig sync" on `/api/health`, the reserves page and the rules page, and
it appears in the public audit trail at `/api/ops/actions`. It is the operator's signed
statement, not something the book can see for itself.

## 7. Spending from the vault (two signers)

Routine spends are float refills (vault → hot wallet). In a recovery, the payouts follow the
recovery manifest. The commands are the same either way. The example below has the operator
propose and guardian A co-sign.

1. **Sync** first (section 6), at least between the two signers.
2. **Propose** (operator):

   ```
   transfer <destination address> <amount>
   ```

   The CLI shows the transaction and asks for confirmation. It then writes the file
   `multisig_monero_tx` ("Unsigned transaction(s) successfully written to file:
   multisig_monero_tx"). Your signature is already in it. **Do not run `sign_multisig` on your
   own transaction**: the wallet refuses with "Transaction already signed by this private key".
   Send the file to the co-signer. Separately, in words, send what it is for: destination,
   amount and reason.
3. **Check and co-sign** (guardian A):

   ```
   sign_multisig multisig_monero_tx
   ```

   Before "Is this okay?", the CLI prints the amount, the fee and the destination. **This is
   where you check the transfer** (the CLI has no separate `describe_transfer` command; that
   one exists only in wallet-rpc). Compare every character of the destination and the amount
   with the request. If anything differs, answer **N** and call the proposer. If everything
   matches, answer Y. With two signatures, it prints "Transaction successfully signed to file
   multisig_monero_tx, txid …" and "It may be relayed to the network with submit_multisig".
4. **Submit** (either of you):

   ```
   submit_multisig multisig_monero_tx
   ```

5. **Sync again** (section 6) and record it with `vault-sync`.

To move everything (for example into a new vault), use `sweep_all <address>` instead of
`transfer`. It writes the same `multisig_monero_tx` file and follows the same steps.

The same flow scripted over wallet-rpc is `tools/vault-refill.mjs <signer1-rpc> <signer2-rpc>
<destination> <atomic>`. It syncs both ways, builds, co-signs and submits.

## 8. If a guardian disappears

- **The vault still works.** Any two of three can sign, so the operator and the remaining
  guardian can do everything above.
- **But you are one loss away from a frozen vault.** If one more key is lost, nobody can ever
  move the money.
- **You cannot remove a signer from an existing multisig.** The fix is a new vault:
  1. Choose a replacement guardian, and run sections 2 to 5 for a **new** 2-of-3 vault (operator,
     remaining guardian, new guardian), with fresh wallets.
  2. Publish the new address as a signed rules change to `custody.vaultAddress`. It waits out
     the notice period.
  3. Sync the old vault, then the operator and the remaining guardian `sweep_all` it into the new
     address (section 7).
  4. Check that the old vault is empty after the next sync, then retire it: keep the backups
     until you are sure nothing else arrives there.
- If the guardian may have been **compromised**, not just lost (seed stolen, device seized),
  do the same without delay. An attacker with one key needs only one more.

## 9. If the operator disappears

The two guardians together can spend the vault without the operator. They pay holders from the
**guardian copy of the signed recovery manifest**, using the rule in `docs/recovery.md` section 6.
They sign with the commands in section 7 (guardian A proposes, guardian B co-signs) or with
`tools/vault-refill.mjs`, after a sync between the two of them.

Know before it happens:

- The hot float leaves with the operator. Only the vault can be recovered, so the guardians will
  hold less than the manifest's reserves add up to. How to scale payouts in that case is an
  **open owner decision** (`audit/xmr-wizard-review.md`, G4).
- The guardian copy is served only to the operator. If the server is gone, guardians can only
  use the newest copy they saved. How often they receive and store it is also an **open owner
  decision** (G5).

## 10. Stagenet proof

The full 2-of-3 ceremony from this runbook was run on stagenet (v0.18.5.1, 17 Oct 2026); the
txids and the pass/fail table are in `docs/stagenet-run.md`, section "Vault ceremony". Setup
(every round) and the multisig-seed restore were done with `monero-wallet-cli`; funding, syncs
and spends with `monero-wallet-rpc`, which runs the same wallet code.

What it settled for this runbook:

- 2-of-3 needs `make_multisig 2` and then exactly two `exchange_multisig_keys` rounds.
- `set ask-password 0` before `prepare_multisig` is required when the wallet is reopened between
  rounds (section 3); the first attempt without it failed and had to start over.
- The multisig seed is a 592-character hex string; `--restore-multisig-wallet` restores it to
  the same vault address, after which a sync is needed before the balance is right.
- Every deposit into the vault needs a sync before it can be spent, not only every spend.
- A wallet that missed a sync overstates the balance, but only by outputs that arrived after its
  last sync: in the drill the stopped operator showed exactly the recovery payout too much until
  it imported the guardians' info.

Not exercised on stagenet: signing a spend with the CLI (every spend there used RPC), and moving
sync files between the CLI and RPC.
