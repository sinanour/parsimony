/*
 * What the profit and loss report covers (SPEC G5a): a fiscal period, which moves with the date, or fixed dates.
 * The web page keeps it in the URL, so what is read back can be anything.
 */
import { PNL_PERIODS, type PnlRange } from './types';

/** Whether `s` is a real calendar date in ISO 8601 format (`YYYY-MM-DD`). */
export function isIsoDate(s: string): boolean {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  return !Number.isNaN(t) && new Date(t).toISOString().startsWith(s);
}

/** What is wrong with a date range as entered, or null when the report can be run for it. */
export function dateRangeError(startDate: string, endDate: string): string | null {
  if (!startDate || !endDate) return 'Choose a start and end date.';
  if (!isIsoDate(startDate) || !isIsoDate(endDate)) return 'Enter valid dates, as YYYY-MM-DD.';
  if (endDate < startDate) return 'The end date must not be before the start date.';
  return null;
}

/** The range in the page's URL parameters. Dates win over a period; anything invalid gives the default period. */
export function readPnlRange({ period, from, to }: { period?: string; from?: string; to?: string }): PnlRange {
  if (from && to && !dateRangeError(from, to)) return { startDate: from, endDate: to };
  return PNL_PERIODS.find((p) => p === period) ?? PNL_PERIODS[0];
}

/** The URL parameters for a range; those it doesn't use are undefined, which removes them. */
export function writePnlRange(range: PnlRange): { period?: string; from?: string; to?: string } {
  return typeof range === 'string' ? { period: range, from: undefined, to: undefined } : { period: undefined, from: range.startDate, to: range.endDate };
}
