import { dateFormatLiterals } from './date-format';
import { numberFormatLiterals } from './number-format';
import type { PdfLayoutSpec } from './types';

/*
 * Checks on PDF layout metadata shared by the editor (shown as you type) and the server (validation, and
 * warnings when a statement is read), so both say the same thing.
 */

/** Placeholders of an account number format: a digit, a letter or digit. `*` (other text) may only open or close it. */
const DIGIT = '#';
const ALNUM = '?';
const OTHER = '*';
/** Placeholders a format needs at least, so it can't match ordinary words or amounts. */
export const MIN_ACCOUNT_PLACEHOLDERS = 4;
export const MAX_ACCOUNT_FORMAT_LENGTH = 100;

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** Why an account number format can't be used; undefined when it can. */
export function accountNumberFormatError(format: string): string | undefined {
  const f = format.trim();
  if (!f) return 'Enter the account number format';
  if (f.length > MAX_ACCOUNT_FORMAT_LENGTH) return `At most ${MAX_ACCOUNT_FORMAT_LENGTH} characters`;
  const core = f.replace(/^\*\s*/, '').replace(/\s*\*$/, '');
  if (core.includes(OTHER)) return 'Use * only at the start or the end';
  const placeholders = [...core].filter((c) => c === DIGIT || c === ALNUM).length;
  if (placeholders < MIN_ACCOUNT_PLACEHOLDERS) return `Needs at least ${MIN_ACCOUNT_PLACEHOLDERS} placeholders (# for a digit, ? for a letter or digit)`;
  return undefined;
}

/**
 * The pattern of an account number format (see PdfAccountSections), for a whole cell. Group 1 is the account
 * number itself, without the text `*` stands for. Assumes the format is valid (accountNumberFormatError).
 */
export function accountNumberPattern(format: string): RegExp {
  const f = format.trim();
  const lead = f.startsWith(OTHER);
  const trail = f.length > 1 && f.endsWith(OTHER);
  const core = f.replace(/^\*\s*/, '').replace(/\s*\*$/, '');
  let src = '';
  for (const c of core) {
    if (c === DIGIT) src += '\\d';
    else if (c === ALNUM) src += '[a-z0-9]';
    else if (/\s/.test(c)) src += src.endsWith('\\s*') ? '' : '\\s*';
    else src += escape(c);
  }
  // Other text must not run into the number ("No12345" isn't "12345").
  return new RegExp(`^${lead ? '.*?(?<![a-z0-9])' : ''}(${src})${trail ? '(?![a-z0-9]).*' : ''}$`, 'i');
}

/** The account number in a cell, as printed (runs of spaces as one); null when the cell isn't one. */
export function readAccountNumber(pattern: RegExp, cell: string): string | null {
  const m = pattern.exec(cell.trim());
  return m ? m[1].replace(/\s+/g, ' ').trim() : null;
}

export interface StrippedCharacterIssue {
  /** Error path of the value, as the server reports them (e.g. "spec.period.dateFormat", "spec.fields.0.labels"). */
  path: string;
  /** What the value is, for messages: "The statement period's date format". */
  what: string;
  /** The removed characters the value contains. */
  characters: string[];
}

/** Characters of `stripCharacters` in `value`, ignoring the parts `placeholders` matches (format placeholders). */
function strippedIn(value: string, strip: string, placeholders?: RegExp): string[] {
  const text = placeholders ? value.replace(placeholders, '') : value;
  return [...new Set([...strip].filter((c) => text.includes(c)))];
}

/**
 * Texts the layout looks for in the statement that contain a character "Characters to remove" takes out of the
 * statement first. They can never match: the statement's text no longer has that character.
 */
export function strippedCharacterIssues(spec: PdfLayoutSpec): StrippedCharacterIssue[] {
  const strip = spec.stripCharacters;
  if (!strip) return [];
  const issues: StrippedCharacterIssue[] = [];
  const check = (path: string, what: string, value: string, placeholders?: RegExp) => {
    const characters = strippedIn(value, strip, placeholders);
    if (characters.length) issues.push({ path, what, characters });
  };
  if (spec.period) {
    const { prefix, separator } = spec.period;
    check('spec.period.prefix', separator === null ? 'The text before the statement’s end date' : 'The text before the period’s dates', prefix);
    if (separator !== null) check('spec.period.separator', 'The word between the period’s dates', separator);
    // Only a date format's literal text is looked for as written; its codes (mmm, yyyy) aren't.
    check('spec.period.dateFormat', 'The statement period’s date format', dateFormatLiterals(spec.period.dateFormat));
  }
  check('spec.transactions.dateFormat', 'The transaction date format', dateFormatLiterals(spec.transactions.dateFormat));
  // Likewise only the text of an amount format: a thousands separator in it is read whether or not it was removed.
  const amountFormat = spec.transactions.amountFormat;
  if (amountFormat) check('spec.transactions.amountFormat', 'The amount format', numberFormatLiterals(amountFormat));
  spec.fields.forEach((f, i) => check(`spec.fields.${i}.labels`, `The labels of field rule ${i + 1}`, f.labels.join('\n')));
  if (spec.accountSections) check('spec.accountSections.numberFormat', 'The account number format', spec.accountSections.numberFormat, /[#?*]/g);
  return issues;
}

const quoted = (chars: string[]) => chars.map((c) => `“${c}”`).join(' and ');

/** The issue for a field in the editor: what to do about it. */
export function strippedCharacterHint(characters: string[]): string {
  return `Contains ${quoted(characters)}, which “Characters to remove” takes out of the statement first, so this can’t match. Remove ${characters.length > 1 ? 'them' : 'it'} here, or from the characters to remove.`;
}

/** The issue as a warning on a statement read with the layout. */
export function strippedCharacterWarning(fileName: string, issue: StrippedCharacterIssue): string {
  return `${fileName}: ${issue.what} contains ${quoted(issue.characters)}, but the layout removes ${issue.characters.length > 1 ? 'those characters' : 'that character'} from the statement first (Characters to remove), so it can’t match.`;
}
