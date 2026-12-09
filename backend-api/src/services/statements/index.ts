import type { Db } from '../../db';
import { badRequest } from '../../http';
import { dateFormatError } from '../../../../shared/date-format';
import type { StatementFormat } from '../../../../shared/types';
import { readCsv } from './csv';
import { formatForFile, getFormat } from './formats';
import { parseRows, type ParsedRecord } from './parsers';
import { runPdfLayout } from './pdf-engine';
import { findLayout } from './pdf-layouts';

export interface StatementParseResult {
  formatName: string | null;
  records: ParsedRecord[];
  warnings: string[];
  /** Bank statements: account numbers, as written in the statement, that no account has. */
  unknownAccountNumbers: string[];
}

export interface StatementParseOptions {
  /** The account chosen in the UI. */
  accountIdx?: number;
  /** The statement format chosen in the UI, used instead of the one the file name selects. */
  formatIdx?: number;
  /** For card statements when no account was chosen: the account whose statement file pattern matched. */
  defaultAccountIdx?: number;
  /** Parsing stops once more than this many records were found. */
  maxRecords?: number;
}

/** A format the user picked for a file: it must be active and read the file's type. */
function chosenFormat(db: Db, formatIdx: number, fileName: string): StatementFormat {
  const format = getFormat(db, formatIdx);
  const ext = fileName.toLowerCase().endsWith('.pdf') ? 'pdf' : 'csv';
  if (!format.isActive) throw badRequest(`The "${format.name}" statement format is inactive.`);
  if (format.fileType !== ext) throw badRequest(`"${format.name}" reads ${format.fileType.toUpperCase()} statements, but ${fileName} is a ${ext.toUpperCase()} file.`);
  return format;
}

/**
 * Parses a CSV or PDF statement with the chosen statement format, or else the one its file name selects.
 * Nothing is written.
 */
export async function parseStatementFile(db: Db, fileName: string, content: Buffer, opts: StatementParseOptions = {}): Promise<StatementParseResult> {
  const format = opts.formatIdx !== undefined ? chosenFormat(db, opts.formatIdx, fileName) : formatForFile(db, fileName);
  if (!format) {
    return {
      formatName: null,
      records: [],
      unknownAccountNumbers: [],
      warnings: [`No statement format matches "${fileName}". Choose one, add one under Statement formats, or rename the file so its name contains a format's pattern.`],
    };
  }

  let rows: string[][];
  const warnings: string[] = [];
  let parser = format.parser;
  let settings = format.settings;
  if (format.fileType === 'pdf') {
    const layout = findLayout(db, format.pdfLayout!);
    if (!layout) return { formatName: format.name, records: [], unknownAccountNumbers: [], warnings: [`${format.name}: unknown PDF layout "${format.pdfLayout}".`] };
    // A layout can hold a date format that no longer validates (an old Python-style one the Excel migration
    // couldn't convert exactly): say so, rather than fail reading the PDF.
    const badDates = [layout.spec.period?.dateFormat, layout.spec.transactions.dateFormat].filter((f): f is string => f !== undefined && dateFormatError(f) !== undefined);
    if (badDates.length) {
      const list = badDates.map((f) => `"${f}" (${dateFormatError(f)})`).join(', ');
      return { formatName: format.name, records: [], unknownAccountNumbers: [], warnings: [`The PDF layout "${layout.name}" has a date format that can't be used: ${list}. Edit the layout under PDF layouts.`] };
    }
    let extracted;
    try {
      extracted = await runPdfLayout(layout.spec, new Uint8Array(content), fileName);
    } catch (e) {
      return { formatName: format.name, records: [], unknownAccountNumbers: [], warnings: [`${fileName} could not be read as a PDF: ${e instanceof Error ? e.message : e}`] };
    }
    rows = extracted.rows;
    warnings.push(...extracted.warnings);
    parser = extracted.parser;
    settings = extracted.settings;
  } else {
    const text = new TextDecoder('utf-8').decode(content).replace(/^\uFEFF/, '');
    rows = readCsv(text);
  }

  const byNumber = new Map<string, number | undefined>();
  const accountForNumber = (n: string) => {
    if (!byNumber.has(n)) {
      // Spaces are ignored on both sides, so a number copied from a statement ("04960 102-197-1") matches as is.
      byNumber.set(n, db.get<{ account_idx: number }>("SELECT account_idx FROM account_num WHERE REPLACE(account_no, ' ', '') = ? LIMIT 1", [n])?.account_idx);
    }
    return byNumber.get(n);
  };
  const result = parseRows(rows, parser!, settings!, {
    fileName,
    accountIdx: opts.accountIdx,
    defaultAccountIdx: opts.defaultAccountIdx,
    accountForNumber,
    maxRecords: opts.maxRecords,
  });
  warnings.push(...result.warnings);
  if (result.records.length === 0 && warnings.length === 0) {
    warnings.push(`No transactions were found in ${fileName}. Check that the file matches the "${format.name}" statement format.`);
  }
  return { formatName: format.name, records: result.records, warnings, unknownAccountNumbers: result.unknownAccountNumbers };
}
