// SPDX-License-Identifier: GPL-3.0-only
// A logical diagram. The order follows pin numbers, not package geometry.
import { displayPcbText } from './explain.js';

const colours = { Power: '#b8452c', Ground: '#335db2', Signal: '#0b7569', NC: '#627379' };

export function xml(value) {
  return displayPcbText(value).toWellFormed().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function pinFunction(pin, compact = false) {
  const name = pin.name !== pin.number && pin.name !== pin.net ? pin.name : '';
  const raw = pin.category === 'NC' ? pin.type.replace('+no_connect', '') : pin.type;
  let type = raw.replaceAll('_', ' ');
  if (compact && type === 'bidirectional') type = 'I/O';
  if (compact && name.length + type.length > 13) {
    if (type === 'input') type = 'in';
    if (type === 'output') type = 'out';
  }
  const separator = compact && name.length + type.length > 11 ? ' ' : ' · ';
  return [name, type].filter(Boolean).join(separator);
}

// Keep the full label in the table, accessible name and download. Only the
// small embedded diagram abbreviates long labels.
function label(value, max, net = false) {
  const chars = [...displayPcbText(value)];
  if (chars.length <= max) return xml(value);
  // A hierarchical net's last path component is usually the useful part.
  const tail = chars.lastIndexOf('/');
  if (net && tail > 0) return xml('…' + chars.slice(Math.max(tail, chars.length - max + 1)).join(''));
  return xml(chars.slice(0, max - 1).join('') + '…');
}

export function pinoutSvg(sheet, component, { interactive = false } = {}) {
  const { ref, pins, value } = component;
  const title = [ref, value].filter(Boolean).join(' · ');
  const rows = Math.ceil(pins.length / 2);
  const height = rows * 42;
  const margin = interactive ? 0 : 90;
  let width = 350;
  if (!interactive) {
    // Leave room for full hierarchical net names, even on a small connector.
    width = Math.max(560, sheet.board.length * 11 + 50, title.length * 14 + 50);
    for (const p of pins) width = Math.max(width, 180 + 17 * Math.max(p.net.length, pinFunction(p).length));
  }
  const mid = width / 2;
  const total = height + margin + (interactive ? 0 : 62);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${total}" width="${width}" height="${total}" font-family="monospace" role="${interactive ? 'group' : 'img'}" aria-label="${xml(title)} pinout">`,
    `<title>${xml(sheet.board)} · ${xml(title)} pinout</title>`,
  ];
  if (!interactive) {
    parts.push(
      '<rect width="100%" height="100%" fill="#ffffff"/>',
      `<text x="20" y="28" fill="#466267" font-size="15">${xml(sheet.board)}</text>`,
      `<text x="20" y="57" fill="#18383a" font-size="21" font-weight="bold">${xml(title)}</text>`,
      `<text x="20" y="76" font-size="12" fill="#466267">Logical pins · Verify package numbering against the datasheet</text>`,
      `<g transform="translate(${mid - 174} ${total - 28})" font-size="13">`,
    );
    Object.entries(colours).forEach(([name, colour], i) => parts.push(
      `<circle cx="${i * 96}" cy="-4" r="5" fill="${colour}"/><text x="${i * 96 + 12}" fill="#18383a">${name}</text>`,
    ));
    parts.push('</g>');
  }
  parts.push(
    `<g transform="translate(${mid} ${margin})">`,
    `<rect x="-29" y="3" width="58" height="${height - 6}" rx="7" fill="#203f43" stroke="#527478"/>`,
    '<path d="M-8 4a8 8 0 0 0 16 0" fill="#527478"/>',
    '<circle cx="-19" cy="14" r="2.7" fill="#9ec9c2"/>',
    `<text y="${height / 2 + 5}" text-anchor="middle" fill="#ffffff" font-size="15" font-weight="bold">${label(ref, 5)}</text>`,
  );
  pins.forEach((pin, index) => {
    const right = index >= rows;
    const sign = right ? 1 : -1;
    const y = 21 + (right ? pins.length - 1 - index : index) * 42;
    const x = right ? 32 : 3 - mid;
    const detail = pinFunction(pin, interactive);
    const description = xml([`${ref}.${pin.number}`, pin.net, pinFunction(pin), pin.category].filter(Boolean).join(' · '));
    const attrs = interactive
      ? ` data-pin="${index}" data-category="${pin.category}" tabindex="0" role="button" aria-label="Locate ${description}"`
      : '';
    parts.push(
      `<g transform="translate(0 ${y})"${attrs}><title>${description}</title>`,
      interactive ? `<rect class="pin-hit" x="${x}" y="-19" width="${mid - 35}" height="38" rx="6"/>` : '',
      `<path class="pin-lead" d="M${sign * 29} 0h${sign * 13}" stroke="${colours[pin.category]}" stroke-width="3"/>`,
      `<rect class="pin-badge" x="${right ? 38 : -64}" y="-11" width="26" height="22" rx="5" fill="${colours[pin.category]}"/>`,
      `<text x="${sign * 51}" y="4" text-anchor="middle" class="pin-number" fill="#ffffff" font-size="${pin.number.length > 2 ? 10 : 13}" font-weight="bold"${pin.number.length > 3 ? ' textLength="22" lengthAdjust="spacingAndGlyphs"' : ''}>${xml(pin.number)}</text>`,
      `<g transform="translate(${sign * 71} 0)" text-anchor="${right ? 'start' : 'end'}">`,
      `<text class="pin-net" y="${detail ? -2 : 4}" fill="#18383a" font-size="13" font-weight="bold">${label(pin.net, interactive ? 12 : Infinity, true)}</text>`,
      detail ? `<text class="pin-detail" y="12" fill="#466267" font-size="11">${label(detail, interactive ? 14 : Infinity)}</text>` : '',
      '</g></g>',
    );
  });
  parts.push('</g></svg>');
  return parts.join('');
}
