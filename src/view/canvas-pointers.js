// SPDX-License-Identifier: GPL-3.0-only
// Both canvas views use CSS pixels here. Each view handles its own camera axes.
export function bindCanvasPointers(canvas, { hover, panBy, zoomBy, tap }) {
  const pointers = new Map();
  let dragPoint = null;
  let pinchDist = 0;
  let canTap = false;

  function reanchor() {
    const [a, b] = pointers.values();
    dragPoint = pointers.size === 1 ? a : null;
    pinchDist = b ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
  }

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // Another contact rules out selection until all pointers are up.
    canTap = pointers.size === 1 && e.button === 0;
    reanchor();
  });

  canvas.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    hover(e.clientX - rect.left, e.clientY - rect.top);
    if (!pointers.has(e.pointerId)) return;
    const point = { x: e.clientX, y: e.clientY };
    pointers.set(e.pointerId, point);
    if (dragPoint) {
      const dx = point.x - dragPoint.x;
      const dy = point.y - dragPoint.y;
      if (canTap && Math.hypot(dx, dy) <= 4) return;
      canTap = false;
      // Apply only the new movement to the current camera, even after zoom or Fit.
      dragPoint = point;
      panBy(dx, dy);
    } else if (pointers.size === 2) {
      const [a, b] = pointers.values();
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      // Very close fingers need a stable baseline before scaling.
      if (pinchDist > 10 && dist > 10) {
        zoomBy(dist / pinchDist, (a.x + b.x) / 2 - rect.left, (a.y + b.y) / 2 - rect.top);
      }
      pinchDist = dist;
    }
  });

  function endPointer(e) {
    // Implicit capture release also fires lostpointercapture after up/cancel.
    if (!pointers.delete(e.pointerId)) return;
    reanchor();
    if (pointers.size === 0 && canTap && e.type === 'pointerup' && e.button === 0) {
      const rect = canvas.getBoundingClientRect();
      tap(e.clientX - rect.left, e.clientY - rect.top);
    }
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('lostpointercapture', endPointer);
}
