// SPDX-License-Identifier: GPL-3.0-only
// Export → Panelization: presets, layout, figures and the plan. The choices stay local to the card.
import { exportPanel, MAX_GRID, PANEL_RULES, readPanelBoard } from '../doc/panel.js';
import { createEnlarged } from './enlarge.js';

const $ = id => document.getElementById(id);
const PLAN = 'Planning sketch only. The exported Gerber and drill files still contain one board.';

export function createPanelCard({ store, download, openModal, closeModal }) {
  const card = $('panel-card'), cols = $('panel-cols'), rows = $('panel-rows'), rotate = $('panel-rotate');
  const rails = $('panel-rails'), preview = $('panel-preview'), error = $('panel-error');
  const presets = [...$('panel-presets').children], separations = [...$('panel-separation').children];
  // With fit on, the grid follows the board. turned is null until the user has chosen a rotation.
  let fit = true, turned = null, separation = 'v-score';
  let root, source = [], key = '', board = null, drawing = null, problem = '';
  const heading = () => `Panel plan · ${drawing.plan.board.name}`;
  const enlarged = createEnlarged({ name: 'panel', label: 'Panel plan', preview, heading, openModal, closeModal });

  function reset() {
    fit = true;
    turned = null;
    separation = 'v-score';
    rails.value = 'none';
    rotate.checked = false;
  }

  function choose(change) {
    change();
    update(true);
  }
  for (const button of presets) {
    button.addEventListener('click', () => choose(() => {
      fit = Boolean(button.dataset.fit);
      if (fit) turned = null;
      else [cols.value, rows.value] = [button.dataset.cols, button.dataset.rows];
    }));
  }
  for (const button of separations) button.addEventListener('click', () => choose(() => { separation = button.dataset.separation; }));
  for (const input of [cols, rows]) input.addEventListener('input', () => choose(() => { fit = false; }));
  rotate.addEventListener('change', () => choose(() => { turned = rotate.checked; }));
  rails.addEventListener('change', () => update(true));
  card.addEventListener('toggle', () => update(card.open));

  const options = () => ({
    separation, rails: rails.value, rail_mm: rails.value === 'none' ? 0 : PANEL_RULES.rail,
    ...(fit ? { fit_mm: PANEL_RULES.price_step, ...(turned === null ? {} : { rotate: turned }) }
      : { cols: cols.valueAsNumber, rows: rows.valueAsNumber, rotate: rotate.checked }),
  });

  // Drawn only while the card is open, and again only when the board or a choice has changed.
  function update(visible) {
    visible = (visible && card.open) || enlarged.isOpen();
    const current = store.current(), project = store.currentProject();
    const stale = Boolean(project?.stale?.pcb), ready = Boolean(current) && !stale;
    if (root !== store.state.history[0]) {
      root = store.state.history[0];
      reset();
    }
    const symbols = project?.schematic.symbols;
    const next = [current?.inspect, current?.boardBytes, symbols];
    if (next.some((v, i) => v !== source[i])) {
      source = next;
      key = problem = '';
      board = drawing = null;
    }
    if (visible && ready) {
      if (!board && !problem) {
        try {
          board = readPanelBoard(current, symbols);
        } catch (err) {
          problem = err.message;
        }
      }
      const about = { title: project?.meta.name, revision: store.currentRev().revision };
      const chosen = options();
      const wanted = JSON.stringify([chosen, about]);
      if (board && wanted !== key) {
        key = wanted;
        drawing = null;
        problem = '';
        const valid = [cols, rows].every(input => fit || input.validity.valid);
        if (!valid) problem = `Enter whole numbers from 1 to ${MAX_GRID} for Cols and Rows.`;
        else {
          try {
            drawing = exportPanel(board, chosen, about);
          } catch (err) {
            problem = err.message;
          }
        }
        if (drawing) {
          const { plan } = drawing;
          if (fit) [cols.value, rows.value, rotate.checked] = [plan.cols, plan.rows, plan.rotate];
          $('panel-boards').textContent = `${plan.boards} (${plan.cols} × ${plan.rows})`;
          $('panel-size').textContent = `${plan.width} × ${plan.height}`;
          $('panel-use').textContent = `${plan.utilisation}%`;
          preview.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(drawing.text)}`;
          preview.alt = `Panel plan: ${plan.boards} boards in ${plan.cols} columns and ${plan.rows} rows, ${plan.width} × ${plan.height} mm`;
          $('panel-warnings').replaceChildren(...plan.warnings.map(w => Object.assign(document.createElement('li'), { textContent: w })));
          $('panel-warnings').hidden = !plan.warnings.length;
        }
      }
    }
    const shown = ready && drawing;
    enlarged.sync(shown);
    for (const button of presets) {
      const { cols: c, rows: r } = button.dataset;
      button.setAttribute('aria-pressed', String(button.dataset.fit ? fit : !fit && cols.value === c && rows.value === r));
    }
    for (const button of separations) button.setAttribute('aria-pressed', String(button.dataset.separation === separation));
    $('panel-form').disabled = !ready || (!board && Boolean(problem));
    $('panel-sheet').hidden = !shown;
    error.hidden = !ready || !problem;
    error.textContent = problem;
    $('panel-status').hidden = !shown;
    if (shown) $('panel-status').textContent = `${drawing.plan.boards} ${drawing.plan.boards === 1 ? 'board' : 'boards'}`;
    $('dl-panel-btn').disabled = !shown || store.state.busy;
    const hint = !current ? 'Compile or open a PCB to plan a panel.' : stale ? 'Recompile the PCB to plan a panel.' : PLAN;
    if ($('panel-hint').textContent !== hint) $('panel-hint').textContent = hint;
  }

  $('dl-panel-btn').addEventListener('click', () => { if (drawing) download(drawing.filename, drawing.text); });
  return update;
}
