// SPDX-License-Identifier: GPL-3.0-only
// Export → Fab drawing: the preview, its two choices and the enlarged view.
import { exportFabDrawing, localDate, SOLDER_MASKS, SURFACE_FINISHES } from './fab-drawing.js';

const $ = id => document.getElementById(id);

export function createFabDrawingCard({ store, run, toast, openModal, closeModal }) {
  const mask = $('fab-drawing-mask'), finish = $('fab-drawing-finish'), preview = $('fab-drawing-preview');
  let root, key = [], drawing = null, error = '';
  const heading = () => `Fab drawing · ${drawing.info.title}`;
  const enlarged = () => !$('modal-backdrop').hidden && $('modal-dialog').dataset.mode === 'fab-drawing' && $('fab-drawing-large');
  const chosen = () => ({ solder_mask: mask.value || undefined, surface_finish: finish.value || undefined });

  for (const [select, values] of [[mask, SOLDER_MASKS], [finish, SURFACE_FINISHES]]) {
    select.append(new Option('', ''), ...values.map(v => new Option(v, v)));
    select.addEventListener('change', () => update(true));
  }

  // Drawn only while Export is open, and again only when something on it has changed.
  function update(visible) {
    const large = enlarged();
    visible ||= Boolean(large);
    const board = store.current(), rev = store.currentRev(), project = store.currentProject();
    const stale = Boolean(project?.stale?.pcb);
    const ready = Boolean(board) && !stale;
    if (root !== store.state.history[0]) {
      root = store.state.history[0];
      mask.value = finish.value = '';
    }
    if (visible && ready) {
      const options = { ...chosen(), revision: rev.revision, title: project?.meta.name, date: localDate() };
      const next = [board.inspect, board.boardBytes, ...Object.values(options)];
      if (next.length !== key.length || next.some((v, i) => v !== key[i])) {
        key = next;
        drawing = null;
        error = '';
        try {
          // What the board file says, or the default, whatever is chosen now.
          const stated = options.solder_mask || options.surface_finish
            ? exportFabDrawing(board, { ...options, solder_mask: undefined, surface_finish: undefined }).info : null;
          drawing = exportFabDrawing(board, options);
          for (const [select, name] of [[mask, 'solder_mask'], [finish, 'surface_finish']]) {
            const { value, source } = (stated ?? drawing.info)[name];
            select.options[0].textContent = `${value} (${source})`;
          }
        } catch (err) {
          console.warn('Fab drawing:', err.message);
          error = 'Could not draw this board.';
        }
        if (drawing) {
          const { info } = drawing;
          preview.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(drawing.text)}`;
          preview.alt = `Fabrication drawing of ${info.title}: ${info.width_mm} × ${info.height_mm} mm, ${info.total_holes} holes, ${info.copper_layers} copper layers`;
          $('fab-drawing-warnings').replaceChildren(...info.warnings.map(w => Object.assign(document.createElement('li'), { textContent: w })));
          $('fab-drawing-warnings').hidden = !info.warnings.length;
        }
      }
    }
    const shown = ready && drawing;
    // An agent can change the board while the enlarged view is open.
    if (large && !shown) closeModal();
    else if (large && large.src !== preview.src) {
      large.src = preview.src;
      large.alt = preview.alt;
      $('modal-title').textContent = heading();
    }
    $('fab-drawing-sheet').hidden = !shown;
    $('dl-fab-drawing-btn').disabled = !shown || store.state.busy;
    const hint = !board ? 'Compile or open a PCB to get a dimensioned drawing with drill table and stackup.'
      : stale ? 'Recompile the PCB to update the fabrication drawing.'
      : error || (shown ? `Approved Revision ${rev.revision} · ${drawing.info.sheet}, scale ${drawing.info.scale}. Values marked * are defaults. Confirm them before ordering.` : '');
    if ($('fab-drawing-hint').textContent !== hint) $('fab-drawing-hint').textContent = hint;
  }

  $('dl-fab-drawing-btn').addEventListener('click', async () => {
    const res = await run('export_files', { kind: 'fab_drawing', target: 'current', download: true, ...chosen() });
    toast(res.ok ? `Downloaded ${res.result.filename}` : res.error);
  });

  $('fab-drawing-open').addEventListener('click', () => {
    if (!drawing) return;
    openModal(heading(), 'fab-drawing',
      `<div id="fab-drawing-zoom" class="segmented" role="group" aria-label="Zoom">${[['Fit', 1], ['2×', 2], ['4×', 4]]
        .map(([label, zoom]) => `<button type="button" data-zoom="${zoom}" aria-pressed="${zoom === 1}">${label}</button>`).join('')}</div>` +
      '<div id="fab-drawing-pane" tabindex="0" role="region" aria-label="Fabrication drawing"></div>');
    const pane = $('fab-drawing-pane'), image = preview.cloneNode();
    image.id = 'fab-drawing-large';
    pane.append(image);
    pane.focus({ preventScroll: true });
    $('fab-drawing-zoom').addEventListener('click', e => {
      const button = e.target.closest('button');
      if (!button) return;
      // Keep the middle of the pane in the middle.
      const [x, y] = [(pane.scrollLeft + pane.clientWidth / 2) / image.clientWidth, (pane.scrollTop + pane.clientHeight / 2) / image.clientHeight];
      image.style.width = `${button.dataset.zoom * 100}%`;
      for (const b of $('fab-drawing-zoom').children) b.setAttribute('aria-pressed', String(b === button));
      pane.scrollTo(x * image.clientWidth - pane.clientWidth / 2, y * image.clientHeight - pane.clientHeight / 2);
    });
  });

  return update;
}
