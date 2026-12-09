// Small, exact ports of the Python behaviours the statement parsers were written against, so the
// TypeScript parsers accept and reject the same input as the original statement_parser.py.

import type { CalendarDate } from '../../../../shared/date-format';

// Dates are read with Excel-style date formats (shared/date-format.ts).

export const isoDate = (d: CalendarDate) => `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;

const PY_FLOAT = /^[+-]?(?:\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?|\.\d+(?:_\d+)*)(?:e[+-]?\d+(?:_\d+)*)?$/i;

/** `float(value)` for decimal input, or null where Python would raise. (inf/nan are rejected.) */
export function pyFloat(value: string | undefined): number | null {
  if (value === undefined) return null;
  const s = value.trim();
  return PY_FLOAT.test(s) ? Number(s.replace(/_/g, '')) : null;
}

/** `string.capwords(s)`: collapse whitespace and capitalize each word. */
export function capwords(s: string): string {
  return s
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      const [first, ...rest] = [...w];
      return first.toUpperCase() + rest.join('').toLowerCase();
    })
    .join(' ');
}

/** `str.splitlines()` (without the trailing empty line a final newline would leave). */
export function splitlines(s: string): string[] {
  const lines = s.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}
