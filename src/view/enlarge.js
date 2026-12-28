// SPDX-License-Identifier: GPL-3.0-only
// A drawing from Export in a large dialog, with zoom. `name` prefixes the element IDs.
const $ = id => document.getElementById(id);

export function createEnlarged({ name, label, preview, heading, openModal, closeModal }) {
  const image = () => !$('modal-backdrop').hidden && $('modal-dialog').dataset.mode === name && $(`${name}-large`);

  $(`${name}-open`).addEventListener('click', () => {
    if (!preview.src) return;
    openModal(heading(), name,
      `<div id="${name}-zoom" class="segmented drawing-zoom" role="group" aria-label="Zoom">${[['Fit', 1], ['2×', 2], ['4×', 4]]
        .map(([text, zoom]) => `<button type="button" data-zoom="${zoom}" aria-pressed="${zoom === 1}">${text}</button>`).join('')}</div>` +
      `<div id="${name}-pane" class="drawing-pane" tabindex="0" role="region" aria-label="${label}"></div>`);
    const pane = $(`${name}-pane`), large = preview.cloneNode();
    large.id = `${name}-large`;
    pane.append(large);
    pane.focus({ preventScroll: true });
    $(`${name}-zoom`).addEventListener('click', e => {
      const button = e.target.closest('button');
      if (!button) return;
      // Keep the middle of the pane in the middle.
      const [x, y] = [(pane.scrollLeft + pane.clientWidth / 2) / large.clientWidth, (pane.scrollTop + pane.clientHeight / 2) / large.clientHeight];
      large.style.width = `${button.dataset.zoom * 100}%`;
      for (const b of $(`${name}-zoom`).children) b.setAttribute('aria-pressed', String(b === button));
      pane.scrollTo(x * large.clientWidth - pane.clientWidth / 2, y * large.clientHeight - pane.clientHeight / 2);
    });
  });

  return {
    isOpen: () => Boolean(image()),
    // An agent can change the board while the enlarged view is open.
    sync(shown) {
      const large = image();
      if (!large) return;
      if (!shown) closeModal();
      else if (large.src !== preview.src) {
        large.src = preview.src;
        large.alt = preview.alt;
        $('modal-title').textContent = heading();
      }
    },
  };
}
