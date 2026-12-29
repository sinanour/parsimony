// The profit and loss statement for business accounts (SPEC G5).
import type { Db } from '../db';
import { MONTH_NAMES, type PnlPeriod, type PnlRow, type ProfitAndLossReport } from '../../../shared/types';

/** The label of every deposit, as in the subcategories of vw_all_corporate_transactions. */
const DEPOSITS = 'Deposits';
const DEPOSITS_UNREVIEWED = 'Deposits (unreviewed)';
const UNCATEGORIZED_LABEL = 'Uncategorized';

export function fiscalYearEnd(db: Db): number {
  return db.scalar<number>('SELECT end_month FROM fiscal_year');
}

export function setFiscalYearEnd(db: Db, month: number): void {
  db.run('INSERT INTO fiscal_year (fiscal_year_idx, end_month) VALUES (1, ?) ON CONFLICT (fiscal_year_idx) DO UPDATE SET end_month = excluded.end_month', [month]);
}

// ---------- periods ----------

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export interface ResolvedPeriod {
  /** Both ends inclusive. */
  startDate: string;
  endDate: string;
  inProgress: boolean;
}

/** The dates of `period`, given today (`YYYY-MM-DD`) and the month (1–12) the fiscal year ends in. */
export function resolvePeriod(period: PnlPeriod, today: string, fiscalYearEndMonth: number): ResolvedPeriod {
  const [which, calendar, unit] = period.split('-');
  const length = unit === 'year' ? 12 : 3;
  // Months are counted from January of year 0, so January is a multiple of 12. A year that ends in
  // month m (1–12) starts in the month after it, which is m % 12 counted from 0.
  const firstMonth = calendar === 'fiscal' ? fiscalYearEndMonth % 12 : 0;
  const now = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7)) - 1;
  const current = now - ((now - firstMonth) % length);
  const start = which === 'current' ? current : current - length;
  const last = start + length - 1;
  const [endYear, endMonth] = [Math.floor(last / 12), (last % 12) + 1];
  const lastDay = new Date(Date.UTC(endYear, endMonth, 0)).getUTCDate();
  return {
    startDate: `${pad(Math.floor(start / 12), 4)}-${pad((start % 12) + 1)}-01`,
    endDate: `${pad(endYear, 4)}-${pad(endMonth)}-${pad(lastDay)}`,
    inProgress: which === 'current',
  };
}

/** `2026-12-31` → `December 31, 2026`. The statement's text is English, whatever the locale. */
const longDate = (iso: string) => `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

function heading(period: PnlPeriod, { endDate, inProgress }: ResolvedPeriod): string {
  const [, calendar, unit] = period.split('-');
  return `For the ${calendar} ${unit} ${inProgress ? 'ending' : 'ended'} ${longDate(endDate)}${inProgress ? ' (in progress)' : ''}`;
}

// ---------- sections ----------

export type ExpenseSection = 'costOfGoodsSold' | 'operating' | 'other' | 'incomeTax';

const SECTION_NAMES: [ExpenseSection, RegExp][] = [
  ['costOfGoodsSold', /^(cogs|cost of (goods|sales|revenues?|services?))\b/],
  ['other', /^((bank|credit card|loan|mortgage) )?interest( (expense|charges?|paid|payments?))?$|^non ?operating\b/],
  ['incomeTax', /^((federal|provincial|state|corporate) )*(income|corporate|corporation) tax(es)?( (expense|instalments?|installments?|payments?))?$/],
];

/** Where an expense category belongs on the statement, judged by its name (SPEC G5d). */
export function sectionOf(category: string): ExpenseSection {
  const name = category
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return SECTION_NAMES.find(([, re]) => re.test(name))?.[0] ?? 'operating';
}

// ---------- statement ----------

export interface PnlLine {
  label: string;
  amount: number;
}

const cents = (n: number) => Math.round(n * 100);
const sumCents = (lines: PnlLine[]) => lines.reduce((s, l) => s + cents(l.amount), 0);

/**
 * Lays revenue and expense lines out as a multi-step income statement. Totals are summed in cents from the
 * lines as shown, so the statement adds up. The lines keep their order within a section.
 */
export function statementRows(revenue: PnlLine[], expenses: PnlLine[]): PnlRow[] {
  const rows: PnlRow[] = [];
  const section = (title: string, totalLabel: string, lines: PnlLine[]): number => {
    const total = sumCents(lines);
    rows.push({ kind: 'section', label: title, amount: null });
    for (const l of lines) rows.push({ kind: 'line', ...l });
    rows.push({ kind: 'subtotal', label: totalLabel, amount: total / 100 });
    return total;
  };
  const result = (profit: string, loss: string, amount: number) => rows.push({ kind: 'total', label: amount < 0 ? loss : profit, amount: amount / 100 });
  const of = (s: ExpenseSection) => expenses.filter((l) => sectionOf(l.label) === s);

  let balance = section('Revenue', 'Total revenue', revenue);
  const costs = of('costOfGoodsSold');
  if (costs.length) {
    balance -= section('Cost of goods sold', 'Total cost of goods sold', costs);
    result('Gross profit', 'Gross loss', balance);
  }
  balance -= section('Operating expenses', 'Total operating expenses', of('operating'));
  result('Operating income', 'Operating loss', balance);
  const other = of('other');
  if (other.length) balance -= section('Other expenses', 'Total other expenses', other);
  const tax = of('incomeTax');
  if (tax.length) {
    result('Income before income taxes', 'Loss before income taxes', balance);
    balance -= section('Income tax expense', 'Total income tax expense', tax);
  }
  result('Net income', 'Net loss', balance);
  return rows;
}

interface Totals {
  label: string;
  /** 1 for unreviewed deposits and uncategorized expenses, which are listed last. */
  open: number;
  n: number;
  amount: number;
}

/** The statement for one period, as of `today` (`YYYY-MM-DD`). */
export function profitAndLoss(db: Db, period: PnlPeriod, today: string, currency: string): ProfitAndLossReport {
  const fiscalYearEndMonth = fiscalYearEnd(db);
  const range = resolvePeriod(period, today, fiscalYearEndMonth);
  const dates = [range.startDate, range.endDate];
  // Unreviewed deposits count in full, since any of it could be income; reviewed ones by their income.
  const revenue = db.all<Totals>(
    `SELECT CASE WHEN d.reviewed = 0 THEN ? ELSE ? END AS label, d.reviewed = 0 AS open, COUNT(*) AS n,
            ROUND(SUM(CASE WHEN d.reviewed = 0 THEN d.amount ELSE d.income_amount END), 2) AS amount
     FROM deposit d JOIN account a USING (account_idx)
     WHERE a.is_corporate = 1 AND (d.reviewed = 0 OR d.income_amount <> 0)
       AND d.transaction_date >= ? AND d.transaction_date <= ?
     GROUP BY 1, 2 ORDER BY open`,
    [DEPOSITS_UNREVIEWED, DEPOSITS, ...dates],
  );
  const expenses = db.all<Totals>(
    `SELECT COALESCE(NULLIF(TRIM(e.category), ''), ?) AS label, TRIM(COALESCE(e.category, '')) = '' AS open, COUNT(*) AS n,
            ROUND(SUM(e.amount), 2) AS amount
     FROM expense e JOIN account a USING (account_idx)
     WHERE a.is_corporate = 1 AND TRIM(COALESCE(e.category, '')) <> 'Transfer'
       AND e.transaction_date >= ? AND e.transaction_date <= ?
     GROUP BY 1, 2 ORDER BY open, amount DESC, label`,
    [UNCATEGORIZED_LABEL, ...dates],
  );
  const open = (rows: Totals[]) => {
    const r = rows.find((x) => x.open);
    return { count: r?.n ?? 0, total: r?.amount ?? 0 };
  };
  const lines = (rows: Totals[]): PnlLine[] => rows.map(({ label, amount }) => ({ label, amount }));
  return {
    period,
    ...range,
    fiscalYearEndMonth,
    heading: heading(period, range),
    basis: `Unaudited · Cash basis · Amounts in ${currency}`,
    rows: statementRows(lines(revenue), lines(expenses)),
    hasTransactions: revenue.length + expenses.length > 0,
    unreviewedDeposits: open(revenue),
    uncategorizedExpenses: open(expenses),
  };
}
