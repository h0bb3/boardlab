// SPDX-License-Identifier: GPL-3.0-only

const cell = (value) => {
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

/** The whole bill of materials of an estimateProjectCost() result, as RFC 4180 CSV. */
export function bomCsv(estimate) {
  const rows = [
    ['References', 'MPN', 'LCSC', 'Quantity', 'Unit price (USD)', 'Line total (USD)'],
    ...estimate.bom_lines.map((line) => [
      line.refs.join(', '),
      line.mpn,
      line.lcsc,
      line.total_qty,
      line.unit_usd,
      // Not batch_usd: rounding each row to cents would make the column miss the BOM total.
      Number((line.unit_usd * line.total_qty).toFixed(4)),
    ]),
    // Parts without a catalog match have no price, but they still have to be bought.
    ...estimate.unbound_refs.map((ref) => [ref, '', '', estimate.quantity, '', '']),
  ];
  return rows.map((row) => `${row.map(cell).join(',')}\r\n`).join('');
}
