import { $, $$, ApiError, api, copy, el, mountBanner, tokens, xmr } from './core.js'

const info = await mountBanner()

const PANELS = ['#coverpanel', '#rootpanel', '#proofpanel', '#verifypanel', '#caveatpanel']
const when = (ms) => (ms ? new Date(Number(ms)).toLocaleString() : 'unknown')

for (const button of $$('[data-copy]')) {
  button.addEventListener('click', () => copy($(`#${button.dataset.copy}`).textContent, button))
}

$('#reload').addEventListener('click', () => load())

function showPanels(on) {
  for (const id of PANELS) $(id).hidden = !on
}

function setState(...children) {
  $('#state').replaceChildren(...children)
}

async function load() {
  const reload = $('#reload')
  reload.disabled = true
  setState(
    el('div', { class: 'skeleton', 'aria-hidden': 'true' }),
    el('p', { class: 'muted', text: 'Asking the wallet for a proof. A fresh one can take a little while…' }),
  )
  try {
    render(await api.reserves())
  } catch (err) {
    showPanels(false)
    const unavailable = err instanceof ApiError && /no reserve proof is available/i.test(err.message)
    setState(
      el(
        'p',
        { class: 'status status-bad', role: 'alert' },
        unavailable
          ? `${err.message}. Nothing is shown rather than an unverified figure. Try again in a minute; if it persists, the operator's wallet is offline or cannot sign.`
          : `Could not load the reserve proof: ${err.message}`,
      ),
    )
  } finally {
    reload.disabled = false
  }
}

function render(d) {
  const notes = []
  if (d.simulated) {
    notes.push(
      el(
        'p',
        { class: 'status status-warn' },
        'SIMULATED WALLET. The signature below is a labelled placeholder, not a reserve proof, and check_reserve_proof will reject it. Nothing here is real Monero.',
      ),
    )
  }
  notes.push(
    el(
      'p',
      { class: 'status status-info' },
      d.cached
        ? `Showing the proof signed at ${when(d.generatedAt)}. A new one is made after ${when(d.expiresAt)}.`
        : `Freshly signed at ${when(d.generatedAt)}.`,
    ),
  )
  setState(...notes)

  // --- held vs owed
  const balance = BigInt(d.balanceAtomic)
  const owed = BigInt(d.liabilitiesAtomic)
  const unit = d.network === 'mainnet' ? 'XMR' : `${d.network} XMR`
  $('#balance').textContent = `${xmr(balance)} ${unit}`
  $('#owed').textContent = `${xmr(owed)} ${unit}`
  $('#unlocked').textContent = `${xmr(d.unlockedAtomic)} ${unit}`
  $('#network').textContent = d.simulated ? `${d.network} (simulated)` : d.network
  $('#height').textContent = String(d.height)
  $('#generated').textContent = when(d.generatedAt)
  $('#expires').textContent = when(d.expiresAt)
  // The bar is the share of the balance that is already owed: full or red
  // means the wallet could not pay everyone at once.
  const meter = $('#covermeter')
  meter.hidden = owed === 0n && balance === 0n
  if (!meter.hidden) {
    const share = balance > 0n ? Number((owed * 10000n) / balance) / 100 : 100
    const fill = $('#coverfill')
    fill.style.width = `${Math.min(100, share)}%`
    meter.dataset.state = d.covered ? 'good' : 'bad'
    const words =
      balance > 0n
        ? `${share.toFixed(share < 10 ? 2 : 1)}% of the wallet balance is owed to supporters.`
        : 'The wallet reports no balance against what is owed.'
    $('#covertrack').setAttribute('aria-label', words)
    $('#covertext').textContent = words
  }
  const verdict = $('#verdict')
  if (owed === 0n && balance === 0n) {
    verdict.className = 'verdict muted'
    verdict.textContent = 'Nothing is owed and nothing is held yet.'
  } else if (d.covered) {
    verdict.className = 'verdict verdict-good'
    verdict.textContent = `Covered: the wallet reports ${xmr(balance - owed)} ${unit} more than it owes.`
  } else {
    verdict.className = 'verdict verdict-bad'
    verdict.textContent = `Short: the wallet reports ${xmr(owed - balance)} ${unit} less than it owes.`
  }

  // --- liability root
  const root = d.liabilityRoot
  if (!root) {
    $('#rootbody').replaceChildren(
      el('p', { class: 'empty', text: 'No liability root has been published yet, so there is no signed list of what is owed. The message says liability_root=none.' }),
    )
  } else {
    $('#rootbody').replaceChildren(
      el(
        'div',
        { class: 'copyrow' },
        el('pre', { id: 'rootvalue', 'aria-label': 'liability root', text: root.root }),
        el('button', { class: 'small', type: 'button', 'aria-label': 'copy liability root', onclick: (e) => copy(root.root, e.currentTarget) }, 'copy'),
      ),
      el(
        'dl',
        { class: 'kv' },
        el('dt', { text: 'Entries in the list' }),
        el('dd', { text: String(root.leafCount) }),
        el('dt', { text: 'Units owed across all coins' }),
        el('dd', { text: tokens(root.totalUnits, info?.tokensPerUnit ?? 1n) }),
        el('dt', { text: 'Published at height' }),
        el('dd', { text: String(root.height) }),
        el('dt', { text: 'Published' }),
        el('dd', { text: when(root.publishedAt) }),
        el('dt', { text: 'Operator signature' }),
        el('dd', { class: root.signatureValid ? 'verdict-good' : 'verdict-bad', text: root.signatureValid ? 'valid' : 'DOES NOT VERIFY' }),
      ),
      // The key is 64 hex characters; inside the two-column list it squeezed
      // the labels to one word per line at 390px, so it gets its own row.
      el('h3', { id: 'h-operator', text: 'Operator key that signed it' }),
      el(
        'div',
        { class: 'copyrow' },
        el('pre', { 'aria-labelledby': 'h-operator', text: root.operatorPk }),
        el('button', { class: 'small', type: 'button', 'aria-label': 'copy operator key', onclick: (e) => copy(root.operatorPk, e.currentTarget) }, 'copy'),
      ),
    )
  }

  // --- the proof
  $('#address').textContent = d.address
  $('#message').textContent = d.message
  $('#signature').textContent = d.signature

  // --- verify instructions, with the real values filled in
  for (const node of document.querySelectorAll('.xp-origin')) node.textContent = location.origin
  $('#clisteps').replaceChildren(...d.verify.cli.map((step) => el('li', { text: step })))
  $('#clicmd').textContent = `check_reserve_proof ${d.address} reserve.sig ${d.message}`
  $('#rpcnote').textContent = `${d.verify.rpc.note} Send this body to your wallet's /json_rpc endpoint:`
  $('#rpcbody').textContent = JSON.stringify(
    { ...d.verify.rpc.request, params: { address: d.address, message: d.message, signature: d.signature } },
    null,
    2,
  )
  $('#reading').textContent = d.verify.readingTheResult

  $('#caveats').replaceChildren(...d.caveats.map((c) => el('li', { text: c })))
  showPanels(true)
}

// Sync at least this often (the vault runbook says monthly, and around every
// spend); older than this is flagged rather than hidden.
const SYNC_STALE_DAYS = 31

function renderVault(c) {
  if (!c) return
  const body = []
  if (!c.enabled) {
    body.push(el('p', { class: 'status status-warn', text: 'No vault is configured: the operator alone can spend the whole reserve.' }))
  } else {
    const sync = c.lastMultisigSync
    const days = sync ? Math.floor((Date.now() - Number(sync.at)) / 86_400_000) : null
    body.push(
      el('h3', { id: 'h-vault', text: 'Vault address' }),
      el(
        'div',
        { class: 'copyrow' },
        el('pre', { 'aria-labelledby': 'h-vault', text: c.vaultAddress }),
        el('button', { class: 'small', type: 'button', 'aria-label': 'copy vault address', onclick: (e) => copy(c.vaultAddress, e.currentTarget) }, 'copy'),
      ),
      el(
        'dl',
        { class: 'kv' },
        el('dt', { text: 'Last multisig sync' }),
        el('dd', { text: sync ? `${when(sync.at)} (${days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'} ago`})` : 'never attested' }),
      ),
    )
    if (!sync || days > SYNC_STALE_DAYS) {
      body.push(
        el(
          'p',
          { class: 'status status-warn' },
          sync
            ? `The vault's key holders have not reported a sync for over ${SYNC_STALE_DAYS} days.`
            : 'The vault\'s key holders have not reported a sync yet.',
        ),
      )
    }
    body.push(
      el(
        'p',
        { class: 'muted' },
        'Money above the hot float is swept to this 2-of-3 multisig address: the operator plus two guardians, any two of whom must sign to move it. ' +
          'A multisig wallet only learns about its own spends when its key holders swap multisig info, so the sync date says how fresh the vault\'s view is. ' +
          'The date is the operator\'s signed statement, listed with every other operator action at ',
        el('a', { href: '/api/ops/actions', text: '/api/ops/actions' }),
        '. The same address is in the signed ',
        el('a', { href: '/rules', text: 'rules' }),
        '.',
      ),
    )
  }
  $('#vaultmodel').textContent = c.model ?? ''
  $('#vaultbody').replaceChildren(...body)
  $('#vaultpanel').hidden = false
}

renderVault(info?.custody)
await load()
