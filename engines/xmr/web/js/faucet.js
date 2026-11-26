import { $, $$, copy, health, mountBanner, setStatus, xmr } from './core.js'

await mountBanner()

for (const button of $$('[data-copy]')) {
  button.addEventListener('click', () => copy($(`#${button.dataset.copy}`).textContent.trim(), button))
}

// The numbers in the guide come from this book's own /api/health, so they
// never drift from what the server actually enforces.
try {
  const h = await health()
  const conf = String(h.confirmationsRequired)
  const final = String(h.exitFinalityConfirmations ?? h.confirmationsRequired)
  const minutes = (n) => `${n} (about ${Number(n) * 2} minutes)`
  $('#netname').textContent = h.network
  $('#live-net').textContent = h.simulated ? `${h.network}, simulated wallet` : h.network
  $('#live-conf').textContent = minutes(conf)
  $('#live-final').textContent = minutes(final)
  $('#live-min').textContent = `${xmr(h.minBuy?.atomic ?? h.minBuyAtomic)} XMR`
  for (const node of $$('[data-live="conf"]')) node.textContent = conf
  for (const node of $$('[data-live="final"]')) node.textContent = final
  if (h.network === 'mainnet') {
    setStatus($('#livestatus'), 'bad', 'This book reports MAINNET. This guide is for the stagenet beta; do not follow it with real coins.')
  } else if (h.simulated) {
    setStatus($('#livestatus'), 'warn', 'This book runs a simulated wallet. Payments are simulated with a button; stagenet coins sent here will not be seen.')
  }
} catch (err) {
  for (const id of ['#live-net', '#live-conf', '#live-final', '#live-min']) $(id).textContent = 'unavailable'
  setStatus($('#livestatus'), 'bad', `Could not read this book's settings: ${err.message}. The guide still applies; the numbers above are unknown.`)
}
