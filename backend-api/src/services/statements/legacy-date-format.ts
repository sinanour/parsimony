import { compileDateFormat, dateFormatError, looksLikePythonFormat, writeDateFormat, type DateField, type DateFormatPart } from '../../../../shared/date-format';

/*
 * Date formats as they were stored before Excel-style formats (shared/date-format.ts): Python strptime codes,
 * e.g. "%Y-%m-%d". Kept to convert stored formats (migration 010), and to suggest the new spelling of an old
 * format sent to the API. Nothing reads dates with them any more.
 */

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const alternation = (names: string[]) => [...names].sort((a, b) => b.length - a.length).join('|');

/** Python's `_strptime` regex for each directive, exactly as the parser used them. */
const DIRECTIVES: Record<string, string> = {
  d: '(?<d>3[01]|[12]\\d|0[1-9]|[1-9]| [1-9])',
  m: '(?<m>1[0-2]|0[1-9]|[1-9])',
  Y: '(?<Y>\\d\\d\\d\\d)',
  y: '(?<y>\\d\\d)',
  b: `(?<b>${alternation(MONTHS.map((m) => m.slice(0, 3)))})`,
  B: `(?<B>${alternation(MONTHS)})`,
  a: `(?:${alternation(DAYS.map((d) => d.slice(0, 3)))})`,
  A: `(?:${alternation(DAYS)})`,
  H: '(?:2[0-3]|[0-1]\\d|\\d)',
  I: '(?:1[0-2]|0[1-9]|[1-9])',
  M: '(?:[0-5]\\d|\\d)',
  S: '(?:6[0-1]|[0-5]\\d|\\d)',
  p: '(?:am|pm)',
  '%': '%',
};

/** The pattern the parser compiled a Python format to; throws on an unknown or repeated directive, as it did. */
export function compileLegacyDateFormat(format: string): RegExp {
  let src = '';
  const seen = new Set<string>();
  for (let i = 0; i < format.length; i++) {
    const c = format[i];
    if (c === '%') {
      const directive = format[++i];
      const part = directive === undefined ? undefined : DIRECTIVES[directive];
      if (part === undefined) throw new Error(`"%${directive ?? ''}" is not a supported date directive`);
      if (directive !== '%') {
        if (seen.has(directive)) throw new Error(`"%${directive}" appears twice`);
        seen.add(directive);
      }
      src += part;
    } else if (/\s/.test(c)) {
      while (i + 1 < format.length && /\s/.test(format[i + 1])) i++;
      src += '\\s+';
    } else {
      src += c.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
    }
  }
  return new RegExp(`^(?:${src})`, 'i');
}

/** The Excel code for each Python directive. */
const CODES: Record<string, { field: DateField; text: string }> = {
  d: { field: 'day', text: 'dd' },
  m: { field: 'month', text: 'mm' },
  b: { field: 'monthAbbr', text: 'mmm' },
  B: { field: 'monthName', text: 'mmmm' },
  y: { field: 'year2', text: 'yy' },
  Y: { field: 'year4', text: 'yyyy' },
  a: { field: 'weekdayAbbr', text: 'ddd' },
  A: { field: 'weekdayName', text: 'dddd' },
  H: { field: 'hour', text: 'hh' },
  I: { field: 'hour', text: 'hh' },
  M: { field: 'minute', text: 'mm' },
  S: { field: 'second', text: 'ss' },
  p: { field: 'ampm', text: 'AM/PM' },
};

export type LegacyConversion =
  /** The Excel format reads exactly the dates the Python format read (their patterns are identical). */
  | { ok: true; format: string }
  /** No Excel format reads the same dates; `reason` says why. */
  | { ok: false; reason: string };

/**
 * The Excel-style format that reads exactly what a Python strptime format read. The conversion is checked, not
 * trusted: both formats are compiled, and it only succeeds when the two patterns are identical, so a converted
 * format accepts and rejects the same cells and reads the same date from them.
 */
export function convertLegacyDateFormat(format: string): LegacyConversion {
  let legacy: RegExp;
  try {
    legacy = compileLegacyDateFormat(format);
  } catch (e) {
    return { ok: false, reason: `it was never a valid format (${(e as Error).message})` };
  }
  const parts: DateFormatPart[] = [];
  for (let i = 0; i < format.length; i++) {
    const c = format[i];
    if (c !== '%') {
      parts.push({ type: 'literal', text: c });
      continue;
    }
    const directive = format[++i];
    if (directive === '%') parts.push({ type: 'literal', text: '%' });
    else parts.push({ type: 'code', ...CODES[directive] });
  }
  const converted = writeDateFormat(parts);
  let current: RegExp;
  try {
    current = compileDateFormat(converted);
  } catch (e) {
    return { ok: false, reason: `"${converted}" isn't a valid Excel format (${(e as Error).message})` };
  }
  if (current.source !== legacy.source || current.flags !== legacy.flags) {
    return { ok: false, reason: `"${converted}" would read different dates (Excel formats can't say exactly the same)` };
  }
  return { ok: true, format: converted };
}

/** For a validation message: how to write an old Python-style format now, when it can be. */
export function legacyFormatHint(format: string): string | undefined {
  const c = convertLegacyDateFormat(format.trim());
  return c.ok ? `write "${format.trim()}" as "${c.format}"` : undefined;
}

/**
 * Why a format can't be used (shared/date-format.ts's dateFormatError), saying how to write an old Python-style
 * format now, e.g. for a client that still sends them.
 */
export function dateFormatIssue(format: string, require: Parameters<typeof dateFormatError>[1] = 'any'): string | undefined {
  const message = dateFormatError(format, require);
  if (message && looksLikePythonFormat(format)) {
    const hint = legacyFormatHint(format);
    if (hint) return `Use Excel-style date codes: ${hint}`;
  }
  return message;
}
