/* Loaded in <head>, before the first paint. Light unless dark was chosen; the
   choice is stored under the same key as in v2, so the two pages share it. */
(function () {
  var stored = null;
  try { stored = localStorage.getItem('lb-theme'); } catch (e) {}
  document.documentElement.dataset.theme = stored === 'dark' ? 'dark' : 'light';
})();
