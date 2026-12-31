// The profit and loss statement for business accounts (SPEC G5).
import type { Db } from '../db';
import { badRequest } from '../http';
import {
  INCOME_NO_DESCRIPTION,
  MONTH_DAYS,
  MONTH_NAMES,
  PNL_SECTION_LABELS,
  type FiscalYearEnd,
  type PnlCategory,
  type PnlCategoryUpdate,
  type PnlPeriod,
  type PnlRange,
  type PnlRow,
  type PnlSection,
  type ProfitAndLossReport,
} from '../../../shared/types';

const UNREVIEWED_LABEL = 'Unreviewed deposits';
const UNCATEGORIZED_LABEL = 'Uncategorized';
const TRANSFER = 'Transfer';

export function fiscalYearEnd(db: Db): FiscalYearEnd {
  const { month, day } = db.get<{ month: number; day: number | null }>('SELECT end_month AS month, end_day AS day FROM fiscal_year')!;
  return { month, day };
}

/** Saves the fiscal year end, and returns it as stored: the last day of a month becomes `null`. */
export function setFiscalYearEnd(db: Db, { month, day }: FiscalYearEnd): FiscalYearEnd {
  const last = MONTH_DAYS[month - 1];
  if (day !== null && day > last) throw badRequest(`${MONTH_NAMES[month - 1]} has no day ${day}`);
  const stored = { month, day: day === last ? null : day };
  db.run(
    `INSERT INTO fiscal_year (fiscal_year_idx, end_month, end_day) VALUES (1, ?, ?)
     ON CONFLICT (fiscal_year_idx) DO UPDATE SET end_month = excluded.end_month, end_day = excluded.end_day`,
    [stored.month, stored.day],
  );
  return stored;
}

// ---------- periods ----------

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export interface ResolvedPeriod {
  /** Both ends inclusive. */
  startDate: string;
  endDate: string;
  inProgress: boolean;
}

/** `YYYY-MM-DD` of a day in a month counted from January of year 0; past the month's end, or null, is its last day. */
function dayIn(month: number, day: number | null): string {
  const [y, m] = [Math.floor(month / 12), (month % 12) + 1];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${pad(y, 4)}-${pad(m)}-${pad(Math.min(day ?? last, last))}`;
}

const nextDay = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** The dates of `period`, given today (`YYYY-MM-DD`) and when the fiscal year ends. */
export function resolvePeriod(period: PnlPeriod, today: string, fiscalEnd: FiscalYearEnd): ResolvedPeriod {
  const [which, , unit] = period.split('-');
  const length = unit === 'year' ? 12 : 3;
  const { month, day } = fiscalEnd;
  // The month the current period ends in: the first one, from this month on, that is a whole number of
  // periods from the year end, and whose last day of the period isn't over yet.
  let end = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7)) - 1;
  while ((end - (month - 1)) % length !== 0 || dayIn(end, day) < today) end++;
  if (which === 'last') end -= length;
  return { startDate: nextDay(dayIn(end - length, day)), endDate: dayIn(end, day), inProgress: which === 'current' };
}

/** The dates a range covers. Dates given as such are kept, and are in progress if they hold today. */
export function resolveRange(range: PnlRange, today: string, fiscalEnd: FiscalYearEnd): ResolvedPeriod {
  if (typeof range === 'string') return resolvePeriod(range, today, fiscalEnd);
  const { startDate, endDate } = range;
  return { startDate, endDate, inProgress: startDate <= today && today <= endDate };
}

/** `2026-12-31` → `December 31, 2026`. The statement's text is English, whatever the locale. */
const longDate = (iso: string) => `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

function heading(range: PnlRange, { startDate, endDate, inProgress }: ResolvedPeriod): string {
  const covered =
    typeof range === 'string'
      ? `fiscal ${range.split('-')[2]} ${inProgress ? 'ending' : 'ended'} ${longDate(endDate)}`
      : `period from ${longDate(startDate)} to ${longDate(endDate)}`;
  return `For the ${covered}${inProgress ? ' (in progress)' : ''}`;
}

// ---------- sections ----------

const SECTION_NAMES: [PnlSection, RegExp][] = [
  ['costOfGoodsSold', /^(cogs|cost of (goods|sales|revenues?))\b/],
  ['costOfServices', /^cost of services?\b/],
  ['other', /^((bank|credit card|loan|mortgage) )?interest( (expense|charges?|paid|payments?))?$|^non ?operating\b/],
  ['incomeTax', /^((federal|provincial|state|corporate) )*(income|corporate|corporation) tax(es)?( (expense|instalments?|installments?|payments?))?$/],
];

/** The section for a category that none was chosen for, judged by its name (SPEC G5d). */
export function automaticSection(category: string): PnlSection {
  const name = category
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return SECTION_NAMES.find(([, re]) => re.test(name))?.[0] ?? 'operating';
}

/** Returns the section of each category: the one chosen for it, or else the automatic one. */
function sectionLookup(db: Db): (category: string) => { section: PnlSection; isChosen: boolean } {
  const chosen = new Map(db.all<{ category: string; section: PnlSection }>('SELECT category, section FROM pnl_category_section').map((r) => [r.category, r.section]));
  return (category) => {
    const section = chosen.get(category);
    return { section: section ?? automaticSection(category), isChosen: section !== undefined };
  };
}

/** Every category used on corporate expenses, or that a section was chosen for, in name order (SPEC G5f). */
export function pnlCategories(db: Db): PnlCategory[] {
  const sectionOf = sectionLookup(db);
  return db
    .all<{ category: string; n: number }>(
      `SELECT category, SUM(n) AS n FROM (
         SELECT TRIM(e.category) AS category, 1 AS n FROM expense e JOIN account a USING (account_idx)
         WHERE a.is_corporate = 1 AND TRIM(COALESCE(e.category, '')) NOT IN ('', ?)
         UNION ALL SELECT category, 0 FROM pnl_category_section)
       GROUP BY 1 ORDER BY category COLLATE NOCASE, category`,
      [TRANSFER],
    )
    .map(({ category, n }) => ({ category, ...sectionOf(category), expenseCount: n }));
}

export function setPnlSection(db: Db, { categories, section }: PnlCategoryUpdate): PnlCategory[] {
  db.tx(() => {
    const known = new Set(pnlCategories(db).map((c) => c.category));
    const unknown = categories.find((c) => !known.has(c));
    if (unknown !== undefined) throw badRequest(`No corporate expense has the category “${unknown.slice(0, 100)}”`);
    for (const c of categories) {
      if (section === null) db.run('DELETE FROM pnl_category_section WHERE category = ?', [c]);
      else db.run('INSERT INTO pnl_category_section (category, section) VALUES (?, ?) ON CONFLICT (category) DO UPDATE SET section = excluded.section', [c, section]);
    }
  });
  return pnlCategories(db);
}

// ---------- statement ----------

export interface PnlLine {
  label: string;
  amount: number;
}

export interface PnlExpenseLine extends PnlLine {
  section: PnlSection;
}

const cents = (n: number) => Math.round(n * 100);
const sumCents = (lines: PnlLine[]) => lines.reduce((s, l) => s + cents(l.amount), 0);

/**
 * Lays revenue and expense lines out as a multi-step income statement. Totals are summed in cents from the
 * lines as shown, so the statement adds up. The lines keep their order within a section.
 */
export function statementRows(revenue: PnlLine[], expenses: PnlExpenseLine[]): PnlRow[] {
  const rows: PnlRow[] = [];
  const section = (title: string, totalLabel: string, lines: PnlLine[]): number => {
    const total = sumCents(lines);
    rows.push({ kind: 'section', label: title, amount: null });
    for (const l of lines) rows.push({ kind: 'line', label: l.label, amount: l.amount });
    rows.push({ kind: 'subtotal', label: totalLabel, amount: total / 100 });
    return total;
  };
  const result = (profit: string, loss: string, amount: number) => rows.push({ kind: 'total', label: amount < 0 ? loss : profit, amount: amount / 100 });
  const of = (s: PnlSection) => expenses.filter((l) => l.section === s);
  const expenseSection = (s: PnlSection, lines = of(s)) => section(PNL_SECTION_LABELS[s], `Total ${PNL_SECTION_LABELS[s].toLowerCase()}`, lines);

  let balance = section('Revenue', 'Total revenue', revenue);
  // The direct costs, of goods and of services, come off revenue to give the gross profit.
  const direct = (['costOfGoodsSold', 'costOfServices'] as const).filter((s) => of(s).length);
  for (const s of direct) balance -= expenseSection(s);
  if (direct.length) result('Gross profit', 'Gross loss', balance);
  balance -= expenseSection('operating');
  result('Operating income', 'Operating loss', balance);
  const other = of('other');
  if (other.length) balance -= expenseSection('other', other);
  const tax = of('incomeTax');
  if (tax.length) {
    result('Income before income taxes', 'Loss before income taxes', balance);
    balance -= expenseSection('incomeTax', tax);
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

/** The statement for one period or date range, as of `today` (`YYYY-MM-DD`). */
export function profitAndLoss(db: Db, range: PnlRange, today: string, currency: string): ProfitAndLossReport {
  const fiscalEnd = fiscalYearEnd(db);
  const resolved = resolveRange(range, today, fiscalEnd);
  const dates = [resolved.startDate, resolved.endDate];
  // Unreviewed deposits count in full, since any of it could be income; reviewed ones by their income.
  const revenue = db.all<Totals>(
    `SELECT CASE WHEN d.reviewed = 0 THEN ? ELSE COALESCE(NULLIF(TRIM(d.description), ''), ?) END AS label, d.reviewed = 0 AS open, COUNT(*) AS n,
            ROUND(SUM(CASE WHEN d.reviewed = 0 THEN d.amount ELSE d.income_amount END), 2) AS amount
     FROM deposit d JOIN account a USING (account_idx)
     WHERE a.is_corporate = 1 AND (d.reviewed = 0 OR d.income_amount <> 0)
       AND d.transaction_date >= ? AND d.transaction_date <= ?
     GROUP BY 1, 2 ORDER BY open, amount DESC, label`,
    [UNREVIEWED_LABEL, INCOME_NO_DESCRIPTION, ...dates],
  );
  const expenses = db.all<Totals>(
    `SELECT COALESCE(NULLIF(TRIM(e.category), ''), ?) AS label, TRIM(COALESCE(e.category, '')) = '' AS open, COUNT(*) AS n,
            ROUND(SUM(e.amount), 2) AS amount
     FROM expense e JOIN account a USING (account_idx)
     WHERE a.is_corporate = 1 AND TRIM(COALESCE(e.category, '')) <> ?
       AND e.transaction_date >= ? AND e.transaction_date <= ?
     GROUP BY 1, 2 ORDER BY open, amount DESC, label`,
    [UNCATEGORIZED_LABEL, TRANSFER, ...dates],
  );
  const open = (rows: Totals[]) => {
    const r = rows.find((x) => x.open);
    return { count: r?.n ?? 0, total: r?.amount ?? 0 };
  };
  const sectionOf = sectionLookup(db);
  return {
    period: typeof range === 'string' ? range : null,
    ...resolved,
    fiscalYearEnd: fiscalEnd,
    heading: heading(range, resolved),
    basis: `Unaudited · Cash basis · Amounts in ${currency}`,
    rows: statementRows(
      revenue,
      expenses.map((x) => ({ label: x.label, amount: x.amount, section: x.open ? 'operating' : sectionOf(x.label).section })),
    ),
    hasTransactions: revenue.length + expenses.length > 0,
    unreviewedDeposits: open(revenue),
    uncategorizedExpenses: open(expenses),
  };
}
