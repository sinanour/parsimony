import type { Db } from '../db';
import { convertLegacyDateFormat } from '../services/statements/legacy-date-format';

/*
 * Migration 010: date formats move from Python strptime codes ("%Y-%m-%d", "%b %d %Y") to Excel's ("yyyy-mm-dd",
 * "mmm dd yyyy"). Rewrites every stored date format: the CSV statement formats' `settings.dateFormats`, and the
 * PDF layouts' `spec.period.dateFormat` and `spec.transactions.dateFormat`.
 *
 * Careful by design:
 *  - A format is only rewritten when its Excel form compiles to exactly the same pattern as the Python one
 *    (convertLegacyDateFormat checks this), so every statement reads the same dates as before.
 *  - A format that can't be converted exactly (one that was never valid, or uses a combination Excel can't
 *    express, such as minutes with no hour next to them) is left as it was. It no longer validates, so the CSV
 *    parser skips it with a warning, as it already skipped invalid formats, and the PDF importer says the layout
 *    needs editing; the editors show the error, with the reason, until it's fixed.
 *  - Only those values change: the rest of each JSON document is kept as stored, and rows whose JSON can't be
 *    read are left alone. Formats without a "%" are taken as already converted, so running it again changes
 *    no data (it only reports the formats it still can't convert).
 *  - Every change, and every format left as it was, is recorded in the audit log ("Date formats converted"),
 *    with the old and new spelling. The server backs the database up before it runs any migration.
 */

/** A Python format: Excel formats never contain an unquoted %, and Python formats always do. */
const isLegacy = (f: unknown): f is string => typeof f === 'string' && f.includes('%');

interface Outcome {
  converted: string[];
  kept: string[];
}

function convert(value: string, where: string, outcome: Outcome): string {
  const c = convertLegacyDateFormat(value);
  if (c.ok) {
    outcome.converted.push(`${where}: "${value}" → "${c.format}"`);
    return c.format;
  }
  outcome.kept.push(`${where}: "${value}" was left as it was, since ${c.reason}; edit it to an Excel-style format`);
  return value;
}

function parseJson(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function migrateExcelDateFormats(db: Db): void {
  const outcome: Outcome = { converted: [], kept: [] };

  // CSV statement formats.
  for (const row of db.all<{ statement_format_idx: number; name: string; settings: string | null }>(
    'SELECT statement_format_idx, name, settings FROM statement_format WHERE settings IS NOT NULL ORDER BY statement_format_idx',
  )) {
    const settings = parseJson(row.settings);
    if (!settings || !Array.isArray(settings.dateFormats) || !settings.dateFormats.some(isLegacy)) continue;
    const before = JSON.stringify(settings.dateFormats);
    settings.dateFormats = settings.dateFormats.map((f: unknown) => (isLegacy(f) ? convert(f, `Statement format "${row.name}"`, outcome) : f));
    if (JSON.stringify(settings.dateFormats) === before) continue;
    db.run('UPDATE statement_format SET settings = ? WHERE statement_format_idx = ?', [JSON.stringify(settings), row.statement_format_idx]);
  }

  // PDF layouts. updated_at is kept: the layout reads statements exactly as it did.
  for (const row of db.all<{ layout_key: string; name: string; spec: string }>('SELECT layout_key, name, spec FROM pdf_layout ORDER BY layout_key')) {
    const spec = parseJson(row.spec);
    if (!spec) continue;
    let changed = false;
    for (const [key, what] of [
      ['period', 'statement period date format'],
      ['transactions', 'transaction date format'],
    ] as const) {
      const section = spec[key];
      if (isObject(section) && isLegacy(section.dateFormat)) {
        const converted = convert(section.dateFormat, `PDF layout "${row.name}", ${what}`, outcome);
        changed ||= converted !== section.dateFormat;
        section.dateFormat = converted;
      }
    }
    if (changed) db.run('UPDATE pdf_layout SET spec = ? WHERE layout_key = ?', [JSON.stringify(spec), row.layout_key]);
  }

  if (!outcome.converted.length && !outcome.kept.length) return;
  const details = [
    `Date formats now use Excel-style codes (yyyy-mm-dd) instead of Python-style codes (%Y-%m-%d).`,
    ...(outcome.kept.length ? [`Not converted (${outcome.kept.length}):`, ...outcome.kept] : []),
    ...(outcome.converted.length ? [`Converted (${outcome.converted.length}):`, ...outcome.converted] : []),
  ].join('\n');
  db.run("INSERT INTO audit_log (action, details, ip) VALUES ('migration.date_formats', ?, 'migration')", [details]);
  if (outcome.kept.length) {
    console.warn(`Some date formats could not be converted to Excel-style formats and need editing:\n  ${outcome.kept.join('\n  ')}`);
  }
}
