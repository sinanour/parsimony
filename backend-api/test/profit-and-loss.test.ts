import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { Db } from '../src/db';
import { listMigrations, migrate } from '../src/migrations';
import { localToday } from '../src/routes/common';
import { automaticSection, fiscalYearEnd, pnlCategories, profitAndLoss, resolvePeriod, resolveRange, setFiscalYearEnd, setPnlSection, statementRows } from '../src/services/profit-and-loss';
import { amountFormatter, printable, profitAndLossPdf } from '../src/services/profit-and-loss-pdf';
import { extractPdfPages } from '../src/services/statements/pdf-text';
import { MONTH_DAYS, PNL_PERIODS, PNL_SECTIONS, type PnlPeriod, type PnlRange, type PnlRow, type ProfitAndLossReport } from '../../shared/types';
import { ADMIN, startApp, type TestApp } from './helpers';

const brief = (rows: PnlRow[]) => rows.map((r) => (r.amount === null ? r.label : `${r.label}: ${r.amount}`));
/** Expense lines in their automatic sections. */
const placed = (lines: { label: string; amount: number }[]) => lines.map((l) => ({ ...l, section: automaticSection(l.label) }));
const linesOf = (rows: PnlRow[]) => brief(rows.filter((r) => r.kind === 'line'));
const amountOf = (rows: PnlRow[], label: string) => rows.find((r) => r.label === label && r.amount !== null)?.amount;

/** The text of each page, one string per page, lines top to bottom. */
async function pdfText(pdf: Uint8Array): Promise<string[]> {
  const pages = await extractPdfPages(new Uint8Array(pdf));
  return pages.map((p) => JSON.stringify(p));
}

describe('periods', () => {
  const at = (period: PnlPeriod, today: string, month: number, day: number | null = null) => {
    const p = resolvePeriod(period, today, { month, day });
    return `${p.startDate} ${p.endDate}${p.inProgress ? ' *' : ''}`;
  };

  test('every period for a fiscal year ending in June', () => {
    const expected: Record<PnlPeriod, string> = {
      'current-fiscal-year': '2026-07-01 2027-06-30 *',
      'last-fiscal-year': '2025-07-01 2026-06-30',
      'current-fiscal-quarter': '2026-10-01 2026-12-31 *',
      'last-fiscal-quarter': '2026-07-01 2026-09-30',
    };
    assert.deepEqual([...PNL_PERIODS], Object.keys(expected));
    for (const p of PNL_PERIODS) assert.equal(at(p, '2026-11-15', 6), expected[p], p);
  });

  test('fiscal quarters follow the fiscal year, not the calendar', () => {
    assert.equal(at('current-fiscal-quarter', '2026-02-10', 1), '2026-02-01 2026-04-30 *');
    assert.equal(at('last-fiscal-quarter', '2026-02-10', 1), '2025-11-01 2026-01-31');
  });

  test('the last day of a period is still in it, and the next day starts the next', () => {
    assert.equal(at('current-fiscal-year', '2026-03-31', 3), '2025-04-01 2026-03-31 *');
    assert.equal(at('current-fiscal-year', '2026-04-01', 3), '2026-04-01 2027-03-31 *');
    assert.equal(at('last-fiscal-year', '2026-04-01', 3), '2025-04-01 2026-03-31');
    assert.equal(at('current-fiscal-quarter', '2026-12-31', 12), '2026-10-01 2026-12-31 *');
    assert.equal(at('last-fiscal-quarter', '2027-01-01', 12), '2026-10-01 2026-12-31');
  });

  test('a fiscal year ending in February ends on the 29th in leap years', () => {
    assert.equal(at('current-fiscal-year', '2028-02-29', 2), '2027-03-01 2028-02-29 *');
    assert.equal(at('last-fiscal-year', '2028-02-29', 2), '2026-03-01 2027-02-28');
  });

  test('a fiscal year can end on any day, and its quarters on that day of the month', () => {
    const uk = (p: PnlPeriod, today: string) => at(p, today, 4, 5);
    assert.equal(uk('current-fiscal-year', '2026-04-05'), '2025-04-06 2026-04-05 *');
    assert.equal(uk('current-fiscal-year', '2026-04-06'), '2026-04-06 2027-04-05 *');
    assert.equal(uk('last-fiscal-year', '2026-04-06'), '2025-04-06 2026-04-05');
    assert.equal(uk('current-fiscal-quarter', '2026-07-05'), '2026-04-06 2026-07-05 *');
    assert.equal(uk('current-fiscal-quarter', '2026-07-06'), '2026-07-06 2026-10-05 *');
    assert.equal(uk('last-fiscal-quarter', '2026-01-03'), '2025-07-06 2025-10-05');
  });

  test('quarters end on the last day of months that are too short', () => {
    assert.equal(at('current-fiscal-quarter', '2026-02-10', 8, 30), '2025-12-01 2026-02-28 *');
    assert.equal(at('current-fiscal-quarter', '2026-03-01', 8, 30), '2026-03-01 2026-05-30 *');
    assert.equal(at('current-fiscal-quarter', '2028-02-29', 8, 30), '2027-12-01 2028-02-29 *');
  });

  test('28 February is a day, not the end of the month', () => {
    assert.equal(at('current-fiscal-year', '2028-02-28', 2, 28), '2027-03-01 2028-02-28 *');
    assert.equal(at('current-fiscal-year', '2028-02-29', 2, 28), '2028-02-29 2029-02-28 *');
  });

  test('a December year end matches the calendar', () => {
    for (const today of ['2026-01-01', '2026-06-30', '2026-12-31']) {
      assert.equal(at('current-fiscal-year', today, 12), '2026-01-01 2026-12-31 *');
      assert.equal(at('last-fiscal-year', today, 12), '2025-01-01 2025-12-31');
    }
    assert.equal(at('current-fiscal-quarter', '2026-05-15', 12), '2026-04-01 2026-06-30 *');
    assert.equal(at('last-fiscal-quarter', '2026-05-15', 12), '2026-01-01 2026-03-31');
  });

  test('for every year end and month, the periods hold today and follow one another', () => {
    const next = (iso: string) => new Date(Date.parse(iso) + 86_400_000).toISOString().slice(0, 10);
    const days = Array.from({ length: 366 }, (_, i) => new Date(Date.UTC(2028, 0, 1 + i)).toISOString().slice(0, 10));
    const ends = MONTH_DAYS.flatMap((n, i) => [null, 1, 15, n - 1].map((day) => ({ month: i + 1, day })));
    for (const end of ends) {
      for (const today of days) {
        for (const unit of ['fiscal-year', 'fiscal-quarter']) {
          const current = resolvePeriod(`current-${unit}` as PnlPeriod, today, end);
          const last = resolvePeriod(`last-${unit}` as PnlPeriod, today, end);
          assert.ok(current.startDate <= today && today <= current.endDate, `${unit} ${today} end ${JSON.stringify(end)}`);
          assert.equal(next(last.endDate), current.startDate, `${unit} ${today} end ${JSON.stringify(end)}`);
          if (unit === 'fiscal-year') assert.equal(Number(current.endDate.slice(5, 7)), end.month);
          if (unit === 'fiscal-year' && end.day) assert.equal(Number(current.endDate.slice(8)), end.day);
        }
      }
    }
  });

  test('dates are taken as given, whatever the fiscal year, and are in progress while they hold today', () => {
    const range = { startDate: '2026-02-10', endDate: '2026-05-03' };
    for (const end of [{ month: 12, day: null }, { month: 4, day: 5 }]) {
      for (const [today, inProgress] of [['2026-02-09', false], ['2026-02-10', true], ['2026-05-03', true], ['2026-05-04', false]] as const) {
        assert.deepEqual(resolveRange(range, today, end), { ...range, inProgress }, today);
      }
      for (const p of PNL_PERIODS) assert.deepEqual(resolveRange(p, '2026-03-01', end), resolvePeriod(p, '2026-03-01', end));
    }
  });
});

describe('sections', () => {
  test('without a choice, categories go to a section by name', () => {
    const cases: Record<string, string[]> = {
      costOfGoodsSold: ['Cost of Goods Sold', 'COGS - Materials', 'cost of sales', 'Cost of revenue'],
      costOfServices: ['Cost of Services Rendered', 'cost of services', 'Cost of service - subcontractors', 'Cost of services: hosting'],
      other: ['Interest', 'Interest Expense', 'Bank interest', 'Credit-card interest charges', 'Non-operating losses'],
      incomeTax: ['Income Tax', 'income taxes', 'Federal income tax', 'Corporate Tax', 'Corporation tax payment', 'Corporate income tax instalments'],
      operating: ['Office Supplies', 'Uncategorized', 'Property Tax', 'Payroll Tax', 'Sales tax', 'Income tax preparation', 'Interesting books', 'Cogswell Rent', 'Huquq', '3rd Party', 'Cost'],
    };
    for (const [section, names] of Object.entries(cases)) for (const n of names) assert.equal(automaticSection(n), section, n);
  });
});

describe('statement layout', () => {
  test('a full multi-step statement', () => {
    const rows = statementRows(
      [{ label: 'Deposits', amount: 1000 }],
      placed([
        { label: 'Rent', amount: 200 },
        { label: 'COGS', amount: 300 },
        { label: 'Income tax', amount: 40 },
        { label: 'Interest', amount: 25.5 },
        { label: 'Uncategorized', amount: 10 },
      ]),
    );
    assert.deepEqual(brief(rows), [
      'Revenue',
      'Deposits: 1000',
      'Total revenue: 1000',
      'Cost of goods sold',
      'COGS: 300',
      'Total cost of goods sold: 300',
      'Gross profit: 700',
      'Operating expenses',
      'Rent: 200',
      'Uncategorized: 10',
      'Total operating expenses: 210',
      'Operating income: 490',
      'Other expenses',
      'Interest: 25.5',
      'Total other expenses: 25.5',
      'Income before income taxes: 464.5',
      'Income tax expense',
      'Income tax: 40',
      'Total income tax expense: 40',
      'Net income: 424.5',
    ]);
  });

  test('cost of services reduces revenue to gross profit, alone or with cost of goods sold', () => {
    const revenue = [{ label: 'Deposits', amount: 1000 }];
    const services = { label: 'Contractors', amount: 250.5, section: 'costOfServices' as const };
    const goods = { label: 'Materials', amount: 100, section: 'costOfGoodsSold' as const };
    const upToGross = (expenses: Parameters<typeof statementRows>[1]) => {
      const rows = brief(statementRows(revenue, expenses));
      return rows.slice(3, rows.indexOf('Operating expenses'));
    };
    assert.deepEqual(upToGross([services]), ['Cost of services rendered', 'Contractors: 250.5', 'Total cost of services rendered: 250.5', 'Gross profit: 749.5']);
    assert.deepEqual(upToGross([services, goods]), [
      'Cost of goods sold',
      'Materials: 100',
      'Total cost of goods sold: 100',
      'Cost of services rendered',
      'Contractors: 250.5',
      'Total cost of services rendered: 250.5',
      'Gross profit: 649.5',
    ]);
    assert.equal(amountOf(statementRows(revenue, [services, goods]), 'Net income'), 649.5);
    assert.equal(amountOf(statementRows(revenue, [{ ...services, amount: 1200 }]), 'Gross loss'), -200);
  });

  test('sections without lines are left out, except revenue and operating expenses', () => {
    assert.deepEqual(brief(statementRows([], [])), [
      'Revenue',
      'Total revenue: 0',
      'Operating expenses',
      'Total operating expenses: 0',
      'Operating income: 0',
      'Net income: 0',
    ]);
    assert.ok(statementRows([], []).every((r) => !Object.is(r.amount, -0)));
  });

  test('negative results are losses', () => {
    const rows = statementRows(
      [{ label: 'Deposits', amount: 100 }],
      placed([
        { label: 'COGS', amount: 150 },
        { label: 'Income tax', amount: 5 },
      ]),
    );
    assert.deepEqual(brief(rows.filter((r) => r.kind === 'total')), ['Gross loss: -50', 'Operating loss: -50', 'Loss before income taxes: -50', 'Net loss: -55']);
  });

  test('totals add up to the cent', () => {
    const rows = statementRows([{ label: 'Deposits', amount: 0.3 }], placed([0.1, 0.2, 1.005].map((amount, i) => ({ label: `C${i}`, amount }))));
    assert.equal(amountOf(rows, 'Total operating expenses'), 1.3);
    assert.equal(amountOf(rows, 'Net loss'), -1);
  });
});

describe('figures', () => {
  let dir: string;
  let db: Db;
  let corp: number;
  let card: number;
  let personal: number;
  const account = (isCorporate: boolean, isCard = false) =>
    db.run('INSERT INTO account (name, is_corporate, is_credit_card) VALUES (?, ?, ?)', ['A', isCorporate, isCard]).lastInsertRowid;
  const expense = (date: string, amount: number, category: string | null, acct = corp, exemption: number | null = null) =>
    db.run('INSERT INTO expense (transaction_date, category, exemption, description, amount, account_idx) VALUES (?, ?, ?, ?, ?, ?)', [date, category, exemption, 'x', amount, acct]);
  const deposit = (date: string, amount: number, income: number, reviewed: boolean, acct = corp, description: string | null = 'Client') =>
    db.run('INSERT INTO deposit (transaction_date, description, amount, income_amount, reviewed, account_idx) VALUES (?, ?, ?, ?, ?, ?)', [date, description, amount, income, reviewed, acct]);
  const report = (range: PnlRange = 'current-fiscal-year', today = '2026-06-15') => profitAndLoss(db, range, today, 'CAD');

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsimony-pnl-'));
    db = new Db(path.join(dir, 'db.sqlite'));
    migrate(db);
    corp = account(true);
    card = account(true, true);
    personal = account(false);
  });
  after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    db.run('DELETE FROM expense');
    db.run('DELETE FROM deposit');
    db.run('DELETE FROM pnl_category_section');
    setFiscalYearEnd(db, { month: 12, day: null });
  });

  test('sums by subcategory over all business accounts, largest first, without personal ones', () => {
    deposit('2026-02-01', 1000, 1000, true);
    deposit('2026-03-01', 500.25, 500.25, true, card);
    deposit('2026-03-01', 9999, 9999, true, personal);
    expense('2026-02-02', 10, 'Travel');
    expense('2026-02-03', 40.1, 'Office');
    expense('2026-02-04', 40.2, ' Office ', card);
    expense('2026-02-05', 9999, 'Office', personal);
    assert.deepEqual(brief(report().rows), [
      'Revenue',
      'Client: 1500.25',
      'Total revenue: 1500.25',
      'Operating expenses',
      'Office: 80.3',
      'Travel: 10',
      'Total operating expenses: 90.3',
      'Operating income: 1409.95',
      'Net income: 1409.95',
    ]);
  });

  test('transfers are excluded: expenses, whole deposits, and the part of a deposit that is not income', () => {
    expense('2026-02-01', 700, 'Transfer');
    deposit('2026-02-01', 700, 0, true);
    assert.equal(report().hasTransactions, false);
    deposit('2026-02-01', 100, 60, true);
    assert.equal(amountOf(report().rows, 'Client'), 60);
    assert.equal(report().hasTransactions, true);
  });

  test('revenue is split by deposit description, largest first, with unreviewed deposits together at the end', () => {
    deposit('2026-02-01', 100, 100, true, corp, 'Acme');
    deposit('2026-02-02', 50, 50, true, card, ' Acme ');
    deposit('2026-02-03', 400, 300, true, corp, 'Globex');
    deposit('2026-02-04', 7, 7, true, corp, null);
    deposit('2026-02-05', 3, 3, true, corp, '  ');
    deposit('2026-02-06', 900, 0, true, corp, 'From savings');
    deposit('2026-02-07', 5000, 0, false, corp, 'Acme');
    deposit('2026-02-08', 1000, 0, false, corp, 'Unknown');
    assert.deepEqual(linesOf(report().rows), ['Globex: 300', 'Acme: 150', 'No description: 10', 'Unreviewed deposits: 6000']);
    assert.equal(amountOf(report().rows, 'Total revenue'), 6460);
  });

  test('a chosen section overrides the name, and can go back to automatic', () => {
    deposit('2026-02-01', 1000, 1000, true);
    expense('2026-02-01', 100, 'Contractors');
    expense('2026-02-01', 30, 'Interest');
    expense('2026-02-01', 5, ' Contractors ', card);
    const inSection = (title: string) => {
      const { rows } = report();
      const i = rows.findIndex((r) => r.kind === 'section' && r.label === title);
      return i < 0 ? [] : brief(rows.slice(i + 1, rows.findIndex((r, n) => n > i && r.kind === 'subtotal')));
    };
    assert.deepEqual(inSection('Operating expenses'), ['Contractors: 105']);
    assert.deepEqual(inSection('Other expenses'), ['Interest: 30']);

    setPnlSection(db, { categories: ['Contractors'], section: 'costOfGoodsSold' });
    setPnlSection(db, { categories: ['Interest'], section: 'operating' });
    assert.deepEqual(inSection('Cost of goods sold'), ['Contractors: 105']);
    assert.deepEqual(inSection('Operating expenses'), ['Interest: 30']);
    assert.deepEqual(inSection('Other expenses'), []);
    assert.equal(amountOf(report().rows, 'Gross profit'), 895);
    assert.equal(amountOf(report().rows, 'Net income'), 865);

    setPnlSection(db, { categories: ['Contractors', 'Interest'], section: null });
    assert.deepEqual(inSection('Operating expenses'), ['Contractors: 105']);
    assert.deepEqual(inSection('Other expenses'), ['Interest: 30']);
  });

  test('the category list has corporate categories only, and keeps choices that are no longer used', () => {
    expense('2026-02-01', 1, 'Rent');
    expense('2020-02-01', 1, 'Rent ', card);
    expense('2026-02-01', 1, 'Interest');
    expense('2026-02-01', 1, 'Transfer');
    expense('2026-02-01', 1, null);
    expense('2026-02-01', 1, 'Groceries', personal);
    expense('2026-02-01', 1, 'Rent', personal);
    assert.deepEqual(pnlCategories(db), [
      { category: 'Interest', section: 'other', isChosen: false, expenseCount: 1 },
      { category: 'Rent', section: 'operating', isChosen: false, expenseCount: 2 },
    ]);
    setPnlSection(db, { categories: ['Rent'], section: 'operating' });
    db.run('DELETE FROM expense');
    assert.deepEqual(pnlCategories(db), [{ category: 'Rent', section: 'operating', isChosen: true, expenseCount: 0 }]);
  });

  test('only listed categories can be moved, all or none', () => {
    expense('2026-02-01', 1, 'Rent');
    expense('2026-02-01', 1, 'Transfer');
    expense('2026-02-01', 1, 'Groceries', personal);
    for (const other of ['Groceries', 'Transfer', '', 'Nope']) {
      assert.throws(() => setPnlSection(db, { categories: ['Rent', other], section: 'other' }), /No corporate expense/);
    }
    assert.equal(pnlCategories(db)[0].isChosen, false);
  });

  test('exemptions do not reduce expenses, and refunds do', () => {
    expense('2026-02-01', 100, 'Meals', corp, 0.5);
    expense('2026-02-02', 80, 'Meals', corp, 20);
    expense('2026-02-03', -30, 'Meals', card);
    expense('2026-02-03', -5, 'Travel', card);
    const { rows } = report();
    assert.equal(amountOf(rows, 'Meals'), 150);
    assert.equal(amountOf(rows, 'Travel'), -5);
    assert.equal(amountOf(rows, 'Net loss'), -145);
  });

  test('unreviewed deposits and uncategorized expenses count in full, last, and are reported', () => {
    deposit('2026-02-01', 100, 100, true);
    deposit('2026-02-02', 900, 0, false);
    expense('2026-02-01', 5, 'Travel');
    expense('2026-02-02', 50, null);
    expense('2026-02-03', 20, '');
    const r = report();
    assert.deepEqual(brief(r.rows.filter((x) => x.kind === 'line')), ['Client: 100', 'Unreviewed deposits: 900', 'Travel: 5', 'Uncategorized: 70']);
    assert.deepEqual(r.unreviewedDeposits, { count: 1, total: 900 });
    assert.deepEqual(r.uncategorizedExpenses, { count: 2, total: 70 });
    assert.equal(amountOf(r.rows, 'Net income'), 925);
  });

  test('both ends of the period are included, and nothing outside it', () => {
    setFiscalYearEnd(db, { month: 3, day: 31 });
    expense('2026-03-31', 1, 'Before');
    expense('2026-04-01', 2, 'First day');
    expense('2027-03-31', 4, 'Last day');
    expense('2027-04-01', 8, 'After');
    const labels = (p: PnlRange, today?: string) => report(p, today).rows.filter((x) => x.kind === 'line').map((x) => x.label);
    assert.deepEqual(labels('current-fiscal-year'), ['Last day', 'First day']);
    assert.deepEqual(labels('last-fiscal-year'), ['Before']);
    assert.deepEqual(labels('current-fiscal-quarter'), ['First day']);
    assert.deepEqual(labels('last-fiscal-quarter'), ['Before']);
    assert.deepEqual(labels({ startDate: '2026-03-31', endDate: '2026-04-01' }), ['First day', 'Before']);
    assert.deepEqual(labels({ startDate: '2026-04-01', endDate: '2027-03-31' }), ['Last day', 'First day']);
    assert.deepEqual(labels({ startDate: '2026-04-01', endDate: '2026-04-01' }), ['First day'], 'a single day');
    assert.deepEqual(labels({ startDate: '2026-04-02', endDate: '2027-03-30' }), []);
  });

  test('a date range reports everything the period with the same dates does', () => {
    setFiscalYearEnd(db, { month: 3, day: null });
    deposit('2025-04-01', 1000, 1000, true);
    deposit('2026-03-31', 300, 0, false);
    deposit('2026-04-01', 7, 7, true);
    expense('2025-12-31', 40, 'Office');
    expense('2026-01-01', 5, null);
    const period = report('last-fiscal-year');
    const dates = report({ startDate: '2025-04-01', endDate: '2026-03-31' });
    assert.equal(period.period, 'last-fiscal-year');
    assert.equal(dates.period, null);
    assert.deepEqual({ ...dates, period: period.period, heading: period.heading }, period);
    assert.equal(amountOf(dates.rows, 'Net income'), 1255);
    assert.deepEqual(dates.unreviewedDeposits, { count: 1, total: 300 });
  });

  test('agrees with the business export', () => {
    deposit('2026-01-05', 1200, 1200, true);
    deposit('2026-02-05', 300, 0, false);
    expense('2026-01-06', 33.33, 'Office', corp, 1);
    expense('2026-01-07', 12.5, '3rd Party');
    expense('2026-01-08', 7, null, card);
    expense('2026-01-09', 500, 'Transfer');
    db.run("UPDATE corporate_date_range SET start_date = '2026-01-01', end_date = '2027-01-01'");
    const net = db.scalar<number>("SELECT ROUND(SUM(amount), 2) FROM vw_corporate_transactions_for_date_range WHERE category <> 'Transfer'");
    assert.equal(amountOf(report().rows, 'Net income'), net);
  });

  test('the heading says which period, and whether it is over', () => {
    setFiscalYearEnd(db, { month: 9, day: null });
    assert.equal(report('current-fiscal-year').heading, 'For the fiscal year ending September 30, 2026 (in progress)');
    assert.equal(report('last-fiscal-year').heading, 'For the fiscal year ended September 30, 2025');
    assert.equal(report('current-fiscal-quarter').heading, 'For the fiscal quarter ending June 30, 2026 (in progress)');
    assert.equal(report('last-fiscal-quarter').heading, 'For the fiscal quarter ended March 31, 2026');
    assert.equal(report({ startDate: '2026-02-01', endDate: '2026-03-15' }).heading, 'For the period from February 1, 2026 to March 15, 2026');
    assert.equal(report({ startDate: '2026-02-01', endDate: '2026-06-15' }).heading, 'For the period from February 1, 2026 to June 15, 2026 (in progress)');
    setFiscalYearEnd(db, { month: 4, day: 5 });
    assert.equal(report('last-fiscal-year').heading, 'For the fiscal year ended April 5, 2026');
    assert.equal(report().basis, 'Unaudited · Cash basis · Amounts in CAD');
  });

  test('the fiscal year end starts as December and survives reopening the database', () => {
    const file = path.join(dir, 'reopen.sqlite');
    let d = new Db(file);
    migrate(d);
    assert.deepEqual(fiscalYearEnd(d), { month: 12, day: null });
    setFiscalYearEnd(d, { month: 4, day: 5 });
    d.close();
    d = new Db(file);
    assert.deepEqual(migrate(d), []);
    assert.deepEqual(fiscalYearEnd(d), { month: 4, day: 5 });
    assert.throws(() => d.run('INSERT INTO fiscal_year (fiscal_year_idx, end_month) VALUES (2, 6)'));
    d.close();
  });
});

describe('PDF', () => {
  const make = (rows: PnlRow[]): ProfitAndLossReport => ({
    period: 'last-fiscal-year',
    startDate: '2025-01-01',
    endDate: '2025-12-31',
    inProgress: false,
    fiscalYearEnd: { month: 12, day: null },
    heading: 'For the fiscal year ended December 31, 2025',
    basis: 'Unaudited · Cash basis · Amounts in CAD',
    rows,
    hasTransactions: true,
    unreviewedDeposits: { count: 0, total: 0 },
    uncategorizedExpenses: { count: 0, total: 0 },
  });
  const CAD = { locale: 'en-CA', currency: 'CAD' };

  test('prints the heading and every row, with negatives in parentheses', async () => {
    const rows = statementRows([{ label: 'Deposits', amount: 1234.5 }], placed([{ label: 'Rent', amount: 2000 }, { label: 'Travel', amount: -5 }]));
    const [page, ...more] = await pdfText(await profitAndLossPdf(make(rows), CAD));
    assert.equal(more.length, 0);
    for (const s of ['Profit and Loss Statement', 'For the fiscal year ended December 31, 2025', 'Cash basis', 'Page 1 of 1', '1,234.50', '2,000.00', '(5.00)', '(760.50)', 'Net loss']) {
      assert.ok(page.includes(s), s);
    }
    for (const r of rows) assert.ok(page.includes(r.label), r.label);
  });

  test('a long statement continues on more pages, each with the heading and its number', async () => {
    const lines = Array.from({ length: 130 }, (_, i) => ({ label: `Category ${String(i).padStart(3, '0')}`, amount: i + 1 }));
    const pages = await pdfText(await profitAndLossPdf(make(statementRows([], placed(lines))), CAD));
    assert.ok(pages.length > 2);
    pages.forEach((p, i) => {
      assert.ok(p.includes('For the fiscal year ended December 31, 2025'));
      assert.ok(p.includes(`Page ${i + 1} of ${pages.length}`));
    });
    for (const l of lines) assert.equal(pages.filter((p) => p.includes(l.label)).length, 1, l.label);
    assert.ok(pages.at(-1)!.includes('Net loss'));
  });

  test('long and unprintable labels, empty statements and odd settings still make a PDF', async () => {
    const lines = ['W'.repeat(100), 'word '.repeat(19).trim(), 'x'.repeat(5000), "Huqúqu'lláh", 'Büro şirket', '办公室', '😀'].map((label) => ({ label, amount: 1 }));
    const text = (await pdfText(await profitAndLossPdf(make(statementRows([], placed(lines))), CAD))).join('');
    for (const s of ["Huqúqu'lláh", 'Büro sirket', '???']) assert.ok(text.includes(s), s);
    assert.ok((await profitAndLossPdf(make(statementRows([], [])), { locale: 'nonsense!', currency: 'XX' })).length > 0);
  });

  test('printable text and amounts in other locales', async () => {
    const font = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
    assert.equal(printable('••••1234 – €5\n', font), '••••1234 – €5 ');
    assert.equal(printable(amountFormatter('fr-CA', 'CAD')(-1234.5), font), '(1 234,50)');
    assert.equal(amountFormatter('ar-EG', 'EGP')(12.5).replace(/[^\d]/g, ''), '1250');
    assert.equal(amountFormatter('ja-JP', 'JPY')(1234), '1,234');
    assert.equal(amountFormatter('xx!', 'nope')(1.5), '1.50');
  });
});

describe('API', () => {
  let t: TestApp;
  let admin: string;
  let reader: string;
  const URL = '/api/reports/profit-and-loss';
  const pdf = (token: string, query = '') => fetch(`${t.base}${URL}?format=pdf${query}`, { headers: { Authorization: `Bearer ${token}` } });

  before(async () => {
    t = await startApp();
    admin = (await t.login(ADMIN.email, ADMIN.password)).token;
    const user = { email: 'reader@example.test', password: 'reader-password-1', role: 'READ_ONLY' };
    assert.equal((await t.api('POST', '/api/users', user, { token: admin })).status, 200);
    reader = (await t.login(user.email, user.password)).token;
    t.app.db.run('INSERT INTO expense (transaction_date, category, description, amount, account_idx) VALUES (?, ?, ?, ?, ?)', [
      localToday(),
      'Card 4505123456789012',
      'x',
      8642097,
      t.ids!.businessVisa,
    ]);
  });
  after(() => t.close());

  test('defaults to the current fiscal year and accepts every period', async () => {
    const { status, data } = await t.api('GET', URL, undefined, { token: admin });
    assert.equal(status, 200);
    assert.equal(data.period, 'current-fiscal-year');
    assert.ok(data.startDate <= localToday() && localToday() <= data.endDate);
    for (const period of PNL_PERIODS) {
      const res = await t.api('GET', `${URL}?period=${period}`, undefined, { token: admin });
      assert.equal(res.status, 200, period);
      assert.equal(res.data.period, period);
    }
  });

  test('accepts any date range, for every role', async () => {
    const today = localToday();
    for (const token of [admin, reader]) {
      const { status, data } = await t.api('GET', `${URL}?startDate=${today}&endDate=${today}`, undefined, { token });
      assert.equal(status, 200);
      assert.deepEqual([data.period, data.startDate, data.endDate, data.inProgress], [null, today, today, true]);
      assert.ok(JSON.stringify(data.rows).includes('8642097'));
    }
    const { data } = await t.api('GET', `${URL}?startDate=1990-01-01&endDate=1990-02-28`, undefined, { token: admin });
    assert.deepEqual([data.hasTransactions, data.inProgress], [false, false]);
  });

  test('refuses unknown periods and formats, bad ranges, and callers who are not signed in', async () => {
    const bad = [
      'period=next-fiscal-year',
      'period=current-calendar-year',
      'period=last-calendar-quarter',
      'format=docx',
      'startDate=2026-01-01',
      'endDate=2026-01-01',
      'startDate=2026-02-01&endDate=2026-01-31',
      'startDate=2026-02-30&endDate=2026-03-31',
      'startDate=2026/01/01&endDate=2026/01/31',
      'startDate=2026-01-01T00:00:00Z&endDate=2026-01-31',
      'period=last-fiscal-year&startDate=2026-01-01&endDate=2026-01-31',
    ];
    for (const q of bad) assert.equal((await t.api('GET', `${URL}?${q}`, undefined, { token: admin })).status, 400, q);
    assert.equal((await t.api('GET', URL)).status, 401);
    assert.equal((await t.api('GET', `${URL}?startDate=2026-01-01&endDate=2026-01-31`)).status, 401);
  });

  test('the fiscal year end is validated, saved, audited and used', async () => {
    const put = (body: unknown, token = admin) => t.api('PUT', '/api/reports/fiscal-year-end', body, { token });
    for (const month of [0, 13, 1.5, '6', null]) assert.equal((await put({ month, day: null })).status, 400, String(month));
    for (const [month, day] of [[6, 0], [6, 31], [2, 30], [1, 32], [6, 1.5], [6, '5'], [6, undefined]]) {
      assert.equal((await put({ month, day })).status, 400, `${month}-${day}`);
    }
    assert.equal((await put({ month: 6, day: null }, reader)).status, 403);
    assert.deepEqual((await t.api('GET', URL, undefined, { token: admin })).data.fiscalYearEnd, { month: 12, day: null });
    // The last day of a month by number means the same as "last day".
    for (const [month, day] of [[1, 31], [2, 29], [6, 30]]) assert.deepEqual((await put({ month, day })).data, { month, day: null });
    assert.deepEqual((await put({ month: 2, day: 28 })).data, { month: 2, day: 28 });

    const res = await put({ month: 6, day: 15 });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { month: 6, day: 15 });
    const { data } = await t.api('GET', URL, undefined, { token: reader });
    assert.deepEqual(data.fiscalYearEnd, { month: 6, day: 15 });
    assert.match(data.endDate, /-06-15$/);
    const audit = await t.api('GET', '/api/audit?pageSize=20', undefined, { token: admin });
    assert.ok(audit.data.items.some((x: any) => x.path === '/api/reports/fiscal-year-end' && x.method === 'PUT' && x.status === 200));
  });

  test('P&L sections: editors change them, everyone gets the result, and personal data is untouched', async () => {
    const SECTIONS = '/api/reports/pnl-sections';
    const put = (body: unknown, token = admin) => t.api('PUT', SECTIONS, body, { token });
    const personalData = async () =>
      JSON.stringify([
        (await t.api('GET', '/api/reports/spending?scope=personal', undefined, { token: admin })).data,
        (await t.api('GET', '/api/reports/huquq', undefined, { token: admin })).data,
        (await t.api('GET', '/api/expenses?pageSize=500', undefined, { token: admin })).data,
      ]);
    const before = await personalData();
    const category = 'Office Supplies';
    assert.equal((await t.api('GET', SECTIONS)).status, 401);
    assert.equal((await put({ categories: [category], section: 'other' }, reader)).status, 403);
    for (const body of [{ categories: [], section: 'other' }, { categories: [category], section: 'revenue' }, { categories: [category] }, { categories: ['Groceries'], section: 'other' }]) {
      assert.equal((await put(body)).status, 400, JSON.stringify(body));
    }
    for (const section of PNL_SECTIONS) {
      const moved = await put({ categories: [category], section });
      assert.equal(moved.data.find((c: any) => c.category === category)?.section, section);
    }
    const res = await put({ categories: [category], section: 'costOfGoodsSold' });
    assert.equal(res.status, 200);
    const mine = res.data.find((c: any) => c.category === category);
    assert.equal(mine.section, 'costOfGoodsSold');
    assert.equal(mine.isChosen, true);
    const { data } = await t.api('GET', `${URL}?startDate=2000-01-01&endDate=${localToday()}`, undefined, { token: reader });
    const labels = data.rows.map((r: PnlRow) => r.label);
    assert.equal(labels[labels.indexOf('Cost of goods sold') + 1], category);
    assert.equal(await personalData(), before);
    assert.equal((await put({ categories: [category], section: null })).data.find((c: any) => c.category === category).section, 'operating');
  });

  test('exports the period as a PDF download', async () => {
    assert.equal((await t.api('PUT', '/api/reports/fiscal-year-end', { month: 6, day: 15 }, { token: admin })).status, 200);
    const res = await pdf(admin, '&period=last-fiscal-year');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    const { data } = await t.api('GET', `${URL}?period=last-fiscal-year`, undefined, { token: admin });
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="profit-and-loss-${data.startDate}-to-${data.endDate}.pdf"`);
    const body = new Uint8Array(await res.arrayBuffer());
    assert.equal(Buffer.from(body.subarray(0, 5)).toString(), '%PDF-');
    assert.ok((await pdfText(body))[0].includes(`For the fiscal year ended June 15, ${data.endDate.slice(0, 4)}`));
  });

  test('exports a date range as a PDF download', async () => {
    const res = await pdf(admin, '&startDate=2025-02-01&endDate=2025-03-15');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="profit-and-loss-2025-02-01-to-2025-03-15.pdf"');
    assert.ok((await pdfText(new Uint8Array(await res.arrayBuffer())))[0].includes('For the period from February 1, 2025 to March 15, 2025'));
    assert.equal((await pdf(admin, '&startDate=2025-02-01')).status, 400);
  });

  test('read-only users get masked labels, in JSON and PDF, with amounts intact', async () => {
    const text = async (token: string) => (await pdfText(new Uint8Array(await (await pdf(token)).arrayBuffer()))).join('');
    const json = JSON.stringify((await t.api('GET', URL, undefined, { token: reader })).data);
    for (const s of [json, await text(reader)]) {
      assert.ok(!s.includes('4505123456789012') && s.includes('Card ••••9012'), s.slice(0, 200));
    }
    assert.ok(json.includes('8642097'));
    assert.ok((await text(reader)).includes('8,642,097.00'));
    assert.ok((await text(admin)).includes('Card 4505123456789012'));
  });
});

describe('migration 012', () => {
  test('keeps the sections already chosen and the fiscal year end, and allows the new section', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsimony-pnl-012-'));
    const db = new Db(path.join(dir, 'db.sqlite'));
    // A database as version 3.1 leaves it.
    migrate(db);
    const old = listMigrations().find((m) => m.id === '011_profit_and_loss')!;
    db.raw.exec('DROP TABLE pnl_category_section; DROP TABLE fiscal_year');
    db.raw.exec(fs.readFileSync(old.file!, 'utf8'));
    db.run("DELETE FROM schema_migrations WHERE id >= '012'");
    const add = (category: string, section: string) => db.run('INSERT INTO pnl_category_section (category, section) VALUES (?, ?)', [category, section]);
    add('Materials', 'costOfGoodsSold');
    add('Rent', 'operating');
    assert.throws(() => add('Contractors', 'costOfServices'));
    setFiscalYearEnd(db, { month: 4, day: 5 });

    assert.deepEqual(migrate(db), ['012_cost_of_services']);
    assert.deepEqual(pnlCategories(db).map((c) => [c.category, c.section]), [['Materials', 'costOfGoodsSold'], ['Rent', 'operating']]);
    assert.deepEqual(fiscalYearEnd(db), { month: 4, day: 5 });
    add('Contractors', 'costOfServices');
    assert.throws(() => add('Other', 'nonsense'));
    assert.throws(() => add('Rent', 'other'));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
