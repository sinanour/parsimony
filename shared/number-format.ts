/*
 * Number formats as Microsoft Excel writes them (e.g. "#,##0.00", "#,##0.00;(#,##0.00)", "0.00;0.00 \"CR\""), used
 * to read transaction amounts in statements that don't print them as plain signed numbers. Shared by the server
 * (reading, validation) and the web app (checks as you type, examples), so both accept the same formats.
 *
 * A format has up to four sections separated by ";": positive;negative;zero;text. With one section, negative
 * amounts are the same with a leading "-" (as Excel shows them); with a negative section, they are written as it
 * says, without a "-" (e.g. "(28.30)" or "28.30 CR"). The text section is accepted and ignored.
 *
 * In a section:
 *   0            a digit that is always shown (0.00 needs two decimals; 00 at least two integer digits)
 *   #            a digit shown only when significant (0.0# reads one or two decimals; #.00 reads .50)
 *   ?            a digit, or a space in its place
 *   .            the decimal point
 *   ,            the thousands separator (between digits). Read whether or not the statement has it.
 *   General      any number, as Excel's General format shows it
 *   "text", \c   literal text, matched ignoring case. Spaces and the characters $ - + ( ) : / ! ^ & ' ~ { } < > =
 *                need no quotes.
 *   _x, *x       Excel's padding and fill: read as optional spaces
 *   [Red] …      colours are ignored; [$text] (currency) is literal text
 * A run of spaces matches any run of spaces, including none.
 *
 * Every section reads one number with bounded alternatives around fixed literal text, and its pattern is
 * anchored at both ends, so no format can backtrack exponentially. Cells longer than MAX_AMOUNT_LENGTH are
 * rejected before any matching.
 */

export class NumberFormatError extends Error {}

export const MAX_NUMBER_FORMAT_LENGTH = 100;
/** Longest amount cell read: "(1,234,567,890.00) CR" is 21. */
export const MAX_AMOUNT_LENGTH = 40;

/** The digits of a section, as its placeholders describe them. */
export interface NumberPlaceholders {
  /** Integer digits always shown (the placeholders from the first 0 on). */
  minInt: number;
  /** Fraction digits always shown (up to the last 0 after the point). */
  minFrac: number;
  /** Fraction digits at most (Infinity for General). */
  maxFrac: number;
  /** A decimal point is in the format. */
  decimal: boolean;
  /** Thousands are separated (for examples: reading accepts both). */
  grouping: boolean;
  /** ? placeholders, which pad with spaces, in the integer or fraction part. */
  intSpaces: boolean;
  fracSpaces: boolean;
}

export type NumberFormatPart =
  | { type: 'literal'; text: string }
  /** Spaces: from the format's own spaces (`text` " "), or Excel's padding and fill, _x and *x (`text` ""). */
  | { type: 'space'; text: string }
  | { type: 'number'; digits: NumberPlaceholders };

export interface NumberFormatSection {
  parts: NumberFormatPart[];
  /** The section's digits; null when it has none (a zero section such as "-"). */
  digits: NumberPlaceholders | null;
}

export interface NumberFormat {
  positive: NumberFormatSection;
  /** Null when the format has one section: negative amounts are then the positive form with a leading "-". */
  negative: NumberFormatSection | null;
  /** Null when absent or empty: zero is then written in the positive form. */
  zero: NumberFormatSection | null;
}

const LETTER = /\p{L}/u;
const COLORS = /^(black|blue|cyan|green|magenta|red|white|yellow|colou?r\s*\d{1,2})$/i;

/** Splits a format at the ";" between sections (not those quoted or escaped). */
function splitSections(format: string): string[] {
  const sections: string[] = [];
  let current = '';
  for (let i = 0; i < format.length; i++) {
    const c = format[i];
    if (c === '"') {
      const close = format.indexOf('"', i + 1);
      if (close < 0) throw new NumberFormatError('A quoted text has no closing "');
      current += format.slice(i, close + 1);
      i = close;
    } else if (c === '\\') {
      current += format.slice(i, i + 2);
      i++;
    } else if (c === ';') {
      sections.push(current);
      current = '';
    } else current += c;
  }
  sections.push(current);
  return sections;
}

/** The digits a run of placeholders ("#,##0.00") describes. */
function readPlaceholders(run: string): NumberPlaceholders {
  const dot = run.indexOf('.');
  if (dot >= 0 && run.indexOf('.', dot + 1) >= 0) throw new NumberFormatError('A number has one decimal point: put other points in double quotes (".")');
  const int = dot < 0 ? run : run.slice(0, dot);
  const frac = dot < 0 ? '' : run.slice(dot + 1);
  if (frac.includes(',')) throw new NumberFormatError('A comma after the decimal point has no meaning: put it in double quotes (",") or remove it');
  if (/[0#?],+$/.test(int)) throw new NumberFormatError('A comma right after the digits divides the number by 1,000, which can’t be read back: remove it');
  const intPh = int.replace(/,/g, '');
  const first0 = intPh.indexOf('0');
  const last0 = frac.lastIndexOf('0');
  return {
    minInt: first0 < 0 ? 0 : intPh.length - first0,
    minFrac: last0 + 1,
    maxFrac: frac.length,
    decimal: dot >= 0,
    grouping: /[0#?],+[0#?]/.test(int),
    intSpaces: intPh.includes('?'),
    fracSpaces: frac.includes('?'),
  };
}

const GENERAL: NumberPlaceholders = { minInt: 1, minFrac: 0, maxFrac: Infinity, decimal: true, grouping: false, intSpaces: false, fracSpaces: false };

/** Splits a section into its number, literal text and spaces. */
function parseSection(text: string, which: string): NumberFormatSection {
  const parts: NumberFormatPart[] = [];
  let digits: NumberPlaceholders | null = null;
  const literal = (t: string) => parts.push({ type: 'literal', text: t });
  const number = (d: NumberPlaceholders) => {
    if (digits) throw new NumberFormatError(`The ${which} section has more than one number: put other digits and points in double quotes`);
    digits = d;
    parts.push({ type: 'number', digits: d });
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === '"') {
      const close = text.indexOf('"', i + 1);
      literal(text.slice(i + 1, close));
      i = close + 1;
      continue;
    }
    if (c === '\\' || c === '_' || c === '*') {
      if (i + 1 >= text.length) {
        throw new NumberFormatError(c === '\\' ? 'A \\ must be followed by the character it stands for' : `A ${c} must be followed by a character (as in ${c})`);
      }
      if (c === '\\') literal(text[i + 1]);
      else parts.push({ type: 'space', text: '' });
      i += 2;
      continue;
    }
    if (c === '[') {
      const close = text.indexOf(']', i + 1);
      if (close < 0) throw new NumberFormatError('A [ has no closing ]');
      const inside = text.slice(i + 1, close);
      if (inside.startsWith('$')) literal(inside.slice(1).split('-')[0]);
      else if (/^[<>=]/.test(inside)) throw new NumberFormatError(`Conditions such as [${inside}] aren’t supported: use sections (positive;negative) instead`);
      else if (!COLORS.test(inside.trim())) throw new NumberFormatError(`[${inside}] isn’t a colour: put text in double quotes`);
      i = close + 1;
      continue;
    }
    if (text.slice(i, i + 7).toLowerCase() === 'general') {
      number(GENERAL);
      i += 7;
      continue;
    }
    if ('0#?.,'.includes(c)) {
      let n = 1;
      while (i + n < text.length && '0#?.,'.includes(text[i + n])) n++;
      const run = text.slice(i, i + n);
      // Punctuation without digit placeholders ("." or ", ") is text.
      if (/[0#?]/.test(run)) number(readPlaceholders(run));
      else literal(run);
      i += n;
      continue;
    }
    if (c === '%') throw new NumberFormatError('Percentages (%) aren’t supported: put a percent sign in double quotes ("%")');
    if (c === '@') throw new NumberFormatError('@ (text) belongs only in the fourth section: put it in double quotes ("@") to match an @');
    if ((c === 'E' || c === 'e') && /[+-]/.test(text[i + 1] ?? '')) throw new NumberFormatError('Scientific notation (E+) isn’t supported');
    if (LETTER.test(c)) throw new NumberFormatError(`"${c}" isn't a number code: put text in double quotes ("${c}") or write \\${c}`);
    if (/[1-9]/.test(c)) throw new NumberFormatError(`"${c}" isn't a digit placeholder (0, # or ?): put it in double quotes ("${c}") or write \\${c}`);
    if (/\s/.test(c)) parts.push({ type: 'space', text: c });
    else literal(c);
    i++;
  }
  return { parts, digits };
}

/** Parses a format; throws NumberFormatError when it isn't one Excel would accept, or can't be read back. */
export function parseNumberFormat(format: string): NumberFormat {
  const sections = splitSections(format);
  if (sections.length > 4) throw new NumberFormatError('A format has at most four sections (positive;negative;zero;text)');
  const positive = parseSection(sections[0], 'positive');
  if (!positive.digits) throw new NumberFormatError('Needs digit placeholders (0, # or ?) for the number, e.g. #,##0.00');
  let negative: NumberFormatSection | null = null;
  if (sections.length > 1) {
    negative = parseSection(sections[1], 'negative');
    if (!negative.digits) {
      throw new NumberFormatError(
        sections[1].trim()
          ? 'The negative section (after the ;) needs digit placeholders, e.g. (#,##0.00)'
          : 'The negative section (after the ;) is empty: write how negative amounts look, e.g. 0.00;(0.00)',
      );
    }
  }
  let zero: NumberFormatSection | null = null;
  if (sections.length > 2 && sections[2].trim()) zero = parseSection(sections[2], 'zero');
  // The text section (sections[3]) only formats text, which statements' amounts aren't: it is ignored.
  const result = { positive, negative, zero };
  if (negative && sectionSource(negative) === sectionSource(positive)) {
    throw new NumberFormatError('Negative amounts look the same as positive ones: write them differently, e.g. 0.00;(0.00) or 0.00;0.00 "CR"');
  }
  return result;
}

/** Why a format can't be used to read amounts; undefined when it can. */
export function numberFormatError(format: string): string | undefined {
  const f = format.trim();
  if (!f) return 'Enter a number format';
  if (f.length > MAX_NUMBER_FORMAT_LENGTH) return `At most ${MAX_NUMBER_FORMAT_LENGTH} characters`;
  try {
    parseNumberFormat(f);
  } catch (e) {
    return (e as Error).message;
  }
  return undefined;
}

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/**
 * The pattern of a section's digits. Groups: `int` (may hold thousands separators) and `frac`. At least one digit
 * is required, except in a zero section, where ? placeholders may show only spaces (Excel's Accounting format
 * writes zero as "-").
 */
function digitsSource(d: NumberPlaceholders, requireDigit: boolean): string {
  // Thousands separators are read whether or not the format has them; a statement may also have had them removed.
  const plain = d.minInt > 0 ? `\\d{${d.minInt},}` : '\\d*';
  let src = `${requireDigit ? '(?=\\.?\\d)' : ''}(?<int>\\d{1,3}(?:,\\d{3})+|${plain})`;
  if (d.decimal) {
    const max = d.maxFrac === Infinity ? '' : String(d.maxFrac);
    if (d.maxFrac === 0) src += '\\.?';
    else if (d.minFrac > 0) src += `\\.(?<frac>\\d{${d.minFrac},${max}})`;
    // "#.##" shows 5 as "5.", so the point may stand alone.
    else src += `(?:\\.(?<frac>\\d{0,${max}}))?`;
  }
  return src;
}

/** The pattern of a section, without anchors. Runs of spaces (with ? placeholders' padding) are one optional run. */
function sectionSource(s: NumberFormatSection, requireDigit = true): string {
  let src = '';
  let space = false;
  const addSpace = () => {
    if (!space) src += '\\s*';
    space = true;
  };
  for (const p of s.parts) {
    if (p.type === 'space') addSpace();
    else if (p.type === 'literal') {
      for (const c of p.text) {
        if (/\s/.test(c)) addSpace();
        else {
          src += escape(c);
          space = false;
        }
      }
    } else {
      if (p.digits.intSpaces) addSpace();
      src += digitsSource(p.digits, requireDigit);
      space = false;
      if (p.digits.fracSpaces) addSpace();
    }
  }
  return src;
}

interface CompiledNumberFormat {
  positive: RegExp;
  negative: RegExp | null;
  zero: RegExp | null;
}

const compiled = new Map<string, CompiledNumberFormat>();
const MAX_COMPILED = 256;

/** The patterns of a format's sections, anchored and matched ignoring case. Throws NumberFormatError on an invalid format. */
export function compileNumberFormat(format: string): CompiledNumberFormat {
  let c = compiled.get(format);
  if (c) return c;
  const f = parseNumberFormat(format);
  const re = (src: string) => new RegExp(`^${src}$`, 'i');
  c = {
    // With one section, negative amounts are the positive form with a leading "-".
    positive: re(f.negative ? sectionSource(f.positive) : `(?<minus>-\\s*)?${sectionSource(f.positive)}`),
    negative: f.negative ? re(sectionSource(f.negative)) : null,
    zero: f.zero ? re(sectionSource(f.zero, false)) : null,
  };
  if (compiled.size >= MAX_COMPILED) compiled.clear();
  compiled.set(format, c);
  return c;
}

const valueOf = (m: RegExpExecArray): number => {
  const int = (m.groups?.int ?? '').replace(/,/g, '') || '0';
  const frac = m.groups?.frac || '0';
  return Number(`${int}.${frac}`);
};

/**
 * The amount a cell holds in this format, negative when it is written as a negative amount; null when it holds
 * none. Throws NumberFormatError on an invalid format.
 */
export function readAmount(value: string, format: string): number | null {
  const s = value.trim();
  if (!s || s.length > MAX_AMOUNT_LENGTH) return null;
  const c = compileNumberFormat(format);
  let m = c.positive.exec(s);
  if (m) {
    const n = valueOf(m);
    return m.groups?.minus && n ? -n : n;
  }
  m = c.negative?.exec(s) ?? null;
  if (m) {
    const n = valueOf(m);
    return n ? -n : 0;
  }
  // The zero section may have digits (0.00) or not ("-"); either way it reads only zero.
  m = c.zero?.exec(s) ?? null;
  if (m && valueOf(m) === 0) return 0;
  return null;
}

/** The literal text of a format, without its codes (e.g. to check it against characters removed from a statement). */
export function numberFormatLiterals(format: string): string {
  try {
    const f = parseNumberFormat(format);
    return [f.positive, f.negative, f.zero]
      .flatMap((s) => s?.parts ?? [])
      .flatMap((p) => (p.type === 'literal' ? [p.text] : []))
      .join('');
  } catch {
    return format;
  }
}

/** A number written in a section, as Excel would show it (padding and fill left out). */
function writeSection(s: NumberFormatSection, n: number): string {
  return s.parts
    .map((p) => {
      if (p.type !== 'number') return p.text;
      const d = p.digits;
      const decimals = d.maxFrac === Infinity ? 2 : d.maxFrac;
      let [int, frac = ''] = n.toFixed(decimals).split('.');
      frac = frac.replace(/0+$/, '').padEnd(d.minFrac, '0');
      if (int === '0' && d.minInt === 0) int = '';
      int = int.padStart(d.minInt, '0');
      if (d.grouping) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      return d.decimal && (frac || d.maxFrac !== Infinity) ? `${int}.${frac}` : int;
    })
    .join('')
    .trim();
}

/**
 * A positive and a negative sample amount written in the format, to show what it reads: { positive: "1,234.50",
 * negative: "28.30 CR" }. Undefined for an invalid format.
 */
export function numberFormatExamples(format: string, positive = 1234.5, negative = 28.3): { positive: string; negative: string } | undefined {
  let f: NumberFormat;
  try {
    f = parseNumberFormat(format);
  } catch {
    return undefined;
  }
  return {
    positive: writeSection(f.positive, positive),
    negative: f.negative ? writeSection(f.negative, negative) : `-${writeSection(f.positive, negative)}`,
  };
}
