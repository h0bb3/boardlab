// SPDX-License-Identifier: GPL-3.0-only
// Checks and both canvas hit tests identify the same item in the active report.

import { displayPcbText } from '../doc/explain.js';

export function drcSelection(issue) {
  return {
    kind: 'issue',
    id: issue.id,
    label: `${issue.id} · ${displayPcbText(issue.title)}`,
    net: issue.nets?.[0] || '',
    point_mm: issue.location_mm,
    issue,
  };
}

export function ercSelection(issue) {
  return {
    kind: 'erc_issue',
    id: issue.id,
    net: issue.net || '',
    label: `${issue.id}: ${issue.title}`,
    location: issue.location,
  };
}

// Bound the overview, but always draw the focused issue on top, even beyond row 80.
export function issueRings(drc, view, selection) {
  const focusId = view?.focus_issue || (selection?.kind === 'issue' && selection.id);
  const issues = drc?.issues || [];
  const rings = issues.slice(0, 80);
  const focus = focusId && issues.find(i => i.id === focusId);
  if (focus) {
    const index = rings.indexOf(focus);
    if (index !== -1) rings.splice(index, 1);
    rings.push(focus);
  }
  return { rings: rings.filter(issue => Array.isArray(issue.location_mm)), focus };
}

// The live viewer can wrap between these parts. PNG previews have one line.
export function boardCaptionParts(inspect, drc, view, selection) {
  const b = inspect?.bounds_mm;
  if (!b) return [];
  const size = `${b.width.toFixed(1)} × ${b.height.toFixed(1)} mm`;
  const total = drc?.issues?.length || 0;
  if (!total || view.issues === false) return [size];
  const marked = issueRings(drc, view, selection).rings.length;
  return marked < total ? [`DRC · ${marked} of ${total} marked`, size] : [size];
}
