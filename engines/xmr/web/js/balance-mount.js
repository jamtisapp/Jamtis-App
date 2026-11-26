// Mounts the full balance card on any page element marked data-balance-card
// (the Wallet page). Hidden when this book has balances off.
import { mountBalanceCard } from './balance.js'

for (const host of document.querySelectorAll('[data-balance-card]')) {
  mountBalanceCard(host, { heading: host.dataset.balanceCard || 'Your XMR balance' }).catch((err) => {
    host.hidden = false
    host.textContent = `Could not load your balance: ${err.message}`
  })
}
