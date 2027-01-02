import type { PdfFieldName, PdfFieldRule, PdfLayoutSpec, PdfPeriodSpec, PdfRowRole, PdfSampleResult, StatementFormatSettings, StatementParserKind } from '../../../../shared/types';
import { accountNumberPattern, readAccountNumber, strippedCharacterIssues, strippedCharacterWarning } from '../../../../shared/pdf-layout-checks';
import { readCsv } from './csv';
import { extractPdfPages, pageGridRows, type PdfPage } from './pdf-text';
import { compileDateFormat, hasYear, parseDate, withoutYear, type CalendarDate } from '../../../../shared/date-format';
import { compileNumberFormat, readAmount } from '../../../../shared/number-format';
import { isoDate, pyFloat, splitlines } from './python-compat';

/**
 * The generic PDF statement engine. A layout (PdfLayoutSpec, stored in the database) says where things are;
 * this module reads any statement with it. It holds nothing specific to a bank.
 *
 * Pipeline: the page text is cut into a grid of cells by the layout's tab stops (pdf-text.ts), the strip
 * characters are removed, then each row in turn may: split leading dates back out of the description, start
 * a new day, set a statement field (account number, totals; a line with both totals is then done), carry the statement period, date a transaction,
 * and complete one once its amount is seen. Completed transactions become rows for the card or bank row
 * parser (parsers.ts), and are reconciled against the totals the layout reads.
 */

/** The rows a layout emits are read with these fixed settings. */
export const PDF_ROW_SETTINGS: Record<StatementParserKind, StatementFormatSettings> = {
  bank: {
    headerRows: 0,
    columnCount: 5,
    columns: { account: 0, date: 1, description: 2, cheque: null, debit: 3, credit: 4 },
    headerNames: null,
    dateFormats: ['yyyy-mm-dd'],
  },
  card: {
    headerRows: 0,
    columnCount: 3,
    columns: { account: null, date: 0, description: 1, cheque: null, debit: 2, credit: 2 },
    headerNames: null,
    dateFormats: ['yyyy-mm-dd'],
  },
};

/** Text matched by a period or field pattern is capped, so no row can make a pattern run long. */
const MAX_MATCH_TEXT = 2_000;

const money = (n: number) => n.toFixed(2);
const cmp = (a: CalendarDate, b: CalendarDate) => isoDate(a).localeCompare(isoDate(b));
const round2 = (n: number) => Math.round(n * 100) / 100;
const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** A date format's pattern without anchors or named groups, to embed in a larger pattern. */
function dateSource(format: string): string {
  return compileDateFormat(format)
    .source.replace(/^\^/, '')
    .replace(/\(\?<\w+>/g, '(?:');
}

/** Literal text that tolerates the grid's artefacts: words split across cells, or cells joined without a space. */
function looseLiteral(text: string): string {
  return text
    .trim()
    .split(/\s+/)
    .map((word) => [...word].map(escape).join(' ?'))
    .join(' ?');
}

/** A statement's period; `start` is null when the statement only prints the end. */
export interface StatementPeriod {
  start: CalendarDate | null;
  end: CalendarDate;
}

/**
 * When a statement only prints its end date, how many days before it a transaction dated without a year may be:
 * a year less a month. Under a year, so one year at most fits; and a month short of it, so a date just after the
 * end (a payment due date) isn't taken for a transaction of a year ago.
 */
const END_ONLY_MAX_DAYS = 334;

const daysBefore = (d: CalendarDate, days: number): CalendarDate => {
  const at = new Date(Date.UTC(d.year, d.month - 1, d.day - days));
  return { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() };
};

/** "<prefix> <start> <separator> <end>", where the start date may leave out its year; or "<prefix> <end>". */
export function periodPattern(p: PdfPeriodSpec): RegExp {
  const full = dateSource(p.dateFormat);
  // The date must end there: "mm/dd/yy" doesn't read "01/14/2026" as 2020.
  if (p.separator === null) return new RegExp(`${looseLiteral(p.prefix)} ?(${full})(?!\\d)`, 'i');
  const short = dateSource(withoutYear(p.dateFormat));
  const prefix = p.prefix.trim() ? `${looseLiteral(p.prefix)} ?` : '';
  return new RegExp(`${prefix}(${full}|${short}) ?${looseLiteral(p.separator)} ?(${full})`, 'i');
}

/**
 * Reads the period from a match of its pattern. A start without a year takes the end's, or the one before when
 * that would put it after the end.
 */
export function readPeriod(p: PdfPeriodSpec, match: RegExpExecArray): StatementPeriod | null {
  if (p.separator === null) {
    const end = parseDate(match[1], p.dateFormat);
    return end && { start: null, end };
  }
  const [, from, to] = match;
  const end = parseDate(to, p.dateFormat);
  if (!end) return null;
  let start = parseDate(from, p.dateFormat);
  if (!start) {
    const format = `${withoutYear(p.dateFormat)} yyyy`;
    start = parseDate(`${from} ${end.year}`, format);
    if (start && cmp(start, end) > 0) start = parseDate(`${from} ${end.year - 1}`, format);
  }
  return start ? { start, end } : null;
}

/** The grid sometimes splits the period mid-word, so a row is tried with its cells joined both ways. */
const periodTexts = (cells: string[]): string[] => {
  const values = cells.filter(Boolean);
  return [' ', ''].map((sep) => values.join(sep).replace(/\s+/g, ' ').slice(0, MAX_MATCH_TEXT));
};

/**
 * For a layout that looks for two dates: the date after its prefix on the first row that has just the one there,
 * which means that the statement only prints its end date. Null when there is none, or when another date follows
 * (then it is the separator that is wrong).
 */
function loneEndDate(p: PdfPeriodSpec, rows: { cells: string[] }[]): CalendarDate | null {
  // Without a prefix any date in the statement would do.
  if (p.separator === null || !p.prefix.trim()) return null;
  const endOnly: PdfPeriodSpec = { ...p, separator: null };
  const re = periodPattern(endOnly);
  const date = new RegExp(dateSource(p.dateFormat), 'i');
  for (const { cells } of rows) {
    for (const text of periodTexts(cells)) {
      const m = re.exec(text);
      const found = m && !date.test(text.slice(m.index + m[0].length)) ? readPeriod(endOnly, m) : null;
      if (found) return found.end;
    }
  }
  return null;
}

/** "<date> <date> … <description>" in one cell: as many dates as there are columns before the description. */
function mergedDatesPattern(format: string, dateCells: number): RegExp {
  const date = `(${dateSource(format)})`;
  return new RegExp(`^${Array(dateCells).fill(date).join(' +')} +(\\S.*)$`, 'i');
}

function labelMatches(rule: PdfFieldRule, label: string): boolean {
  const norm = (s: string) => (rule.caseSensitive ? s : s.toLowerCase());
  const l = norm(label.trim());
  return rule.labels.some((text) => {
    const t = norm(text);
    switch (rule.match) {
      case 'startsWith':
        return l.startsWith(t);
      case 'endsWith':
        return l.endsWith(t);
      case 'equals':
        return l === t.trim();
      case 'contains':
        return l.includes(t);
    }
  });
}

export interface PdfLayoutResult {
  parser: StatementParserKind;
  settings: StatementFormatSettings;
  /** Rows for the row parser (see PDF_ROW_SETTINGS). */
  rows: string[][];
  warnings: string[];
  /** For previews (layout editor, analysis). */
  detail: Omit<PdfSampleResult, 'fileName' | 'warnings'>;
}

/**
 * The statement's rows: each page cut by the layout's grid, with the strip characters removed. Each row keeps
 * the box of the page row it came from (a page row rarely splits in more, on a line break inside its text).
 */
export function layoutRows(spec: PdfLayoutSpec, pages: PdfPage[]): PdfSampleResult['grid'] {
  const out: PdfSampleResult['grid'] = [];
  for (const page of pages) {
    const rows = pageGridRows(page, spec.grid);
    // The page's text is read as a whole, as it always was; offsets map each line back to its page row.
    const texts = rows.map((r) => {
      let text = r.cells.join('\t');
      for (const c of spec.stripCharacters) text = text.replaceAll(c, '');
      return text;
    });
    const text = texts.join('\n');
    /** Where each page row's text ends in `text` (at its newline). */
    const ends: number[] = [];
    let offset = -1;
    for (const t of texts) ends.push((offset += t.length + 1));
    // splitlines' pieces are consecutive, each followed by one line break ("\r\n" counts as one).
    let at = 0;
    let row = 0;
    for (const line of splitlines(text)) {
      while (row < rows.length - 1 && at > ends[row]) row++;
      out.push({ page: page.pageNo, cells: readCsv(line, '\t')[0] ?? [], box: rows[row].box });
      at += line.length;
      at += text.startsWith('\r\n', at) ? 2 : 1;
    }
  }
  return out;
}

const shownPeriod = (p: StatementPeriod | null): PdfSampleResult['period'] => p && { start: p.start && isoDate(p.start), end: isoDate(p.end) };

/** Reads a statement's pages with a layout. Never throws on odd content: problems are warnings. */
export function applyLayout(spec: PdfLayoutSpec, pages: PdfPage[], fileName: string): PdfLayoutResult {
  const t = spec.transactions;
  const warnings: string[] = [];
  const grid = layoutRows(spec, pages);
  const has = (f: PdfFieldName) => spec.fields.some((r) => r.field === f || (r.field === 'totals' && f !== 'accountNumber'));
  /** Rules for a line with both totals, which need the layout's debit and credit columns (validated on save). */
  const totalsRules = spec.transactions.amounts.style === 'split' ? spec.fields.filter((r) => r.field === 'totals') : [];
  /** Account sections (bank statements only): a cell in this format starts an account's section. */
  const sectionRe = spec.kind === 'bank' && spec.accountSections ? accountNumberPattern(spec.accountSections.numberFormat) : null;
  // Bank rows need their account number: transactions are read once it is known.
  const needAccount = spec.kind === 'bank' && (has('accountNumber') || sectionRe !== null);
  // Text the layout looks for can't contain a character removed from the statement; say so rather than read nothing.
  for (const issue of strippedCharacterIssues(spec)) warnings.push(strippedCharacterWarning(fileName, issue));
  const periodRe = spec.period ? periodPattern(spec.period) : null;
  const splitRe = t.splitMergedDates && t.descriptionColumn > 0 ? mergedDatesPattern(t.dateFormat, t.descriptionColumn) : null;
  const yearInFormat = hasYear(t.dateFormat);

  const fields: { accountNumber: string | null; totalDebits: number | null; totalCredits: number | null } = { accountNumber: null, totalDebits: null, totalCredits: null };
  let period: StatementPeriod | null = null;
  let txDate: CalendarDate | null = null;
  /** everyRow: the current transaction's description. */
  let description: string | null = null;
  /** dayGroups: description lines held until the line with the amount. */
  let pending: string[] = [];
  let debits = 0;
  let credits = 0;
  const out: string[][] = [];
  const transactions: PdfLayoutResult['detail']['transactions'] = [];
  const highlights: PdfLayoutResult['detail']['highlights'] = [];

  /** Marks a row as the source of the period or a field (once per role and row). */
  const highlight = (row: number, role: PdfRowRole) => {
    if (!highlights.some((h) => h.row === row && h.role === role)) highlights.push({ row, role });
  };

  /** The date in a date cell, or null when it isn't one (or, without a year, falls outside the period). */
  const dateOf = (value: string): CalendarDate | null => {
    if (yearInFormat) return parseDate(value, t.dateFormat);
    if (!period) return null;
    const { end } = period;
    const start = period.start ?? daysBefore(end, END_ONLY_MAX_DAYS);
    for (const year of [end.year, start.year]) {
      const dt = parseDate(`${value} ${year}`, `${t.dateFormat} yyyy`);
      // Not a date, or 29 February in the wrong one of the two years.
      if (dt && cmp(start, dt) <= 0 && cmp(dt, end) <= 0) return dt;
    }
    return null;
  };

  /**
   * The amount format: null reads plain numbers. A stored format that no longer parses (it is validated on
   * save) is never run: amounts are then read as plain numbers, with a warning.
   */
  let amountFormat = t.amountFormat ?? null;
  if (amountFormat) {
    try {
      compileNumberFormat(amountFormat);
    } catch (e) {
      warnings.push(`${fileName}: the amount format "${amountFormat}" can't be used (${(e as Error).message}), so amounts were read as plain numbers.`);
      amountFormat = null;
    }
  }
  /** The amount in a cell: as the amount format says, or a plain number. */
  const amountIn = (value: string): number | null => (amountFormat ? readAmount(value, amountFormat) : pyFloat(value));
  /**
   * The text the row parser gets for an amount cell: as it is for plain numbers (as always), or the number read,
   * which the row parser can read back, for a format ("28.30 CR" → "-28.3").
   */
  const amountText = (value: string, n: number | null) => (amountFormat ? (n === null ? '' : String(n)) : value);

  /** The row's amounts as numbers (0 when absent), and the text the row parser gets. */
  const amountsOf = (cell: (i: number) => string) => {
    const a = t.amounts;
    if (a.style === 'split') {
      const debitN = amountIn(cell(a.debitColumn));
      const creditN = amountIn(cell(a.creditColumn));
      const debit = debitN ?? 0;
      const credit = creditN ?? 0;
      const debitText = amountText(cell(a.debitColumn), debitN);
      return { debit, credit, debitText, creditText: amountText(cell(a.creditColumn), creditN), signedText: debit ? debitText : credit ? String(-credit) : '' };
    }
    const n = amountIn(cell(a.column)) ?? 0;
    const signed = a.positive === 'debit' ? n : -n;
    return {
      debit: signed > 0 ? signed : 0,
      credit: signed < 0 ? -signed : 0,
      debitText: signed > 0 ? String(signed) : '',
      creditText: signed < 0 ? String(-signed) : '',
      signedText: a.positive === 'debit' && !amountFormat ? cell(a.column) : String(signed),
    };
  };

  /** Sets a total, or adds to it, as its rule says. `n` is null when the value couldn't be read. */
  const applyTotal = (rule: PdfFieldRule, field: 'totalDebits' | 'totalCredits', n: number | null, row: number, label: string, value: string) => {
    const current = fields[field];
    if (rule.combine === 'set') {
      if (current === null) {
        fields[field] = n;
        if (n !== null) highlight(row, field);
      }
    } else if (current !== null) {
      if (n === null) warnings.push(`${fileName}: couldn't read the statement's ${label.trim().toLowerCase()} total ("${value.trim()}").`);
      else {
        fields[field] = round2(current + n);
        highlight(row, field);
      }
    }
  };

  /**
   * Reads a line with both totals. True when the row has such a rule's label: it is then no transaction, whether
   * or not its totals were needed (a line repeated on every page) or could be read.
   */
  const readTotalsLine = (row: string[], index: number): boolean => {
    const a = t.amounts;
    if (a.style !== 'split' || !totalsRules.length) return false;
    const cells = { totalDebits: row[a.debitColumn] ?? '', totalCredits: row[a.creditColumn] ?? '' };
    const first = Math.min(...[a.debitColumn, a.creditColumn].filter((c) => row[c]), row.length);
    const before = row.slice(0, first).filter(Boolean);
    let matched = false;
    for (const rule of totalsRules) {
      const label = (rule.labelSource === 'previousCell' ? before.at(-1) : before.join('')) ?? '';
      if (!label || !labelMatches(rule, label.slice(0, MAX_MATCH_TEXT))) continue;
      matched = true;
      const read = (value: string): number | null => {
        const n = amountIn(value) ?? pyFloat(rule.ignoreSign ? value.replace(/[+-]/g, '') : value);
        return n !== null && rule.ignoreSign ? Math.abs(n) : n;
      };
      const values = { totalDebits: read(cells.totalDebits), totalCredits: read(cells.totalCredits) };
      // No amounts at all: just the label (a heading), which has no totals to give.
      if (values.totalDebits === null && values.totalCredits === null) continue;
      for (const field of ['totalDebits', 'totalCredits'] as const) {
        // A total left blank next to the other one is zero.
        applyTotal(rule, field, cells[field].trim() ? values[field] : 0, index, label, cells[field]);
        // Shown even when an earlier line gave the totals: this one is left out of the transactions all the same.
        highlight(index, field);
      }
    }
    return matched;
  };

  /**
   * With account sections: the section being read. Before the first heading it is a section without a number,
   * which only counts if it has transactions (read with an account-number rule).
   */
  type Section = { accountNumber: string | null; transactions: number; debits: number; credits: number };
  let section: Section | null = sectionRe ? { accountNumber: null, transactions: 0, debits: 0, credits: 0 } : null;
  const sections: PdfSampleResult['sections'] = [];
  /** Which totals some section had. */
  const sectionTotals = { totalDebits: false, totalCredits: false };
  /** The statement's own fields: those read before the first section. */
  let statementFields: typeof fields | null = null;

  /** Checks the totals found against the transactions; `quiet`: say nothing when the statement doesn't list one. */
  const reconcile = (where: string, found: { debits: number; credits: number }, quiet: boolean) => {
    for (const [field, label, sum] of [
      ['totalDebits', 'withdrawals', found.debits],
      ['totalCredits', 'deposits', found.credits],
    ] as const) {
      if (!has(field)) continue;
      const expected = fields[field];
      const total = round2(sum);
      if (expected === null) {
        if (!quiet) warnings.push(`${where}: couldn't find the statement's total ${label}; found $${money(total)} in transactions.`);
      } else if (total !== expected) warnings.push(`${where}: the statement lists $${money(expected)} in ${label}, but the transactions found add up to $${money(total)}.`);
    }
  };

  /** Ends the current section: lists it and checks its totals (a section needn't list them). */
  const closeSection = () => {
    if (!section || (section.accountNumber === null && section.transactions === 0)) return;
    const number = section.accountNumber ?? fields.accountNumber ?? '';
    sections.push({
      accountNumber: number,
      transactions: section.transactions,
      totalDebits: fields.totalDebits === null ? null : money(fields.totalDebits),
      totalCredits: fields.totalCredits === null ? null : money(fields.totalCredits),
    });
    if (fields.totalDebits !== null) sectionTotals.totalDebits = true;
    if (fields.totalCredits !== null) sectionTotals.totalCredits = true;
    reconcile(`${fileName} (account ${number || 'without a number'})`, section, true);
  };

  const emit = (date: CalendarDate, text: string, amounts: ReturnType<typeof amountsOf>) => {
    const iso = isoDate(date);
    out.push(spec.kind === 'bank' ? [fields.accountNumber ?? '', iso, text, amounts.debitText, amounts.creditText] : [iso, text, amounts.signedText]);
    transactions.push({ date: iso, description: text, debit: amounts.debit || null, credit: amounts.credit || null, accountNumber: spec.kind === 'bank' ? fields.accountNumber : null });
    debits += amounts.debit;
    credits += amounts.credit;
    if (section) {
      section.transactions++;
      section.debits += amounts.debit;
      section.credits += amounts.credit;
    }
  };

  /**
   * everyRow with `descriptionAfterAmount`: the transaction being read. It is emitted when the next one starts,
   * when a line with other content ends it ("Total withdrawals", "CONTINUED…"), at a page break, or at the end.
   */
  const trailing = t.rowStyle === 'everyRow' && t.descriptionAfterAmount === true;
  let open: { date: CalendarDate; lines: string[]; amounts: ReturnType<typeof amountsOf> | null; page: number } | null = null;
  const flush = () => {
    if (open?.amounts) emit(open.date, open.lines.join(' '), open.amounts);
    open = null;
  };

  for (const [index, { page, cells }] of grid.entries()) {
    // A description doesn't continue onto the next page (the page's header and footer would join it).
    if (open && open.page !== page) flush();

    if (sectionRe) {
      // An account's heading starts its section; a heading repeated at the top of a page continues it.
      const number = cells.map((c) => (c ? readAccountNumber(sectionRe, c.slice(0, MAX_MATCH_TEXT)) : null)).find((n) => n !== null) ?? null;
      if (number !== null) {
        highlight(index, 'accountNumber');
        if (number !== section!.accountNumber) {
          flush();
          closeSection();
          statementFields ??= { ...fields };
          section = { accountNumber: number, transactions: 0, debits: 0, credits: 0 };
          // The section's own totals, and nothing carried over from the one before.
          fields.accountNumber = number;
          fields.totalDebits = null;
          fields.totalCredits = null;
          txDate = null;
          description = null;
          pending = [];
        }
        continue;
      }
    }

    const row = [...cells];
    if (splitRe) {
      // Dates and description drawn as one text run land in one cell; split them back into their columns.
      const lead = splitRe.exec(row.slice(0, t.descriptionColumn + 1).filter(Boolean).join(' '));
      if (lead) row.splice(0, t.descriptionColumn + 1, ...lead.slice(1));
    }
    const cell = (i: number) => row[i] ?? '';
    // Anything in the date column (a new day's first transaction, or a table header) ends held description lines.
    if (t.rowStyle === 'dayGroups' && cell(t.dateColumn)) pending = [];

    if (readTotalsLine(row, index)) {
      // It ends whatever was being read, and is nothing else. (A day's transactions may go on after a subtotal.)
      flush();
      pending = [];
      if (t.rowStyle === 'everyRow') {
        txDate = null;
        description = null;
      }
      continue;
    }

    const values = row.filter(Boolean);
    if (values.length >= 2) {
      const value = values.at(-1)!;
      for (const rule of spec.fields) {
        if (rule.field === 'totals') continue;
        const label = rule.labelSource === 'previousCell' ? values.at(-2)! : values.slice(0, -1).join('');
        if (!labelMatches(rule, label.slice(0, MAX_MATCH_TEXT))) continue;
        if (rule.field === 'accountNumber') {
          if (fields.accountNumber === null) {
            fields.accountNumber = value;
            highlight(index, 'accountNumber');
          }
          continue;
        }
        const n = pyFloat(rule.ignoreSign ? value.replace(/[+-]/g, '') : value);
        applyTotal(rule, rule.field, n, index, label, value);
      }
    }

    if (spec.period && periodRe && !period) {
      let matched = false;
      for (const text of periodTexts(row)) {
        const m = periodRe.exec(text);
        if (!m) continue;
        matched = true;
        period = readPeriod(spec.period, m);
        if (period) {
          highlight(index, 'period');
          break;
        }
      }
      // The period line is never a transaction (its dates would otherwise read as one).
      if (matched) continue;
    }

    let dated = false;
    if ((!spec.period || period) && (!needAccount || fields.accountNumber !== null)) {
      const dt = dateOf(cell(t.dateColumn));
      if (dt) {
        txDate = dt;
        dated = true;
        if (t.rowStyle === 'everyRow') description = cell(t.descriptionColumn);
      }
    }
    if (!txDate) continue;

    if (trailing) {
      const desc = cell(t.descriptionColumn);
      const amounts = amountsOf(cell);
      const hasAmount = !!(amounts.debit || amounts.credit);
      if (dated) {
        flush();
        open = { date: txDate, lines: desc ? [desc] : [], amounts: hasAmount ? amounts : null, page };
      } else if (open) {
        // What ends a transaction besides a new date: something in the date column ("CONTINUED…"), or a number
        // elsewhere on the line (a total). Text off to the side (a side panel sharing the row) doesn't.
        const other = row.some((c, i) => c && i !== t.descriptionColumn && (i === t.dateColumn || pyFloat(c) !== null || amountIn(c) !== null));
        // Description lines belong to the transaction, before or after its amount.
        if (desc && !other) open.lines.push(desc);
        else if (hasAmount && !open.amounts) {
          if (desc) open.lines.push(desc);
          open.amounts = amounts;
        }
        else if (other) flush();
      }
    } else if (t.rowStyle === 'everyRow') {
      if (!description) continue;
      // A description that wraps before its amount continues on the following lines, up to the amount.
      // Lines after the amount (such as a reference number) aren't part of it: the transaction ends there.
      if (!dated && cell(t.descriptionColumn)) description += ` ${cell(t.descriptionColumn)}`;
      const amounts = amountsOf(cell);
      if (amounts.debit || amounts.credit) {
        emit(txDate, description, amounts);
        txDate = null;
        description = null;
      }
    } else if (cell(t.descriptionColumn)) {
      // A description that wraps puts its amounts on its last line, so description-only lines are held until then.
      const amounts = amountsOf(cell);
      if (amounts.debit || amounts.credit) {
        emit(txDate, [...pending, cell(t.descriptionColumn)].join(' '), amounts);
        pending = [];
      } else if (row.some((c, i) => c && i !== t.dateColumn && i !== t.descriptionColumn)) {
        // A line with other content but no amount ("Opening balance") ends any description.
        pending = [];
      } else {
        pending.push(cell(t.descriptionColumn));
      }
    }
  }

  flush();
  if (spec.period && !period) {
    const end = loneEndDate(spec.period, grid);
    if (end) {
      warnings.push(
        `${fileName}: only one date (${isoDate(end)}) follows “${spec.period.prefix.trim()}”, but the layout looks for a start and an end date with “${spec.period.separator}” between them. If the statement only prints its end date, choose “Only the end date” in the layout’s statement period.`,
      );
    }
  }
  if (sectionRe) {
    closeSection();
    if (statementFields === null) {
      warnings.push(`${fileName}: no account number in the format “${spec.accountSections!.numberFormat.trim()}” was found, so no account section was read.`);
    }
    for (const [field, label] of [
      ['totalDebits', 'withdrawals'],
      ['totalCredits', 'deposits'],
    ] as const) {
      if (has(field) && sections.length > 0 && !sectionTotals[field]) warnings.push(`${fileName}: couldn't find the total ${label} of any account section.`);
    }
  }
  if (out.length === 0) warnings.push(`${fileName}: no transactions were found in this statement.`);
  if (!sectionRe) reconcile(fileName, { debits, credits }, false);

  // With sections, the statement's fields are those read before the first one (each section has its own).
  const statement = statementFields ?? fields;
  const shown: PdfSampleResult['fields'] = {};
  if (statement.accountNumber !== null) shown.accountNumber = statement.accountNumber;
  if (statement.totalDebits !== null) shown.totalDebits = money(statement.totalDebits);
  if (statement.totalCredits !== null) shown.totalCredits = money(statement.totalCredits);
  return {
    parser: spec.kind,
    settings: PDF_ROW_SETTINGS[spec.kind],
    // Re-read as the original did (cells joined with tabs and parsed again), so quoting behaves the same.
    rows: out.map((cells) => readCsv(cells.join('\t'), '\t')[0] ?? []),
    warnings,
    detail: { grid, highlights, sections, transactions, period: shownPeriod(period), fields: shown },
  };
}

/** Reads a PDF statement with a layout. Throws only when the file isn't a readable PDF. */
export async function runPdfLayout(spec: PdfLayoutSpec, data: Uint8Array, fileName: string): Promise<PdfLayoutResult> {
  return applyLayout(spec, await extractPdfPages(data), fileName);
}
