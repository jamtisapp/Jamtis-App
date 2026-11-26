// terminal.html is two views. With a coin (?asset=…) or ?view=trade it is the
// chart-and-trade terminal (terminal.js). Without one it opens on the trenches
// (trenches.js), and only that module is loaded, so the 687 KB chart engine
// and its polling never start on the trenches.
const q = new URLSearchParams(location.search)
if (q.has('asset') || q.get('view') === 'trade') {
  document.getElementById('trenches')?.remove()
  import('./terminal.js')
} else {
  document.body.classList.add('tr-on')
  document.getElementById('trenches').hidden = false
  import('./trenches.js')
}
