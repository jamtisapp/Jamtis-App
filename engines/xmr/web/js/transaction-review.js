let reviewSequence = 0

const atomic = (value) => BigInt(value ?? 0)

/** Fee rows are shown only when the quote names that fee. Zero is still authoritative. */
export function reviewFeeRows(quote, xmr, { includeExit = false } = {}) {
  const fields = [
    ['platformFeeAtomic', 'Platform fee'],
    ['creatorFeeAtomic', 'Creator fee'],
    ['holderFeeAtomic', 'Holder fee'],
    ['lpFeeAtomic', 'LP fee'],
    ['terminalFeeAtomic', 'Terminal fee'],
  ]
  if (includeExit) fields.push(['withdrawalFeeAtomic', 'Withdrawal fee'], ['exitFeeAtomic', 'Network fee'])
  return fields
    .filter(([key]) => Object.hasOwn(quote ?? {}, key))
    .map(([key, label]) => [label, `${xmr(atomic(quote[key]))} XMR`])
}

export function effectivePriceAtomic(totalAtomic, units) {
  const total = atomic(totalAtomic)
  const count = atomic(units)
  return count > 0n ? total / count : null
}

/**
 * One protected, keyboard-operable checkpoint before money moves or an address
 * is created. All values are supplied by the caller from live quote/policy data.
 */
export function reviewTransaction({ project, action, rows = [], consequence, confirmLabel }) {
  if (!globalThis.document) throw new Error('transaction review needs a document')
  const previous = document.activeElement
  const id = `transaction-review-${++reviewSequence}`
  const dialog = document.createElement('dialog')
  dialog.className = 'tx-review'
  dialog.setAttribute('aria-labelledby', `${id}-title`)
  dialog.setAttribute('aria-describedby', `${id}-consequence`)

  const form = document.createElement('form')
  form.method = 'dialog'
  const heading = document.createElement('h2')
  heading.id = `${id}-title`
  heading.tabIndex = -1
  heading.textContent = 'Review transaction'
  const lead = document.createElement('p')
  lead.className = 'tx-review-lead'
  lead.textContent = `${project} · ${action}`
  const details = document.createElement('dl')
  details.className = 'tx-review-rows'
  for (const [label, value] of rows) {
    const dt = document.createElement('dt')
    const dd = document.createElement('dd')
    dt.textContent = label
    dd.textContent = value
    details.append(dt, dd)
  }
  const note = document.createElement('p')
  note.id = `${id}-consequence`
  note.className = 'tx-review-note'
  note.textContent = consequence
  const actions = document.createElement('div')
  actions.className = 'tx-review-actions'
  const cancel = document.createElement('button')
  cancel.type = 'submit'
  cancel.value = 'cancel'
  cancel.textContent = 'Go back'
  const confirm = document.createElement('button')
  confirm.type = 'submit'
  confirm.value = 'confirm'
  confirm.className = 'primary'
  confirm.textContent = confirmLabel
  actions.append(cancel, confirm)
  form.append(heading, lead, details, note, actions)
  dialog.append(form)
  document.body.append(dialog)

  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const accepted = dialog.returnValue === 'confirm'
      dialog.remove()
      previous?.focus?.({ preventScroll: true })
      resolve(accepted)
    }, { once: true })
    dialog.showModal()
    dialog.scrollTop = 0
    form.scrollTop = 0
    heading.focus({ preventScroll: true })
  })
}
