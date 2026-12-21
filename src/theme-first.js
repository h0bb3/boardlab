// SPDX-License-Identifier: GPL-3.0-only
// Early light/dark initialization before first paint (CoreCAD pattern).
(() => {
  try {
    const saved = localStorage.getItem('kortlabbet.theme');
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.style.colorScheme = saved;
      document.documentElement.dataset.theme = saved;
    }
  } catch {
    /* ignore storage errors */
  }
})();
