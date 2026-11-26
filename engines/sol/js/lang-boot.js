/* Runs in <head>, before first paint. For a visitor who reads the site in another
 * language, hold the page for the moment it takes js/i18n.js to fetch the
 * dictionary, so the English text never flashes and then jumps. js/i18n.js removes
 * the hold; the timeout below releases it anyway if anything goes wrong. */
(function () {
  var codes = ['en', 'zh', 'es', 'pt', 'ru', 'ko', 'ja', 'tr', 'vi', 'id', 'fr', 'de', 'hi'];
  var lang = 'en';
  try {
    var q = new URLSearchParams(location.search).get('lang');
    var s = localStorage.getItem('monerochan.lang.v1');
    if (q && codes.indexOf(q) >= 0) lang = q;
    else if (s && codes.indexOf(s) >= 0) lang = s;
    else {
      var list = navigator.languages || [navigator.language];
      for (var i = 0; i < list.length; i++) {
        var base = String(list[i] || '').toLowerCase().split('-')[0];
        if (codes.indexOf(base) >= 0) { lang = base; break; }
      }
    }
  } catch (e) {}
  if (lang === 'en') return;
  var st = document.createElement('style');
  st.id = 'i18n-wait';
  st.textContent = 'body{visibility:hidden}';
  document.head.appendChild(st);
  setTimeout(function () { if (st.parentNode) st.parentNode.removeChild(st); }, 2500);
})();
