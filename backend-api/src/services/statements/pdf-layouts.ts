import { z } from 'zod';
import type { Db } from '../../db';
import { badRequest, conflict, notFound } from '../../http';
import type { PdfLayout, PdfLayoutInput, PdfLayoutSpec } from '../../../../shared/types';
import { accountNumberFormatError } from '../../../../shared/pdf-layout-checks';
import { hasYear, MAX_DATE_FORMAT_LENGTH } from '../../../../shared/date-format';
import { MAX_NUMBER_FORMAT_LENGTH, numberFormatError } from '../../../../shared/number-format';
import { dateFormatIssue } from './legacy-date-format';

/**
 * PDF layouts: the parsing metadata for one family of PDF statements, stored in `pdf_layout` and read by the
 * generic engine (pdf-engine.ts). Statement formats reference a layout by its key.
 */

export const LAYOUT_LIMITS = { name: 200, description: 1_000, label: 200, labels: 10, rules: 20, stops: 30, keyLength: 60 } as const;

/** An Excel-style date format the engine can use: it's valid, and has a day and a month (and a year, when `withYear`). */
const dateFormat = (withYear: boolean) =>
  z
    .string()
    .trim()
    .min(1, 'is required')
    .max(MAX_DATE_FORMAT_LENGTH)
    .superRefine((f, ctx) => {
      const message = dateFormatIssue(f, withYear ? 'dayMonthAndYear' : 'dayAndMonth');
      if (message) ctx.addIssue({ code: 'custom', message });
    });

const column = z.number().int().min(0).max(LAYOUT_LIMITS.stops);
const stops = z
  .array(z.number().finite().min(0).max(10_000))
  .max(LAYOUT_LIMITS.stops)
  .refine((s) => s.every((x, i) => i === 0 || x > s[i - 1]), 'Column boundaries must increase from left to right');
const text = (min: number) =>
  z
    .string()
    .max(LAYOUT_LIMITS.label)
    .refine((s) => s.trim().length >= min, min ? 'is required' : '');

const fieldRule = z
  .object({
    field: z.enum(['accountNumber', 'totalDebits', 'totalCredits', 'totals']),
    // Label texts are compared as written (a trailing space can matter: "total deposits ").
    labels: z.array(text(1)).min(1, 'Add at least one label').max(LAYOUT_LIMITS.labels),
    match: z.enum(['startsWith', 'endsWith', 'equals', 'contains']),
    labelSource: z.enum(['previousCell', 'allBefore']),
    caseSensitive: z.boolean(),
    ignoreSign: z.boolean(),
    combine: z.enum(['set', 'add']),
  })
  .refine((r) => !(r.field === 'accountNumber' && r.combine === 'add'), { message: 'An account number can only be set', path: ['combine'] });

const specSchema = z
  .object({
    kind: z.enum(['bank', 'card']),
    grid: z.object({ oddPages: stops, evenPages: stops, rowSnap: z.number().min(0.5).max(50) }),
    stripCharacters: z
      .string()
      .max(20)
      .refine((s) => !/[\s\d]/.test(s), 'Digits and spaces can’t be stripped'),
    period: z
      .object({
        prefix: text(0),
        // Null: the statement only prints the end of its period.
        separator: text(1).nullable(),
        dateFormat: dateFormat(true),
      })
      .refine((p) => p.separator !== null || p.prefix.trim(), { message: 'is required when statements only show the end date', path: ['prefix'] })
      .nullable(),
    fields: z.array(fieldRule).max(LAYOUT_LIMITS.rules),
    transactions: z.object({
      dateColumn: column,
      dateFormat: dateFormat(false),
      descriptionColumn: column,
      amounts: z.discriminatedUnion('style', [
        z.object({ style: z.literal('split'), debitColumn: column, creditColumn: column }),
        z.object({ style: z.literal('signed'), column, positive: z.enum(['debit', 'credit']) }),
      ]),
      amountFormat: z
        .string()
        .trim()
        .max(MAX_NUMBER_FORMAT_LENGTH)
        .superRefine((f, ctx) => {
          const message = numberFormatError(f);
          if (message) ctx.addIssue({ code: 'custom', message });
        })
        .nullable()
        .optional(),
      rowStyle: z.enum(['everyRow', 'dayGroups']),
      descriptionAfterAmount: z.boolean().optional(),
      splitMergedDates: z.boolean(),
    }),
    accountSections: z
      .object({
        numberFormat: z
          .string()
          .superRefine((f, ctx) => {
            const message = accountNumberFormatError(f);
            if (message) ctx.addIssue({ code: 'custom', message });
          })
          .transform((f) => f.trim()),
      })
      .nullable()
      .optional(),
  })
  .superRefine((s, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const t = s.transactions;
    // Every page must have every column the transactions use.
    const cells = Math.min(s.grid.oddPages.length, s.grid.evenPages.length) + 1;
    const used: [string[], number][] = [
      [['transactions', 'dateColumn'], t.dateColumn],
      [['transactions', 'descriptionColumn'], t.descriptionColumn],
      ...(t.amounts.style === 'split'
        ? ([
            [['transactions', 'amounts', 'debitColumn'], t.amounts.debitColumn],
            [['transactions', 'amounts', 'creditColumn'], t.amounts.creditColumn],
          ] as [string[], number][])
        : ([[['transactions', 'amounts', 'column'], t.amounts.column]] as [string[], number][])),
    ];
    const seen = new Map<number, string>();
    for (const [path, c] of used) {
      if (c >= cells) issue(path, `is past the last column (pages have ${cells})`);
      else if (seen.has(c)) issue(path, 'is already used for another value');
      seen.set(c, path.at(-1)!);
    }
    if (!s.period && !hasYear(t.dateFormat)) issue(['period'], 'Transaction dates have no year, so the layout needs the statement period to date them');
    if (t.descriptionAfterAmount && t.rowStyle !== 'everyRow') {
      issue(['transactions', 'descriptionAfterAmount'], 'Only for statements where every transaction has its own date');
    }
    if (t.splitMergedDates && t.dateColumn >= t.descriptionColumn) issue(['transactions', 'splitMergedDates'], 'Needs the date column before the description');
    if (t.amounts.style !== 'split') {
      s.fields.forEach((f, i) => {
        if (f.field === 'totals') issue(['fields', i, 'field'], 'Needs separate debit and credit columns, which the two totals are read from');
      });
    }
    if (s.accountSections && s.kind !== 'bank') issue(['accountSections'], 'Only bank statements can hold several accounts');
  });

export const pdfLayoutSpec = specSchema;

export const pdfLayoutInput = z.object({
  name: z.string().trim().min(1, 'is required').max(LAYOUT_LIMITS.name),
  description: z.string().trim().max(LAYOUT_LIMITS.description).default(''),
  spec: specSchema,
});

interface Row {
  layout_key: string;
  name: string;
  description: string;
  spec: string;
  updated_at: string;
}

function usage(db: Db): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of db.all<{ pdf_layout: string; name: string }>("SELECT pdf_layout, name FROM statement_format WHERE file_type = 'pdf' ORDER BY lower(name)")) {
    out.set(r.pdf_layout, [...(out.get(r.pdf_layout) ?? []), r.name]);
  }
  return out;
}

const fromRow = (r: Row, used: Map<string, string[]>): PdfLayout => ({
  id: r.layout_key,
  name: r.name,
  description: r.description,
  spec: JSON.parse(r.spec) as PdfLayoutSpec,
  usedBy: used.get(r.layout_key) ?? [],
  updatedAt: r.updated_at,
});

export function listLayouts(db: Db): PdfLayout[] {
  const used = usage(db);
  return db.all<Row>('SELECT * FROM pdf_layout ORDER BY lower(name)').map((r) => fromRow(r, used));
}

/** The layout with this key, or undefined. */
export function findLayout(db: Db, key: string): PdfLayout | undefined {
  const r = db.get<Row>('SELECT * FROM pdf_layout WHERE layout_key = ?', [key]);
  return r && fromRow(r, usage(db));
}

export function getLayout(db: Db, key: string): PdfLayout {
  const layout = findLayout(db, key);
  if (!layout) throw notFound('PDF layout');
  return layout;
}

function assertNameFree(db: Db, name: string, key?: string) {
  const clash = db.get('SELECT 1 FROM pdf_layout WHERE lower(trim(name)) = lower(?) AND layout_key IS NOT ?', [name, key ?? null]);
  if (clash) throw conflict(`A PDF layout named "${name}" already exists.`);
}

/** A new, unused key from the name: "Example Bank Visa" → "example-bank-visa" (then "-2", "-3", …). */
function newKey(db: Db, name: string): string {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, LAYOUT_LIMITS.keyLength - 4)
      .replace(/-+$/, '') || 'layout';
  for (let n = 1; ; n++) {
    const key = n === 1 ? base : `${base}-${n}`;
    if (!db.get('SELECT 1 FROM pdf_layout WHERE layout_key = ?', [key])) return key;
  }
}

export function createLayout(db: Db, input: PdfLayoutInput): PdfLayout {
  return db.tx(() => {
    assertNameFree(db, input.name);
    const key = newKey(db, input.name);
    db.run('INSERT INTO pdf_layout (layout_key, name, description, spec) VALUES (?, ?, ?, ?)', [key, input.name, input.description, JSON.stringify(input.spec)]);
    return getLayout(db, key);
  });
}

export function updateLayout(db: Db, key: string, input: PdfLayoutInput): PdfLayout {
  return db.tx(() => {
    getLayout(db, key);
    assertNameFree(db, input.name, key);
    db.run("UPDATE pdf_layout SET name = ?, description = ?, spec = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE layout_key = ?", [
      input.name,
      input.description,
      JSON.stringify(input.spec),
      key,
    ]);
    return getLayout(db, key);
  });
}

export function deleteLayout(db: Db, key: string): void {
  db.tx(() => {
    const layout = getLayout(db, key);
    if (layout.usedBy.length) {
      const names = layout.usedBy.map((n) => `"${n}"`).join(', ');
      throw conflict(`"${layout.name}" is used by the statement format${layout.usedBy.length > 1 ? 's' : ''} ${names}. Choose another layout for ${layout.usedBy.length > 1 ? 'them' : 'it'} first.`);
    }
    db.run('DELETE FROM pdf_layout WHERE layout_key = ?', [key]);
  });
}

/** Statement formats may only name an existing layout. */
export function assertLayoutExists(db: Db, key: string | null): void {
  if (key !== null && !db.get('SELECT 1 FROM pdf_layout WHERE layout_key = ?', [key])) {
    throw badRequest('Choose a PDF layout', [{ path: ['pdfLayout'], message: 'is not a PDF layout' }]);
  }
}
