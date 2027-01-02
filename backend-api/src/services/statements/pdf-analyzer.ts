import type { PdfAccountSections, PdfFieldRule, PdfLayoutAnalysis, PdfLayoutSpec, PdfPeriodSpec, PdfSampleResult, StatementParserKind } from '../../../../shared/types';
import { compileDateFormat, hasYear } from '../../../../shared/date-format';
import { applyLayout, layoutRows, periodPattern, readPeriod } from './pdf-engine';
import type { PdfLine, PdfPage } from './pdf-text';
import { isoDate, pyFloat } from './python-compat';

/**
 * Infers a PDF layout (PdfLayoutSpec) from sample statements.
 *
 * The analysis works on the positioned text lines of every sample, in four passes:
 *  1. Evidence: the transaction date format (the format most lines start with), and the columns: x positions
 *     where dates start, where descriptions start, and where amounts line up (left- or right-aligned).
 *     Odd and even pages are measured separately, since statements often alternate margins.
 *  2. Structure: the column boundaries (tab stops) that separate those columns, the amount style (one signed
 *     column, or debits and credits, plus a balance) from header words and how amounts co-occur, the statement
 *     kind, the row style, and the statement period.
 *  3. Search: a few row-band heights are tried with the real engine, keeping the one that reads the most
 *     transactions.
 *  4. Fields: the account number from an "account number" label, and totals whose value equals the sum of the
 *     transactions found (checked again with the engine, in every sample), on one line for both or on their own.
 *
 * Whatever couldn't be inferred, or was guessed, is reported in `notes`.
 */

export interface AnalysisSample {
  fileName: string;
  pages: PdfPage[];
}

const STRIP = ',$';
const strip = (s: string) => [...STRIP].reduce((t, c) => t.replaceAll(c, ''), s).trim();

/** Transaction date formats, most specific first (a line matching a longer format prefers it). */
const DATE_FORMATS = [
  'yyyy-mm-dd',
  'yyyy/mm/dd',
  'mm/dd/yyyy',
  'dd/mm/yyyy',
  'mm/dd/yy',
  'dd/mm/yy',
  'dd.mm.yyyy',
  'mm-dd-yyyy',
  'dd-mmm-yyyy',
  'mmm dd yyyy',
  'dd mmm yyyy',
  'mmmm dd yyyy',
  'dd mmmm yyyy',
  'dd mmm yy',
  'mmm dd yy',
  'dd-mmm-yy',
  'dd mmmm yy',
  'mmmm dd yy',
  'mmm dd',
  'dd mmm',
  'mmmm dd',
  'dd mmmm',
  'mm/dd',
  'dd/mm',
];
/** Period dates always carry a year (on the end date at least). */
const PERIOD_FORMATS = DATE_FORMATS.filter(hasYear);
const PERIOD_SEPARATORS = ['to', 'through', 'thru', '-', '–'];
/** What introduces the end date on statements that print no start date, most explicit first. */
const END_DATE_LABELS = [
  'Statement period ending',
  'Statement period ended',
  'Statement end date',
  'Period end date',
  'Period ending',
  'Period ended',
  'Statement ending',
  'Statement ended',
  'Statement closing date',
  'Closing date',
  'Statement date',
];
/** Before one of those labels: another statement's date ("Next statement date"). */
const OTHER_STATEMENT = /\b(?:next|previous|prior|last)\s*$/i;

const AMOUNT = /^(?:[-+] ?)?\d+\.\d{2}-?$|^\(\d+\.\d{2}\)$/;
const isAmount = (s: string) => AMOUNT.test(s);

const DEBIT_WORDS = /withdraw|debit|cheque|check|charge|purchase|paid out|money out|spent/i;
const CREDIT_WORDS = /deposit|credit|paid in|money in|received/i;
const BALANCE_WORDS = /balance/i;

/** The length of a date at the start of `text` in this format (followed by a space or the end), or 0. */
function dateAt(text: string, format: string): number {
  const m = compileDateFormat(format).exec(text.slice(0, 60));
  if (!m) return 0;
  const next = text[m[0].length];
  return next === undefined || next === ' ' ? m[0].length : 0;
}

interface Token {
  line: PdfLine;
  text: string;
  amount: boolean;
  /** The best date format at the start of the text, and the length it matched. */
  date: { format: string; length: number } | null;
}

interface VRow {
  sample: number;
  page: number;
  odd: boolean;
  y: number;
  tokens: Token[];
}

/** Lines grouped into visual rows (bottoms within 2pt), top to bottom, each row left to right. */
function visualRows(samples: AnalysisSample[]): VRow[] {
  const rows: VRow[] = [];
  samples.forEach((s, sample) => {
    for (const page of s.pages) {
      const tokens = page.lines
        .map((line): Token => {
          const text = strip(line.text);
          let date: Token['date'] = null;
          for (const format of DATE_FORMATS) {
            const length = dateAt(text, format);
            if (length > (date?.length ?? 0)) date = { format, length };
          }
          return { line, text, amount: isAmount(text), date };
        })
        .filter((t) => t.text)
        .sort((a, b) => b.line.y0 - a.line.y0);
      let row: VRow | null = null;
      for (const t of tokens) {
        if (!row || row.y - t.line.y0 > 2) {
          row = { sample, page: page.pageNo, odd: page.pageNo % 2 === 1, y: t.line.y0, tokens: [] };
          rows.push(row);
        }
        row.tokens.push(t);
      }
    }
  });
  for (const r of rows) r.tokens.sort((a, b) => a.line.x0 - b.line.x0);
  return rows;
}

interface Cluster {
  at: number;
  members: Token[];
  minX0: number;
  maxX0: number;
  maxX1: number;
}

/** Groups tokens whose `key` lies within `tol` points of the cluster's running mean. */
function cluster(tokens: Token[], key: (t: Token) => number, tol = 3.5): Cluster[] {
  const sorted = [...tokens].sort((a, b) => key(a) - key(b));
  const out: Cluster[] = [];
  for (const t of sorted) {
    const last = out.at(-1);
    if (last && key(t) - last.at <= tol) {
      last.members.push(t);
      last.at = last.members.reduce((s, m) => s + key(m), 0) / last.members.length;
    } else {
      out.push({ at: key(t), members: [t], minX0: 0, maxX0: 0, maxX1: 0 });
    }
  }
  for (const c of out) {
    c.minX0 = Math.min(...c.members.map((m) => m.line.x0));
    c.maxX0 = Math.max(...c.members.map((m) => m.line.x0));
    c.maxX1 = Math.max(...c.members.map((m) => m.line.x1));
  }
  return out;
}

const mode = (xs: number[]) => {
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(Math.round(x), (counts.get(Math.round(x)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
};
const round1 = (n: number) => Math.round(n * 10) / 10;

type Role = 'debit' | 'credit' | 'balance' | 'amount';

/** One parity's columns: dates, description, amounts, and the text beyond the last amount column. */
interface Columns {
  dates: Cluster[];
  descX0: number;
  amounts: Cluster[];
  roles: Role[];
  stops: number[];
  txRows: VRow[];
  /** Amount rows with no date since the previous amount row (many: dates start days, not transactions). */
  orphans: number;
  /** Rows with amounts in both of the first two amount columns (balance evidence). */
  bothCount: number;
  /** Vertical gaps between consecutive lines in the transaction table. */
  lineGaps: number[];
  /**
   * Description-only lines after a dated line that already had its amount, before the next date: worded
   * ones continue the description; others are usually reference numbers.
   */
  trailing: { worded: number; other: number; transactions: number };
}

/** Amount columns: amounts whose horizontal extents overlap belong to one column, whatever their alignment. */
function amountColumns(tokens: Token[]): Cluster[] {
  const sorted = [...tokens].sort((a, b) => a.line.x0 - b.line.x0);
  const out: Cluster[] = [];
  for (const t of sorted) {
    const last = out.at(-1);
    if (last && t.line.x0 <= last.maxX1 + 1) {
      last.members.push(t);
      last.maxX0 = Math.max(last.maxX0, t.line.x0);
      last.maxX1 = Math.max(last.maxX1, t.line.x1);
    } else {
      out.push({ at: t.line.x0, members: [t], minX0: t.line.x0, maxX0: t.line.x0, maxX1: t.line.x1 });
    }
  }
  return out;
}

const spread = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
/** Whether a column's values line up on their right edge rather than their left. */
const rightAligned = (c: Cluster) => spread(c.members.map((m) => m.line.x1)) < spread(c.members.map((m) => m.line.x0));

function measure(rows: VRow[], format: string, notes: string[], label: string): Columns | null {
  const isDate = (t: Token) => t.date?.format === format;
  const dateTokens = rows.flatMap((r) => r.tokens.filter(isDate));
  const allDateClusters = cluster(dateTokens, (t) => t.line.x0, 4);
  const biggest = Math.max(0, ...allDateClusters.map((c) => c.members.length));
  if (biggest < 2) return null;
  // Date columns: well-populated clusters, left to right (a period line's lone date isn't one).
  const dates = allDateClusters.filter((c) => c.members.length >= Math.max(2, biggest * 0.3)).sort((a, b) => a.at - b.at);
  const inDateColumn = (t: Token) => isDate(t) && dates.some((c) => Math.abs(t.line.x0 - c.at) <= 4);
  // A dated row starts with a date in a date column (a period line has its label before the date).
  const isDated = (r: VRow) => inDateColumn(r.tokens[0]);
  const lastDate = dates.at(-1)!;

  // Candidate rows: rows with an amount right of the dates, from the first dated row on their page.
  const candidates: VRow[] = [];
  /** Every row from the first dated row of its page on. */
  const region: VRow[] = [];
  const dated = new Set<VRow>();
  let current = '';
  let started = false;
  for (const r of rows) {
    const key = `${r.sample}:${r.page}`;
    if (key !== current) {
      current = key;
      started = false;
    }
    if (isDated(r)) {
      started = true;
      dated.add(r);
    }
    if (started) region.push(r);
    if (started && (dated.has(r) || r.tokens.some((t) => t.amount && t.line.x0 > lastDate.at + 4))) candidates.push(r);
  }
  const amountRows = candidates.filter((r) => r.tokens.some((t) => t.amount && t.line.x0 > lastDate.at + 4));
  if (amountRows.length === 0) return null;

  // A real column has values on a fair share of the rows; a stray amount (a payment stub's balance) isn't one.
  let amounts = amountColumns(amountRows.flatMap((r) => r.tokens.filter((t) => t.amount && t.line.x0 > lastDate.at + 4))).filter(
    (c) => c.members.length >= Math.max(1, amountRows.length * 0.1),
  );
  if (amounts.length === 0) return null;
  // A later "column" whose values sit next to their own label (a summary panel sharing the rows) isn't one.
  for (let i = 1; i < amounts.length; i++) {
    const prevRight = amounts[i - 1].maxX1;
    const withLabel = amounts[i].members.filter((m) => {
      const row = amountRows.find((r) => r.tokens.includes(m))!;
      return row.tokens.some((t) => !t.amount && !t.date && t.line.x0 > prevRight && t.line.x0 < m.line.x0 && /[a-z]{3}/i.test(t.text));
    });
    if (withLabel.length * 2 >= amounts[i].members.length) {
      amounts = amounts.slice(0, i);
      break;
    }
  }

  // Transaction rows: rows with an amount in one of the amount columns (not just in a summary panel).
  const inAmountColumn = (t: Token) => t.amount && amounts.some((c) => t.line.x0 >= c.minX0 - 0.5 && t.line.x1 <= c.maxX1 + 0.5);
  const txRows: VRow[] = [];
  let orphans = 0;
  let sinceAmount = false;
  // A transaction row has a description: text right of the dates, or run into a date ("OCT 19 DOLLARAMA").
  const described = (r: VRow) =>
    r.tokens.some((t) => !t.amount && ((t.line.x0 > lastDate.at + 4 && t.line.x0 < amounts[0].minX0) || (inDateColumn(t) && t.date!.length < t.text.length)));
  for (const r of candidates) {
    if (dated.has(r)) sinceAmount = true;
    if (!r.tokens.some(inAmountColumn) || !described(r)) continue;
    txRows.push(r);
    if (!sinceAmount) orphans++;
    sinceAmount = false;
  }

  // Vertical gaps between the lines of the transaction table (left of the amounts), so the row band never
  // merges two of them (e.g. a transaction and the reference number printed under it).
  const lineGaps: number[] = [];
  const pages = new Map<string, VRow[]>();
  for (const r of txRows) pages.set(`${r.sample}:${r.page}`, [...(pages.get(`${r.sample}:${r.page}`) ?? []), r]);
  for (const [key, tx] of pages) {
    const top = Math.max(...tx.map((r) => r.y));
    const bottom = Math.min(...tx.map((r) => r.y));
    const lines = rows.filter((r) => `${r.sample}:${r.page}` === key && r.y <= top && r.y >= bottom && r.tokens.some((t) => t.line.x0 < amounts[0].minX0));
    for (let i = 1; i < lines.length; i++) lineGaps.push(lines[i - 1].y - lines[i].y);
  }

  // Description: text that starts between the last date column and the first amount column, on any line of
  // the transaction region (when every date runs into its description, only the lines below show where it starts).
  const descCandidates = region.flatMap((r) =>
    r.tokens.filter((t) => !t.amount && !inDateColumn(t) && t.line.x0 > lastDate.at + 4 && t.line.x0 < amounts[0].minX0 - 2),
  );
  const pureDateRight = Math.max(...lastDate.members.filter((m) => m.date!.length === m.text.length).map((m) => m.line.x1), lastDate.at + 20);
  let descX0 = mode(descCandidates.map((t) => t.line.x0)) ?? pureDateRight + 4;
  if (descX0 <= lastDate.maxX0) descX0 = pureDateRight + 4;

  // Roles from the column headers above the first transaction: each header word goes to the nearest amount column.
  const roles: Role[] = amounts.map(() => 'amount');
  const first = txRows[0];
  const headerTokens = rows
    .filter((r) => r.sample === first.sample && r.page === first.page && r.y > first.y && r.y - first.y < 80)
    .flatMap((r) => r.tokens.filter((t) => /[a-z]{3}/i.test(t.text) && t.line.x0 > descX0 + 2));
  const words: string[] = amounts.map(() => '');
  const centre = (x0: number, x1: number) => (x0 + x1) / 2;
  for (const t of headerTokens) {
    const mid = centre(t.line.x0, t.line.x1);
    // Only words over (or next to) an amount column: a side panel's words ("Previous points balance") aren't headers.
    if (!amounts.some((c) => mid >= c.minX0 - 30 && mid <= c.maxX1 + 30)) continue;
    let at = 0;
    amounts.forEach((c, i) => {
      if (Math.abs(centre(c.minX0, c.maxX1) - mid) < Math.abs(centre(amounts[at].minX0, amounts[at].maxX1) - mid)) at = i;
    });
    words[at] += ` ${t.text}`;
  }
  words.forEach((w, i) => {
    if (BALANCE_WORDS.test(w)) roles[i] = 'balance';
    else if (DEBIT_WORDS.test(w) && !CREDIT_WORDS.test(w)) roles[i] = 'debit';
    else if (CREDIT_WORDS.test(w) && !DEBIT_WORDS.test(w)) roles[i] = 'credit';
    else if (DEBIT_WORDS.test(w)) roles[i] = /^\W*(withdraw|debit|cheque|check|charge|purchase)/i.test(w) ? 'debit' : 'credit';
  });

  let bothCount = 0;
  if (amounts.length >= 2) {
    const a = new Set(amounts[0].members);
    const b = new Set(amounts[1].members);
    bothCount = txRows.filter((r) => r.tokens.some((t) => a.has(t)) && r.tokens.some((t) => b.has(t))).length;
  }

  // Tab stops. Cells are assigned by where a line starts, so each stop must lie after every start in the
  // column to its left and at or before every start in the column to its right.
  const stops: number[] = [];
  for (let i = 1; i < dates.length; i++) stops.push((dates[i - 1].maxX0 + dates[i].minX0) / 2);
  stops.push((lastDate.maxX0 + descX0) / 2);
  // Long descriptions all start at descX0; amounts can grow leftwards past the widest one seen, so split the gap.
  stops.push((descX0 + amounts[0].minX0) / 2);
  for (let i = 1; i < amounts.length; i++) {
    const prev = amounts[i - 1];
    const next = amounts[i];
    // After a right-aligned column: just past its right edge, leaving the next column room to grow left.
    stops.push(rightAligned(prev) ? Math.min(prev.maxX1 + Math.max(2, (next.minX0 - prev.maxX1) * 0.25), next.minX0) : (prev.maxX0 + next.minX0) / 2);
  }
  // Text beyond the last amount column (a side panel, a page number) gets columns of its own, so a label and
  // its value land in separate cells.
  const end = amounts.at(-1)!.maxX1 + 2;
  const beyond = rows.flatMap((r) => r.tokens.filter((t) => t.line.x0 > end));
  if (beyond.length) {
    stops.push(end);
    const labels = beyond.filter((t) => !t.amount);
    const values = beyond.filter((t) => t.amount);
    if (labels.length && values.length) {
      const labelX = mode(labels.map((t) => t.line.x0))!;
      const valueX0 = Math.min(...values.filter((t) => t.line.x0 > labelX + 10).map((t) => t.line.x0));
      if (Number.isFinite(valueX0)) {
        const labelMax = Math.max(...labels.map((t) => t.line.x0).filter((x) => x < valueX0));
        stops.push((Math.max(labelMax, end) + valueX0) / 2);
      }
    }
  }
  const clean = stops.map(round1).filter((s, i, a) => i === 0 || s > a[i - 1]);
  if (clean.length !== stops.length) notes.push(`Some column boundaries on ${label} pages overlapped and were merged; check the page grid.`);
  // Lines after the amount: on a dated transaction row's page, the description-only lines up to the next date
  // (or anything else, such as a total).
  const trailing = { worded: 0, other: 0, transactions: 0 };
  const isTx = new Set(txRows);
  rows.forEach((r, i) => {
    if (!dated.has(r) || !isTx.has(r)) return;
    trailing.transactions++;
    for (let j = i + 1; j < rows.length; j++) {
      const next = rows[j];
      if (next.sample !== r.sample || next.page !== r.page || dated.has(next)) break;
      const inTable = next.tokens.filter((t) => t.line.x0 < amounts.at(-1)!.maxX1 + 2);
      if (!inTable.length) continue; // only text beyond the table (a side panel)
      if (inTable.some((t) => t.amount || Math.abs(t.line.x0 - descX0) > 6)) break;
      const text = inTable.map((t) => t.text).join(' ');
      if ((text.match(/[a-z]/gi)?.length ?? 0) >= 3) trailing.worded++;
      else trailing.other++;
    }
  });
  return { dates, descX0, amounts, roles, stops: clean, txRows, orphans, bothCount, lineGaps, trailing };
}

/** Where a parity's dates start: the most common start of a row-leading date (for shifting columns between parities). */
function dateStart(rows: VRow[], format: string): number | undefined {
  return mode(rows.filter((r) => r.tokens[0]?.date?.format === format).map((r) => r.tokens[0].line.x0));
}

/** The other parity's stops, shifted by the difference in where the description column starts. */
const shifted = (c: Columns, by: number) => c.stops.map((s) => round1(s + by));

function findPeriod(rows: VRow[]): PdfPeriodSpec | null {
  let best: { spec: PdfPeriodSpec; hits: number } | null = null;
  for (const dateFormat of PERIOD_FORMATS) {
    for (const separator of PERIOD_SEPARATORS) {
      const spec: PdfPeriodSpec = { prefix: '', separator, dateFormat };
      const re = periodPattern(spec);
      const found = new Set<number>();
      for (const r of rows) {
        if (found.has(r.sample)) continue;
        for (const sep of [' ', '']) {
          const m = re.exec(
            r.tokens
              .map((t) => t.text)
              .join(sep)
              .replace(/\s+/g, ' '),
          );
          const p = m && readPeriod(spec, m);
          if (p?.start) {
            const days = (Date.parse(isoDate(p.end)) - Date.parse(isoDate(p.start))) / 86_400_000;
            if (days > 0 && days < 400) found.add(r.sample);
            break;
          }
        }
      }
      if (found.size > (best?.hits ?? 0)) best = { spec, hits: found.size };
    }
  }
  return best?.spec ?? null;
}

/**
 * The end date alone, next to a label ("Statement date: January 14, 2026"), for statements without a date range.
 * As the engine does, it takes the first match in each sample: a label that first turns up for another statement
 * doesn't count there.
 */
function findEndDate(rows: VRow[], dayFirst: boolean): PdfPeriodSpec | null {
  const compact = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  const texts = rows.map((r) => {
    const text = r.tokens.map((t) => t.text).join(' ').replace(/\s+/g, ' ');
    return { sample: r.sample, text, compact: compact(text) };
  });
  // A numeric date can read both ways ("02/03/2026"): prefer the order the transactions use.
  const formats = dayFirst ? [...PERIOD_FORMATS].sort((a, b) => Number(b.startsWith('dd')) - Number(a.startsWith('dd'))) : PERIOD_FORMATS;
  let best: { spec: PdfPeriodSpec; hits: number } | null = null;
  for (const label of END_DATE_LABELS) {
    // Only the few rows with the label are worth trying every format on.
    const labelled = texts.filter((t) => t.compact.includes(compact(label)));
    for (const prefix of [label, `${label}:`]) {
      for (const dateFormat of formats) {
        const spec: PdfPeriodSpec = { prefix, separator: null, dateFormat };
        const re = periodPattern(spec);
        const seen = new Set<number>();
        let hits = 0;
        for (const { sample, text } of labelled) {
          if (seen.has(sample)) continue;
          const m = re.exec(text);
          if (!m || !readPeriod(spec, m)) continue;
          seen.add(sample);
          if (!OTHER_STATEMENT.test(text.slice(0, m.index))) hits++;
        }
        if (hits > (best?.hits ?? 0)) best = { spec, hits };
      }
    }
  }
  return best?.spec ?? null;
}

/** A common, readable name from the file names: "RBC Personal Visa Jan.pdf" + "RBC Personal Visa Mar.pdf" → "RBC Personal Visa". */
function suggestName(samples: AnalysisSample[]): string {
  const words = samples.map((s) =>
    s.fileName
      .replace(/\.pdf$/i, '')
      .split(/[\s_\-()]+/)
      .filter((w) => w && !/\d/.test(w) && !/^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*$/i.test(w)),
  );
  const common: string[] = [];
  for (let i = 0; i < words[0].length; i++) {
    if (words.every((w) => w[i]?.toLowerCase() === words[0][i].toLowerCase())) common.push(words[0][i]);
    else break;
  }
  return common.join(' ').slice(0, 100);
}

const sampleResults = (spec: PdfLayoutSpec, samples: AnalysisSample[]): PdfSampleResult[] =>
  samples.map((s) => {
    const r = applyLayout(spec, s.pages, s.fileName);
    return { fileName: s.fileName, warnings: r.warnings, ...r.detail };
  });

/** A label's distinctive start: its leading words, without counts or amounts ("Total deposits & credits (2)" → "total deposits & credits"). */
function labelStem(label: string): string {
  return label
    .toLowerCase()
    .split(/[(\d]/)[0]
    .replace(/[\s:.-]+$/, '')
    .trim();
}

export function analyzePdfSamples(samples: AnalysisSample[], kindHint?: StatementParserKind): PdfLayoutAnalysis {
  const notes: string[] = [];
  const rows = visualRows(samples);

  // 1. The transaction date format: the one most lines start with (ties go to the more specific format).
  const counts = new Map<string, number>();
  for (const r of rows) for (const t of r.tokens) if (t.date) counts.set(t.date.format, (counts.get(t.date.format) ?? 0) + 1);
  const ranked = DATE_FORMATS.filter((f) => counts.has(f)).sort((a, b) => counts.get(b)! - counts.get(a)!);
  let dateFormat = ranked[0];
  // Day-first and month-first numeric dates look alike; prefer day-first only when some day is over 12.
  if (dateFormat === 'mm/dd' || dateFormat === 'mm/dd/yyyy' || dateFormat === 'mm/dd/yy') {
    const dayFirst = dateFormat.replace('mm/dd', 'dd/mm');
    if ((counts.get(dayFirst) ?? 0) > counts.get(dateFormat)!) dateFormat = dayFirst;
  }
  const fallback: PdfLayoutSpec = {
    kind: kindHint ?? 'bank',
    grid: { oddPages: [80, 300, 400, 500], evenPages: [80, 300, 400, 500], rowSnap: 4 },
    stripCharacters: STRIP,
    period: { prefix: '', separator: 'to', dateFormat: 'mmm dd yyyy' },
    fields: [],
    transactions: { dateColumn: 0, dateFormat: 'mmm dd', descriptionColumn: 1, amounts: { style: 'split', debitColumn: 2, creditColumn: 3 }, rowStyle: 'dayGroups', splitMergedDates: false },
  };
  if (!dateFormat) {
    notes.push('No transaction dates were recognised in the samples, so this is a starting point to edit by hand. The page preview shows how the columns cut the pages.');
    return { spec: fallback, suggestedName: suggestName(samples), notes, samples: sampleResults(fallback, samples) };
  }

  // 2. Columns, per page parity.
  const odd = measure(
    rows.filter((r) => r.odd),
    dateFormat,
    notes,
    'odd',
  );
  const even = measure(
    rows.filter((r) => !r.odd),
    dateFormat,
    notes,
    'even',
  );
  const sameShape = (a: Columns, b: Columns) => a.dates.length === b.dates.length && a.amounts.length === b.amounts.length && a.stops.length === b.stops.length;
  const master = odd && even ? (odd.txRows.length >= even.txRows.length ? odd : even) : (odd ?? even);
  if (!master) {
    notes.push(`Dates in the format ${dateFormat} were found, but no rows with amounts next to them. Edit the layout by hand, and check it against the page preview.`);
    const spec = { ...fallback, transactions: { ...fallback.transactions, dateFormat } };
    return { spec, suggestedName: suggestName(samples), notes, samples: sampleResults(spec, samples) };
  }
  let oddStops = master.stops;
  let evenStops = master.stops;
  if (odd && even && sameShape(odd, even)) {
    oddStops = odd.stops;
    evenStops = even.stops;
  } else {
    // One parity couldn't be measured on its own (too few transactions): shift the other's columns by the
    // difference in where their dates start, since alternating margins move everything by the same amount.
    const masterOdd = master === odd;
    const otherRows = rows.filter((r) => r.odd !== masterOdd);
    if (otherRows.length) {
      const from = dateStart(rows.filter((r) => r.odd === masterOdd), dateFormat);
      const to = dateStart(otherRows, dateFormat);
      const by = from !== undefined && to !== undefined ? to - from : 0;
      const other = shifted(master, by);
      if (masterOdd) evenStops = other;
      else oddStops = other;
      const [m, o] = masterOdd ? ['odd', 'even'] : ['even', 'odd'];
      notes.push(
        by
          ? `${o[0].toUpperCase()}${o.slice(1)} pages are laid out differently (or have too few transactions to measure on their own); their columns are the ${m} pages’, shifted ${Math.abs(by)} points ${by < 0 ? 'left' : 'right'} to where their dates start.`
          : `${o[0].toUpperCase()}${o.slice(1)} pages are laid out differently (or have too few transactions to measure on their own); they use the ${m} pages’ columns.`,
      );
    }
  }

  // Columns: the date columns, the description, the amounts (and a balance), then anything beyond.
  const dateColumn = master.dates.length - 1;
  const descriptionColumn = master.dates.length;
  if (master.dates.length > 1) notes.push(`Each transaction has ${master.dates.length} dates; the one next to the description (usually the posting date) is used. Change the date column to use another.`);
  const firstAmount = descriptionColumn + 1;
  const roles = [...master.roles];
  if (roles.length >= 2 && !roles.includes('balance')) {
    // Without header words: three amount columns are debits, credits and the balance; two that are often
    // filled on the same row are an amount and a running balance.
    if (roles.length >= 3) roles[roles.length - 1] = 'balance';
    else if (master.bothCount * 3 > master.txRows.length) roles[1] = 'balance';
  }
  const debitAt = roles.indexOf('debit');
  const creditAt = roles.indexOf('credit');
  const balanceAt = roles.indexOf('balance');
  const moneyColumns = roles.map((r, i) => (r === 'balance' ? -1 : i)).filter((i) => i >= 0);
  let amounts: PdfLayoutSpec['transactions']['amounts'];
  if (moneyColumns.length >= 2) {
    const debit = debitAt >= 0 ? debitAt : moneyColumns.find((i) => i !== creditAt)!;
    const credit = creditAt >= 0 && creditAt !== debit ? creditAt : moneyColumns.find((i) => i !== debit)!;
    amounts = { style: 'split', debitColumn: firstAmount + debit, creditColumn: firstAmount + credit };
    if (debitAt < 0 || creditAt < 0) notes.push('The debit and credit columns were told apart by position (debits first); swap them if the totals come out reversed.');
  } else {
    amounts = { style: 'signed', column: firstAmount + (moneyColumns[0] ?? 0), positive: 'debit' };
  }

  // Statement kind: separate debits and credits, or a running balance, mean a bank account.
  const kind: StatementParserKind = kindHint ?? (amounts.style === 'split' || balanceAt >= 0 ? 'bank' : 'card');
  if (!kindHint) notes.push(kind === 'bank' ? 'Read as a bank account statement (it has separate debits and credits, or a balance).' : 'Read as a credit card statement (one amount column, no balance).');
  if (amounts.style === 'signed') {
    // Card statements list charges as positive amounts; a bank's single column is usually positive for money in.
    amounts = { ...amounts, positive: kind === 'card' ? 'debit' : 'credit' };
    if (kind === 'bank') notes.push('Positive amounts are read as deposits; change “positive amounts are” if they’re withdrawals.');
  }

  const rowStyle = master.orphans <= master.txRows.length * 0.1 ? 'everyRow' : 'dayGroups';
  // Worded lines below a transaction's amount continue its description (when there are enough of them, and
  // they clearly outnumber code-like lines such as reference numbers, which are left out).
  const tr = master.trailing;
  const descriptionAfterAmount = rowStyle === 'everyRow' && tr.worded >= Math.max(2, tr.transactions * 0.2) && tr.worded >= tr.other * 2;
  if (descriptionAfterAmount) notes.push('Descriptions continue on the lines below each amount; they are joined to their transaction up to the next date.');
  const merged = rows.some((r) => r.tokens.some((t) => t.date?.format === dateFormat && t.date.length < t.text.length && master.dates.some((c) => Math.abs(c.at - t.line.x0) <= 4)));
  // The end date alone is only worth reading when something needs it: dates without a year.
  const range = findPeriod(rows);
  const period = range ?? (hasYear(dateFormat) ? null : findEndDate(rows, dateFormat.startsWith('dd')));
  if (period && !range) {
    notes.push(`No start of the statement period was found, only its end date (after “${period.prefix}”). Transactions are dated in the months up to it.`);
  }
  if (!period) {
    if (!hasYear(dateFormat)) notes.push('Transaction dates have no year, but no statement period (“<date> to <date>”) or statement end date was found. Enter how the period is written, or the dates can’t be read.');
    else notes.push('No statement period was found; transaction dates carry their year, so it isn’t needed.');
  }

  // The row band must stay below the smallest gap between lines of the transaction table, or two lines (a
  // transaction and the reference number under it) would share a row.
  const gaps = master.lineGaps.filter((g) => g > 0.5).sort((a, b) => a - b);
  const minGap = gaps[Math.floor(gaps.length * 0.1)] ?? 10;
  const guess = Math.max(2, Math.min(8, Math.floor(minGap * 0.6)));

  const base: PdfLayoutSpec = {
    kind,
    grid: { oddPages: oddStops, evenPages: evenStops, rowSnap: guess },
    stripCharacters: STRIP,
    period: period ?? (hasYear(dateFormat) ? null : fallback.period),
    fields: [],
    transactions: { dateColumn, dateFormat, descriptionColumn, amounts, rowStyle, ...(descriptionAfterAmount ? { descriptionAfterAmount } : {}), splitMergedDates: merged },
  };

  // 3. Row band: try a few, keep the one reading the most transactions (ties go to the measured guess).
  const count = (spec: PdfLayoutSpec) => samples.reduce((n, s) => n + applyLayout(spec, s.pages, s.fileName).detail.transactions.length, 0);
  let spec = base;
  let best = count(base);
  for (const rowSnap of [2, 3, 4, 5, 6, 8].filter((x) => x !== guess && x < minGap)) {
    const candidate = { ...base, grid: { ...base.grid, rowSnap } };
    const n = count(candidate);
    if (n > best) {
      best = n;
      spec = candidate;
    }
  }
  if (best === 0) notes.push('No transactions could be read with the inferred layout. Check the columns against the page preview, and adjust them and the formats.');

  // 4. Fields: the account number (bank statements) and totals that match the transactions found. A statement
  // holding several accounts gets account sections instead, each headed by its number.
  const fields: PdfFieldRule[] = [];
  if (kind === 'bank') {
    const accountSections = findAccountSections(spec, samples);
    if (accountSections) {
      spec = { ...spec, accountSections };
      notes.push(
        `The statements hold several accounts, each headed by its number (${accountSections.numberFormat}). Each account’s transactions are imported to the account with that number.`,
      );
    } else {
      const accountRule = findAccountRule(spec, samples);
      if (accountRule) fields.push(accountRule);
      else notes.push('No account number label (e.g. “Account number:”) was found. Choose the account when importing these statements.');
    }
  }
  const withAccount = { ...spec, fields };
  fields.push(...findTotalRules(withAccount, samples, notes));
  spec = { ...withAccount, fields };

  if (spec.transactions.splitMergedDates) notes.push('Some dates ran into the description in one text run; they are split back out.');
  return { spec, suggestedName: suggestName(samples), notes, samples: sampleResults(spec, samples) };
}

function findAccountRule(spec: PdfLayoutSpec, samples: AnalysisSample[]): PdfFieldRule | null {
  const LABEL = /(account\s*(?:number|no\.?|#))\s*:?$/i;
  for (const s of samples) {
    for (const { cells } of layoutRows(spec, s.pages)) {
      const values = cells.filter(Boolean);
      if (values.length < 2 || (values.at(-1)!.match(/\d/g)?.length ?? 0) < 4) continue;
      const m = LABEL.exec(values.slice(0, -1).join('').trim());
      if (!m) continue;
      const label = m[0].toLowerCase();
      const rule: PdfFieldRule = { field: 'accountNumber', labels: [label], match: 'endsWith', labelSource: 'allBefore', caseSensitive: false, ignoreSign: false, combine: 'set' };
      // Keep it only if it doesn't cost transactions (the engine waits for the number before reading any).
      const before = applyLayout(spec, s.pages, s.fileName).detail.transactions.length;
      const after = applyLayout({ ...spec, fields: [...spec.fields, rule] }, s.pages, s.fileName).detail.transactions.length;
      if (after >= before) return rule;
    }
  }
  return null;
}

/**
 * Account sections: account numbers that head their own lines (a line with nothing else on it), in one shape, with
 * at least two different numbers in a sample. Kept only if every transaction is still read and at least two of
 * the sections have transactions.
 */
function findAccountSections(spec: PdfLayoutSpec, samples: AnalysisSample[]): PdfAccountSections | null {
  /** Shape (digits as #) → the most different numbers of that shape in one sample. */
  const shapes = new Map<string, number>();
  for (const s of samples) {
    const found = new Map<string, Set<string>>();
    for (const { cells } of layoutRows(spec, s.pages)) {
      const values = cells.filter(Boolean);
      if (values.length !== 1) continue;
      const v = values[0].trim().replace(/\s+/g, ' ');
      // Digits with separators, long enough to be an account number; not an amount.
      if (v.length > 40 || (v.match(/\d/g)?.length ?? 0) < 6 || !/^[\d\s\-()./]+$/.test(v)) continue;
      if (v.includes('.') && pyFloat(v) !== null) continue;
      const shape = v.replace(/\d/g, '#');
      found.set(shape, (found.get(shape) ?? new Set<string>()).add(v));
    }
    for (const [shape, numbers] of found) shapes.set(shape, Math.max(shapes.get(shape) ?? 0, numbers.size));
  }
  const count = (sp: PdfLayoutSpec) => samples.reduce((n, s) => n + applyLayout(sp, s.pages, s.fileName).detail.transactions.length, 0);
  const without = count(spec);
  for (const [numberFormat] of [...shapes].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1])) {
    const trial: PdfLayoutSpec = { ...spec, accountSections: { numberFormat } };
    const several = samples.some((s) => applyLayout(trial, s.pages, s.fileName).detail.sections.filter((x) => x.transactions > 0).length >= 2);
    if (several && count(trial) >= without) return { numberFormat };
  }
  return null;
}

/**
 * A line with both totals, in the debit and credit columns ("Closing totals 1,565.00 4,227.23"). Left alone it reads
 * as a transaction and doubles the sums, so each candidate is tried with the engine, which leaves it out. Kept only
 * if both totals then match the transactions in every sample that has the line, and some sample has it.
 */
function findTotalsLineRule(spec: PdfLayoutSpec, samples: AnalysisSample[]): PdfFieldRule | null {
  const a = spec.transactions.amounts;
  if (a.style !== 'split') return null;
  const stems = new Map<string, number>();
  for (const s of samples) {
    const { grid, transactions } = applyLayout(spec, s.pages, s.fileName).detail;
    const labels = grid
      .filter(({ cells }) => [a.debitColumn, a.creditColumn].every((c) => pyFloat(cells[c] ?? '') !== null))
      .map(({ cells }) => cells.slice(0, Math.min(a.debitColumn, a.creditColumn)).filter(Boolean).at(-1) ?? '');
    // As a transaction, its date has been split from a label they shared a cell with.
    labels.push(...transactions.filter((t) => t.debit && t.credit).map((t) => t.description));
    for (const stem of new Set(labels.map(labelStem))) {
      if (/[a-z]{3}/.test(stem)) stems.set(stem, (stems.get(stem) ?? 0) + 1);
    }
  }
  for (const [stem] of [...stems].sort((x, y) => y[1] - x[1])) {
    const rule: PdfFieldRule = { field: 'totals', labels: [stem], match: 'startsWith', labelSource: 'previousCell', caseSensitive: false, ignoreSign: true, combine: 'set' };
    const trial = { ...spec, fields: [...spec.fields, rule] };
    const results = samples.map((s) => applyLayout(trial, s.pages, s.fileName));
    const reconciled = results.every((r) => !r.warnings.some((w) => w.includes(', but the transactions found add up to')));
    if (reconciled && results.some((r) => r.detail.transactions.length > 0 && r.detail.highlights.some((h) => h.role === 'totalDebits'))) return rule;
  }
  return null;
}

function findTotalRules(spec: PdfLayoutSpec, samples: AnalysisSample[], notes: string[]): PdfFieldRule[] {
  const line = findTotalsLineRule(spec, samples);
  if (line) {
    notes.push(`The line “${line.labels[0]}” lists the total debits and credits together. It is checked against the transactions, and isn’t read as one.`);
    return [line];
  }
  const rules: PdfFieldRule[] = [];
  for (const field of ['totalDebits', 'totalCredits'] as const) {
    // Candidate labels: in each sample, the label next to a value equal to the sum of its debits (or credits).
    const stems = new Map<string, number>();
    for (const s of samples) {
      const r = applyLayout(spec, s.pages, s.fileName);
      // With account sections, each section lists its own totals.
      const groups = new Map<string | null, number>();
      for (const t of r.detail.transactions) {
        const key = spec.accountSections ? t.accountNumber : null;
        groups.set(key, (groups.get(key) ?? 0) + ((field === 'totalDebits' ? t.debit : t.credit) ?? 0));
      }
      const sums = [...groups.values()].map((n) => Math.round(n * 100) / 100).filter(Boolean);
      if (!sums.length) continue;
      const seen = new Set<string>();
      const descriptions = r.detail.transactions.map((t) => t.description.toLowerCase());
      for (const { cells } of r.detail.grid) {
        const values = cells.filter(Boolean);
        if (values.length < 2) continue;
        const n = pyFloat(values.at(-1)!.replace(/[+-]/g, ''));
        if (n === null || !sums.some((sum) => Math.abs(n - sum) <= 0.004)) continue;
        const stem = labelStem(values.at(-2)!);
        // A transaction's own description next to its amount isn't a total's label.
        if (descriptions.some((d) => d.includes(stem))) continue;
        if (stem.length >= 3 && /[a-z]{3}/.test(stem) && !seen.has(stem)) {
          seen.add(stem);
          stems.set(stem, (stems.get(stem) ?? 0) + 1);
        }
      }
    }
    // Most samples first; then keep the first label that reconciles everywhere it's found.
    for (const [stem] of [...stems.entries()].sort((a, b) => b[1] - a[1])) {
      const rule: PdfFieldRule = { field, labels: [stem], match: 'startsWith', labelSource: 'previousCell', caseSensitive: false, ignoreSign: true, combine: 'set' };
      const trial = { ...spec, fields: [...spec.fields, ...rules, rule] };
      const what = field === 'totalDebits' ? 'withdrawals' : 'deposits';
      const ok = samples.every((s) => !applyLayout(trial, s.pages, s.fileName).warnings.some((w) => w.includes(`in ${what}, but`)));
      if (ok) {
        rules.push(rule);
        break;
      }
    }
    if (!rules.some((r) => r.field === field)) {
      const what = field === 'totalDebits' ? 'debits' : 'credits';
      notes.push(`No total ${what} matching the transactions was found, so the ${what} aren’t reconciled. Add a rule if the statement lists that total.`);
    }
  }
  return rules;
}
