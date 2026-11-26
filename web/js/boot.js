// Runs before first paint (classic script in <head>): applies the saved theme and language so the
// page never flashes the wrong one. Default is Dark for everyone; only a theme the user picked sticks.
// (Key v2: earlier builds auto-saved the device's light preference, which is reset to Dark here.)
(function () {
  var d = document.documentElement, t = 'dark', l = null;
  try {
    var saved = localStorage.getItem('jamtis.theme.v2');
    if (saved === 'dark' || saved === 'light' || saved === 'cyber') t = saved;
    l = localStorage.getItem('jamtis.lang');
  } catch (e) { t = 'dark'; }
  d.setAttribute('data-theme', t);
  if (l) d.setAttribute('lang', l);
  var m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', t === 'light' ? '#f5f5f7' : '#000000');
})();
