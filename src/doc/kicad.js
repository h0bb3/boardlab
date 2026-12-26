// SPDX-License-Identifier: GPL-3.0-only
// Read only the KiCad forms a caller needs, even on a large routed board.

/** Top-level forms of a .kicad_pcb as [start, end) text ranges. */
export function* topLevelForms(text) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (c === '(') {
      if (++depth === 2) start = i;
    } else if (c === ')' && depth-- === 2) yield [start, i + 1];
  }
}

export function parse(text) {
  const stack = [[]];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[()]|[^\s()"]+/g)) {
    if (token === '(') stack.push([]);
    else if (token === ')') {
      if (stack.length < 2) break;
      const done = stack.pop();
      stack.at(-1).push(done);
    } else stack.at(-1).push(token.startsWith('"') ? token.slice(1, -1).replace(/\\(.)/g, '$1') : token);
  }
  return stack[0][0];
}

export const child = (node, name) => node.find(n => Array.isArray(n) && n[0] === name);
export const children = (node, name) => node.filter(n => Array.isArray(n) && n[0] === name);
