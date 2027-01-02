/** A text item drawn in Helvetica: x, y (baseline, points from the bottom-left), font size, text, and an optional rotation matrix [a, b, c, d]. */
export type PdfText = [x: number, y: number, size: number, text: string, matrix?: [number, number, number, number]];

/**
 * How a fixture's text is drawn. `type3`: glyphs drawn by the PDF itself, in a font with an empty bounding box and
 * no font descriptor, so no ascent or descent, as some banks' statement software writes them (ASCII text only).
 */
export type PdfFont = 'helvetica' | 'type3';

const HELVETICA = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';

/** A Type 3 font (object 3) for printable ASCII, each glyph half an em wide, and the objects it needs (from `first`). */
function type3Font(first: number): { font: string; objs: string[] } {
  const codes = Array.from({ length: 95 }, (_, i) => 32 + i);
  const stream = (data: string) => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const toUnicode = [
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Ascii def /CMapType 2 def',
    '1 begincodespacerange <00> <FF> endcodespacerange',
    '1 beginbfrange <20> <7E> <0020> endbfrange',
    'endcmap CMapName currentdict /CMap defineresource pop end end',
  ].join('\n');
  return {
    font:
      '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 0 0] /FontMatrix [0.01 0 0 0.01 0 0] /Resources << >> ' +
      `/FirstChar 32 /LastChar 126 /Widths [${codes.map(() => 50).join(' ')}] ` +
      `/Encoding << /Type /Encoding /Differences [32 ${codes.map((c) => `/c${c}`).join(' ')}] >> ` +
      `/CharProcs << ${codes.map((c) => `/c${c} ${first} 0 R`).join(' ')} >> /ToUnicode ${first + 1} 0 R >>`,
    objs: [stream('50 0 0 0 40 70 d1 0 0 40 70 re f'), stream(toUnicode)],
  };
}

/** Builds a minimal PDF with one page (612×792 pt) per entry, for statement-parser tests. */
export function buildPdf(pages: PdfText[][], font: PdfFont = 'helvetica'): Buffer {
  const type3 = font === 'type3' ? type3Font(4 + 2 * pages.length) : null;
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const objs: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    type3?.font ?? HELVETICA,
  ];
  pages.forEach((items, i) => {
    const content = items
      .map(([x, y, size, text, m]) => `BT /F1 ${size} Tf ${m ? `${m.join(' ')} ${x} ${y} Tm` : `${x} ${y} Td`} (${esc(text)}) Tj ET\n`)
      .join('');
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`);
  });
  objs.push(...(type3?.objs ?? []));
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => {
    const at = Buffer.byteLength(out, 'latin1');
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// Synthetic statements in the two seeded RBC layouts (text placed where those statements put it).
const H = 9;

export function rbcBankPdf(): Buffer {
  const row = (y: number, cells: string[], even = false): PdfText[] =>
    cells.flatMap((t, i) => (t ? [[(even ? [30, 90, 300, 390, 500] : [40, 100, 320, 400, 520])[i], y, H, t] as PdfText] : []));
  return buildPdf([
    [
      [40, 760, H, 'Your account number:'],
      [320, 760, H, '00011-1234567'],
      [40, 740, H, 'From December 15, 2025 to January 14, 2026'],
      [40, 720, H, 'Total deposits into your account'],
      [400, 720, H, '+ 4,227.23'],
      [40, 705, H, 'Total withdrawals from your account'],
      [320, 705, H, '- 1,565.00'],
      [600, 400, 7, 'ROTATED MARGIN NOTE', [0, 1, -1, 0]],
      ...row(680, ['20 Dec', 'Payroll Deposit ACME', '', '4,200.00', '5,000.00']),
      ...row(665, ['', 'Bill payment', '140.00']),
      // A line after the amounts isn't part of that transaction, and a date starts a new one.
      ...row(652, ['', 'CITY HYDRO']),
      ...row(640, ['02 Jan', 'Cheque', '1,000.00']),
      // Wrapped descriptions put the amounts on their last line.
      ...row(625, ['', 'e-Transfer - Autodeposit NA LI']),
      ...row(615, ['', 'C1A2zcvGRGpN', '', '26.00']),
      // The first line comes from the next day's date row.
      ...row(600, ['03 Jan', 'e-Transfer sent']),
      ...row(590, ['', 'Jane Doe', '200.00', '', '5,026.00']),
      ...row(575, ['', 'Online Banking payment - 1234']),
      ...row(565, ['', 'CITY HYDRO REF', '100.00']),
      // A description that runs onto the next page, and is cut off by its table header.
      ...row(550, ['', 'e-Transfer sent']),
    ],
    [
      ...row(720, ['Date', 'Description', 'Withdrawals ($)', 'Deposits ($)'], true),
      ...row(710, ['', 'Opening Balance', '', '', '9.99'], true),
      ...row(700, ['10 Jan', 'Interest paid', '', '1.23'], true),
      ...row(690, ['', 'Service fee', '25.00'], true),
      ...row(675, ['', 'e-Transfer sent', '', '', ''], true),
      ...row(665, ['', 'Bob Smith ABC123', '100.00'], true),
    ],
  ]);
}

export function rbcBusinessPdf(): Buffer {
  const row = (y: number, cells: string[], even = false): PdfText[] =>
    cells.flatMap((t, i) => (t ? [[(even ? [19, 63, 330, 429, 527] : [45, 89, 355, 455, 545])[i], y, H, t] as PdfText] : []));
  return buildPdf([
    [
      // Text from the mailing label shares the period's row.
      [72, 665, 5, 'RBBDA30000_3601052 E D 04960'],
      [186, 665, H, '00028'],
      [386, 668, H, 'December 31, 2024 to January 31, 2025'],
      [384, 640, H, 'Account number:'],
      [534, 640, H, '04960 102-197-1'],
      [45, 430, H, 'Total deposits & credits (2)'],
      [317, 430, H, '+ 15,345.00'],
      [45, 412, H, 'Total cheques & debits (3)'],
      [317, 412, H, '- 7,426.40'],
      ...row(320, ['Date', 'Description', 'Cheques & Debits ($)', 'Deposits & Credits ($)', 'Balance ($)']),
      ...row(305, ['', 'Opening balance', '', '', '214,113.75']),
      // Withdrawals are right-aligned to x=388, so a short one starts past x=370.
      ...row(290, ['02 Jan', 'Bill Payment PAY-FILE FEES']),
      [371, 290, H, '2.00'],
      ...row(275, ['', 'COMMERCIAL TAXES TXINS 7485300', '7,400.00', '', '206,711.75']),
      ...row(260, ['03 Jan', 'Misc Payment ELAVON MRCH SVC 8041726350', '', '345.00', '207,056.75']),
      ...row(245, ['', 'Contactless Interac purchase - 3454 B003']),
      ...row(235, ['', 'SQ *CAFE BLINK', '24.40', '', '207,032.35']),
      [550, 60, H, '1 of 2'],
    ],
    [
      ...row(700, ['Date', 'Description', 'Cheques & Debits ($)', 'Deposits & Credits ($)', 'Balance ($)'], true),
      ...row(685, ['31 Jan', 'Prov/Local Gvt Payment PROVINCE OF BC', '', '15,000.00', '222,032.35'], true),
      ...row(670, ['', 'Closing balance', '', '', '222,032.35'], true),
      // Cheque images follow the transactions.
      [58, 500, H, 'Serial #: 50'],
      [230, 500, H, 'Amount: $5,784.88'],
    ],
  ]);
}

export function rbcVisaPdf(): Buffer {
  const row = (y: number, cells: string[]): PdfText[] => cells.flatMap((t, i) => (t ? [[[40, 95, 140, 320][i], y, H, t] as PdfText] : []));
  return buildPdf([
    [
      [10, 770, 6, 'STATEMENT FROM'],
      [95, 770, H, 'DEC 15'],
      [150, 770, H, 'TO JAN 14, 2026'],
      ...row(760, ['', '', 'Purchases & debits', '$1,054.50']),
      ...row(750, ['', '', 'Interest', '$12.34']),
      ...row(680, ['DEC 16', 'DEC 17', 'COFFEE SHOP', '4.50']),
      ...row(668, ['DEC 18', 'DEC 19', 'PAYMENT - THANK YOU', '-500.00']),
      ...row(656, ['JAN 05', 'JAN 06', 'AIRLINE TICKET', '']),
      // A description that wraps before its amount.
      ...row(645, ['', '', 'FLIGHT 123', '1,000.00']),
    ],
    [...row(700, ['JAN 10', 'JAN 11', 'GROCER', '50.00'])],
  ]);
}

export function rbcVisaMergedPdf(): Buffer {
  return buildPdf([
    [
      // The period as one run, with side-panel text on the same row.
      [10, 770, H, 'STATEMENT FROM FEB 17 TO MAR 16, 2026'],
      [400, 770, H, 'rbc.com/creditcardhelp.'],
      [400, 760, H, 'Payments & credits'],
      [520, 760, H, '-$500.00'],
      [400, 750, H, 'Purchases & debits'],
      [520, 750, H, '$40.00'],
      [40, 680, H, 'FEB 17'],
      [95, 680, H, 'FEB 20'],
      [140, 680, H, 'SAFEWAY'],
      [320, 680, H, '$3.98'],
      // Both dates and the description in the first cell, as the bold payment line comes out.
      [40, 668, H, 'FEB 17 FEB 18 PAYMENT - THANK YOU'],
      [320, 668, H, '-$500.00'],
      // The posting date and description in the second cell.
      [40, 656, H, 'FEB 27'],
      [95, 656, H, 'MAR 02 DOLLARAMA # 705'],
      [320, 656, H, '$36.02'],
    ],
  ]);
}
