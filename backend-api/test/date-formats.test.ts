import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../src/db';
import { listMigrations, migrate } from '../src/migrations';
import { migrateExcelDateFormats } from '../src/migrations/010_excel_date_formats';
import { compileLegacyDateFormat, convertLegacyDateFormat } from '../src/services/statements/legacy-date-format';
import {
  compileDateFormat,
  dateFormatError,
  dateFormatLiterals,
  formatExample,
  hasYear,
  parseDate,
  parseDateFormat,
  withoutYear,
} from '../../shared/date-format';

const fields = (f: string) => parseDateFormat(f).flatMap((p) => (p.type === 'code' ? [p.field] : []));

describe('Excel date formats', () => {
  test('codes, as Excel reads them', () => {
    assert.deepEqual(fields('yyyy-mm-dd'), ['year4', 'month', 'day']);
    assert.deepEqual(fields('d/m/yy'), ['day', 'month', 'year2']);
    assert.deepEqual(fields('dddd, mmmm d, yyyy'), ['weekdayName', 'monthName', 'day', 'year4']);
    assert.deepEqual(fields('ddd mmm'), ['weekdayAbbr', 'monthAbbr']);
    // Case doesn't matter; y and yyy are Excel's spellings of yy and yyyy.
    assert.deepEqual(fields('YYYY-MM-DD'), ['year4', 'month', 'day']);
    assert.deepEqual(fields('y yyy'), ['year2', 'year4']);
    // m after an hour, or before seconds, is minutes (literals may sit between); elsewhere, the month.
    assert.deepEqual(fields('m/d/yyyy h:mm'), ['month', 'day', 'year4', 'hour', 'minute']);
    assert.deepEqual(fields('mm:ss'), ['minute', 'second']);
    assert.deepEqual(fields('hh:mm:ss AM/PM'), ['hour', 'minute', 'second', 'ampm']);
    assert.deepEqual(fields('h A/P'), ['hour', 'ampm']);
  });

  test('literal text: quoted, escaped, or punctuation', () => {
    assert.deepEqual(parseDate('Date: 2026-01-05', '"Date:" yyyy-mm-dd'), { year: 2026, month: 1, day: 5 });
    assert.deepEqual(parseDate('2026-01-05T10:00', 'yyyy-mm-dd\\Thh:mm'), { year: 2026, month: 1, day: 5 });
    assert.deepEqual(parseDate('(05.01.2026)', '(dd.mm.yyyy)'), { year: 2026, month: 1, day: 5 });
    assert.deepEqual(parseDate('5 de enero de 2026', 'd "de" mmmm "de" yyyy'), null, 'month names are English');
    assert.deepEqual(parseDate('5 de January de 2026', 'd "de" mmmm "de" yyyy'), { year: 2026, month: 1, day: 5 });
    assert.deepEqual(parseDate('2026"01', 'yyyy\\"mm'), { year: 2026, month: 1, day: 1 });
    assert.deepEqual(dateFormatLiterals('"Date:" yyyy-mm-dd\\T'), 'Date: --T');
  });

  test('d and dd (m and mm) both read one or two digits, as strptime did', () => {
    for (const f of ['d/m/yyyy', 'dd/mm/yyyy']) {
      assert.deepEqual(parseDate('5/1/2026', f), { year: 2026, month: 1, day: 5 }, f);
      assert.deepEqual(parseDate('05/01/2026', f), { year: 2026, month: 1, day: 5 }, f);
    }
    assert.deepEqual(parseDate('01/05/68', 'mm/dd/yy'), { year: 2068, month: 1, day: 5 });
    assert.deepEqual(parseDate('01/05/69', 'mm/dd/yy'), { year: 1969, month: 1, day: 5 });
  });

  test('invalid formats say why', () => {
    const cases: [string, RegExp][] = [
      ['%Y-%m-%d', /not Python-style codes/],
      ['yyyy-mm-dd q', /"q" isn't a date code: put text in double quotes/],
      ['yyyy0mm', /"0" has another meaning/],
      ['[Red]yyyy', /"\[" has another meaning/],
      ['yyyy;mm', /";" has another meaning/],
      ['"yyyy', /no closing "/],
      ['yyyy\\', /must be followed/],
      ['mmmmm yyyy', /first letter/],
      ['ddddd', /"ddddd" isn't a date code/],
      ['yyyyy', /"yyyyy" isn't a date code/],
      ['hhh', /"hhh" isn't a date code/],
      ['dd-mm-dd', /The day \(d\) appears twice/],
    ];
    for (const [f, re] of cases) assert.match(dateFormatError(f) ?? '', re, f);
    assert.equal(dateFormatError(''), 'Enter a date format');
    assert.match(dateFormatError('hh:mm')!, /at least a day/);
    assert.match(dateFormatError('mmm yyyy', 'dayAndMonth')!, /Needs a day/);
    assert.match(dateFormatError('mmm d', 'dayMonthAndYear')!, /Needs a year/);
    assert.equal(dateFormatError('mmm d, yyyy', 'dayMonthAndYear'), undefined);
    // A % inside quotes is text, not an old-style code.
    assert.equal(dateFormatError('yyyy"%d"mm'), undefined);
  });

  test('withoutYear and hasYear', () => {
    assert.equal(withoutYear('mmm d yyyy'), 'mmm d');
    assert.equal(withoutYear('yyyy-mm-dd'), 'mm-dd');
    assert.equal(withoutYear('mmm d, yyyy'), 'mmm d,');
    assert.equal(withoutYear('dd.mm.yy'), 'dd.mm');
    assert.equal(withoutYear('"From" mmm d yyyy'), '"From" mmm d');
    assert.equal(withoutYear('mmm d'), 'mmm d');
    assert.ok(hasYear('d/m/yy'));
    assert.ok(!hasYear('d mmm'));
    assert.ok(!hasYear('not valid %Y'));
    // A year appended to a format without one reads the same dates as the format with it.
    assert.deepEqual(parseDate('Jan 5 2026', `${withoutYear('mmm d, yyyy')} yyyy`), null, 'the comma stays');
    assert.deepEqual(parseDate('Jan 5, 2026', `${withoutYear('mmm d, yyyy')} yyyy`), { year: 2026, month: 1, day: 5 });
  });

  test('examples show what a format reads', () => {
    assert.equal(formatExample('yyyy-mm-dd'), '2026-09-23');
    assert.equal(formatExample('mmm d, yyyy'), 'Sep 23, 2026');
    assert.equal(formatExample('dddd d mmmm yy'), 'Wednesday 23 September 26');
    assert.equal(formatExample('m/d/yyyy h:mm AM/PM'), '9/23/2026 2:05 PM');
    assert.equal(formatExample('hh:mm:ss a/p'), '02:05:09 p');
    assert.equal(formatExample('"Date:" dd\\.mm'), 'Date: 23.09');
    assert.equal(formatExample('%Y'), undefined);
  });
});

describe('Python-style formats', () => {
  /** Every Python format the app ever shipped (seeded statement formats, layouts, analyzer), and more. */
  const shipped = [
    '%Y%m%d', '%Y-%m-%d', '%m/%d/%Y', '%d-%b-%Y', '%b-%d-%Y', '%B %d %Y', '%b %d %Y', '%d %b', '%b %d',
    '%Y/%m/%d', '%d/%m/%Y', '%m/%d/%y', '%d/%m/%y', '%d.%m.%Y', '%m-%d-%Y', '%d %b %Y', '%d %B %Y', '%d %b %y',
    '%b %d %y', '%d-%b-%y', '%d %B %y', '%B %d %y', '%B %d', '%d %B', '%m/%d', '%d/%m', '%b %d, %Y',
  ];
  const expected: Record<string, string> = {
    '%Y%m%d': 'yyyymmdd',
    '%d-%b-%Y': 'dd-mmm-yyyy',
    '%B %d %Y': 'mmmm dd yyyy',
    '%b %d, %Y': 'mmm dd, yyyy',
    '%m/%d/%y': 'mm/dd/yy',
    '%Y-%m-%d %H:%M:%S': 'yyyy-mm-dd hh:mm:ss',
    '%a, %B %d, %Y %I:%M:%S %p': 'ddd, mmmm dd, yyyy hh:mm:ss AM/PM',
    '%A %d %b': 'dddd dd mmm',
    '%Y%%%m': 'yyyy"%"mm',
    '%Y-%m-%dT%H:%M': 'yyyy-mm-dd"T"hh:mm',
    'Date: %d/%m/%Y': '"Date": dd/mm/yyyy',
    '%d"%m': 'dd\\"mm',
    '%d\\%m': 'dd"\\"mm',
    '%d%a %b': 'dd""ddd mmm',
    '%m%b%Y': 'mm""mmmyyyy',
    '%y%Y %d %b': 'yy""yyyy dd mmm',
    '%d  %b\t%Y': 'dd  mmm\tyyyy',
  };

  test('convert to Excel formats that compile to the very same pattern', () => {
    for (const f of [...shipped, ...Object.keys(expected)]) {
      const c = convertLegacyDateFormat(f);
      assert.ok(c.ok, `${f}: ${!c.ok && c.reason}`);
      if (expected[f]) assert.equal(c.format, expected[f], f);
      assert.equal(compileDateFormat(c.format).source, compileLegacyDateFormat(f).source, f);
    }
  });

  test('read the same dates after conversion', () => {
    const values = ['20260105', '2026-01-05', '01/05/2026', '05-Jan-2026', 'JAN-05-2026', 'January 5 2026', 'Jan 5 2026', '5 Jan', 'Jan 05',
      '2026/1/5', '31/12/2026', '12/31/99', '5.1.2026', '1-5-2026', '05 January 26', 'Jan 5, 2026', '2026-02-30', ' 5 Jan', '5  Jan', 'Sept 5'];
    for (const f of shipped) {
      const excel = (convertLegacyDateFormat(f) as { format: string }).format;
      for (const v of values) {
        const before = compileLegacyDateFormat(f).exec(v);
        const after = compileDateFormat(excel).exec(v);
        assert.deepEqual([after?.[0], { ...after?.groups }], [before?.[0], { ...before?.groups }], `${f} → ${excel} / ${v}`);
      }
    }
  });

  test('are left alone when no Excel format reads exactly the same', () => {
    const cases: [string, RegExp][] = [
      ['%Q', /never a valid format/],
      ['%d %d', /never a valid format/],
      ['%Y-%m-%d %M', /would read different dates|isn't a valid Excel format/], // minutes with no hour: Excel reads a month
      ['%I:%M', /would read different dates/], // a 12-hour clock without AM/PM
      ['%H:%M %p', /would read different dates/], // a 24-hour clock with AM/PM
      ['%H %I', /isn't a valid Excel format/], // Excel has one hour
    ];
    for (const [f, re] of cases) {
      const c = convertLegacyDateFormat(f);
      assert.ok(!c.ok, f);
      assert.match(c.reason, re, f);
    }
  });
});

describe('migration 010: Excel date formats', () => {
  /** A database migrated up to 009, with statement formats and layouts as users could have saved them. */
  function before010() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsimony-dates-'));
    const db = new Db(path.join(dir, 'db.sqlite'));
    db.raw.exec(`CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`);
    for (const m of listMigrations().filter((m) => m.id < '010')) {
      db.raw.exec(fs.readFileSync(m.file!, 'utf8'));
      db.run('INSERT INTO schema_migrations (id) VALUES (?)', [m.id]);
    }
    const settings = (dateFormats: unknown) =>
      JSON.stringify({ headerRows: 1, columnCount: 3, columns: { date: 0, description: 1, debit: 2, credit: 2, account: null, cheque: null }, headerNames: null, dateFormats, extra: { kept: true } });
    db.run("INSERT INTO statement_format (name, file_name_pattern, file_type, parser, settings) VALUES ('Mixed', 'mixed', 'csv', 'card', ?)", [
      settings(['%d/%m/%Y', '%Q', '%Y-%m-%dT%H:%M', '%I:%M']),
    ]);
    db.run("INSERT INTO statement_format (name, file_name_pattern, file_type, parser, settings) VALUES ('Broken JSON', 'broken', 'csv', 'card', ?)", ['{not json']);
    db.run("INSERT INTO statement_format (name, file_name_pattern, file_type, parser, settings) VALUES ('Odd', 'odd', 'csv', 'card', ?)", [settings('%Y-%m-%d')]);
    const spec = JSON.parse(db.scalar<string>("SELECT spec FROM pdf_layout WHERE layout_key = 'rbc-visa-statement'")!);
    spec.period.dateFormat = '%b %d, %Y';
    spec.transactions.dateFormat = '%d %b';
    db.run("INSERT INTO pdf_layout (layout_key, name, spec, updated_at) VALUES ('custom', 'Custom bank', ?, '2026-01-01T00:00:00.000Z')", [JSON.stringify(spec)]);
    return { db, dir };
  }
  const settingsOf = (db: Db, name: string) => db.scalar<string>('SELECT settings FROM statement_format WHERE name = ?', [name])!;
  const specOf = (db: Db, key: string) => JSON.parse(db.scalar<string>('SELECT spec FROM pdf_layout WHERE layout_key = ?', [key])!);

  test('converts every stored format exactly, and leaves the rest of the data as it was', () => {
    const { db, dir } = before010();
    const layoutsBefore = db.all<{ layout_key: string; spec: string }>('SELECT layout_key, spec FROM pdf_layout ORDER BY layout_key');
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (m: string) => void warnings.push(m);
    try {
      assert.deepEqual(migrate(db), ['010_excel_date_formats']);
    } finally {
      console.warn = warn;
    }

    // Seeded CSV formats.
    const seeded = Object.fromEntries(
      db.all<{ name: string; settings: string }>("SELECT name, settings FROM statement_format WHERE file_type = 'csv' AND name NOT IN ('Mixed', 'Broken JSON', 'Odd')").map((r) => [r.name, JSON.parse(r.settings).dateFormats]),
    );
    assert.deepEqual(seeded['BMO Mastercard'], ['yyyymmdd']);
    assert.deepEqual(seeded['American Express'], ['mm/dd/yyyy']);
    assert.deepEqual(seeded['Coast Capital'], ['dd-mmm-yyyy', 'mmm-dd-yyyy', 'yyyy-mm-dd']);
    for (const formats of Object.values(seeded)) for (const f of formats as string[]) if (!f.includes('%')) assert.equal(dateFormatError(f), undefined, f);

    // A user's formats: converted where exact, left as they were otherwise; other keys untouched.
    const mixed = JSON.parse(settingsOf(db, 'Mixed'));
    assert.deepEqual(mixed.dateFormats, ['dd/mm/yyyy', '%Q', 'yyyy-mm-dd"T"hh:mm', '%I:%M']);
    assert.deepEqual(mixed.extra, { kept: true });
    assert.equal(settingsOf(db, 'Broken JSON'), '{not json');
    assert.equal(JSON.parse(settingsOf(db, 'Odd')).dateFormats, '%Y-%m-%d', 'not a list: left alone');

    // Seeded and custom PDF layouts: only the date formats change, and updated_at is kept.
    assert.equal(specOf(db, 'rbc-bank-statement').period.dateFormat, 'mmmm dd yyyy');
    assert.equal(specOf(db, 'rbc-bank-statement').transactions.dateFormat, 'dd mmm');
    assert.equal(specOf(db, 'rbc-visa-statement').period.dateFormat, 'mmm dd yyyy');
    assert.equal(specOf(db, 'rbc-visa-statement').transactions.dateFormat, 'mmm dd');
    assert.equal(specOf(db, 'custom').period.dateFormat, 'mmm dd, yyyy');
    for (const before of layoutsBefore) {
      const after = specOf(db, before.layout_key);
      const old = JSON.parse(before.spec);
      assert.deepEqual({ ...after, period: { ...after.period, dateFormat: 0 }, transactions: { ...after.transactions, dateFormat: 0 } }, {
        ...old,
        period: { ...old.period, dateFormat: 0 },
        transactions: { ...old.transactions, dateFormat: 0 },
      });
    }
    assert.equal(db.scalar("SELECT updated_at FROM pdf_layout WHERE layout_key = 'custom'"), '2026-01-01T00:00:00.000Z');

    // Recorded in the audit log, and the formats left as they were are reported.
    const details = db.scalar<string>("SELECT details FROM audit_log WHERE action = 'migration.date_formats'")!;
    assert.match(details, /Not converted \(2\):/);
    assert.match(details, /Statement format "Mixed": "%Q" was left as it was, since it was never a valid format/);
    assert.match(details, /Statement format "Mixed": "%I:%M" was left as it was/);
    assert.match(details, /Statement format "Mixed": "%d\/%m\/%Y" → "dd\/mm\/yyyy"/);
    assert.match(details, /PDF layout "Custom bank", statement period date format: "%b %d, %Y" → "mmm dd, yyyy"/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /%I:%M/);

    // Running it again changes no data; it only reports the formats it still can't convert.
    const snapshot = () => JSON.stringify([db.all('SELECT * FROM statement_format ORDER BY 1'), db.all('SELECT * FROM pdf_layout ORDER BY 1')]);
    const done = snapshot();
    db.tx(() => migrateExcelDateFormats(db));
    assert.equal(snapshot(), done);
    const again = db.scalar<string>("SELECT details FROM audit_log WHERE action = 'migration.date_formats' ORDER BY audit_idx DESC LIMIT 1")!;
    assert.match(again, /Not converted \(2\):/);
    assert.doesNotMatch(again, /Converted/);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a fresh database ends up with Excel formats only', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsimony-dates-'));
    const db = new Db(path.join(dir, 'db.sqlite'));
    migrate(db);
    const all = [
      ...db.all<{ settings: string }>('SELECT settings FROM statement_format WHERE settings IS NOT NULL').flatMap((r) => JSON.parse(r.settings).dateFormats as string[]),
      ...db.all<{ spec: string }>('SELECT spec FROM pdf_layout').flatMap((r) => {
        const s = JSON.parse(r.spec);
        return [s.period?.dateFormat, s.transactions.dateFormat].filter(Boolean);
      }),
    ];
    assert.ok(all.length > 10);
    for (const f of all) assert.equal(dateFormatError(f), undefined, f);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
