// The profit and loss statement as a PDF (SPEC G5e). It draws the same rows the web page shows.
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { TEXT_LIMITS, type ProfitAndLossReport } from '../../../shared/types';

const TITLE = 'Profit and Loss Statement';

// US Letter, in points.
const WIDTH = 612;
const HEIGHT = 792;
const MARGIN = 72;
const RIGHT = WIDTH - MARGIN;
const BOTTOM = 72;
const SIZE = 10;
const LEADING = 13;
/** Space kept for amounts, on the right. */
const AMOUNT_WIDTH = 110;
const BLACK = rgb(0, 0, 0);
const GRAY = rgb(0.4, 0.4, 0.4);

/** Text the standard fonts can print: accents they lack are dropped, and anything else becomes `?`. */
export function printable(text: string, font: PDFFont): string {
  const known = new Set(font.getCharacterSet());
  const ok = (c: string) => known.has(c.codePointAt(0)!);
  return [...text.normalize('NFC').replace(/\s/g, ' ')]
    .map((c) => {
      if (ok(c)) return c;
      const base = c.normalize('NFKD').replace(/\p{M}/gu, '');
      return base && [...base].every(ok) ? base : '?';
    })
    .join('');
}

/** Amounts with the locale's separators and the currency's decimals; negatives in parentheses. */
export function amountFormatter(locale: string, currency: string): (n: number) => string {
  const make = (l: string, c: string) => {
    const { maximumFractionDigits: digits } = new Intl.NumberFormat(l, { style: 'currency', currency: c }).resolvedOptions();
    return new Intl.NumberFormat(l, { minimumFractionDigits: digits, maximumFractionDigits: digits, numberingSystem: 'latn' });
  };
  let f: Intl.NumberFormat;
  try {
    f = make(locale, currency);
  } catch {
    // The same fallback as the web app's, for a LOCALE or CURRENCY that isn't one.
    f = make('en-CA', 'CAD');
  }
  return (n) => (n < 0 ? `(${f.format(-n)})` : f.format(n));
}

/** Breaks text into lines no wider than `width`, inside words only when a word alone is too wide. */
function wrap(text: string, font: PDFFont, width: number): string[] {
  const fits = (s: string) => font.widthOfTextAtSize(s, SIZE) <= width;
  const lines: string[] = [];
  let line = '';
  for (let word of text.split(' ')) {
    const joined = line ? `${line} ${word}` : word;
    if (fits(joined)) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    while (!fits(word)) {
      let n = word.length - 1;
      while (n > 1 && !fits(word.slice(0, n))) n--;
      lines.push(word.slice(0, n));
      word = word.slice(n);
    }
    line = word;
  }
  return [...lines, line];
}

export async function profitAndLossPdf(report: ProfitAndLossReport, { locale, currency }: { locale: string; currency: string }): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const money = amountFormatter(locale, currency);
  doc.setTitle(`${TITLE}: ${report.startDate} to ${report.endDate}`);
  doc.setCreator('Parsimony');
  doc.setProducer('Parsimony');

  let page!: PDFPage;
  let y = 0;
  const centered = (raw: string, font: PDFFont, size: number, color = BLACK) => {
    const text = printable(raw, font);
    page.drawText(text, { x: (WIDTH - font.widthOfTextAtSize(text, size)) / 2, y, size, font, color });
  };
  const newPage = () => {
    page = doc.addPage([WIDTH, HEIGHT]);
    y = HEIGHT - MARGIN;
    centered(TITLE, bold, 16);
    y -= 18;
    centered(report.heading, regular, 11);
    y -= 15;
    centered(report.basis, regular, 9, GRAY);
    y -= 32;
  };
  newPage();

  report.rows.forEach((row, i) => {
    const font = row.kind === 'line' ? regular : bold;
    const x = MARGIN + (row.kind === 'line' || row.kind === 'subtotal' ? 16 : 0);
    // Cut to the longest limit on these texts, for those stored before there was one.
    const lines = wrap(printable(row.label.slice(0, TEXT_LIMITS.description), font), font, RIGHT - AMOUNT_WIDTH - x);
    // A heading stays with its first line, and a total with the result under it.
    const next = report.rows[i + 1];
    const keep = row.kind === 'section' || (row.kind === 'subtotal' && next?.kind === 'total') ? 2 : 0;
    if (y - (lines.length - 1 + keep) * LEADING < BOTTOM) newPage();

    if (row.amount !== null) {
      const amount = printable(money(row.amount), font);
      if (row.kind !== 'line') {
        page.drawLine({ start: { x: RIGHT - AMOUNT_WIDTH + 20, y: y + SIZE }, end: { x: RIGHT, y: y + SIZE }, thickness: 0.5 });
      }
      page.drawText(amount, { x: RIGHT - font.widthOfTextAtSize(amount, SIZE), y, size: SIZE, font });
    }
    lines.forEach((text, n) => {
      if (n) y -= LEADING;
      page.drawText(text, { x, y, size: SIZE, font });
    });
    if (!next) {
      for (const gap of [4, 6]) {
        page.drawLine({ start: { x: RIGHT - AMOUNT_WIDTH + 20, y: y - gap }, end: { x: RIGHT, y: y - gap }, thickness: 0.5 });
      }
    }
    // Results, and a section's total with no result under it, close a block.
    y -= row.kind === 'total' || (row.kind === 'subtotal' && next?.kind === 'section') ? LEADING * 1.8 : LEADING * 1.2;
  });

  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const text = `Page ${i + 1} of ${pages.length}`;
    p.drawText(text, { x: (WIDTH - regular.widthOfTextAtSize(text, 8)) / 2, y: 40, size: 8, font: regular, color: GRAY });
  });
  return Buffer.from(await doc.save());
}
