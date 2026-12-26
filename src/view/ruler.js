// SPDX-License-Identifier: GPL-3.0-only
// The live canvas (including Download view PNG) owns the ruler. MCP previews have their own camera.

function mm(value) {
  return (Math.abs(value) < 0.0005 ? 0 : value).toFixed(3);
}

export function drawRuler(g, pal, w, [top, bottom], project, start, tip, locked) {
  g.save();
  g.lineJoin = 'round';
  const a = start && project(start.x, start.y);
  const b = tip && project(tip.x, tip.y);

  // A dark keyline keeps both the line and the snap diamonds visible on copper.
  function stroke() {
    g.strokeStyle = pal.drill;
    g.lineWidth = 4;
    g.stroke();
    g.strokeStyle = pal.highlight;
    g.lineWidth = 2;
    g.stroke();
  }

  function marker([x, y], snapped) {
    g.beginPath();
    if (snapped) {
      g.moveTo(x, y - 9);
      g.lineTo(x + 9, y);
      g.lineTo(x, y + 9);
      g.lineTo(x - 9, y);
      g.closePath();
    } else {
      g.arc(x, y, 4, 0, Math.PI * 2);
    }
    stroke();
    g.beginPath();
    g.arc(x, y, 2, 0, Math.PI * 2);
    g.fillStyle = pal.drill;
    g.fill();
  }

  if (a && b) {
    g.beginPath();
    g.moveTo(...a);
    g.lineTo(...b);
    if (!locked) g.setLineDash([7, 4]);
    stroke();
    g.setLineDash([]);

    const dx = tip.x - start.x, dy = tip.y - start.y;
    const distance = `${mm(Math.hypot(dx, dy))} mm`;
    const offsets = `Δx ${mm(dx)}   Δy ${mm(dy)}`;
    const font = 'ui-monospace, SFMono-Regular, Menlo, monospace';
    g.font = `600 12px ${font}`;
    const width = Math.min(w - 12, Math.ceil(g.measureText(offsets).width) + 22);
    const height = 48;

    // Offset the card along the screen normal, on the side with more room.
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const nx = length ? (a[1] - b[1]) / length : 0, ny = length ? (b[0] - a[0]) / length : 1;
    const gap = 14 + (Math.abs(nx) * width + Math.abs(ny) * height) / 2;
    const side = nx * (w / 2 - mx) + ny * ((top + bottom) / 2 - my) > 0 ? 1 : -1;
    const x = Math.round(Math.max(6, Math.min(w - width - 6, mx + side * nx * gap - width / 2)));
    const y = Math.round(Math.max(top + 6, Math.min(bottom - height - 6, my + side * ny * gap - height / 2)));
    g.beginPath();
    g.roundRect(x, y, width, height, 7);
    g.fillStyle = pal.drill;
    g.fill();
    g.strokeStyle = pal.highlight;
    g.lineWidth = 1.5;
    g.stroke();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = pal.viaRing;
    g.fillText(offsets, x + width / 2, y + 34, width - 12);
    g.font = `700 15px ${font}`;
    g.fillStyle = pal.highlight;
    g.fillText(distance, x + width / 2, y + 15, width - 12);
  }
  if (a) marker(a, start.snapped);
  if (b) marker(b, tip.snapped);
  g.restore();
}
