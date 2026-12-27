// SPDX-License-Identifier: GPL-3.0-only
// Net lengths follow the trace centre lines. Framing includes the full copper widths.

import { padBox } from './copper.js';
import { displayPcbText } from './explain.js';

function include(net, x, y, radius = 0) {
  const b = net.bounds_mm ??= [x, y, x, y];
  b[0] = Math.min(b[0], x - radius);
  b[1] = Math.min(b[1], y - radius);
  b[2] = Math.max(b[2], x + radius);
  b[3] = Math.max(b[3], y + radius);
}

/** One row per named PCB net, including nets with only pads or no geometry. */
export function summarizeNets(inspect) {
  const nets = new Map();
  for (const { id, name, open_connections = 0 } of inspect.nets) {
    if (!name) continue;
    nets.set(id, {
      name, open_connections, pad_count: 0, via_count: 0, length_mm: 0, min_width_mm: null,
      length_by_layer_mm: Object.create(null), bounds_mm: null,
    });
  }
  for (const pad of inspect.pads || []) {
    const net = nets.get(pad.net_id);
    if (!net) continue;
    net.pad_count++;
    if (pad.shape) {
      const [x0, y0, x1, y1] = padBox(pad);
      include(net, x0, y0);
      include(net, x1, y1);
    } else include(net, pad.x_mm, pad.y_mm);
  }
  for (const via of inspect.vias || []) {
    const net = nets.get(via.net_id);
    if (!net) continue;
    net.via_count++;
    include(net, via.x_mm, via.y_mm, via.radius_mm);
  }
  for (const trace of inspect.traces || []) {
    const net = nets.get(trace.net_id);
    if (!net) continue;
    const layer = inspect.layers[trace.layer].name;
    const radius = (trace.width_mm || 0) / 2;
    let length = 0;
    for (let i = 0; i < trace.pts.length; i++) {
      const [x, y] = trace.pts[i];
      include(net, x, y, radius);
      if (i) {
        const [px, py] = trace.pts[i - 1];
        length += Math.hypot(x - px, y - py);
      }
    }
    net.length_mm += length;
    if (length > 0) net.min_width_mm = Math.min(net.min_width_mm ?? Infinity, trace.width_mm);
    net.length_by_layer_mm[layer] = (net.length_by_layer_mm[layer] || 0) + length;
  }
  return [...nets.values()];
}

const fold = text => displayPcbText(text).normalize('NFKC').toLowerCase();
const names = new Intl.Collator('en', { numeric: true });

export function searchNets(nets, query, sort) {
  const key = fold(query).trim();
  const matches = nets.filter(n => !key || fold(n.name).includes(key));
  return matches.sort((a, b) => {
    if (sort === 'open' && a.open_connections !== b.open_connections) return b.open_connections - a.open_connections;
    if (sort === 'vias' && a.via_count !== b.via_count) return b.via_count - a.via_count;
    if (sort === 'length' && a.length_mm !== b.length_mm) return b.length_mm - a.length_mm;
    return names.compare(displayPcbText(a.name), displayPcbText(b.name));
  });
}
