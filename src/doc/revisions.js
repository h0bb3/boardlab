// SPDX-License-Identifier: GPL-3.0-only
import { fmtVias } from './explain.js';

export function requirementLabel({ label, value }) {
  return value ? `${label} → ${value}` : `Updated ${label}`;
}

export function routingLabel({ total_vias, open_connections }) {
  return `Routed (${fmtVias(total_vias)}, ${open_connections} open)`;
}

// PCB snapshots contain only JSON (inspection and DRC) and byte arrays
// (Uint8Array in the browser, Buffer in headless MCP). Compare in place to
// avoid building another large string or keeping a fingerprint cache.
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function sameData(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array && sameBytes(a, b);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameData(a[i], b[i])) return false;
    }
    return true;
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && sameData(a[key], b[key]));
}

// Reuse only results still owned by the project after dropping the redo branch.
// A matching PCB file alone says nothing about sidecar rules or a routed .ses.
function shareBoard(history, board) {
  if (!board) return board;
  const seen = new Set();
  for (let i = history.length - 1; i >= 0; i--) {
    const other = history[i].board;
    if (!other || seen.has(other)) continue;
    if (other.routedOutputName === board.routedOutputName && sameData(other, board)) return other;
    seen.add(other);
  }
  return board;
}

export function appendRevision(history, cursor, { label, project, board, keepBoard = true, keepProject = true }) {
  const retained = history.slice(0, cursor + 1);
  const prev = retained.at(-1);
  const revision = (prev?.revision ?? 0) + 1;
  retained.push({
    revision,
    label: label || `Revision ${revision}`,
    project: project !== undefined ? project : keepProject ? prev?.project ?? null : null,
    board: board !== undefined ? shareBoard(retained, board) : keepBoard ? prev?.board ?? null : null,
  });
  return retained;
}
