/*
 * Date formats as Microsoft Excel writes them (e.g. "yyyy-mm-dd", "mmm d, yyyy", "dd/mm/yy h:mm AM/PM"), used to
 * read the dates in statements. Shared by the server (parsing, validation) and the web app (checks as you type,
 * examples), so both accept the same formats and say the same thing.
 *
 * Codes (case doesn't matter, as in Excel):
 *   d, dd        day (both read 5 and 05)        ddd, dddd    weekday name (Mon, Monday), read but ignored
 *   m, mm        month number (both read 1, 01)  mmm, mmmm    month name (Jan, January)
 *   yy           two-digit year (69–99 → 19xx)   yyyy         four-digit year
 *   h, hh        hour; m, mm right after an hour or right before seconds are minutes; s, ss seconds
 *   AM/PM, A/P   half of the day
 * Times are matched but ignored. Text is quoted ("Date: ") or escaped one character at a time (\T); punctuation
 * and spaces stand for themselves, and a run of spaces matches any run of whitespace. Letters are matched
 * ignoring case.
 *
 * Each field may appear once (a format has one day, one month number…). That keeps matching cheap: the pattern
 * is anchored, every field has a handful of bounded alternatives, and whitespace runs are never adjacent, so a
 * cell can only be split a small, fixed number of ways — no format can backtrack exponentially.
 */

/**
 * A field of a date format. The month (number or name), year (two or four digits) and weekday (short or long)
 * are separate fields, as in Python's strptime that the parser was first written against.
 */
export type DateField = 'day' | 'month' | 'monthAbbr' | 'monthName' | 'year2' | 'year4' | 'weekdayAbbr' | 'weekdayName' | 'hour' | 'minute' | 'second' | 'ampm';

export type DateFormatPart = { type: 'literal'; text: string } | { type: 'code'; field: DateField; text: string };

export class DateFormatError extends Error {}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const alternation = (names: string[]) => [...names].sort((a, b) => b.length - a.length).join('|');

/** The pattern of each field. Fields the date is built from are named groups; time and weekday fields aren't. */
const PATTERNS: Record<Exclude<DateField, 'hour' | 'ampm'>, string> = {
  day: '(?<d>3[01]|[12]\\d|0[1-9]|[1-9]| [1-9])',
  month: '(?<m>1[0-2]|0[1-9]|[1-9])',
  monthAbbr: `(?<b>${alternation(MONTHS.map((m) => m.slice(0, 3)))})`,
  monthName: `(?<B>${alternation(MONTHS)})`,
  year2: '(?<y>\\d\\d)',
  year4: '(?<Y>\\d\\d\\d\\d)',
  weekdayAbbr: `(?:${alternation(DAYS.map((d) => d.slice(0, 3)))})`,
  weekdayName: `(?:${alternation(DAYS)})`,
  minute: '(?:[0-5]\\d|\\d)',
  second: '(?:6[0-1]|[0-5]\\d|\\d)',
};
const HOUR_24 = '(?:2[0-3]|[0-1]\\d|\\d)';
const HOUR_12 = '(?:1[0-2]|0[1-9]|[1-9])';

/** What each field is called in messages. */
const FIELD_NAMES: Record<DateField, string> = {
  day: 'The day (d)',
  month: 'The month number (m)',
  monthAbbr: 'The month name (mmm)',
  monthName: 'The full month name (mmmm)',
  year2: 'The two-digit year (yy)',
  year4: 'The four-digit year (yyyy)',
  weekdayAbbr: 'The weekday (ddd)',
  weekdayName: 'The full weekday (dddd)',
  hour: 'The hour (h)',
  minute: 'The minutes (m after h)',
  second: 'The seconds (s)',
  ampm: 'AM/PM',
};

/**
 * Longest date cell matched. Real dates (even "Wed, September 30, 2026 23:59:59 pm", 34) are shorter;
 * longer cells are rejected before any regex runs, which bounds the work a single cell can cause.
 */
export const MAX_DATE_LENGTH = 40;
export const MAX_DATE_FORMAT_LENGTH = 100;

/** Characters Excel gives a meaning other than a date (number placeholders, sections, colours, fill…). */
const RESERVED = /[0-9#?%@*_;[\]]/;
const LETTER = /\p{L}/u;

/** Whether a format is written with Python's strptime codes (%Y-%m-%d), as formats were before Excel's. */
export const looksLikePythonFormat = (format: string) => /%[a-zA-Z%]/.test(format);

/** A run of the same code letter, e.g. "mmm" at `i`. */
function runOf(format: string, i: number): number {
  const c = format[i].toLowerCase();
  let n = 1;
  while (i + n < format.length && format[i + n].toLowerCase() === c) n++;
  return n;
}

/** Splits a format into codes and literal text; throws DateFormatError when it isn't one Excel would accept for dates. */
export function parseDateFormat(format: string): DateFormatPart[] {
  const parts: DateFormatPart[] = [];
  /** Indexes in `parts` of month-or-minute codes ("m", "mm"), resolved once the codes around them are known. */
  const ambiguous: number[] = [];
  const literal = (text: string) => parts.push({ type: 'literal', text });
  const code = (field: DateField, text: string) => parts.push({ type: 'code', field, text });
  for (let i = 0; i < format.length; ) {
    const c = format[i];
    const lower = c.toLowerCase();
    if (c === '"') {
      const close = format.indexOf('"', i + 1);
      if (close < 0) throw new DateFormatError('A quoted text has no closing "');
      literal(format.slice(i + 1, close));
      i = close + 1;
      continue;
    }
    if (c === '\\') {
      if (i + 1 >= format.length) throw new DateFormatError('A \\ must be followed by the character it stands for');
      literal(format[i + 1]);
      i += 2;
      continue;
    }
    if (format.slice(i, i + 5).toLowerCase() === 'am/pm') {
      code('ampm', format.slice(i, i + 5));
      i += 5;
      continue;
    }
    if (format.slice(i, i + 3).toLowerCase() === 'a/p') {
      code('ampm', format.slice(i, i + 3));
      i += 3;
      continue;
    }
    if ('dmyhs'.includes(lower)) {
      const n = runOf(format, i);
      const text = format.slice(i, i + n);
      const tooLong = () => new DateFormatError(`"${text}" isn't a date code`);
      if (lower === 'd') {
        if (n > 4) throw tooLong();
        code(n <= 2 ? 'day' : n === 3 ? 'weekdayAbbr' : 'weekdayName', text);
      } else if (lower === 'm') {
        if (n === 5) throw new DateFormatError('"mmmmm" (the month’s first letter) can’t be read back: use mmm or mmmm');
        if (n > 5) throw tooLong();
        if (n <= 2) ambiguous.push(parts.length);
        code(n <= 2 ? 'month' : n === 3 ? 'monthAbbr' : 'monthName', text);
      } else if (lower === 'y') {
        if (n > 4) throw tooLong();
        code(n <= 2 ? 'year2' : 'year4', text);
      } else if (lower === 'h') {
        if (n > 2) throw tooLong();
        code('hour', text);
      } else {
        if (n > 2) throw tooLong();
        code('second', text);
      }
      i += n;
      continue;
    }
    if (LETTER.test(c)) throw new DateFormatError(`"${c}" isn't a date code: put text in double quotes ("${c}") or write \\${c}`);
    if (c === '%' && /[a-zA-Z%]/.test(format[i + 1] ?? '')) {
      throw new DateFormatError('Use Excel-style codes such as yyyy-mm-dd or mmm d, yyyy, not Python-style codes such as %Y-%m-%d');
    }
    if (RESERVED.test(c)) throw new DateFormatError(`"${c}" has another meaning in Excel formats: put it in double quotes ("${c}") or write \\${c}`);
    literal(c);
    i++;
  }

  // As in Excel, "m" or "mm" right after an hour, or right before seconds, is minutes (literals may sit between).
  const codes = parts.flatMap((p, i) => (p.type === 'code' ? [i] : []));
  for (const at of ambiguous) {
    const k = codes.indexOf(at);
    const prev = parts[codes[k - 1]];
    const next = parts[codes[k + 1]];
    if ((prev?.type === 'code' && prev.field === 'hour') || (next?.type === 'code' && next.field === 'second')) {
      (parts[at] as { field: DateField }).field = 'minute';
    }
  }

  const seen = new Set<DateField>();
  for (const p of parts) {
    if (p.type !== 'code') continue;
    if (seen.has(p.field)) throw new DateFormatError(`${FIELD_NAMES[p.field]} appears twice`);
    seen.add(p.field);
  }
  return parts;
}

/** The fields a format has; empty when it isn't a valid format. */
export function dateFormatFields(format: string): Set<DateField> {
  try {
    return new Set(parseDateFormat(format).flatMap((p) => (p.type === 'code' ? [p.field] : [])));
  } catch {
    return new Set();
  }
}

export const hasYear = (format: string) => {
  const f = dateFormatFields(format);
  return f.has('year2') || f.has('year4');
};

/** Why a format can't be used to read dates; undefined when it can. `require` lists what it must have. */
export function dateFormatError(format: string, require: 'any' | 'dayAndMonth' | 'dayMonthAndYear' = 'any'): string | undefined {
  const f = format.trim();
  if (!f) return 'Enter a date format';
  if (f.length > MAX_DATE_FORMAT_LENGTH) return `At most ${MAX_DATE_FORMAT_LENGTH} characters`;
  try {
    parseDateFormat(f);
  } catch (e) {
    return (e as Error).message;
  }
  const fields = dateFormatFields(f);
  const day = fields.has('day');
  const month = fields.has('month') || fields.has('monthAbbr') || fields.has('monthName');
  const year = fields.has('year2') || fields.has('year4');
  if (require === 'any' && !day && !month && !year) return 'Needs at least a day (d), a month (m, mmm or mmmm) or a year (yy or yyyy)';
  if (require !== 'any' && (!day || !month)) return 'Needs a day (d or dd) and a month (m, mm, mmm or mmmm)';
  if (require === 'dayMonthAndYear' && !year) return 'Needs a year (yy or yyyy)';
  return undefined;
}

/** Literal text that needs no quoting: spaces and punctuation without another meaning. */
const plain = (c: string) => !LETTER.test(c) && !RESERVED.test(c) && c !== '"' && c !== '\\';

/** Writes literal text back as a format: plain characters as they are, the rest quoted. */
function writeLiteral(text: string): string {
  let out = '';
  let quoted = '';
  const flush = () => {
    if (quoted) out += `"${quoted}"`;
    quoted = '';
  };
  for (const c of text) {
    if (c === '"') {
      flush();
      out += '\\"';
    } else if (plain(c)) {
      flush();
      out += c;
    } else quoted += c;
  }
  flush();
  return out;
}

/** Writes parts back as a format. Adjacent codes of the same letter are kept apart with "" (as "mm""mm"). */
export function writeDateFormat(parts: DateFormatPart[]): string {
  // Adjacent literal texts are written as one, so a quoted run isn't split in pieces ("ab", not "a""b").
  const merged: DateFormatPart[] = [];
  for (const p of parts) {
    const prev = merged.at(-1);
    if (p.type === 'literal' && prev?.type === 'literal') merged[merged.length - 1] = { type: 'literal', text: prev.text + p.text };
    else merged.push(p);
  }
  let out = '';
  let last = '';
  for (const p of merged) {
    if (p.type === 'literal') {
      const text = writeLiteral(p.text);
      out += text;
      if (text) last = '';
    } else {
      const letter = p.text[0].toLowerCase();
      // "a/p" after "a/p" can't merge, but codes of one letter would read as one longer code.
      if (last && last === letter) out += '""';
      out += p.text;
      last = p.field === 'ampm' ? '' : letter;
    }
  }
  return out;
}

/**
 * The format with its year (and the separators next to it) removed: "mmm d yyyy" → "mmm d", "yyyy-mm-dd" → "mm-dd",
 * "mmm d, yyyy" → "mmm d,". Used to read the start of a statement period, which may leave its year out.
 */
export function withoutYear(format: string): string {
  const parts = parseDateFormat(format);
  const at = parts.findIndex((p) => p.type === 'code' && (p.field === 'year2' || p.field === 'year4'));
  if (at < 0) return format;
  // Separators are spaces, "-", "/" and "."; runs of them where the year was close up to their first character.
  const separators = /^[\s\-/.]+$/;
  const out = parts.filter((_, i) => i !== at).filter((p) => p.type === 'code' || p.text);
  const chars = out.flatMap((p): (DateFormatPart | string)[] => (p.type === 'code' ? [p] : [...p.text]));
  const isSep = (x: DateFormatPart | string | undefined) => typeof x === 'string' && separators.test(x);
  while (isSep(chars[0])) chars.shift();
  while (isSep(chars.at(-1))) chars.pop();
  const kept = chars.filter((x, i) => !(isSep(x) && isSep(chars[i - 1])));
  return writeDateFormat(kept.map((x) => (typeof x === 'string' ? { type: 'literal', text: x } : x)));
}

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

const compiled = new Map<string, RegExp>();
const MAX_COMPILED = 256;

/** The pattern of a format, anchored at the start, matched ignoring case. Throws DateFormatError on an invalid format. */
export function compileDateFormat(format: string): RegExp {
  let re = compiled.get(format);
  if (re) return re;
  const parts = parseDateFormat(format);
  const twelveHour = parts.some((p) => p.type === 'code' && p.field === 'ampm');
  let src = '';
  let space = false;
  for (const p of parts) {
    if (p.type === 'literal') {
      for (const c of p.text) {
        if (/\s/.test(c)) {
          // A run of whitespace in the format matches any run of whitespace.
          if (!space) src += '\\s+';
          space = true;
        } else {
          src += escape(c);
          space = false;
        }
      }
      continue;
    }
    space = false;
    if (p.field === 'hour') src += twelveHour ? HOUR_12 : HOUR_24;
    else if (p.field === 'ampm') src += p.text.length === 3 ? '(?:a|p)' : '(?:am|pm)';
    else src += PATTERNS[p.field];
  }
  re = new RegExp(`^(?:${src})`, 'i');
  if (compiled.size >= MAX_COMPILED) compiled.clear();
  compiled.set(format, re);
  return re;
}

export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/**
 * The date `value` holds in this format, or null when it doesn't hold one (or the date doesn't exist, as
 * 30 February). A format without a year reads as 1900, without a month as January, without a day as the 1st.
 * Two-digit years 69–99 are 1969–1999, and 00–68 are 2000–2068. Throws DateFormatError on an invalid format.
 */
export function parseDate(value: string, format: string): CalendarDate | null {
  if (value.length > MAX_DATE_LENGTH) return null;
  const m = compileDateFormat(format).exec(value);
  if (!m || m[0].length !== value.length) return null;
  const g = m.groups ?? {};
  let year = 1900;
  if (g.Y !== undefined) year = Number(g.Y);
  else if (g.y !== undefined) year = Number(g.y) < 69 ? 2000 + Number(g.y) : 1900 + Number(g.y);
  let month = 1;
  if (g.m !== undefined) month = Number(g.m);
  else if (g.B !== undefined) month = MONTHS.indexOf(g.B.toLowerCase()) + 1;
  else if (g.b !== undefined) month = MONTHS.findIndex((n) => n.startsWith(g.b.toLowerCase())) + 1;
  const day = g.d !== undefined ? Number(g.d.trim()) : 1;
  if (year < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/** The literal text of a format, without its codes (e.g. to check it against characters removed from a statement). */
export function dateFormatLiterals(format: string): string {
  try {
    return parseDateFormat(format)
      .flatMap((p) => (p.type === 'literal' ? [p.text] : []))
      .join('');
  } catch {
    return format;
  }
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const pad = (n: number) => String(n).padStart(2, '0');

/** A sample date written in the format, to show what it reads: "Sep 23, 2026". Undefined for an invalid format. */
export function formatExample(format: string, date = new Date(2026, 8, 23, 14, 5, 9)): string | undefined {
  let parts: DateFormatPart[];
  try {
    parts = parseDateFormat(format);
  } catch {
    return undefined;
  }
  const twelveHour = parts.some((p) => p.type === 'code' && p.field === 'ampm');
  const h = date.getHours();
  const h12 = h % 12 || 12;
  const weekday = DAYS[(date.getDay() + 6) % 7];
  const month = MONTHS[date.getMonth()];
  const wide = (p: { text: string }) => p.text.length === 2;
  return parts
    .map((p) => {
      if (p.type === 'literal') return p.text;
      switch (p.field) {
        case 'day':
          return wide(p) ? pad(date.getDate()) : String(date.getDate());
        case 'month':
          return wide(p) ? pad(date.getMonth() + 1) : String(date.getMonth() + 1);
        case 'monthAbbr':
          return cap(month.slice(0, 3));
        case 'monthName':
          return cap(month);
        case 'year2':
          return pad(date.getFullYear() % 100);
        case 'year4':
          return String(date.getFullYear());
        case 'weekdayAbbr':
          return cap(weekday.slice(0, 3));
        case 'weekdayName':
          return cap(weekday);
        case 'hour':
          return wide(p) ? pad(twelveHour ? h12 : h) : String(twelveHour ? h12 : h);
        case 'minute':
          return wide(p) ? pad(date.getMinutes()) : String(date.getMinutes());
        case 'second':
          return wide(p) ? pad(date.getSeconds()) : String(date.getSeconds());
        case 'ampm': {
          const pm = h >= 12;
          const s = p.text.length === 3 ? (pm ? 'P' : 'A') : pm ? 'PM' : 'AM';
          // Excel writes AM/PM in the case of the code.
          return p.text[0] === p.text[0].toLowerCase() ? s.toLowerCase() : s;
        }
      }
    })
    .join('');
}
