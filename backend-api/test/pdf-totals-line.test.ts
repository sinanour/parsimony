import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzePdfSamples } from '../src/services/statements/pdf-analyzer';
import { applyLayout } from '../src/services/statements/pdf-engine';
import { pdfLayoutSpec } from '../src/services/statements/pdf-layouts';
import { extractPdfPages } from '../src/services/statements/pdf-text';
import type { PdfFieldRule, PdfLayoutSpec, StatementFormatInput } from '../../shared/types';
import { ADMIN, startApp, type TestApp } from './helpers';
import { buildPdf, type PdfText } from './pdf-fixture';

/*
 * Statements that list the total debits and credits on one line, dated like a transaction
 * ("Nov 18  Closing totals  540.25  1,200.00"). Synthetic, in the shape of a real bank's.
 */

const H = 9;
const X = [40, 100, 320, 400, 500];
type Row = [date: string, description: string, debit?: string, credit?: string, balance?: string];

/** One page per list of rows, each row's cells at the columns' left edges. */
const pdf = (...pages: Row[][]): Buffer =>
  buildPdf(
    pages.map((rows, p) => [
      ...(p === 0 ? [[40, 760, H, 'For the period ending November 18, 2026'] as PdfText] : []),
      ...rows.flatMap((cells, n) => cells.flatMap((t, i) => (t ? [[X[i], 700 - n * 16, H, t] as PdfText] : []))),
    ]),
  );

const TRANSACTIONS: Row[] = [
  ['Oct 17', 'Opening balance', '', '', '1,000.00'],
  ['Oct 19', 'Payroll', '', '1,200.00', '2,200.00'],
  ['Oct 26', 'Hydro bill', '40.25', '', '2,159.75'],
  ['Nov 09', 'Rent', '500.00', '', '1,659.75'],
];
const TOTALS: Row = ['Nov 18', 'Closing totals', '540.25', '1,200.00'];

const RULE: PdfFieldRule = { field: 'totals', labels: ['Closing totals'], match: 'startsWith', labelSource: 'previousCell', caseSensitive: false, ignoreSign: false, combine: 'set' };
const spec = (patch: Partial<PdfFieldRule> | null = {}, transactions: Partial<PdfLayoutSpec['transactions']> = {}): PdfLayoutSpec => ({
  kind: 'bank',
  grid: { oddPages: [80, 300, 390, 480], evenPages: [80, 300, 390, 480], rowSnap: 4 },
  stripCharacters: ',$',
  period: { prefix: 'period ending', separator: null, dateFormat: 'mmmm d yyyy' },
  fields: patch ? [{ ...RULE, ...patch }] : [],
  transactions: {
    dateColumn: 0,
    dateFormat: 'mmm d',
    descriptionColumn: 1,
    amounts: { style: 'split', debitColumn: 2, creditColumn: 3 },
    rowStyle: 'everyRow',
    splitMergedDates: false,
    ...transactions,
  },
});
const read = async (s: PdfLayoutSpec, file: Buffer) => applyLayout(s, await extractPdfPages(new Uint8Array(file)), 'x.pdf');
type Result = Awaited<ReturnType<typeof read>>;
const descriptions = (r: Result) => r.detail.transactions.map((t) => t.description);

describe('a line with both totals', () => {
  test('without the rule it reads as a transaction; with it, it gives both totals and is left out', async () => {
    const file = pdf([...TRANSACTIONS, TOTALS]);
    assert.deepEqual(descriptions(await read(spec(null), file)), ['Payroll', 'Hydro bill', 'Rent', 'Closing totals']);

    const r = await read(spec(), file);
    assert.deepEqual(descriptions(r), ['Payroll', 'Hydro bill', 'Rent']);
    assert.equal(r.rows.length, 3, 'nor is it a row to import');
    assert.deepEqual(r.detail.fields, { totalDebits: '540.25', totalCredits: '1200.00' });
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(
      r.detail.highlights.filter((h) => h.role !== 'period').map((h) => [h.role, r.detail.grid[h.row].cells[1]]),
      [
        ['totalDebits', 'Closing totals'],
        ['totalCredits', 'Closing totals'],
      ],
    );
  });

  test('each total is checked against the transactions', async () => {
    const r = await read(spec(), pdf([...TRANSACTIONS, ['Nov 18', 'Closing totals', '541.25', '1,300.00']]));
    assert.deepEqual(r.warnings, [
      'x.pdf: the statement lists $541.25 in withdrawals, but the transactions found add up to $540.25.',
      'x.pdf: the statement lists $1300.00 in deposits, but the transactions found add up to $1200.00.',
    ]);
  });

  test('a rule that matches nothing warns about both totals', async () => {
    const r = await read(spec({ labels: ['Grand total'] }), pdf(TRANSACTIONS));
    assert.equal(r.warnings.length, 2);
    assert.match(r.warnings[0], /couldn't find the statement's total withdrawals/);
    assert.match(r.warnings[1], /couldn't find the statement's total deposits/);
  });

  test('a total left blank next to the other is zero, and is still checked', async () => {
    const noCredits = TRANSACTIONS.filter((r) => !r[3]);
    const line: Row = ['Nov 18', 'Closing totals', '540.25'];
    const r = await read(spec(), pdf([...noCredits, line]));
    assert.deepEqual(r.detail.fields, { totalDebits: '540.25', totalCredits: '0.00' });
    assert.deepEqual(r.warnings, []);
    assert.match((await read(spec(), pdf([...TRANSACTIONS, line]))).warnings.join(), /lists \$0\.00 in deposits/);
    // Only credits: the label is still what comes before the first total.
    const credits = await read(spec(), pdf([TRANSACTIONS[1], ['Nov 18', 'Closing totals', '', '1,200.00']]));
    assert.deepEqual(credits.detail.fields, { totalDebits: '0.00', totalCredits: '1200.00' });
    assert.deepEqual(credits.warnings, []);
  });

  test('a total that can’t be read is not taken for zero', async () => {
    const r = await read(spec(), pdf([...TRANSACTIONS, ['Nov 18', 'Closing totals', '540.25', 'see over']]));
    assert.deepEqual(r.detail.fields, { totalDebits: '540.25' });
    assert.equal(descriptions(r).length, 3);
    assert.match(r.warnings.join(), /couldn't find the statement's total deposits/);
  });

  test('the label alone gives no totals, and doesn’t pass its date to what follows', async () => {
    const r = await read(spec(), pdf([...TRANSACTIONS, ['Nov 18', 'Closing totals'], ['', 'Some fee', '9.00'], TOTALS]));
    assert.deepEqual(descriptions(r), ['Payroll', 'Hydro bill', 'Rent']);
    assert.deepEqual(r.warnings, []);
  });

  test('a repeated line is left out each time; the first gives the totals', async () => {
    const r = await read(spec(), pdf([TOTALS, ...TRANSACTIONS], [TOTALS]));
    assert.equal(descriptions(r).length, 3);
    assert.deepEqual(r.warnings, []);
    assert.equal(r.detail.highlights.filter((h) => h.role === 'totalDebits').length, 2);
  });

  test('“Adds to the value” adds both totals of later lines', async () => {
    const s = spec({ labels: ['Subtotal'] });
    s.fields.push({ ...RULE, labels: ['Fees and interest'], combine: 'add' });
    const r = await read(s, pdf([...TRANSACTIONS, ['Nov 18', 'Subtotal', '500.25', '1,199.00'], ['Nov 18', 'Fees and interest', '40.00', '1.00']]));
    assert.deepEqual(r.detail.fields, { totalDebits: '540.25', totalCredits: '1200.00' });
    assert.deepEqual(r.warnings, []);
  });

  test('label location, match, case and sign', async () => {
    const file = pdf([...TRANSACTIONS, ['Nov 18', 'Closing totals', '- 540.25', '+ 1,200.00']]);
    const ok = async (patch: Partial<PdfFieldRule>) => (await read(spec({ ignoreSign: true, ...patch }), file)).warnings.length === 0;
    assert.ok(await ok({}));
    assert.ok(await ok({ labels: ['nov 18closing totals'], match: 'equals', labelSource: 'allBefore' }));
    assert.ok(await ok({ labels: ['TOTALS'], match: 'endsWith' }));
    assert.ok(await ok({ labels: ['nothing', 'sing tot'], match: 'contains' }));
    assert.ok(!(await ok({ labels: ['closing totals'], caseSensitive: true })));
  });

  test('reads the totals in the layout’s amount format', async () => {
    const rows: Row[] = [TRANSACTIONS[1], ['Oct 26', 'Hydro bill', '(40.25)'], ['Nov 18', 'Closing totals', '(40.25)', '1,200.00']];
    const r = await read(spec({}, { amountFormat: '#,##0.00;(#,##0.00)' }), pdf(rows));
    assert.deepEqual(r.detail.fields, { totalDebits: '-40.25', totalCredits: '1200.00' });
    assert.deepEqual(r.warnings, [], 'the same sign as the transactions');
  });

  test('reads a label that shares a cell with its date', async () => {
    const file = buildPdf([
      [
        [40, 760, H, 'For the period ending November 18, 2026'],
        [40, 700, H, 'Oct 26 Hydro bill'], [320, 700, H, '40.25'],
        [40, 684, H, 'Nov 18 Closing totals'], [320, 684, H, '40.25'], [400, 684, H, '0.00'],
      ],
    ]);
    const r = await read(spec({}, { splitMergedDates: true }), file);
    assert.deepEqual(descriptions(r), ['Hydro bill']);
    assert.deepEqual(r.warnings, []);
  });

  test('ends a description that continues below the amount, and keeps the text after it out', async () => {
    const r = await read(
      spec({}, { descriptionAfterAmount: true }),
      pdf([['Oct 19', 'Payroll', '', '1,200.00'], ['', 'ACME Ltd'], ['Nov 18', 'Closing totals', '0.00', '1,200.00'], ['', 'Please report any errors']]),
    );
    assert.deepEqual(descriptions(r), ['Payroll ACME Ltd']);
    assert.deepEqual(r.warnings, []);
  });

  test('day groups: an undated subtotal is left out, and the day goes on after it', async () => {
    const r = await read(
      spec({ labels: ['Page total', 'Closing totals'] }, { rowStyle: 'dayGroups' }),
      pdf([TOTALS, ['Oct 19', 'Payroll', '', '1,200.00'], ['', 'Hydro bill', '40.25'], ['', 'e-Transfer'], ['', 'Page total', '40.25', '1,200.00'], ['', 'Rent', '500.00']]),
    );
    assert.deepEqual(
      r.detail.transactions.map((t) => [t.date, t.description]),
      [
        ['2026-10-19', 'Payroll'],
        ['2026-10-19', 'Hydro bill'],
        ['2026-10-19', 'Rent'],
      ],
    );
    assert.deepEqual(r.warnings, []);
  });

  test('with account sections, each section’s line is checked against its own transactions', async () => {
    const s: PdfLayoutSpec = { ...spec(), accountSections: { numberFormat: '####-####' } };
    const sections = (savings: string) =>
      pdf([
        ['', '1111-2222'], ...TRANSACTIONS, TOTALS,
        ['', '3333-4444'], ['Nov 01', 'Interest', '', '2.50'], ['Nov 18', 'Closing totals', '0.00', savings],
      ]);
    const r = await read(s, sections('2.50'));
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.detail.sections, [
      { accountNumber: '1111-2222', transactions: 3, totalDebits: '540.25', totalCredits: '1200.00' },
      { accountNumber: '3333-4444', transactions: 1, totalDebits: '0.00', totalCredits: '2.50' },
    ]);
    assert.match((await read(s, sections('3.50'))).warnings.join(), /account 3333-4444\): the statement lists \$3\.50 in deposits/);
  });

  test('rules for a single total still leave lines alone that they match', async () => {
    const r = await read(spec({ field: 'totalDebits', labels: ['Rent'] }), pdf(TRANSACTIONS));
    assert.ok(descriptions(r).includes('Rent'));
  });
});

describe('a line with both totals: inferring it from samples', () => {
  const analyze = async (...files: Buffer[]) => analyzePdfSamples(await Promise.all(files.map(async (f, i) => ({ fileName: `s${i}.pdf`, pages: await extractPdfPages(new Uint8Array(f)) }))));

  test('finds the line, and leaves it out of the transactions', async () => {
    const a = await analyze(pdf([...TRANSACTIONS, TOTALS]));
    assert.deepEqual(pdfLayoutSpec.parse(a.spec).fields, [{ ...RULE, labels: ['closing totals'], ignoreSign: true }]);
    assert.ok(a.notes.some((n) => n.includes('“closing totals”')), a.notes.join('\n'));
    assert.ok(!a.notes.some((n) => n.includes('aren’t reconciled')));
    assert.deepEqual(a.samples[0].warnings, []);
    assert.equal(a.samples[0].transactions.length, 3);
  });

  test('doesn’t propose a line whose amounts aren’t the totals of every sample', async () => {
    const wrong = pdf([...TRANSACTIONS, ['Nov 18', 'Closing totals', '999.00', '1,200.00']]);
    for (const files of [[wrong], [pdf([...TRANSACTIONS, TOTALS]), wrong]]) {
      const a = await analyze(...files);
      assert.ok(!a.spec.fields.some((f) => f.field === 'totals'));
    }
  });
});

describe('a line with both totals: API', () => {
  let t: TestApp;
  let token = '';
  const api = <T = any>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => t.api<T>(method, url, body, { token, headers });
  before(async () => {
    t = await startApp();
    token = (await t.login(ADMIN.email, ADMIN.password)).token;
  });
  after(() => t.close());

  test('needs separate debit and credit columns', async () => {
    const signed = spec({}, { amounts: { style: 'signed', column: 2, positive: 'debit' } });
    const res = await api('POST', '/api/pdf-layouts', { name: 'Signed', description: '', spec: signed });
    assert.equal(res.status, 400);
    assert.deepEqual(res.data.details.map((d: any) => d.path.join('.')), ['spec.fields.0.field']);
  });

  test('a saved layout imports the statement without its totals line', async () => {
    const layout = await api('POST', '/api/pdf-layouts', { name: 'Totals line', description: '', spec: spec() });
    assert.equal(layout.status, 200, JSON.stringify(layout.data));
    assert.deepEqual(layout.data.spec.fields, [RULE]);
    const format: StatementFormatInput = { name: 'Totals line (PDF)', fileNamePattern: 'totals line', fileType: 'pdf', parser: null, settings: null, pdfLayout: layout.data.id, isActive: true };
    assert.equal((await api('POST', '/api/statement-formats', format)).status, 200);
    const [account] = (await api('GET', '/api/accounts')).data;
    const parsed = await api('POST', `/api/import/parse?accountIdx=${account.accountIdx}`, pdf([...TRANSACTIONS, TOTALS]), {
      'X-File-Name': encodeURIComponent('Totals line.pdf'),
      'Content-Type': 'application/octet-stream',
    });
    assert.equal(parsed.status, 200, JSON.stringify(parsed.data));
    assert.deepEqual(
      parsed.data.records.map((r: any) => [r.type, r.amount]),
      [
        ['deposit', 1200],
        ['expense', 40.25],
        ['expense', 500],
      ],
    );
    assert.deepEqual(parsed.data.warnings.filter((w: string) => w.startsWith('Totals line')), []);
  });
});
