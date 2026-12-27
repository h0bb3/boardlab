// SPDX-License-Identifier: GPL-3.0-only

const cell = (value) => {
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

export function csv(rows) {
  return rows.map((row) => `${row.map(cell).join(',')}\r\n`).join('');
}

// Imported text may be interpreted as a spreadsheet formula. Apply to
// text fields only so signed numeric coordinates remain numbers.
export const literal = s => /^\s*[=+@-]/.test(s) ? "'" + s : s;
