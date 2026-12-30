import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzePdfSamples, type AnalysisSample } from '../src/services/statements/pdf-analyzer';
import { applyLayout, periodPattern, readPeriod } from '../src/services/statements/pdf-engine';
import { pdfLayoutSpec } from '../src/services/statements/pdf-layouts';
import { extractPdfPages } from '../src/services/statements/pdf-text';
import type { PdfLayoutSpec, PdfPeriodSpec, StatementFormatInput } from '../../shared/types';
import { strippedCharacterIssues } from '../../shared/pdf-layout-checks';
import { ADMIN, startApp, type TestApp } from './helpers';
import { buildPdf, type PdfText } from './pdf-fixture';

/** PDF statements that print only the end of their period ("Statement date: January 14, 2026"). */

const H = 9;
type Tx = [date: string, description: string, amount: string];

const TX: Tx[] = [
  ['Dec 16', 'COFFEE SHOP', '4.50'],
  ['Dec 31', 'GROCERY MART', '82.10'],
  ['Jan 01', 'PAYMENT THANK YOU', '-200.00'],
  ['Jan 09', 'BOOKSTORE', '30.00'],
  ['Jan 14', 'CINEMA', '20.00'],
];
const TX_READ = [
  ['2025-12-16', 'COFFEE SHOP', 4.5],
  ['2025-12-31', 'GROCERY MART', 82.1],
  ['2026-01-01', 'PAYMENT THANK YOU', -200],
  ['2026-01-09', 'BOOKSTORE', 30],
  ['2026-01-14', 'CINEMA', 20],
];

/** A card statement: `header` lines at the top, then the transactions. */
function cardPdf(header: string[], txs: Tx[] = TX): Buffer {
  const items: PdfText[] = header.map((text, i) => [40, 760 - i * 14, H, text]);
  items.push([40, 680, H, 'Date'], [100, 680, H, 'Description'], [300, 680, H, 'Amount']);
  txs.forEach(([date, description, amount], i) => {
    const y = 660 - i * 14;
    items.push([40, y, H, date], [100, y, H, description], [300, y, H, amount]);
  });
  return buildPdf([items]);
}

const load = async (pdf: Buffer, fileName = 'x.pdf'): Promise<AnalysisSample> => ({ fileName, pages: await extractPdfPages(new Uint8Array(pdf)) });

const END_ONLY: PdfPeriodSpec = { prefix: 'Statement date:', separator: null, dateFormat: 'mmmm d yyyy' };
const SPEC: PdfLayoutSpec = {
  kind: 'card',
  grid: { oddPages: [80, 280], evenPages: [80, 280], rowSnap: 4 },
  stripCharacters: ',$',
  period: END_ONLY,
  fields: [],
  transactions: { dateColumn: 0, dateFormat: 'mmm d', descriptionColumn: 1, amounts: { style: 'signed', column: 2, positive: 'debit' }, rowStyle: 'everyRow', splitMergedDates: false },
};
const read = async (pdf: Buffer, spec = SPEC) => {
  const s = await load(pdf);
  const r = applyLayout(spec, s.pages, s.fileName);
  return { ...r, tx: r.detail.transactions.map((t) => [t.date, t.description, t.debit ?? -t.credit!]) };
};
const datesOf = async (end: string, dates: string[]) => (await read(cardPdf([`Statement date: ${end}`], dates.map((d) => [d, `ON ${d}`, '1.00'])))).tx.map((t) => t[0]);

describe('PDF statements with only an end date: engine', () => {
  test('dates transactions back from the end date, across a year end', async () => {
    const r = await read(cardPdf(['Example Card', 'Statement date: January 14, 2026']));
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.detail.period, { start: null, end: '2026-01-14' });
    assert.deepEqual(r.tx, TX_READ);
    assert.deepEqual(r.rows[0], ['2025-12-16', 'COFFEE SHOP', '4.50']);
    const marked = r.detail.highlights.filter((h) => h.role === 'period');
    assert.equal(marked.length, 1);
    assert.match(r.detail.grid[marked[0].row].cells.join(''), /Statement date/);
  });

  test('a date just after the end isn’t taken for one of a year ago', async () => {
    assert.deepEqual(await datesOf('January 14, 2026', ['Jan 14', 'Jan 15', 'Feb 08', 'Feb 13']), ['2026-01-14']);
  });

  test('transactions may be up to 334 days before the end', async () => {
    assert.deepEqual(await datesOf('January 14, 2026', ['Feb 14', 'Mar 01', 'Jul 20']), ['2025-02-14', '2025-03-01', '2025-07-20']);
    assert.deepEqual(await datesOf('December 31, 2026', ['Jan 30', 'Jan 31', 'Dec 31']), ['2026-01-31', '2026-12-31']);
  });

  test('29 February takes the leap year, even when the end is in the year after', async () => {
    assert.deepEqual(await datesOf('March 14, 2028', ['Feb 29']), ['2028-02-29']);
    assert.deepEqual(await datesOf('January 14, 2029', ['Feb 29']), ['2028-02-29']);
    assert.deepEqual(await datesOf('March 14, 2027', ['Feb 29', 'Mar 01']), ['2027-03-01']);
  });

  test('only the labelled date counts, and the first one with the label', async () => {
    const r = await read(cardPdf(['Payment due date: February 8, 2026', 'Printed January 20, 2026', 'Statement date: January 14, 2026', 'Statement date: March 1, 2027']));
    assert.equal(r.detail.period?.end, '2026-01-14');
    assert.deepEqual(r.tx, TX_READ);
  });

  test('the end date’s line is never a transaction', async () => {
    const pdf = buildPdf([
      [
        [40, 760, H, 'Jan 14 2026'],
        [100, 760, H, 'closing balance'],
        [300, 760, H, '99.00'],
        [40, 740, H, 'Jan 10'],
        [100, 740, H, 'SHOP'],
        [300, 740, H, '5.00'],
      ],
    ]);
    // Without its label the first line isn't the period, so nothing can be dated.
    assert.equal((await read(pdf)).tx.length, 0);
    const labelled = buildPdf([
      [
        [40, 760, H, 'Jan 14'],
        [100, 760, H, 'Statement date: January 14, 2026'],
        [300, 760, H, '99.00'],
        [40, 740, H, 'Jan 10'],
        [100, 740, H, 'SHOP'],
        [300, 740, H, '5.00'],
      ],
    ]);
    assert.deepEqual((await read(labelled)).tx, [['2026-01-10', 'SHOP', 5]]);
  });

  test('reads a label and date split across cells', async () => {
    const pdf = buildPdf([
      [
        [40, 760, H, 'STATEM'],
        [85, 760, H, 'ENT DATE:'],
        [285, 760, H, 'JANUARY 14, 2026'],
        [40, 740, H, 'Jan 10'],
        [100, 740, H, 'SHOP'],
        [300, 740, H, '5.00'],
      ],
    ]);
    const r = await read(pdf);
    assert.equal(r.detail.period?.end, '2026-01-14');
    assert.equal(r.tx.length, 1);
  });

  test('without the end date nothing is dated, and the statement says so', async () => {
    const r = await read(cardPdf(['Example Card']));
    assert.equal(r.detail.period, null);
    assert.deepEqual(r.tx, []);
    assert.deepEqual(r.warnings, ['x.pdf: no transactions were found in this statement.']);
  });

  test('transaction dates with a year are read as they are', async () => {
    const spec = { ...SPEC, transactions: { ...SPEC.transactions, dateFormat: 'yyyy-mm-dd' } };
    const r = await read(cardPdf(['Statement date: January 14, 2026'], [['2024-06-01', 'OLD', '1.00'], ['2026-01-15', 'LATER', '2.00']]), spec);
    assert.deepEqual(r.tx.map((t) => t[0]), ['2024-06-01', '2026-01-15']);
  });

  test('dates bank transactions grouped by day', async () => {
    const spec: PdfLayoutSpec = {
      ...SPEC,
      kind: 'bank',
      grid: { oddPages: [80, 280, 380], evenPages: [80, 280, 380], rowSnap: 4 },
      transactions: { ...SPEC.transactions, amounts: { style: 'split', debitColumn: 2, creditColumn: 3 }, rowStyle: 'dayGroups' },
    };
    const pdf = buildPdf([
      [
        [40, 760, H, 'Statement date: January 14, 2026'],
        [40, 700, H, 'Dec 20'],
        [100, 700, H, 'Rent'],
        [300, 700, H, '900.00'],
        [100, 686, H, 'Hydro'],
        [300, 686, H, '80.00'],
        [40, 672, H, 'Jan 02'],
        [100, 672, H, 'Payroll'],
        [400, 672, H, '2,000.00'],
      ],
    ]);
    assert.deepEqual((await read(pdf, spec)).tx, [
      ['2025-12-20', 'Rent', 900],
      ['2025-12-20', 'Hydro', 80],
      ['2026-01-02', 'Payroll', -2000],
    ]);
  });

  test('a date range still bounds transactions on both sides', async () => {
    const spec = { ...SPEC, period: { prefix: '', separator: 'to', dateFormat: 'mmm d yyyy' } };
    const r = await read(cardPdf(['Dec 20 to Jan 14, 2026']), spec);
    assert.deepEqual(r.detail.period, { start: '2025-12-20', end: '2026-01-14' });
    assert.deepEqual(r.tx, TX_READ.slice(1));
  });

  test('patterns: a two-digit year isn’t read from a four-digit one, and dates must exist', () => {
    const end = (dateFormat: string, text: string) => {
      const p = { ...END_ONLY, dateFormat };
      const m = periodPattern(p).exec(text);
      return m && readPeriod(p, m);
    };
    assert.equal(end('mm/dd/yy', 'Statement date: 01/14/2026'), null);
    assert.deepEqual(end('mm/dd/yy', 'Statement date: 01/14/26'), { start: null, end: { year: 2026, month: 1, day: 14 } });
    assert.deepEqual(end('mm/dd/yyyy', 'STATEMENT DATE:01/14/2026 Page 1'), { start: null, end: { year: 2026, month: 1, day: 14 } });
    assert.equal(end('mm/dd/yyyy', 'Statement date: 02/30/2026'), null);
  });

  test('patterns stay fast on hostile row text', () => {
    const re = periodPattern(END_ONLY);
    const hostile = ['S T A T E M E N T '.repeat(110), 'Statement date: '.repeat(125), 'Statement date: January 1 '.repeat(80), 'January 1 '.repeat(200)].map((s) => s.slice(0, 2000));
    const t0 = performance.now();
    for (const s of hostile) re.exec(s);
    assert.ok(performance.now() - t0 < 200, `took ${(performance.now() - t0).toFixed(1)} ms`);
  });

  test('a label containing a removed character is reported; the absent separator isn’t', () => {
    const issues = strippedCharacterIssues({ ...SPEC, stripCharacters: ',$:' });
    assert.deepEqual(issues, [{ path: 'spec.period.prefix', what: 'The text before the statement’s end date', characters: [':'] }]);
  });
});

describe('PDF statements with only an end date: layout inference', () => {
  test('infers the end date, its label and format, and says so', async () => {
    const feb: Tx[] = [
      ['Jan 16', 'COFFEE SHOP', '4.75'],
      ['Jan 28', 'GROCERY MART', '64.00'],
      ['Feb 02', 'PAYMENT THANK YOU', '-100.00'],
      ['Feb 14', 'CINEMA', '18.00'],
    ];
    const a = analyzePdfSamples([
      await load(cardPdf(['Example Card', 'Payment due date: February 8, 2026', 'Statement date: January 14, 2026']), 'Example Jan.pdf'),
      await load(cardPdf(['Example Card', 'Payment due date: March 8, 2026', 'Statement date: February 14, 2026'], feb), 'Example Feb.pdf'),
    ]);
    const spec = pdfLayoutSpec.parse(a.spec);
    assert.equal(spec.period?.separator, null);
    assert.equal(spec.period?.prefix, 'Statement date:');
    assert.deepEqual(a.samples.map((s) => s.period), [
      { start: null, end: '2026-01-14' },
      { start: null, end: '2026-02-14' },
    ]);
    assert.deepEqual(a.samples[0].transactions.map((t) => [t.date, t.description, t.debit ?? -t.credit!]), TX_READ);
    assert.deepEqual(a.samples[1].transactions.map((t) => t.date), ['2026-01-16', '2026-01-28', '2026-02-02', '2026-02-14']);
    assert.ok(a.notes.some((n) => n.includes('only its end date (after “Statement date:”)')), a.notes.join('\n'));
  });

  for (const [line, prefix] of [
    ['Statement Period Ending January 14, 2026', 'Statement period ending'],
    ['For the period ended 14 January 2026', 'Period ended'],
    ['CLOSING DATE: 2026-01-14', 'Closing date:'],
    ['Statement Date 01/14/2026', 'Statement date'],
    ['Statement closing date Jan 14, 26', 'Statement closing date'],
  ]) {
    test(`recognises “${line}”`, async () => {
      const a = analyzePdfSamples([await load(cardPdf([line]))]);
      assert.equal(a.spec.period?.prefix, prefix);
      assert.equal(a.spec.period?.separator, null);
      assert.deepEqual(a.samples[0].period, { start: null, end: '2026-01-14' });
      assert.equal(a.samples[0].transactions.length, TX.length);
    });
  }

  test('prefers a date range when the statement has both', async () => {
    const a = analyzePdfSamples([await load(cardPdf(['Statement date: January 14, 2026', 'Dec 15, 2025 to Jan 14, 2026']))]);
    assert.equal(a.spec.period?.separator, 'to');
    assert.deepEqual(a.samples[0].period, { start: '2025-12-15', end: '2026-01-14' });
  });

  test('isn’t misled by the date of another statement', async () => {
    const a = analyzePdfSamples([await load(cardPdf(['Next statement date February 14, 2026', 'Closing date January 14, 2026']))]);
    assert.equal(a.spec.period?.prefix, 'Closing date');
    assert.deepEqual(a.samples[0].period, { start: null, end: '2026-01-14' });
  });

  test('reads an ambiguous numeric end date in the order the transactions use', async () => {
    const txs: Tx[] = [
      ['16/01', 'COFFEE', '4.50'],
      ['20/01', 'GROCER', '8.00'],
      ['25/01', 'CINEMA', '9.00'],
      ['31/01', 'BOOKS', '7.00'],
    ];
    const a = analyzePdfSamples([await load(cardPdf(['Statement date: 03/02/2026'], txs))]);
    assert.equal(a.spec.period?.dateFormat, 'dd/mm/yyyy');
    assert.deepEqual(a.samples[0].transactions.map((t) => t.date), ['2026-01-16', '2026-01-20', '2026-01-25', '2026-01-31']);
  });

  test('leaves the end date out when transaction dates carry their year', async () => {
    const a = analyzePdfSamples([await load(cardPdf(['Statement date: January 14, 2026'], [['2026-01-02', 'A SHOP', '1.00'], ['2026-01-03', 'B SHOP', '2.00'], ['2026-01-04', 'C SHOP', '3.00']]))]);
    assert.equal(a.spec.period, null);
    assert.equal(a.samples[0].transactions.length, 3);
  });

  test('with neither a range nor an end date, notes what is missing', async () => {
    const a = analyzePdfSamples([await load(cardPdf(['Example Card']))]);
    assert.match(a.notes.join('\n'), /no statement period .* or statement end date was found/);
  });
});

describe('PDF statements with only an end date: API', () => {
  let t: TestApp;
  let token = '';
  const api = <T = any>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => t.api<T>(method, url, body, { token, headers });
  const pdf = cardPdf(['Example Card', 'Statement date: January 14, 2026']);
  const files = [{ name: 'Example Card 2026-01.pdf', data: pdf.toString('base64') }];
  before(async () => {
    t = await startApp();
    token = (await t.login(ADMIN.email, ADMIN.password)).token;
  });
  after(() => t.close());

  test('requires the text before an end date, and still a separator for a range', async () => {
    const save = (period: unknown) => api('POST', '/api/pdf-layouts', { name: 'Invalid', description: '', spec: { ...SPEC, period } });
    for (const [period, path] of [
      [{ ...END_ONLY, prefix: '' }, 'spec.period.prefix'],
      [{ ...END_ONLY, prefix: '  ' }, 'spec.period.prefix'],
      [{ ...END_ONLY, dateFormat: 'mmmm d' }, 'spec.period.dateFormat'],
      [{ ...END_ONLY, separator: ' ' }, 'spec.period.separator'],
      [{ prefix: 'Statement date:', dateFormat: 'mmmm d yyyy' }, 'spec.period.separator'],
    ] as const) {
      const res = await save(period);
      assert.equal(res.status, 400, JSON.stringify(period));
      assert.deepEqual(res.data.details.map((d: any) => d.path.join('.')), [path]);
    }
  });

  test('analyzes, tests, saves and imports with an end-date layout', async () => {
    const analysis = await api('POST', '/api/pdf-layouts/analyze', { files });
    assert.equal(analysis.status, 200, JSON.stringify(analysis.data));
    const { spec } = analysis.data;
    assert.equal(spec.period.separator, null);
    const tested = await api('POST', '/api/pdf-layouts/test', { spec, files });
    assert.deepEqual(tested.data[0].period, { start: null, end: '2026-01-14' });

    const layout = await api('POST', '/api/pdf-layouts', { name: 'Example Card', description: '', spec });
    assert.equal(layout.status, 200, JSON.stringify(layout.data));
    assert.deepEqual((await api('GET', `/api/pdf-layouts/${layout.data.id}`)).data.spec.period, spec.period, 'the null separator is stored');
    const format: StatementFormatInput = { name: 'Example Card (PDF)', fileNamePattern: 'example card', fileType: 'pdf', parser: null, settings: null, pdfLayout: layout.data.id, isActive: true };
    assert.equal((await api('POST', '/api/statement-formats', format)).status, 200);

    const account = await api('POST', '/api/accounts', { name: 'Example Card', isCreditCard: true, isCorporate: false, isActive: true, accountNumbers: [] });
    assert.equal(account.status, 200, JSON.stringify(account.data));
    const parsed = await api('POST', `/api/import/parse?accountIdx=${account.data.accountIdx}`, pdf, {
      'X-File-Name': encodeURIComponent(files[0].name),
      'Content-Type': 'application/octet-stream',
    });
    assert.equal(parsed.status, 200, JSON.stringify(parsed.data));
    assert.deepEqual(
      parsed.data.records.map((r: any) => [r.transactionDate, r.amount]),
      // The card payment is skipped, as on every card statement.
      [
        ['2025-12-16', 4.5],
        ['2025-12-31', 82.1],
        ['2026-01-09', 30],
        ['2026-01-14', 20],
      ],
    );
  });
});
