// SPDX-License-Identifier: GPL-3.0-only
// Export → Fab drawing: the preview, its two choices and the enlarged view.
import { createEnlarged } from './enlarge.js';
import { exportFabDrawing, localDate, SOLDER_MASKS, SURFACE_FINISHES } from './fab-drawing.js';

const $ = id => document.getElementById(id);

export function createFabDrawingCard({ store, run, toast, openModal, closeModal }) {
  const mask = $('fab-drawing-mask'), finish = $('fab-drawing-finish'), preview = $('fab-drawing-preview');
  let root, key = [], drawing = null, error = '';
  const heading = () => `Fab drawing · ${drawing.info.title}`;
  const enlarged = createEnlarged({ name: 'fab-drawing', label: 'Fabrication drawing', preview, heading, openModal, closeModal });
  const chosen = () => ({ solder_mask: mask.value || undefined, surface_finish: finish.value || undefined });

  for (const [select, values] of [[mask, SOLDER_MASKS], [finish, SURFACE_FINISHES]]) {
    select.append(new Option('', ''), ...values.map(v => new Option(v, v)));
    select.addEventListener('change', () => update(true));
  }

  // Drawn only while Export is open, and again only when something on it has changed.
  function update(visible) {
    visible ||= enlarged.isOpen();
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
    enlarged.sync(shown);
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

  return update;
}
