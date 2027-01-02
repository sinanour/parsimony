import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzePdfSamples, type AnalysisSample } from '../src/services/statements/pdf-analyzer';
import { applyLayout } from '../src/services/statements/pdf-engine';
import { pdfLayoutSpec } from '../src/services/statements/pdf-layouts';
import { extractPdfPages, pageRows } from '../src/services/statements/pdf-text';
import type { PdfLayoutSpec, PdfPeriodSpec } from '../../shared/types';
import { ADMIN, startApp, type TestApp } from './helpers';
import { buildPdf, type PdfFont, type PdfText } from './pdf-fixture';

/**
 * Statements drawn in Type 3 fonts. Those have no font descriptor, so pdfjs reports their ascent and descent as
 * NaN. That once made every line's position NaN, which put a whole page in one row: no period, no transactions.
 */

const row = (y: number, cells: string[]): PdfText[] => cells.flatMap((t, i) => (t ? [[[62, 102, 342, 436, 500][i], y, 8, t] as PdfText] : []));

/** A bank statement with only its end date, a side panel, and a second page (all made up). */
const STATEMENT: PdfText[][] = [
  [
    // Drawn first, though at the bottom of the page.
    [62, 60, 9, 'Page 1 of 2'],
    [62, 539, 18, 'Your Example statement'],
    [62, 511, 14, 'For the period ending November 18, 2026'],
    [412, 554, 9, 'Your Plan'],
    [412, 545, 9, 'Example Plan'],
    ...row(345, ['Date', 'Description', 'Deducted', 'Added', 'Balance']),
    ...row(260, ['Oct 17', 'Opening balance', '', '', '1,000.00']),
    ...row(246, ['Oct 19', 'Transfer Received', '', '600.00', '1,600.00']),
    ...row(232, ['Oct 28', 'Bill Payment', '40.50', '', '1,559.50']),
    ...row(218, ['Nov 09', 'Card Purchase', '218.02', '', '1,341.48']),
  ],
  [
    [62, 60, 9, 'Page 2 of 2'],
    ...row(700, ['Date', 'Description', 'Deducted', 'Added', 'Balance']),
    ...row(660, ['Nov 10', 'Card Purchase', '41.48', '', '1,300.00']),
  ],
];
const TX_READ = [
  ['2026-10-19', 'Transfer Received', null, 600],
  ['2026-10-28', 'Bill Payment', 40.5, null],
  ['2026-11-09', 'Card Purchase', 218.02, null],
  ['2026-11-10', 'Card Purchase', 41.48, null],
];

const SPEC: PdfLayoutSpec = {
  kind: 'bank',
  grid: { oddPages: [82, 300, 400, 480], evenPages: [82, 300, 400, 480], rowSnap: 4 },
  stripCharacters: ',$',
  period: { prefix: 'For the period ending', separator: null, dateFormat: 'mmmm dd yyyy' },
  fields: [],
  transactions: { dateColumn: 0, dateFormat: 'mmm dd', descriptionColumn: 1, amounts: { style: 'split', debitColumn: 2, creditColumn: 3 }, rowStyle: 'everyRow', splitMergedDates: false },
};

const load = async (font: PdfFont, pages = STATEMENT): Promise<AnalysisSample> => ({
  fileName: 'Example Bank.pdf',
  pages: await extractPdfPages(new Uint8Array(buildPdf(pages, font))),
});
const txOf = (r: { transactions: { date: string; description: string; debit: number | null; credit: number | null }[] }) =>
  r.transactions.map((t) => [t.date, t.description, t.debit, t.credit]);

describe('PDF statements in Type 3 fonts', () => {
  test('every line has a position on the page, its bottom on the baseline', async () => {
    const { pages } = await load('type3');
    for (const line of pages.flatMap((p) => p.lines)) {
      for (const k of ['x0', 'x1', 'y0', 'y1'] as const) assert.ok(Number.isFinite(line[k]), `${line.text}: ${k} is ${line[k]}`);
    }
    const period = pages[0].lines.find((l) => l.text.startsWith('For the period'))!;
    assert.equal(period.text, 'For the period ending November 18, 2026');
    assert.equal(Math.round(period.y0), 511);
    assert.ok(period.y1 > period.y0);
  });

  test('the page is cut into the same rows as in an ordinary font', async () => {
    const [type3, helvetica] = [await load('type3'), await load('helvetica')];
    const rows = (s: AnalysisSample) => s.pages.map((p) => pageRows(p, SPEC.grid));
    assert.deepEqual(rows(type3), rows(helvetica));
    assert.deepEqual(rows(type3)[1].at(-1), ['Page 2 of 2', '', '', '', ''], 'rows run from the top of the page to the bottom');
  });

  for (const font of ['type3', 'helvetica'] as const) {
    test(`reads the period and transactions (${font})`, async () => {
      const s = await load(font);
      const { detail, warnings } = applyLayout(SPEC, s.pages, s.fileName);
      assert.deepEqual(warnings, []);
      assert.deepEqual(detail.period, { start: null, end: '2026-11-18' });
      assert.deepEqual(txOf(detail), TX_READ);
      // The preview outlines the period's own row, not the whole page.
      const [mark] = detail.highlights.filter((h) => h.role === 'period');
      const { page, cells, box } = detail.grid[mark.row];
      assert.equal(page, 1);
      assert.equal(cells.filter(Boolean).join(' '), 'For the period ending November 18 2026');
      assert.ok(box.bottom - box.top < 20, JSON.stringify(box));
    });
  }

  for (const [what, stripCharacters, period] of [
    ['part of the phrase', ',$', { prefix: 'period ending', separator: null, dateFormat: 'mmmm dd yyyy' }],
    ['the last word, in capitals', ',$', { prefix: 'ENDING', separator: null, dateFormat: 'mmmm d yyyy' }],
    ['a comma in the date, when commas are kept', '$', { prefix: 'For the period ending', separator: null, dateFormat: 'mmmm d, yyyy' }],
  ] as [string, string, PdfPeriodSpec][]) {
    test(`reads the period by ${what}`, async () => {
      const s = await load('type3');
      assert.deepEqual(applyLayout({ ...SPEC, stripCharacters, period }, s.pages, s.fileName).detail.period, { start: null, end: '2026-11-18' });
    });
  }

  test('reads a period with both dates', async () => {
    const pages = STATEMENT.map((items) => items.map((t): PdfText => (t[3].startsWith('For the') ? [t[0], t[1], t[2], 'From October 17 to November 18, 2026'] : t)));
    const s = await load('type3', pages);
    const r = applyLayout({ ...SPEC, period: { prefix: 'From', separator: 'to', dateFormat: 'mmmm dd yyyy' } }, s.pages, s.fileName);
    assert.deepEqual(r.detail.period, { start: '2026-10-17', end: '2026-11-18' });
    assert.deepEqual(txOf(r.detail), TX_READ);
  });

  test('infers a layout from a sample', async () => {
    const a = analyzePdfSamples([await load('type3')]);
    const spec = pdfLayoutSpec.parse(a.spec);
    assert.deepEqual(spec.period, { prefix: 'Period ending', separator: null, dateFormat: 'mmmm dd yyyy' });
    assert.deepEqual(a.samples[0].period, { start: null, end: '2026-11-18' });
    assert.deepEqual(txOf(a.samples[0]), TX_READ);
  });
});

describe('a layout that looks for two dates, on a statement that prints only the end date', () => {
  const RANGE: PdfPeriodSpec = { prefix: 'For the period ending', separator: 'to', dateFormat: 'mmmm dd yyyy' };
  const warningsFor = async (period: PdfPeriodSpec, line = 'For the period ending November 18, 2026') => {
    const s = await load('type3', STATEMENT.map((items) => items.map((t): PdfText => (t[3].startsWith('For the') ? [t[0], t[1], t[2], line] : t))));
    const r = applyLayout({ ...SPEC, period }, s.pages, s.fileName);
    return { period: r.detail.period, hints: r.warnings.filter((w) => w.includes('only one date')) };
  };

  for (const prefix of ['For the period ending', 'ending']) {
    test(`says to choose “Only the end date” (text before the dates: “${prefix}”)`, async () => {
      const r = await warningsFor({ ...RANGE, prefix });
      assert.equal(r.period, null);
      assert.deepEqual(r.hints, [
        `Example Bank.pdf: only one date (2026-11-18) follows “${prefix}”, but the layout looks for a start and an end date with “to” between them. If the statement only prints its end date, choose “Only the end date” in the layout’s statement period.`,
      ]);
    });
  }

  test('doesn’t when two dates are there and the word between them is wrong', async () => {
    const r = await warningsFor({ ...RANGE, prefix: 'From' }, 'From October 17, 2026 through November 18, 2026');
    assert.deepEqual(r, { period: null, hints: [] });
  });

  test('doesn’t when the text before the dates isn’t there, or isn’t given', async () => {
    assert.deepEqual((await warningsFor({ ...RANGE, prefix: 'Statement date' })).hints, []);
    assert.deepEqual((await warningsFor({ ...RANGE, prefix: '' })).hints, []);
  });

  test('doesn’t when the period is read', async () => {
    assert.deepEqual((await warningsFor({ ...RANGE, separator: null })).hints, []);
    const r = await warningsFor({ ...RANGE, prefix: 'From' }, 'From October 17 to November 18, 2026');
    assert.deepEqual(r, { period: { start: '2026-10-17', end: '2026-11-18' }, hints: [] });
  });
});

describe('PDF statements in Type 3 fonts: the layout editor’s API', () => {
  let t: TestApp;
  let token = '';
  before(async () => {
    t = await startApp();
    token = (await t.login(ADMIN.email, ADMIN.password)).token;
  });
  after(() => t.close());

  test('testing a layout on a sample shows its period, rows and transactions', async () => {
    const files = [{ name: 'Example Bank.pdf', data: buildPdf(STATEMENT, 'type3').toString('base64') }];
    const r = await t.api('POST', '/api/pdf-layouts/test', { spec: SPEC, files }, { token });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const [sample] = r.data;
    assert.deepEqual(sample.period, { start: null, end: '2026-11-18' });
    assert.deepEqual(txOf(sample), TX_READ);
    // NaN would arrive as null.
    for (const g of sample.grid) for (const v of Object.values(g.box)) assert.equal(typeof v, 'number');
  });
});
