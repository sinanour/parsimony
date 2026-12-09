import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/db';
import { migrate } from '../src/migrations';
import { analyzePdfSamples, type AnalysisSample } from '../src/services/statements/pdf-analyzer';
import { applyLayout, periodPattern } from '../src/services/statements/pdf-engine';
import { getLayout, pdfLayoutSpec } from '../src/services/statements/pdf-layouts';
import { extractPdfPages } from '../src/services/statements/pdf-text';
import type { PdfLayoutSpec, StatementFormatInput } from '../../shared/types';
import { accountNumberFormatError, accountNumberPattern, readAccountNumber, strippedCharacterIssues } from '../../shared/pdf-layout-checks';
import { ADMIN, startApp, type TestApp } from './helpers';
import { buildPdf, rbcBankPdf, rbcBusinessPdf, rbcVisaMergedPdf, rbcVisaPdf, type PdfText } from './pdf-fixture';

const H = 9;
/** Helvetica advance widths (per 1000) of the characters amounts use, to right-align them as real statements do. */
const WIDTH: Record<string, number> = { '.': 278, ',': 278, '-': 333, '$': 556, ' ': 278 };
const width = (s: string, size = H) => ([...s].reduce((w, c) => w + (WIDTH[c] ?? 556), 0) * size) / 1000;
/** Text whose right edge is at `right`. */
const right = (rightEdge: number, y: number, text: string, size = H): PdfText => [rightEdge - width(text, size), y, size, text];

/**
 * A credit-union statement unlike RBC's: ISO dates with the year, no period, right-aligned withdrawals,
 * deposits and balance columns, alternating margins, and an "Account No." label.
 */
function creditUnionPdf(month: number, rows: [day: number, desc: string, out: string, inn: string, bal: string][], totals: [string, string]): Buffer {
  const page = (odd: boolean, items: typeof rows, top: boolean): PdfText[] => {
    const dx = odd ? 0 : -18;
    const out: PdfText[] = [];
    if (top) {
      out.push([50 + dx, 760, 14, 'Example Credit Union']);
      out.push([50 + dx, 740, H, 'Account No.'], [140 + dx, 740, H, '123-456-7']);
      out.push([50 + dx, 725, H, 'Total withdrawals'], right(380 + dx, 725, totals[0]));
      out.push([50 + dx, 712, H, 'Total deposits'], right(460 + dx, 712, totals[1]));
    }
    out.push([50 + dx, 680, H, 'Date'], [120 + dx, 680, H, 'Description'], [330 + dx, 680, H, 'Withdrawals'], [420 + dx, 680, H, 'Deposits'], [510 + dx, 680, H, 'Balance']);
    items.forEach(([day, desc, o, i, b], n) => {
      const y = 660 - n * 14;
      out.push([50 + dx, y, H, `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`], [120 + dx, y, H, desc]);
      if (o) out.push(right(380 + dx, y, o));
      if (i) out.push(right(460 + dx, y, i));
      out.push(right(550 + dx, y, b));
    });
    out.push([280 + dx, 40, 7, `Page ${odd ? 1 : 2}`]);
    return out;
  };
  return buildPdf([page(true, rows.slice(0, 4), true), page(false, rows.slice(4), false)]);
}

const cuJan = () =>
  creditUnionPdf(
    1,
    [
      [2, 'PAYROLL DEPOSIT ACME', '', '2,500.00', '3,500.00'],
      [3, 'GROCERY MART', '84.12', '', '3,415.88'],
      [5, 'HYDRO ONE', '120.00', '', '3,295.88'],
      [9, 'COFFEE', '4.25', '', '3,291.63'],
      [14, 'RENT', '1,800.00', '', '1,491.63'],
      [20, 'E-TRANSFER RECEIVED', '', '50.00', '1,541.63'],
      [28, 'GAS STATION', '61.40', '', '1,480.23'],
    ],
    ['2,069.77', '2,550.00'],
  );
const cuFeb = () =>
  creditUnionPdf(
    2,
    [
      [1, 'PAYROLL DEPOSIT ACME', '', '2,500.00', '3,980.23'],
      [4, 'PHARMACY', '22.80', '', '3,957.43'],
      [10, 'INTEREST PAID', '', '1.05', '3,958.48'],
      [11, 'BOOKSTORE', '35.00', '', '3,923.48'],
      [19, 'RENT', '1,800.00', '', '2,123.48'],
    ],
    ['1,857.80', '2,501.05'],
  );

/**
 * A card statement: "Mar 1, 2026 - Mar 31, 2026", one date per transaction, wrapped descriptions, a signed amount.
 * `payment` is how the payment's amount is printed.
 */
function cardPdf(payment = '-200.00'): Buffer {
  const items: PdfText[] = [
    [40, 760, 12, 'Example Card Services'],
    [40, 742, H, 'Statement period: Mar 1, 2026 - Mar 31, 2026'],
    [360, 742, H, 'New purchases'],
    right(560, 742, '$95.50'),
    [360, 730, H, 'Payments'],
    right(560, 730, '-$200.00'),
    [40, 700, H, 'Date'],
    [100, 700, H, 'Description'],
    [270, 700, H, 'Amount'],
  ];
  const tx: [string, string, string | null][] = [
    ['Mar 03', 'GROCERY STORE #12', '45.10'],
    ['Mar 07', 'PAYMENT RECEIVED THANK YOU', payment],
    ['Mar 12', 'ONLINE BOOKS', null],
    ['', 'ORDER 5521', '30.40'],
    ['Mar 21', 'CINEMA', '20.00'],
  ];
  tx.forEach(([d, desc, amt], n) => {
    const y = 680 - n * 13;
    if (d) items.push([40, y, H, d]);
    items.push([100, y, H, desc]);
    if (amt) items.push(right(310, y, amt));
  });
  return buildPdf([items]);
}

/**
 * A card statement with the traps real ones have: a side panel whose rows interleave with the transactions
 * (its own header words, label/value pairs, a summary box), a reference number printed 8pt under every
 * transaction, dates that run into the description, and a payment stub with a stray amount below the table.
 */
function sidePanelCardPdf(): Buffer {
  const items: PdfText[] = [
    [60, 675, H, 'STATEMENT FROM OCT 17 TO NOV 16, 2026'],
    [57, 638, H, 'PREVIOUS ACCOUNT BALANCE'],
    right(346, 638, '$100.00'),
    [391, 638, H, 'IMPORTANT INFORMATION'],
    [391, 610, H, 'Previous Points balance'],
    right(589, 610, '2,334'),
    [59, 592, 6, 'TRANSACTION'],
    [99, 592, 6, 'POSTING'],
    [178, 589, 6, 'ACTIVITY DESCRIPTION'],
    [318, 589, 6, 'AMOUNT ($)'],
  ];
  const tx: [string, string, string, string][] = [
    ['OCT 16', 'OCT 19', 'ONLINE SHOP NICOSIA', '-$43.00'],
    ['OCT 17', 'OCT 19', 'CORNER STORE #12 TOWN', '$4.27'],
    ['OCT 17', 'OCT 19', 'COFFEE ROASTERS CITY', '$14.76'],
    ['OCT 18', 'OCT 20', 'PAYMENT - THANK YOU', '-$100.00'],
    ['OCT 20', 'OCT 22', 'FOOTBALL CLUB TOWN', '$206.00'],
    ['OCT 25', 'OCT 26', 'CLINIC CITY', '$1,499.00'],
    ['NOV 01', 'NOV 02', 'DENTAL CLINIC CITY', '$209.50'],
    ['NOV 13', 'NOV 16', 'BOOKSTORE TOWN', '$26.88'],
  ];
  const panel: [string, string, number][] = [
    ['Payments & credits', '-$143.00', 544],
    ['Purchases & debits', '$1,960.41', 544],
    ['Interest', '$0.00', 544],
    ['Total Account Balance', '$1,917.41', 589],
  ];
  tx.forEach(([d1, d2, desc, amt], n) => {
    const y = 575 - n * 18.4;
    // Transactions are set in 7pt, as on the statements this mimics (at 9pt pdfminer would join the cells).
    items.push([59, y, 7, d1]);
    // Every other line draws the posting date and the description as one run.
    if (n % 2) items.push([95, y, 7, `${d2} ${desc}`]);
    else items.push([95, y, 7, d2], [131, y, 7, desc]);
    items.push(right(345, y, amt, 7), [131, y - 8, 5, `7460905629010000993${1400 + n}`]);
    const p = panel[n - 2];
    if (p) items.push([399, y - 4.5, H, p[0]], right(p[2], y - 4.5, p[1]));
  });
  items.push([235, 178, H, '$1,917.41'], right(356, 178, '$10.00'), [420, 178, H, 'DEC 7, 2026']);
  return buildPdf([items]);
}

/**
 * A credit-union statement where each transaction's date and first description line are one text run with a
 * two-digit year ("06 NOV 26 Payroll Deposit"), the amount sits on that first line, and the details follow on
 * the lines below it. Also: a balance-forward line, a page break with a "CONTINUED..." footer and page
 * headers, totals after the last transaction, and a side panel.
 */
function trailingDetailsPdf(): Buffer {
  type Tx = [date: string, first: string, out: string, inn: string, balance: string, details: string[]];
  const page = (n: number, txs: Tx[], last: boolean): PdfText[] => {
    const items: PdfText[] = [
      [85, 572, 9, 'Statement of Account for'],
      [470, 700, 8, 'REPORTING PERIOD'],
      [470, 690, 8, 'OCT 21, 2026 - NOV 20, 2026'],
      [470, 660, 8, `PAGE ${n} of 2`],
      [80, 520, 9, 'Chequing/Savings'],
      [80, 505, 8, 'Chequing'],
      [80, 497, 8, '1234567890 (100)'],
      [250, 505, 6, 'WITHDRAWALS'],
      [325, 505, 6, 'DEPOSITS'],
      [385, 505, 6, 'BALANCE'],
      [500, 450, 7, 'Book an appointment'],
      [500, 440, 7, 'for your chance to win.'],
    ];
    let y = 480;
    for (const [date, first, out, inn, bal, details] of txs) {
      items.push([54, y, 7, `${date} ${first}`]);
      if (out) items.push(right(292.5, y, out, 7));
      if (inn) items.push(right(351.4, y, inn, 7));
      items.push(right(410.3, y, bal, 7));
      for (const d of details) items.push([101.4, (y -= 10.6), 7, d]);
      y -= 10.6;
    }
    if (last) items.push([115, (y -= 10), 7, 'Total Withdrawals'], right(410.3, y, '1,268.39', 7), [115, (y -= 10), 7, 'Total Deposits'], right(410.3, y, '9,550.71', 7));
    else items.push([25, 60, 7, 'CONTINUED...']);
    items.push([85, 45, 5, 'Your agreement with the credit union requires you to notify it of any errors.']);
    return items;
  };
  return buildPdf([
    page(
      1,
      [
        ['21 OCT 26', 'Balance Forward', '', '', '3,433.07', []],
        ['21 OCT 26', 'Credit', '', '2,000.00', '5,433.07', ['Mortgage payment']],
        ['22 OCT 26', 'Online Bill Payment', '137.65', '', '5,295.42', ['Example Gas Utility', '318849']],
        ['23 OCT 26', 'Online Transfer Out', '100.00', '', '5,195.42', []],
        ['24 OCT 26', 'Debit', '5.00', '', '5,190.42', ['Allowance for Kid']],
      ],
      false,
    ),
    page(
      2,
      [
        ['06 NOV 26', 'Payroll Deposit', '', '7,550.71', '12,741.13', ['Jane Example', 'Example Development Centre CCPT']],
        ['06 NOV 26', 'Online Transfer Out', '1,000.00', '', '11,741.13', []],
        ['14 NOV 26', 'Service Charge', '25.74', '', '11,715.39', ['USD DRAFT 100367324487']],
      ],
      true,
    ),
  ]);
}

const load = async (fileName: string, pdf: Buffer): Promise<AnalysisSample> => ({ fileName, pages: await extractPdfPages(new Uint8Array(pdf)) });
const txOf = (spec: PdfLayoutSpec, s: AnalysisSample) => applyLayout(spec, s.pages, s.fileName).detail.transactions.map((t) => [t.date, t.description, t.debit, t.credit]);

/**
 * A statement holding three accounts, each headed by its number on a line of its own (as credit unions print
 * them): chequing (continued on page 2, where its heading is repeated), savings, and a US account that lists no
 * totals. Dates carry their year; totals sit in the balance column. `savingsDeposits` is the savings total printed.
 */
function multiAccountPdf(savingsDeposits = '1.25'): Buffer {
  type Tx = [date: string, desc: string, out: string, inn: string, bal: string];
  const rows = (items: Tx[], y0: number): PdfText[] =>
    items.flatMap(([date, desc, o, i, b], n) => {
      const y = y0 - n * 16;
      return [[50, y, H, date], [105, y, H, desc], ...(o ? [right(380, y, o)] : []), ...(i ? [right(460, y, i)] : []), right(550, y, b)] as PdfText[];
    });
  const heading = (y: number, name: string, number: string): PdfText[] => [
    [50, y, H, name],
    [330, y, 7, 'WITHDRAWALS'],
    [420, y, 7, 'DEPOSITS'],
    [515, y, 7, 'BALANCE'],
    [50, y - 12, H, number],
  ];
  const totals = (y: number, out: string, inn: string): PdfText[] => [
    [75, y, H, 'Total Withdrawals'],
    right(550, y, out),
    [75, y - 12, H, 'Total Deposits'],
    right(550, y - 12, inn),
  ];
  const page1: PdfText[] = [
    [50, 760, 14, 'Example Savings Union'],
    [400, 740, H, 'MEMBER NUMBER'],
    [400, 728, H, '99887766'],
    ...heading(690, 'Chequing', '11112222 (100)'),
    ...rows(
      [
        ['02 JAN 27', 'Balance Forward', '', '', '500.00'],
        ['02 JAN 27', 'Payroll Deposit', '', '2,500.00', '3,000.00'],
        ['03 JAN 27', 'Rent', '1,500.00', '', '1,500.00'],
        ['05 JAN 27', 'Groceries', '120.50', '', '1,379.50'],
      ],
      650,
    ),
    [20, 60, 8, 'CONTINUED...'],
  ];
  const page2: PdfText[] = [
    [50, 760, 14, 'Example Savings Union'],
    ...heading(690, 'Chequing', '11112222 (100)'),
    ...rows([['10 JAN 27', 'Hydro', '80.25', '', '1,299.25']], 650),
    ...totals(620, '1,700.75', '2,500.00'),
    ...heading(580, 'Savings', '33334444 (200)'),
    ...rows(
      [
        ['02 JAN 27', 'Balance Forward', '', '', '900.00'],
        ['31 JAN 27', 'Interest Paid', '', '1.25', '901.25'],
      ],
      540,
    ),
    ...totals(500, '0.00', savingsDeposits),
    ...heading(460, 'US Chequing', '55556666 (500)'),
    ...rows(
      [
        ['02 JAN 27', 'Balance Forward', '', '', '100.00'],
        ['15 JAN 27', 'Wire In', '', '1,000.00', '1,100.00'],
        ['16 JAN 27', 'Wire Fee', '15.00', '', '1,085.00'],
      ],
      420,
    ),
  ];
  return buildPdf([page1, page2]);
}

describe('PDF layout analysis', () => {
  let db: Db;
  before(() => {
    db = new Db(':memory:');
    migrate(db);
  });
  after(() => db.close());

  test('the seeded RBC layouts are valid metadata', () => {
    for (const key of ['rbc-bank-statement', 'rbc-visa-statement']) assert.doesNotThrow(() => pdfLayoutSpec.parse(getLayout(db, key).spec), key);
  });

  for (const [name, files, seeded] of [
    ['RBC personal bank statement', [['RBC Banking Jan.pdf', rbcBankPdf]], 'rbc-bank-statement'],
    ['RBC business bank statement', [['RBC Banking (Corporate) 2025-01.pdf', rbcBusinessPdf]], 'rbc-bank-statement'],
    [
      'RBC Visa statements',
      [
        ['RBC Personal Visa Jan.pdf', rbcVisaPdf],
        ['RBC Personal Visa Mar.pdf', rbcVisaMergedPdf],
      ],
      'rbc-visa-statement',
    ],
  ] as const) {
    test(`infers a layout that reads ${name} like the seeded layout`, async () => {
      const samples = await Promise.all(files.map(([n, f]) => load(n, f())));
      const a = analyzePdfSamples(samples);
      assert.doesNotThrow(() => pdfLayoutSpec.parse(a.spec), 'the inferred spec is valid');
      const reference = getLayout(db, seeded).spec;
      assert.equal(a.spec.kind, reference.kind);
      for (const s of samples) {
        const found = txOf(a.spec, s);
        assert.ok(found.length > 0, s.fileName);
        assert.deepEqual(found, txOf(reference, s), s.fileName);
      }
      if (reference.kind === 'bank') assert.ok(a.spec.fields.some((f) => f.field === 'accountNumber'));
    });
  }

  test('infers a credit-union layout: dates with years, no period, right-aligned columns, alternating margins', async () => {
    const samples = [await load('Example CU 2026-01.pdf', cuJan()), await load('Example CU 2026-02.pdf', cuFeb())];
    const a = analyzePdfSamples(samples);
    const s = pdfLayoutSpec.parse(a.spec);
    assert.equal(a.suggestedName, 'Example CU');
    assert.equal(s.kind, 'bank');
    assert.equal(s.period, null);
    assert.equal(s.transactions.dateFormat, 'yyyy-mm-dd');
    assert.deepEqual(s.transactions.amounts, { style: 'split', debitColumn: 2, creditColumn: 3 });
    assert.notDeepEqual(s.grid.oddPages, s.grid.evenPages, 'even pages have their own (shifted) columns');
    assert.deepEqual(
      s.fields.map((f) => [f.field, f.labels[0]]),
      [
        ['accountNumber', 'account no.'],
        ['totalDebits', 'total withdrawals'],
        ['totalCredits', 'total deposits'],
      ],
    );
    assert.deepEqual(a.samples.map((x) => x.warnings), [[], []]);
    assert.deepEqual(
      a.samples.map((x) => x.transactions.length),
      [7, 5],
    );
    assert.deepEqual(a.samples[0].transactions.at(-1), { date: '2026-01-28', description: 'GAS STATION', debit: 61.4, credit: null, accountNumber: '123-456-7' });
    assert.deepEqual(a.samples[1].transactions[2], { date: '2026-02-10', description: 'INTEREST PAID', debit: null, credit: 1.05, accountNumber: '123-456-7' });
  });

  test('places each grid row on its page, and marks the rows the period and statement fields came from', async () => {
    const card = analyzePdfSamples([await load('Example Card March.pdf', cardPdf())]).samples[0];
    assert.ok(card.period);
    assert.deepEqual(
      card.highlights.filter((h) => h.role === 'period').map((h) => card.grid[h.row].page),
      [1],
    );

    const [jan] = analyzePdfSamples([await load('Example CU 2026-01.pdf', cuJan()), await load('Example CU 2026-02.pdf', cuFeb())]).samples;
    const rowOf = (role: string) => {
      const marked = jan.highlights.filter((h) => h.role === role);
      assert.equal(marked.length, 1, role);
      return jan.grid[marked[0].row];
    };
    assert.match(rowOf('accountNumber').cells.join(' '), /Account No\..*123-456-7/);
    assert.match(rowOf('totalDebits').cells.join(' '), /Total withdrawals.*2069\.77/);
    assert.match(rowOf('totalCredits').cells.join(' '), /Total deposits.*2550\.00/);
    // "Account No." is drawn at x 50 on a baseline 740 pt up a 792 pt page, in 9 pt type.
    const { box } = rowOf('accountNumber');
    assert.equal(box.x0, 50);
    assert.ok(box.x1 > 140 + 30, `the box reaches past the account number (${box.x1})`);
    assert.ok(box.top > 792 - 740 - 9 - 1 && box.top < 792 - 740, `top ${box.top}`);
    assert.ok(box.bottom > 792 - 740 && box.bottom < 792 - 740 + 4, `bottom ${box.bottom}`);
    // Rows run down the page.
    const page1 = jan.grid.filter((r) => r.page === 1);
    assert.ok(page1.every((r, i) => i === 0 || r.box.top >= page1[i - 1].box.top));
  });

  test('infers account sections for a statement holding several accounts, with totals per section', async () => {
    const a = analyzePdfSamples([await load('Example SU 2027-01.pdf', multiAccountPdf())]);
    const s = pdfLayoutSpec.parse(a.spec);
    assert.equal(s.kind, 'bank');
    assert.deepEqual(s.accountSections, { numberFormat: '######## (###)' });
    assert.ok(!s.fields.some((f) => f.field === 'accountNumber'), 'the sections give the account numbers');
    assert.deepEqual(
      s.fields.map((f) => [f.field, f.labels[0]]),
      [
        ['totalDebits', 'total withdrawals'],
        ['totalCredits', 'total deposits'],
      ],
    );
    assert.ok(a.notes.some((n) => n.includes('several accounts')));
    const [sample] = a.samples;
    assert.deepEqual(sample.warnings, [], 'every listed total reconciles; the US account lists none, which is fine');
    assert.deepEqual(sample.sections, [
      { accountNumber: '11112222 (100)', transactions: 4, totalDebits: '1700.75', totalCredits: '2500.00' },
      { accountNumber: '33334444 (200)', transactions: 1, totalDebits: '0.00', totalCredits: '1.25' },
      { accountNumber: '55556666 (500)', transactions: 2, totalDebits: null, totalCredits: null },
    ]);
    assert.deepEqual(
      sample.transactions.map((t) => [t.accountNumber, t.description]),
      [
        ['11112222 (100)', 'Payroll Deposit'],
        ['11112222 (100)', 'Rent'],
        ['11112222 (100)', 'Groceries'],
        ['11112222 (100)', 'Hydro'],
        ['33334444 (200)', 'Interest Paid'],
        ['55556666 (500)', 'Wire In'],
        ['55556666 (500)', 'Wire Fee'],
      ],
    );
    // Each heading is highlighted, the one repeated on page 2 too; the member number isn't a heading.
    assert.deepEqual(
      sample.highlights.filter((h) => h.role === 'accountNumber').map((h) => sample.grid[h.row].cells.filter(Boolean)[0]),
      ['11112222 (100)', '11112222 (100)', '33334444 (200)', '55556666 (500)'],
    );
  });

  test('infers a card layout: a period with a dash, wrapped descriptions, one signed amount column', async () => {
    const a = analyzePdfSamples([await load('Example Card March.pdf', cardPdf())]);
    const s = pdfLayoutSpec.parse(a.spec);
    assert.equal(s.kind, 'card');
    assert.deepEqual(s.period, { prefix: '', separator: '-', dateFormat: 'mmm dd yyyy' });
    assert.equal(s.transactions.rowStyle, 'everyRow');
    assert.deepEqual(s.transactions.amounts, { style: 'signed', column: 2, positive: 'debit' });
    const [sample] = a.samples;
    assert.deepEqual(sample.period, { start: '2026-03-01', end: '2026-03-31' });
    assert.deepEqual(
      sample.transactions.map((t) => [t.date, t.description, t.debit, t.credit]),
      [
        ['2026-03-03', 'GROCERY STORE #12', 45.1, null],
        ['2026-03-07', 'PAYMENT RECEIVED THANK YOU', null, 200],
        ['2026-03-12', 'ONLINE BOOKS ORDER 5521', 30.4, null],
        ['2026-03-21', 'CINEMA', 20, null],
      ],
    );
    assert.deepEqual(
      s.fields.map((f) => [f.field, f.labels[0]]),
      [
        ['totalDebits', 'new purchases'],
        ['totalCredits', 'payments'],
      ],
    );
    assert.deepEqual(sample.warnings, []);
  });

  test('reads amounts in a custom number format: credits marked CR, or in parentheses', async () => {
    const spec = pdfLayoutSpec.parse(analyzePdfSamples([await load('Example Card March.pdf', cardPdf())]).spec);
    const expected = [
      ['2026-03-03', 'GROCERY STORE #12', 45.1, null],
      ['2026-03-07', 'PAYMENT RECEIVED THANK YOU', null, 200],
      ['2026-03-12', 'ONLINE BOOKS ORDER 5521', 30.4, null],
      ['2026-03-21', 'CINEMA', 20, null],
    ];
    const cr = await load('x.pdf', cardPdf('200.00 CR'));
    // As plain numbers, "200.00 CR" isn't an amount: the payment's line is taken for more of its description.
    assert.notDeepEqual(txOf(spec, cr), expected);
    const withFormat = (amountFormat: string) => ({ ...spec, transactions: { ...spec.transactions, amountFormat } });
    assert.deepEqual(txOf(withFormat('0.00;0.00 "CR"'), cr), expected);
    const r = applyLayout(withFormat('0.00;0.00 "CR"'), cr.pages, 'x.pdf');
    assert.deepEqual(r.warnings, []);
    // The row parser gets numbers it can read, not the text as printed.
    assert.deepEqual(r.rows[1], ['2026-03-07', 'PAYMENT RECEIVED THANK YOU', '-200']);
    assert.deepEqual(txOf(withFormat('#,##0.00;(#,##0.00)'), await load('x.pdf', cardPdf('(200.00)'))), expected);
    // Plain numbers still read with a one-section format, which reads a leading "-" as Excel writes it.
    assert.deepEqual(txOf(withFormat('#,##0.00'), await load('x.pdf', cardPdf())), expected);
    // A stored format that no longer parses is never run: amounts are read as plain numbers, with a warning.
    const broken = applyLayout(withFormat('0.00 CR'), (await load('x.pdf', cardPdf())).pages, 'x.pdf');
    assert.equal(broken.detail.transactions.length, 4);
    assert.match(broken.warnings[0], /the amount format "0.00 CR" can't be used .* read as plain numbers/);
  });

  test('infers a card layout around a side panel, reference lines and a payment stub', async () => {
    const a = analyzePdfSamples([await load('Example Visa 2026-11.pdf', sidePanelCardPdf())]);
    const s = pdfLayoutSpec.parse(a.spec);
    assert.equal(s.kind, 'card', a.notes.join('\n'));
    assert.equal(s.transactions.rowStyle, 'everyRow');
    assert.equal(s.transactions.splitMergedDates, true);
    assert.deepEqual(s.transactions.amounts, { style: 'signed', column: 3, positive: 'debit' });
    assert.ok(s.grid.rowSnap < 8, `the row band (${s.grid.rowSnap}) keeps reference numbers out of the descriptions`);
    const [sample] = a.samples;
    assert.deepEqual(sample.warnings, []);
    assert.deepEqual(sample.fields, { totalDebits: '1960.41', totalCredits: '143.00' });
    assert.deepEqual(
      sample.transactions.map((t) => [t.date, t.description, t.debit ?? -t.credit!]),
      [
        ['2026-10-19', 'ONLINE SHOP NICOSIA', -43],
        ['2026-10-19', 'CORNER STORE #12 TOWN', 4.27],
        ['2026-10-19', 'COFFEE ROASTERS CITY', 14.76],
        ['2026-10-20', 'PAYMENT - THANK YOU', -100],
        ['2026-10-22', 'FOOTBALL CLUB TOWN', 206],
        ['2026-10-26', 'CLINIC CITY', 1499],
        ['2026-11-02', 'DENTAL CLINIC CITY', 209.5],
        ['2026-11-16', 'BOOKSTORE TOWN', 26.88],
      ],
    );
  });

  test('infers descriptions that continue below the amount (two-digit years, page breaks, totals)', async () => {
    const a = analyzePdfSamples([await load('Monthly eStatement - Example.pdf', trailingDetailsPdf())]);
    const s = pdfLayoutSpec.parse(a.spec);
    assert.equal(s.transactions.dateFormat, 'dd mmm yy');
    assert.equal(s.transactions.rowStyle, 'everyRow');
    assert.equal(s.transactions.descriptionAfterAmount, true, a.notes.join('\n'));
    assert.equal(s.transactions.splitMergedDates, true);
    const [sample] = a.samples;
    assert.deepEqual(sample.warnings, []);
    assert.deepEqual(
      sample.transactions.map((t) => [t.date, t.description, t.debit ?? -t.credit!]),
      [
        ['2026-10-21', 'Credit Mortgage payment', -2000],
        ['2026-10-22', 'Online Bill Payment Example Gas Utility 318849', 137.65],
        ['2026-10-23', 'Online Transfer Out', 100],
        // The page's last transaction: neither "CONTINUED..." nor the next page's headers join it.
        ['2026-10-24', 'Debit Allowance for Kid', 5],
        ['2026-11-06', 'Payroll Deposit Jane Example Example Development Centre CCPT', -7550.71],
        ['2026-11-06', 'Online Transfer Out', 1000],
        // The totals after the last transaction end it.
        ['2026-11-14', 'Service Charge USD DRAFT 100367324487', 25.74],
      ],
    );
  });

  test('samples without recognisable transactions give an editable starting point and a note', async () => {
    const a = analyzePdfSamples([await load('letter.pdf', buildPdf([[[40, 700, H, 'Dear customer, nothing to see here.']]]))]);
    assert.doesNotThrow(() => pdfLayoutSpec.parse(a.spec));
    assert.match(a.notes.join('\n'), /No transaction dates were recognised/);
  });
});

describe('PDF layout account sections and checks', () => {
  let spec: PdfLayoutSpec;
  before(async () => {
    spec = analyzePdfSamples([await load('Example SU 2027-01.pdf', multiAccountPdf())]).spec;
  });

  test('a section whose total doesn’t match its transactions says which account', async () => {
    const r = applyLayout(spec, (await load('x.pdf', multiAccountPdf('2.25'))).pages, 'x.pdf');
    assert.deepEqual(r.warnings, ['x.pdf (account 33334444 (200)): the statement lists $2.25 in deposits, but the transactions found add up to $1.25.']);
  });

  test('without a heading in the format, nothing is read, and the warning says why', async () => {
    const r = applyLayout({ ...spec, accountSections: { numberFormat: '##-####-##' } }, (await load('x.pdf', multiAccountPdf())).pages, 'x.pdf');
    assert.equal(r.detail.transactions.length, 0);
    assert.ok(r.warnings.includes('x.pdf: no account number in the format “##-####-##” was found, so no account section was read.'), JSON.stringify(r.warnings));
  });

  test('account number formats', () => {
    const read = (format: string, cell: string) => readAccountNumber(accountNumberPattern(format), cell);
    assert.equal(read('######## (###)', '11112222 (100)'), '11112222 (100)');
    assert.equal(read('######## (###)', '11112222(100)'), '11112222(100)', 'spaces are optional');
    assert.equal(read('######## (###)', 'Ref 11112222 (100)'), null, 'the whole cell, unless * allows more');
    assert.equal(read('* #####-#######', 'Chequing  00011-1234567'), '00011-1234567', 'text * stands for isn’t part of the number');
    assert.equal(read('* #####-#######', 'No00011-1234567'), null, 'other text doesn’t run into the number');
    assert.equal(read('??-######', 'ab-123456'), 'ab-123456');
    assert.equal(accountNumberFormatError('######## (###)'), undefined);
    assert.equal(accountNumberFormatError('* ####-####  *'), undefined);
    assert.match(accountNumberFormatError('')!, /Enter/);
    assert.match(accountNumberFormatError('###')!, /at least 4 placeholders/);
    assert.match(accountNumberFormatError('#### * ####')!, /only at the start or the end/);
  });

  test('text containing a character the layout removes is reported: it can never match', () => {
    const issues = (patch: Partial<PdfLayoutSpec>) => strippedCharacterIssues({ ...spec, ...patch }).map((i) => [i.path, i.characters.join('')]);
    const period = { prefix: 'Statement:', separator: 'to', dateFormat: 'mmm d, yyyy' };
    assert.deepEqual(issues({ stripCharacters: ',$:', period }), [
      ['spec.period.prefix', ':'],
      ['spec.period.dateFormat', ','],
    ]);
    // Format codes aren't text: removing "y" or "d" doesn't touch "yyyy" or "d"; quoted text is.
    assert.deepEqual(issues({ stripCharacters: 'yd', period }).filter(([p]) => p.startsWith('spec.period')), []);
    assert.deepEqual(issues({ stripCharacters: 'T', period: { ...period, dateFormat: 'yyyy-mm-dd"T"' } }), [['spec.period.dateFormat', 'T']]);
    assert.deepEqual(issues({ stripCharacters: '()', accountSections: { numberFormat: '######## (###)' } }), [['spec.accountSections.numberFormat', '()']]);
    assert.deepEqual(issues({ stripCharacters: '' , period }), []);
    // In an amount format, only quoted and plain text: the thousands separator and decimal point aren't.
    const amounts = (amountFormat: string) => ({ transactions: { ...spec.transactions, amountFormat } });
    const amountIssues = (stripCharacters: string, amountFormat: string) =>
      issues({ stripCharacters, ...amounts(amountFormat) }).filter(([p]) => p === 'spec.transactions.amountFormat');
    assert.deepEqual(amountIssues(',$', '#,##0.00;(#,##0.00)'), []);
    assert.deepEqual(amountIssues(',$()', '"$"#,##0.00;(#,##0.00)'), [['spec.transactions.amountFormat', '$()']]);
    // Reading a statement with such a layout says so.
    const r = applyLayout({ ...spec, stripCharacters: ',$', period }, [], 'x.pdf');
    assert.ok(
      r.warnings.includes('x.pdf: The statement period’s date format contains “,”, but the layout removes that character from the statement first (Characters to remove), so it can’t match.'),
      JSON.stringify(r.warnings),
    );
  });
});

describe('PDF layout engine bounds', () => {
  test('period patterns stay fast on hostile row text', () => {
    const re = periodPattern({ prefix: 'STATEMENT FROM', separator: 'to', dateFormat: 'mmmm d yyyy' });
    const hostile = ['S T A T E M E N T '.repeat(110), 'January 1 '.repeat(200), 'to '.repeat(660), '1 '.repeat(1000)].map((s) => s.slice(0, 2000));
    const t0 = performance.now();
    for (const s of hostile) re.exec(s);
    assert.ok(performance.now() - t0 < 200, `took ${(performance.now() - t0).toFixed(1)} ms`);
  });
});

describe('PDF layouts API', () => {
  let t: TestApp;
  let token = '';
  let readOnly = '';
  const api = <T = any>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}, as = token) => t.api<T>(method, url, body, { token: as, headers });
  const b64 = (pdf: Buffer) => pdf.toString('base64');
  let spec: PdfLayoutSpec;

  before(async () => {
    t = await startApp();
    token = (await t.login(ADMIN.email, ADMIN.password)).token;
    const res = await api('POST', '/api/users', { email: 'reader@example.test', password: 'reader-password-1', role: 'READ_ONLY', displayName: null });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    readOnly = (await t.login('reader@example.test', 'reader-password-1')).token;
  });
  after(() => t.close());

  test('the migration seeds the two RBC layouts, used by the seeded PDF formats', async () => {
    const list = await api('GET', '/api/pdf-layouts');
    assert.equal(list.status, 200);
    assert.deepEqual(list.data.map((l: any) => l.id).sort(), ['rbc-bank-statement', 'rbc-visa-statement']);
    const visa = list.data.find((l: any) => l.id === 'rbc-visa-statement');
    assert.deepEqual(visa.usedBy, ['RBC Corporate Visa (PDF)', 'RBC Personal Visa (PDF)']);
    assert.equal(visa.spec.transactions.rowStyle, 'everyRow');
    // Read-only users can see layouts, but not change them.
    assert.equal((await api('GET', '/api/pdf-layouts', undefined, {}, readOnly)).status, 200);
    assert.equal((await api('DELETE', '/api/pdf-layouts/rbc-visa-statement', undefined, {}, readOnly)).status, 403);
  });

  test('analyzes samples, then tests the spec against them', async () => {
    const res = await api('POST', '/api/pdf-layouts/analyze', { files: [{ name: 'Example CU 2026-01.pdf', data: b64(cuJan()) }] });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    spec = res.data.spec;
    assert.equal(res.data.samples[0].transactions.length, 7);
    const tested = await api('POST', '/api/pdf-layouts/test', { spec, files: [{ name: 'Feb.pdf', data: b64(cuFeb()) }] });
    assert.equal(tested.status, 200, JSON.stringify(tested.data));
    assert.equal(tested.data[0].transactions.length, 5);
    assert.ok(tested.data[0].grid.some((r: any) => r.page === 2));

    const notPdf = await api('POST', '/api/pdf-layouts/analyze', { files: [{ name: 'x.pdf', data: b64(Buffer.from('nope')) }] });
    assert.equal(notPdf.status, 400);
    assert.match(notPdf.data.error, /x\.pdf could not be read as a PDF/);
    const tooMany = await api('POST', '/api/pdf-layouts/analyze', { files: Array(6).fill({ name: 'a.pdf', data: b64(cuJan()) }) });
    assert.equal(tooMany.status, 400);
    assert.equal((await api('POST', '/api/pdf-layouts/analyze', { files: [{ name: 'a.pdf', data: b64(cuJan()) }] }, {}, readOnly)).status, 403);
  });

  let key = '';
  test('creates a layout that a statement format then imports with', async () => {
    const created = await api('POST', '/api/pdf-layouts', { name: 'Example Credit Union', description: 'Monthly PDF statements', spec });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    key = created.data.id;
    assert.equal(key, 'example-credit-union');
    assert.equal((await api('POST', '/api/pdf-layouts', { name: ' example credit union ', description: '', spec })).status, 409);
    const second = await api('POST', '/api/pdf-layouts', { name: 'Example Credit Union!', description: '', spec });
    assert.equal(second.data.id, 'example-credit-union-2', 'keys stay unique');
    assert.equal((await api('DELETE', `/api/pdf-layouts/${second.data.id}`)).status, 204);

    const format: StatementFormatInput = { name: 'Example CU (PDF)', fileNamePattern: 'example cu', fileType: 'pdf', parser: null, settings: null, pdfLayout: key, isActive: true };
    const f = await api('POST', '/api/statement-formats', format);
    assert.equal(f.status, 200, JSON.stringify(f.data));
    const missing = await api('POST', '/api/statement-formats', { ...format, fileNamePattern: 'other', pdfLayout: 'no-such-layout' });
    assert.equal(missing.status, 400);
    assert.deepEqual(missing.data.details[0].path, ['pdfLayout']);

    // The statement's account number isn't on any account yet, so choose the account.
    const accounts = (await api('GET', '/api/accounts')).data;
    const parsed = await api('POST', `/api/import/parse?accountIdx=${accounts[0].accountIdx}`, cuJan(), {
      'X-File-Name': encodeURIComponent('Example CU 2026-01.pdf'),
      'Content-Type': 'application/octet-stream',
    });
    assert.equal(parsed.status, 200, JSON.stringify(parsed.data));
    assert.equal(parsed.data.formatName, 'Example CU (PDF)');
    // Only the parser's own warnings (the demo data may overlap the dates, which is a separate warning).
    assert.deepEqual(parsed.data.warnings.filter((w: string) => w.startsWith('Example CU')), []);
    assert.equal(parsed.data.records.length, 7);
    assert.deepEqual(
      parsed.data.records.map((r: any) => [r.type, r.transactionDate, r.amount]).slice(0, 2),
      [
        ['deposit', '2026-01-02', 2500],
        ['expense', '2026-01-03', 84.12],
      ],
    );

    // In use: can't be deleted, and the refusal names the format.
    const del = await api('DELETE', `/api/pdf-layouts/${key}`);
    assert.equal(del.status, 409);
    assert.match(del.data.error, /Example CU \(PDF\)/);
    assert.deepEqual((await api('GET', `/api/pdf-layouts/${key}`)).data.usedBy, ['Example CU (PDF)']);
  });

  test('validates layouts', async () => {
    const bad = async (patch: (s: PdfLayoutSpec) => unknown, path: string) => {
      const res = await api('PUT', `/api/pdf-layouts/${key}`, { name: 'Example Credit Union', description: '', spec: patch(structuredClone(spec)) });
      assert.equal(res.status, 400, `${path}: ${JSON.stringify(res.data)}`);
      assert.ok(
        res.data.details.some((d: any) => d.path.join('.') === path),
        `${path}: ${JSON.stringify(res.data.details)}`,
      );
    };
    await bad((s) => ({ ...s, transactions: { ...s.transactions, dateColumn: 40 } }), 'spec.transactions.dateColumn');
    await bad((s) => ({ ...s, transactions: { ...s.transactions, descriptionColumn: s.transactions.dateColumn } }), 'spec.transactions.descriptionColumn');
    await bad((s) => ({ ...s, grid: { ...s.grid, oddPages: [300, 200] } }), 'spec.grid.oddPages');
    await bad((s) => ({ ...s, period: null, transactions: { ...s.transactions, dateFormat: 'mmm d' } }), 'spec.period');
    await bad((s) => ({ ...s, period: { prefix: '', separator: 'to', dateFormat: 'mmm d' } }), 'spec.period.dateFormat');
    await bad((s) => ({ ...s, transactions: { ...s.transactions, dateFormat: 'mmm q' } }), 'spec.transactions.dateFormat');
    await bad((s) => ({ ...s, transactions: { ...s.transactions, dateFormat: '%b %d' } }), 'spec.transactions.dateFormat');
    await bad((s) => ({ ...s, transactions: { ...s.transactions, amountFormat: '0.00 CR' } }), 'spec.transactions.amountFormat');
    await bad((s) => ({ ...s, transactions: { ...s.transactions, amountFormat: '0.00;0.00' } }), 'spec.transactions.amountFormat');
    await bad((s) => ({ ...s, fields: [{ ...s.fields[0], labels: [] }] }), 'spec.fields.0.labels');
    await bad((s) => ({ ...s, stripCharacters: '1' }), 'spec.stripCharacters');
    await bad((s) => ({ ...s, transactions: { ...s.transactions, rowStyle: 'dayGroups', descriptionAfterAmount: true } }), 'spec.transactions.descriptionAfterAmount');
    await bad((s) => ({ ...s, accountSections: { numberFormat: '##' } }), 'spec.accountSections.numberFormat');
    await bad((s) => ({ ...s, accountSections: { numberFormat: '#### * ####' } }), 'spec.accountSections.numberFormat');
    await bad((s) => ({ ...s, kind: 'card', fields: [], accountSections: { numberFormat: '########' } }), 'spec.accountSections');

    const ok = await api('PUT', `/api/pdf-layouts/${key}`, { name: 'Example CU', description: 'Renamed', spec });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.id, key, 'the key survives a rename');
  });

  test('imports each account section to the account with its number', async () => {
    const analysis = await api('POST', '/api/pdf-layouts/analyze', { files: [{ name: 'Example SU 2027-01.pdf', data: b64(multiAccountPdf()) }] });
    assert.equal(analysis.status, 200, JSON.stringify(analysis.data));
    assert.deepEqual(analysis.data.spec.accountSections, { numberFormat: '######## (###)' });
    const layout = await api('POST', '/api/pdf-layouts', { name: 'Example Savings Union', description: '', spec: analysis.data.spec });
    assert.equal(layout.status, 200, JSON.stringify(layout.data));
    const format: StatementFormatInput = { name: 'Example SU (PDF)', fileNamePattern: 'example su', fileType: 'pdf', parser: null, settings: null, pdfLayout: layout.data.id, isActive: true };
    assert.equal((await api('POST', '/api/statement-formats', format)).status, 200);
    // Account numbers are compared without spaces, so "33334444(200)" matches the printed "33334444 (200)".
    const account = async (name: string, number: string) => {
      const res = await api('POST', '/api/accounts', { name, isCreditCard: false, isCorporate: false, isActive: true, accountNumbers: [number] });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      return res.data.accountIdx as number;
    };
    const chequing = await account('SU Chequing', '11112222 (100)');
    const savings = await account('SU Savings', '33334444(200)');

    const parsed = await api('POST', '/api/import/parse', multiAccountPdf(), { 'X-File-Name': encodeURIComponent('Example SU 2027-01.pdf'), 'Content-Type': 'application/octet-stream' });
    assert.equal(parsed.status, 200, JSON.stringify(parsed.data));
    assert.deepEqual(
      parsed.data.records.map((r: any) => [r.accountIdx, r.type, r.amount]),
      [
        [chequing, 'deposit', 2500],
        [chequing, 'expense', 1500],
        [chequing, 'expense', 120.5],
        [chequing, 'expense', 80.25],
        [savings, 'deposit', 1.25],
      ],
    );
    // The US account has no account in Parsimony: its rows are skipped, and its number is named as printed.
    assert.deepEqual(parsed.data.unknownAccountNumbers, ['55556666 (500)']);
  });

  test('deletes a layout once no format uses it', async () => {
    const formats = (await api('GET', '/api/statement-formats')).data;
    const f = formats.find((x: any) => x.pdfLayout === key);
    assert.equal((await api('DELETE', `/api/statement-formats/${f.statementFormatIdx}`)).status, 204);
    assert.equal((await api('DELETE', `/api/pdf-layouts/${key}`)).status, 204);
    assert.equal((await api('GET', `/api/pdf-layouts/${key}`)).status, 404);
  });
});
