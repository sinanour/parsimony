import { useEffect, useRef, useState } from 'react';
import Alert from '@cloudscape-design/components/alert';
import AttributeEditor from '@cloudscape-design/components/attribute-editor';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Checkbox from '@cloudscape-design/components/checkbox';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import ContentLayout from '@cloudscape-design/components/content-layout';
import Container from '@cloudscape-design/components/container';
import ExpandableSection from '@cloudscape-design/components/expandable-section';
import FileUpload from '@cloudscape-design/components/file-upload';
import Form from '@cloudscape-design/components/form';
import FormField from '@cloudscape-design/components/form-field';
import Header from '@cloudscape-design/components/header';
import Input from '@cloudscape-design/components/input';
import KeyValuePairs from '@cloudscape-design/components/key-value-pairs';
import RadioGroup from '@cloudscape-design/components/radio-group';
import SegmentedControl from '@cloudscape-design/components/segmented-control';
import Slider from '@cloudscape-design/components/slider';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Table from '@cloudscape-design/components/table';
import Textarea from '@cloudscape-design/components/textarea';
import Tiles from '@cloudscape-design/components/tiles';
import Toggle from '@cloudscape-design/components/toggle';
import type { PdfFieldName, PdfFieldRule, PdfLayout, PdfLayoutInput, PdfLayoutSpec, PdfSampleFile, PdfSampleResult, StatementParserKind } from '../../../shared/types';
import { ApiError, api, toSampleFiles } from '../api/client';
import { useApp } from '../context/AppContext';
import { errorMessage, formatMoney, pluralize } from '../utils/format';
import { EmptyState } from './common';

/** Server limits (backend-api/src/services/statements/pdf-layouts.ts). */
export const PDF_LAYOUT_LIMITS = { name: 200, description: 1_000, label: 200, labels: 10, rules: 20, stops: 30, samples: 5 } as const;
/** The JSON body limit is 10 MB and base64 adds a third, so samples are capped below that. */
const MAX_SAMPLE_BYTES = 7 * 1024 * 1024;
/** Text grid rows shown per sample; statements are a few pages, this only guards against huge files. */
const GRID_ROW_LIMIT = 1_000;
/**
 * Text grid scale: screen pixels per PDF point. Columns keep the page grid's proportions at any scale; a
 * larger one just gives their text more room. Remembered in this browser.
 */
const GRID_SCALE = { min: 1, max: 5, step: 0.25, initial: 2.5, storageKey: 'parsimony.pdfGridScale' } as const;

function useGridScale(): [number, (scale: number) => void] {
  const [scale, setScale] = useState<number>(() => {
    const stored = Number(localStorage.getItem(GRID_SCALE.storageKey));
    return stored >= GRID_SCALE.min && stored <= GRID_SCALE.max ? stored : GRID_SCALE.initial;
  });
  const set = (v: number) => {
    setScale(v);
    localStorage.setItem(GRID_SCALE.storageKey, String(v));
  };
  return [scale, set];
}
const MIN_COLUMN_PX = 24;
/** The last column runs to the page's right edge (US Letter is 612 points wide). */
const PAGE_WIDTH_PT = 612;
/** How long after the last column resize the test reruns. */
const RETEST_DELAY_MS = 300;

export const KIND_LABELS: Record<StatementParserKind, string> = { bank: 'Bank account', card: 'Credit card' };

const FIELD_LABELS: Record<PdfFieldName, string> = { accountNumber: 'Account number', totalDebits: 'Total debits', totalCredits: 'Total credits' };
const FIELD_NAMES: PdfFieldName[] = ['accountNumber', 'totalDebits', 'totalCredits'];
const MATCH_LABELS: Record<PdfFieldRule['match'], string> = { startsWith: 'Starts with', endsWith: 'Ends with', equals: 'Equals', contains: 'Contains' };
const SOURCE_LABELS: Record<PdfFieldRule['labelSource'], string> = { previousCell: 'Cell just before the value', allBefore: 'All cells before the value' };
const COMBINE_LABELS: Record<PdfFieldRule['combine'], string> = { set: 'Sets the value', add: 'Adds to the value' };

/** A starting point for a layout written by hand. */
export const DEFAULT_PDF_LAYOUT_SPEC: PdfLayoutSpec = {
  kind: 'bank',
  grid: { oddPages: [80, 300, 400, 500], evenPages: [80, 300, 400, 500], rowSnap: 4 },
  stripCharacters: ',$',
  period: { prefix: '', separator: 'to', dateFormat: '%b %d %Y' },
  fields: [],
  transactions: {
    dateColumn: 0,
    dateFormat: '%b %d',
    descriptionColumn: 1,
    amounts: { style: 'split', debitColumn: 2, creditColumn: 3 },
    rowStyle: 'dayGroups',
    splitMergedDates: false,
  },
};

const NEW_LAYOUT: PdfLayoutInput = { name: '', description: '', spec: DEFAULT_PDF_LAYOUT_SPEC };

/** Column roles, one-based, for the transactions summary and the text grid headers. */
export function columnRoles(spec: PdfLayoutSpec): Map<number, string> {
  const t = spec.transactions;
  const roles = new Map<number, string>();
  const add = (c: number, role: string) => roles.set(c, roles.has(c) ? `${roles.get(c)}, ${role}` : role);
  add(t.dateColumn, 'Date');
  add(t.descriptionColumn, 'Description');
  if (t.amounts.style === 'split') {
    add(t.amounts.debitColumn, 'Debit');
    add(t.amounts.creditColumn, 'Credit');
  } else add(t.amounts.column, 'Amount');
  return roles;
}

// ---------- draft ----------

interface FieldDraft {
  field: PdfFieldName;
  /** One label per line, kept as written (spaces at the ends can matter). */
  labels: string;
  match: PdfFieldRule['match'];
  labelSource: PdfFieldRule['labelSource'];
  caseSensitive: boolean;
  ignoreSign: boolean;
  combine: PdfFieldRule['combine'];
}

interface Draft {
  name: string;
  description: string;
  kind: StatementParserKind;
  oddStops: string;
  evenStops: string;
  sameStops: boolean;
  rowSnap: string;
  stripCharacters: string;
  hasPeriod: boolean;
  periodPrefix: string;
  periodSeparator: string;
  periodDateFormat: string;
  /** Column numbers are one-based here, as people count columns; the spec is zero-based. */
  dateColumn: string;
  dateFormat: string;
  descriptionColumn: string;
  amountStyle: 'split' | 'signed';
  debitColumn: string;
  creditColumn: string;
  signedColumn: string;
  positive: 'debit' | 'credit';
  rowStyle: 'everyRow' | 'dayGroups';
  descriptionAfterAmount: boolean;
  splitMergedDates: boolean;
  fields: FieldDraft[];
}

const oneBased = (c: number) => String(c + 1);

function toDraft(l: PdfLayoutInput): Draft {
  const s = l.spec;
  const t = s.transactions;
  const a = t.amounts;
  return {
    name: l.name,
    description: l.description,
    kind: s.kind,
    oddStops: s.grid.oddPages.join(', '),
    evenStops: s.grid.evenPages.join(', '),
    sameStops: s.grid.oddPages.join(',') === s.grid.evenPages.join(','),
    rowSnap: String(s.grid.rowSnap),
    stripCharacters: s.stripCharacters,
    hasPeriod: s.period !== null,
    periodPrefix: s.period?.prefix ?? '',
    periodSeparator: s.period?.separator ?? 'to',
    periodDateFormat: s.period?.dateFormat ?? '%b %d %Y',
    dateColumn: oneBased(t.dateColumn),
    dateFormat: t.dateFormat,
    descriptionColumn: oneBased(t.descriptionColumn),
    amountStyle: a.style,
    debitColumn: oneBased(a.style === 'split' ? a.debitColumn : a.column),
    creditColumn: a.style === 'split' ? oneBased(a.creditColumn) : '',
    signedColumn: oneBased(a.style === 'split' ? a.debitColumn : a.column),
    positive: a.style === 'signed' ? a.positive : 'debit',
    rowStyle: t.rowStyle,
    descriptionAfterAmount: t.descriptionAfterAmount ?? false,
    splitMergedDates: t.splitMergedDates,
    fields: s.fields.map((f) => ({ ...f, labels: f.labels.join('\n') })),
  };
}

/** Label lines as written; only blank lines are dropped. */
const labelLines = (s: string) => s.split(/\r?\n/).filter((l) => l.trim() !== '');

/** Comma- or space-separated x positions; null when one of them isn't a number. */
function parseStops(s: string): number[] | null {
  const parts = s.split(/[\s,]+/).filter(Boolean);
  if (parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  return parts.map(Number);
}

const evenStopsOf = (d: Draft) => (d.sameStops ? d.oddStops : d.evenStops);

function toSpec(d: Draft): PdfLayoutSpec {
  const col = (v: string) => Number(v.trim()) - 1;
  return {
    kind: d.kind,
    grid: { oddPages: parseStops(d.oddStops) ?? [], evenPages: parseStops(evenStopsOf(d)) ?? [], rowSnap: Number(d.rowSnap) },
    stripCharacters: d.stripCharacters,
    period: d.hasPeriod ? { prefix: d.periodPrefix, separator: d.periodSeparator.trim(), dateFormat: d.periodDateFormat.trim() } : null,
    fields: d.fields.map((f) => ({ ...f, labels: labelLines(f.labels) })),
    transactions: {
      dateColumn: col(d.dateColumn),
      dateFormat: d.dateFormat.trim(),
      descriptionColumn: col(d.descriptionColumn),
      amounts:
        d.amountStyle === 'split'
          ? { style: 'split', debitColumn: col(d.debitColumn), creditColumn: col(d.creditColumn) }
          : { style: 'signed', column: col(d.signedColumn), positive: d.positive },
      rowStyle: d.rowStyle,
      descriptionAfterAmount: d.rowStyle === 'everyRow' && d.descriptionAfterAmount,
      splitMergedDates: d.splitMergedDates,
    },
  };
}

const hasYear = (f: string) => /%[Yy]/.test(f);

function dateFormatError(f: string): string | undefined {
  if (!f.trim()) return 'Enter a date format';
  if (!/%d/.test(f) || !/%[bBm]/.test(f)) return 'Needs a day (%d) and a month (%b, %B or %m)';
  return undefined;
}

function stopsError(s: string): string | undefined {
  const stops = parseStops(s);
  if (stops === null) return 'Enter numbers separated by commas';
  if (stops.length > PDF_LAYOUT_LIMITS.stops) return `At most ${PDF_LAYOUT_LIMITS.stops} boundaries`;
  if (stops.some((x, i) => i > 0 && x <= stops[i - 1])) return 'Boundaries must increase from left to right';
  return undefined;
}

/** Cells per row on every page: the transactions' columns must exist on odd and even pages. */
function cellCount(d: Draft): number | null {
  const odd = parseStops(d.oddStops);
  const even = parseStops(evenStopsOf(d));
  return odd && even ? Math.min(odd.length, even.length) + 1 : null;
}

/** Client-side checks, keyed by the server's error paths; the server validates again. */
function validate(d: Draft): Record<string, string> {
  const e: Record<string, string> = {};
  if (!d.name.trim()) e.name = 'Enter a name';

  const odd = stopsError(d.oddStops);
  if (odd) e['spec.grid.oddPages'] = odd;
  const even = d.sameStops ? undefined : stopsError(d.evenStops);
  if (even) e['spec.grid.evenPages'] = even;
  const snap = Number(d.rowSnap);
  if (!d.rowSnap.trim() || !Number.isFinite(snap) || snap < 0.5 || snap > 50) e['spec.grid.rowSnap'] = 'Enter a number from 0.5 to 50';
  if (/[\s\d]/.test(d.stripCharacters)) e['spec.stripCharacters'] = 'Digits and spaces can’t be stripped';

  if (d.hasPeriod) {
    if (!d.periodSeparator.trim()) e['spec.period.separator'] = 'Enter the word between the dates';
    const f = dateFormatError(d.periodDateFormat) ?? (hasYear(d.periodDateFormat) ? undefined : 'Needs a year (%Y or %y)');
    if (f) e['spec.period.dateFormat'] = f;
  } else if (!hasYear(d.dateFormat)) {
    e['spec.period'] = 'Transaction dates have no year, so the layout needs the statement period to date them';
  }

  const tf = dateFormatError(d.dateFormat);
  if (tf) e['spec.transactions.dateFormat'] = tf;
  const cells = cellCount(d);
  const columns: [string, string][] = [
    ['spec.transactions.dateColumn', d.dateColumn],
    ['spec.transactions.descriptionColumn', d.descriptionColumn],
    ...((d.amountStyle === 'split'
      ? [
          ['spec.transactions.amounts.debitColumn', d.debitColumn],
          ['spec.transactions.amounts.creditColumn', d.creditColumn],
        ]
      : [['spec.transactions.amounts.column', d.signedColumn]]) as [string, string][]),
  ];
  const seen = new Set<number>();
  for (const [path, v] of columns) {
    const n = /^\d+$/.test(v.trim()) ? Number(v) : 0;
    if (n < 1) e[path] = 'Enter a column number (1 or more)';
    else if (cells !== null && n > cells) e[path] = `Pages have ${pluralize(cells, 'column')}`;
    else if (seen.has(n)) e[path] = 'Already used for another value';
    seen.add(n);
  }
  if (d.splitMergedDates && !e['spec.transactions.dateColumn'] && !e['spec.transactions.descriptionColumn'] && Number(d.dateColumn) >= Number(d.descriptionColumn)) {
    e['spec.transactions.splitMergedDates'] = 'Needs the date column before the description';
  }

  d.fields.forEach((f, i) => {
    const labels = labelLines(f.labels);
    if (!labels.length) e[`spec.fields.${i}.labels`] = 'Add at least one label';
    else if (labels.length > PDF_LAYOUT_LIMITS.labels) e[`spec.fields.${i}.labels`] = `At most ${PDF_LAYOUT_LIMITS.labels} labels`;
    else if (labels.some((l) => l.length > PDF_LAYOUT_LIMITS.label)) e[`spec.fields.${i}.labels`] = `Labels can have at most ${PDF_LAYOUT_LIMITS.label} characters`;
    if (f.field === 'accountNumber' && f.combine === 'add') e[`spec.fields.${i}.combine`] = 'An account number can only be set';
  });
  return e;
}

/** Errors the editor shows next to a field; anything else is listed in the form error. */
const SHOWN = [
  /^name$/,
  /^description$/,
  /^spec\.grid\.(oddPages|evenPages)(\.\d+)?$/,
  /^spec\.grid\.rowSnap$/,
  /^spec\.stripCharacters$/,
  /^spec\.period(\.(prefix|separator|dateFormat))?$/,
  /^spec\.transactions\.(dateColumn|dateFormat|descriptionColumn|amounts\.(debitColumn|creditColumn|column)|splitMergedDates|descriptionAfterAmount)$/,
  /^spec\.fields\.\d+\.labels(\.\d+)?$/,
  /^spec\.fields\.\d+\.combine$/,
];

/** Field errors from a server validation response, keyed by path (e.g. "spec.transactions.dateColumn"). */
function serverFieldErrors(e: unknown): Record<string, string> {
  if (!(e instanceof ApiError)) return {};
  if (e.status === 409) return { name: e.message };
  if (!Array.isArray(e.details)) return {};
  return Object.fromEntries((e.details as { path?: (string | number)[]; message?: string }[]).filter((i) => i.path?.length).map((i) => [i.path!.join('.'), i.message ?? 'is invalid']));
}

function sampleFilesError(files: File[]): string | undefined {
  if (files.length > PDF_LAYOUT_LIMITS.samples) return `Add at most ${PDF_LAYOUT_LIMITS.samples} files`;
  if (files.reduce((n, f) => n + f.size, 0) > MAX_SAMPLE_BYTES) return 'The samples can be at most 7 MB in total';
  return undefined;
}

// ---------- sample results ----------

/** The page grid's current boundaries, as the editor holds them (null: not a valid list). */
interface CurrentStops {
  odd: number[] | null;
  even: number[] | null;
  same: boolean;
}

type Parity = 'odd' | 'even';

function SampleResultView({
  spec,
  sample,
  roles,
  stops,
  scale,
  onScaleChange,
  onStopChange,
}: {
  spec: PdfLayoutSpec;
  sample: PdfSampleResult;
  roles: Map<number, string>;
  stops: CurrentStops;
  scale: number;
  onScaleChange: (scale: number) => void;
  onStopChange: (parity: Parity, index: number, x: number) => void;
}) {
  const transactions = sample.transactions.map((t, i) => ({ i, ...t }));
  const foundFields = FIELD_NAMES.filter((f) => sample.fields[f] !== undefined);
  return (
    <Container header={<Header variant="h3">{sample.fileName}</Header>}>
      <SpaceBetween size="m">
        {sample.warnings.length > 0 && (
          <Alert type="warning" header={pluralize(sample.warnings.length, 'warning')}>
            <SpaceBetween size="xxs">
              {sample.warnings.map((w, i) => (
                <Box key={i}>{w}</Box>
              ))}
            </SpaceBetween>
          </Alert>
        )}
        <KeyValuePairs
          columns={3}
          items={[
            {
              label: 'Statement period',
              value: sample.period ? `${sample.period.start} to ${sample.period.end}` : spec.period ? 'Not found' : 'Not read by this layout',
            },
            {
              label: 'Statement fields',
              value: foundFields.length ? (
                <SpaceBetween size="xxs">
                  {foundFields.map((f) => (
                    <Box key={f}>
                      {FIELD_LABELS[f]}: {sample.fields[f]}
                    </Box>
                  ))}
                </SpaceBetween>
              ) : (
                'None found'
              ),
            },
            { label: 'Transactions', value: String(sample.transactions.length) },
          ]}
        />
        <Table
          variant="embedded"
          header={
            <Header variant="h3" counter={`(${transactions.length})`}>
              Transactions
            </Header>
          }
          items={transactions}
          trackBy="i"
          empty={<EmptyState title="No transactions found" subtitle="Check the columns, the date format and the page grid against the text grid below." />}
          columnDefinitions={[
            { id: 'date', header: 'Date', cell: (t) => t.date, width: 120 },
            { id: 'description', header: 'Description', cell: (t) => t.description },
            { id: 'debit', header: 'Debit', cell: (t) => (t.debit === null ? '' : formatMoney(t.debit)), width: 120 },
            { id: 'credit', header: 'Credit', cell: (t) => (t.credit === null ? '' : formatMoney(t.credit)), width: 120 },
            ...(spec.kind === 'bank' ? [{ id: 'account', header: 'Account number', cell: (t: (typeof transactions)[number]) => t.accountNumber ?? '', width: 160 }] : []),
          ]}
        />
        <ExpandableSection
          defaultExpanded
          headerText="Text grid"
          headerDescription="The statement's text as the page grid cuts it into rows and columns. Drag a column's right edge to move that boundary; the test reruns as you go."
        >
          <GridPreview sample={sample} roles={roles} stops={stops} scale={scale} onScaleChange={onScaleChange} onStopChange={onStopChange} />
        </ExpandableSection>
      </SpaceBetween>
    </Container>
  );
}

/**
 * The text grid of a test, one page parity at a time, with each column as wide as the space its boundaries
 * give it. Resizing a column moves the boundary at its right edge (only that one), which the editor applies
 * to the page grid and re-tests with.
 */
function GridPreview({
  sample,
  roles,
  stops,
  scale,
  onScaleChange,
  onStopChange,
}: {
  sample: PdfSampleResult;
  roles: Map<number, string>;
  stops: CurrentStops;
  /** Screen pixels per PDF point. */
  scale: number;
  onScaleChange: (scale: number) => void;
  onStopChange: (parity: Parity, index: number, x: number) => void;
}) {
  const hasOdd = sample.grid.some((r) => r.page % 2 === 1);
  const hasEven = sample.grid.some((r) => r.page % 2 === 0);
  const [chosen, setChosen] = useState<Parity>('odd');
  /** Odd and even pages are shown apart only when they have boundaries of their own. */
  const apart = !stops.same && hasOdd && hasEven;
  const parity: Parity = apart ? chosen : hasOdd || !hasEven ? 'odd' : 'even';
  const boundaries = (parity === 'even' && !stops.same ? stops.even : stops.odd) ?? [];
  // Bumped to drop the table's own widths when a resize doesn't move a boundary (e.g. the last column).
  const [reset, setReset] = useState(0);

  const all = sample.grid.map((r, i) => ({ i, ...r })).filter((r) => !apart || r.page % 2 === (parity === 'odd' ? 1 : 0));
  const rows = all.slice(0, GRID_ROW_LIMIT);
  const count = Math.max(boundaries.length + 1, ...rows.map((r) => r.cells.length));
  /** A column's extent in points, when the boundaries define it. */
  const extent = (c: number): [number, number] | null => {
    if (c > boundaries.length) return null;
    const lo = c === 0 ? 0 : boundaries[c - 1];
    return [lo, c < boundaries.length ? boundaries[c] : Math.max(lo + 60, PAGE_WIDTH_PT)];
  };
  const widthOf = (c: number) => {
    const e = extent(c);
    return e ? Math.max(MIN_COLUMN_PX, Math.round((e[1] - e[0]) * scale)) : 100;
  };

  const resized = (widths: readonly number[]) => {
    const grid = widths.slice(1); // the first column is the page number
    const c = grid.findIndex((w, i) => Math.abs(w - widthOf(i)) > 1);
    if (c < 0 || c >= boundaries.length) return setReset((n) => n + 1);
    const lo = c === 0 ? 0 : boundaries[c - 1];
    const hi = c + 1 < boundaries.length ? boundaries[c + 1] : 10_000;
    // Keep the boundaries in order: at least a point from the neighbouring ones.
    const x = Math.round(Math.min(hi - 1, Math.max(lo + 1, lo + grid[c] / scale)) * 10) / 10;
    if (x === boundaries[c]) return setReset((n) => n + 1);
    onStopChange(parity, c, x);
  };

  return (
    <SpaceBetween size="s">
      <ColumnLayout columns={2}>
        <FormField
          label="Column scale"
          description="Screen pixels per point of the PDF. Columns keep the page grid's proportions; a larger scale gives their text more room."
        >
          <Slider
            value={scale}
            min={GRID_SCALE.min}
            max={GRID_SCALE.max}
            step={GRID_SCALE.step}
            referenceValues={[2, 3, 4]}
            valueFormatter={(v) => `${v} px/pt`}
            onChange={(e) => onScaleChange(e.detail.value)}
            ariaLabel="Column scale"
          />
        </FormField>
      </ColumnLayout>
      {apart && (
        <SegmentedControl
          label="Pages"
          selectedId={parity}
          onChange={(e) => setChosen(e.detail.selectedId as Parity)}
          options={[
            { id: 'odd', text: 'Odd pages' },
            { id: 'even', text: 'Even pages' },
          ]}
        />
      )}
      {all.length > rows.length && <Box color="text-body-secondary">Showing the first {rows.length} of {all.length} rows.</Box>}
      {boundaries.length === 0 && stops[parity === 'even' && !stops.same ? 'even' : 'odd'] === null && (
        <Box color="text-status-error">Fix the column boundaries above to resize the columns here.</Box>
      )}
      <Table
        // Remounted when the boundaries change, so every column takes the width they now give it.
        key={`${parity}:${boundaries.join(',')}:${scale}:${reset}`}
        variant="embedded"
        resizableColumns
        wrapLines={false}
        onColumnWidthsChange={(e) => resized(e.detail.widths)}
        items={rows}
        trackBy="i"
        empty={<EmptyState title="No text" subtitle="The PDF has no text to read. Scanned statements can't be read." />}
        columnDefinitions={[
          { id: 'page', header: 'Page', cell: (r) => `${r.page} (${r.page % 2 ? 'odd' : 'even'})`, width: 100, minWidth: 100 },
          ...Array.from({ length: count }, (_, c) => {
            const e = extent(c);
            return {
              id: `c${c}`,
              width: widthOf(c),
              minWidth: MIN_COLUMN_PX,
              header: (
                <span title={e ? `${e[0]} to ${c < boundaries.length ? e[1] : 'the page edge'} points` : undefined}>
                  {c + 1}
                  {roles.has(c) && (
                    <Box variant="small" display="block">
                      {roles.get(c)}
                    </Box>
                  )}
                  {e && (
                    <Box variant="small" display="block" color="text-body-secondary">
                      {e[0]}–{c < boundaries.length ? e[1] : ''}
                    </Box>
                  )}
                </span>
              ),
              cell: (r: (typeof rows)[number]) => r.cells[c] ?? '',
            };
          }),
        ]}
      />
    </SpaceBetween>
  );
}

function SampleUpload({ files, onChange, errorText }: { files: File[]; onChange: (files: File[]) => void; errorText?: string }) {
  return (
    <FileUpload
      value={files}
      onChange={(e) => onChange(e.detail.value)}
      accept=".pdf,application/pdf"
      multiple
      showFileSize
      tokenLimit={PDF_LAYOUT_LIMITS.samples}
      errorText={errorText}
      constraintText={`Up to ${PDF_LAYOUT_LIMITS.samples} PDF statements. They are read in memory and never stored.`}
      i18nStrings={{ uploadButtonText: (multiple) => (multiple ? 'Choose PDFs' : 'Choose PDF') }}
    />
  );
}

// ---------- editor ----------

type Step = 'start' | 'edit';
type Submitted = 'none' | 'spec' | 'all';

export interface PdfLayoutEditorProps {
  /** The layout to edit, or to duplicate when `editingId` is null. Null: a new layout. */
  initial: PdfLayoutInput | null;
  editingId: string | null;
  /** For a new layout: start with sample PDFs (the default, after a choice step) or go straight to the manual editor. */
  startWith?: 'samples' | 'manual';
  onCancel: () => void;
  onSaved: (layout: PdfLayout) => void;
}

/** The PDF layout editor, as the content of its own page (remount it with a `key` to start over). */
export function PdfLayoutEditor({ initial, editingId, startWith, onCancel, onSaved }: PdfLayoutEditorProps) {
  const { notify } = useApp();
  const [step, setStep] = useState<Step>(() => (!initial && editingId === null && startWith !== 'manual' ? 'start' : 'edit'));
  const [source, setSource] = useState<'samples' | 'manual'>(startWith ?? 'samples');
  const [kindHint, setKindHint] = useState<'detect' | StatementParserKind>('detect');
  const [files, setFiles] = useState<File[]>([]);
  const [analyzing, setAnalyzing] = useState(false);
  const [startError, setStartError] = useState<string>();
  const [notes, setNotes] = useState<string[]>([]);
  const [d, setD] = useState<Draft>(() => toDraft(initial ?? NEW_LAYOUT));
  const [submitted, setSubmitted] = useState<Submitted>('none');
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string>();
  const [saving, setSaving] = useState(false);
  /** Test (or analysis) results, with the spec that produced them. */
  const [results, setResults] = useState<{ spec: PdfLayoutSpec; samples: PdfSampleResult[] } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string>();
  /** The pending re-test after a column resize, and the latest test (older answers are dropped). */
  const retestTimer = useRef<number | undefined>(undefined);
  const testSeq = useRef(0);
  /** The text grids' scale, shared by every sample. */
  const [gridScale, setGridScale] = useGridScale();
  /** The samples, base64-encoded once per selection rather than on every re-test. */
  const encoded = useRef<{ files: File[]; data: Promise<PdfSampleFile[]> } | null>(null);
  useEffect(() => () => window.clearTimeout(retestTimer.current), []);

  const sampleFiles = () => {
    if (encoded.current?.files !== files) encoded.current = { files, data: toSampleFiles(files) };
    return encoded.current.data;
  };

  const set = (patch: Partial<Draft>) => {
    setD((prev) => ({ ...prev, ...patch }));
    setServerErrors({});
  };
  const setField = (i: number, patch: Partial<FieldDraft>) => set({ fields: d.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) });

  const clientErrors = validate(d);
  /** `nested`: also show server errors on the value's items (e.g. one label, one boundary). */
  const err = (path: string, nested = false): string | undefined => {
    const client = submitted === 'all' || (submitted === 'spec' && path.startsWith('spec.')) ? clientErrors[path] : undefined;
    return client ?? serverErrors[path] ?? (nested ? Object.entries(serverErrors).find(([k]) => k.startsWith(`${path}.`))?.[1] : undefined);
  };
  const filesError = sampleFilesError(files);
  const cells = cellCount(d);

  const applyServerErrors = (e: unknown) => {
    const fields = serverFieldErrors(e);
    setServerErrors(fields);
    const unshown = Object.entries(fields).filter(([k]) => !SHOWN.some((re) => re.test(k)));
    if (!Object.keys(fields).length) return errorMessage(e);
    return unshown.length ? `Check the highlighted fields. ${unshown.map(([k, m]) => `${k}: ${m}`).join('; ')}` : 'Check the highlighted fields.';
  };

  const analyze = async () => {
    if (!files.length) return setStartError('Add at least one sample PDF.');
    if (filesError) return;
    setAnalyzing(true);
    setStartError(undefined);
    try {
      const a = await api.pdfLayouts.analyze({ files: await sampleFiles(), ...(kindHint === 'detect' ? {} : { kind: kindHint }) });
      setD(toDraft({ name: a.suggestedName.slice(0, PDF_LAYOUT_LIMITS.name), description: '', spec: a.spec }));
      setNotes(a.notes);
      setResults({ spec: a.spec, samples: a.samples });
      setStep('edit');
    } catch (e) {
      setStartError(errorMessage(e));
    } finally {
      setAnalyzing(false);
    }
  };

  /** Tests `draft` against the samples. `auto` (after a column resize): quietly skipped when it can't run. */
  const runTest = async (draft: Draft = d, auto = false) => {
    window.clearTimeout(retestTimer.current);
    if (!auto) setTestError(undefined);
    if (!files.length) return auto || setTestError('Add at least one sample PDF.');
    if (filesError) return;
    if (Object.keys(validate(draft)).some((k) => k.startsWith('spec.'))) {
      if (auto) return;
      if (submitted === 'none') setSubmitted('spec');
      return setTestError('Fix the highlighted fields before testing.');
    }
    const spec = toSpec(draft);
    const seq = ++testSeq.current;
    setTesting(true);
    try {
      const samples = await api.pdfLayouts.test({ spec, files: await sampleFiles() });
      if (seq !== testSeq.current) return;
      setResults({ spec, samples });
      setTestError(undefined);
    } catch (e) {
      if (seq === testSeq.current) setTestError(applyServerErrors(e));
    } finally {
      if (seq === testSeq.current) setTesting(false);
    }
  };

  /** A column resized in the text grid: move that boundary now, and re-test once resizing pauses. */
  const moveStop = (parity: Parity, index: number, x: number) => {
    const key = parity === 'even' && !d.sameStops ? 'evenStops' : 'oddStops';
    const stops = parseStops(d[key]) ?? [];
    stops[index] = x;
    const next = { ...d, [key]: stops.join(', ') };
    setD(next);
    setServerErrors({});
    window.clearTimeout(retestTimer.current);
    retestTimer.current = window.setTimeout(() => void runTest(next, true), RETEST_DELAY_MS);
  };

  const save = async () => {
    setSubmitted('all');
    if (Object.keys(clientErrors).length) return;
    setSaving(true);
    setFormError(undefined);
    try {
      const input: PdfLayoutInput = { name: d.name.trim(), description: d.description.trim(), spec: toSpec(d) };
      const saved = editingId !== null ? await api.pdfLayouts.update(editingId, input) : await api.pdfLayouts.create(input);
      notify('success', saved.name, editingId !== null ? 'PDF layout updated' : 'PDF layout created');
      onSaved(saved);
    } catch (e) {
      setFormError(applyServerErrors(e));
    } finally {
      setSaving(false);
    }
  };

  // Fields laid out side by side keep their help text below the input, so the inputs of one row line up.
  const columnInput = (path: string, label: string, value: string, onChange: (v: string) => void, help?: string) => (
    <FormField label={label} constraintText={help} errorText={err(path)}>
      <Input type="number" inputMode="numeric" value={value} onChange={(e) => onChange(e.detail.value)} placeholder="Column number" />
    </FormField>
  );

  const actions = (
    <Box float="right">
      <SpaceBetween direction="horizontal" size="xs">
        <Button variant="link" onClick={onCancel}>
          Cancel
        </Button>
        {step === 'start' ? (
          source === 'samples' ? (
            <Button variant="primary" loading={analyzing} onClick={analyze}>
              Analyze
            </Button>
          ) : (
            <Button variant="primary" onClick={() => setStep('edit')}>
              Continue
            </Button>
          )
        ) : (
          <Button variant="primary" loading={saving} onClick={save}>
            Save
          </Button>
        )}
      </SpaceBetween>
    </Box>
  );

  const startStep = (
    <SpaceBetween size="l">
      <FormField label="How do you want to start?">
        <Tiles
          value={source}
          onChange={(e) => setSource(e.detail.value as 'samples' | 'manual')}
          columns={2}
          items={[
            {
              value: 'samples',
              label: 'From sample PDFs',
              description: 'Upload a few statements of the same kind. Their columns, dates, amounts and totals are worked out for you to check and correct.',
            },
            { value: 'manual', label: 'Manually', description: 'Start from a basic layout and set the page grid, columns and formats yourself.' },
          ]}
        />
      </FormField>
      {source === 'samples' && (
        <>
          <FormField label="Sample statements" description="Several statements from the same bank and account type give the best results.">
            <SampleUpload
              files={files}
              onChange={(f) => {
                setFiles(f);
                setStartError(undefined);
              }}
              errorText={filesError}
            />
          </FormField>
          <FormField label="Statement kind">
            <SegmentedControl
              selectedId={kindHint}
              onChange={(e) => setKindHint(e.detail.selectedId as typeof kindHint)}
              options={[
                { id: 'detect', text: 'Detect' },
                { id: 'bank', text: 'Bank account' },
                { id: 'card', text: 'Credit card' },
              ]}
            />
          </FormField>
          {analyzing && <Alert type="info">Reading the samples. This can take a few seconds.</Alert>}
          {startError && <Alert type="error">{startError}</Alert>}
        </>
      )}
    </SpaceBetween>
  );

  const fieldsRules = (
    <AttributeEditor<FieldDraft>
      items={d.fields}
      definition={[
        {
          label: 'Field',
          control: (f, i) => (
            <Select
              selectedOption={{ value: f.field, label: FIELD_LABELS[f.field] }}
              options={FIELD_NAMES.map((n) => ({ value: n, label: FIELD_LABELS[n], disabled: n === 'accountNumber' && d.kind === 'card' }))}
              onChange={(e) => {
                const field = e.detail.selectedOption.value as PdfFieldName;
                setField(i, { field, ...(field === 'accountNumber' ? { combine: 'set' as const } : {}) });
              }}
            />
          ),
        },
        {
          label: 'Labels',
          constraintText: 'One per line. Compared as written, including spaces at the ends.',
          errorText: (_f, i) => err(`spec.fields.${i}.labels`, true),
          control: (f, i) => <Textarea value={f.labels} rows={2} onChange={(e) => setField(i, { labels: e.detail.value })} placeholder={'e.g. Total deposits\nTotal credits'} />,
        },
        {
          label: 'Label match',
          control: (f, i) => (
            <Select
              selectedOption={{ value: f.match, label: MATCH_LABELS[f.match] }}
              options={(Object.keys(MATCH_LABELS) as PdfFieldRule['match'][]).map((m) => ({ value: m, label: MATCH_LABELS[m] }))}
              onChange={(e) => setField(i, { match: e.detail.selectedOption.value as PdfFieldRule['match'] })}
            />
          ),
        },
        {
          label: 'Label location',
          control: (f, i) => (
            <Select
              selectedOption={{ value: f.labelSource, label: SOURCE_LABELS[f.labelSource] }}
              options={(Object.keys(SOURCE_LABELS) as PdfFieldRule['labelSource'][]).map((m) => ({
                value: m,
                label: SOURCE_LABELS[m],
                description: m === 'allBefore' ? 'Joined without spaces' : undefined,
              }))}
              onChange={(e) => setField(i, { labelSource: e.detail.selectedOption.value as PdfFieldRule['labelSource'] })}
            />
          ),
        },
        {
          label: 'Options',
          control: (f, i) => (
            <SpaceBetween size="xxs">
              <Checkbox checked={f.caseSensitive} onChange={(e) => setField(i, { caseSensitive: e.detail.checked })}>
                Case-sensitive
              </Checkbox>
              {f.field !== 'accountNumber' && (
                <Checkbox checked={f.ignoreSign} onChange={(e) => setField(i, { ignoreSign: e.detail.checked })}>
                  Ignore sign
                </Checkbox>
              )}
            </SpaceBetween>
          ),
        },
        {
          label: 'Each match',
          errorText: (_f, i) => err(`spec.fields.${i}.combine`),
          control: (f, i) => (
            <Select
              selectedOption={{ value: f.combine, label: COMBINE_LABELS[f.combine] }}
              options={(Object.keys(COMBINE_LABELS) as PdfFieldRule['combine'][]).map((m) => ({
                value: m,
                label: COMBINE_LABELS[m],
                description: m === 'set' ? 'The first readable match wins' : 'Once set, later matches are added (e.g. interest and fees)',
                disabled: m === 'add' && f.field === 'accountNumber',
              }))}
              onChange={(e) => setField(i, { combine: e.detail.selectedOption.value as PdfFieldRule['combine'] })}
            />
          ),
        },
      ]}
      gridLayout={[
        {
          breakpoint: 's',
          rows: [
            [1, 2],
            [1, 1, 1, 1],
          ],
        },
        { rows: [[1], [1], [1], [1], [1], [1]] },
      ]}
      onAddButtonClick={() =>
        set({
          fields: [
            ...d.fields,
            {
              field: d.kind === 'bank' && !d.fields.some((f) => f.field === 'accountNumber') ? 'accountNumber' : 'totalDebits',
              labels: '',
              match: 'startsWith',
              labelSource: 'previousCell',
              caseSensitive: false,
              ignoreSign: false,
              combine: 'set',
            },
          ],
        })
      }
      onRemoveButtonClick={(e) => set({ fields: d.fields.filter((_, i) => i !== e.detail.itemIndex) })}
      disableAddButton={d.fields.length >= PDF_LAYOUT_LIMITS.rules}
      addButtonText="Add field rule"
      removeButtonText="Remove"
      empty="No statement fields are read."
      additionalInfo={d.fields.length >= PDF_LAYOUT_LIMITS.rules ? `A layout can have at most ${PDF_LAYOUT_LIMITS.rules} rules.` : undefined}
    />
  );

  const editStep = (
    <Form errorText={formError} actions={actions}>
      <SpaceBetween size="l">
        {notes.length > 0 && (
          <Alert type="info" header="Check the inferred layout">
            <SpaceBetween size="xxs">
              {notes.map((n, i) => (
                <Box key={i}>{n}</Box>
              ))}
            </SpaceBetween>
          </Alert>
        )}

        <Container header={<Header variant="h2">Basics</Header>}>
          <SpaceBetween size="l">
            <ColumnLayout columns={2}>
              <FormField label="Name" errorText={err('name')}>
                <Input
                  value={d.name}
                  onChange={(e) => set({ name: e.detail.value })}
                  placeholder="e.g. Example Bank chequing statement"
                  nativeInputAttributes={{ maxLength: PDF_LAYOUT_LIMITS.name }}
                />
              </FormField>
              <FormField label="Description" constraintText="Optional" errorText={err('description')}>
                <Input value={d.description} onChange={(e) => set({ description: e.detail.value })} nativeInputAttributes={{ maxLength: PDF_LAYOUT_LIMITS.description }} />
              </FormField>
            </ColumnLayout>
            <FormField label="Statement kind" stretch>
              <Tiles
                value={d.kind}
                onChange={(e) => set({ kind: e.detail.value as StatementParserKind })}
                columns={2}
                items={[
                  {
                    value: 'bank',
                    label: 'Bank account',
                    description: "Rows carry the statement's account number. Money in becomes a deposit and money out an expense.",
                  },
                  {
                    value: 'card',
                    label: 'Credit card',
                    description: 'One account per file. Rows are expenses, credits are refunds, and card payments are skipped.',
                  },
                ]}
              />
            </FormField>
          </SpaceBetween>
        </Container>

        <Container
          header={
            <Header variant="h2" description="Column boundaries are x positions in points (72 per inch), from left to right. Or drag the column edges in a test's text grid.">
              Page grid
            </Header>
          }
        >
          <SpaceBetween size="l">
            <ColumnLayout columns={2}>
              <FormField
                label={d.sameStops ? 'Column boundaries' : 'Odd-page column boundaries'}
                constraintText={cells !== null ? `Rows are cut into ${pluralize(cells, 'column')}.` : undefined}
                errorText={err('spec.grid.oddPages', true) ?? (d.sameStops ? err('spec.grid.evenPages', true) : undefined)}
              >
                <Input value={d.oddStops} onChange={(e) => set({ oddStops: e.detail.value })} placeholder="e.g. 80, 300, 400, 500" />
              </FormField>
              {!d.sameStops && (
                <FormField label="Even-page column boundaries" errorText={err('spec.grid.evenPages', true)}>
                  <Input value={d.evenStops} onChange={(e) => set({ evenStops: e.detail.value })} placeholder="e.g. 70, 290, 390, 490" />
                </FormField>
              )}
            </ColumnLayout>
            <Toggle checked={d.sameStops} onChange={(e) => set({ sameStops: e.detail.checked, ...(e.detail.checked ? {} : { evenStops: d.oddStops }) })}>
              Even pages use the same boundaries
            </Toggle>
            <ColumnLayout columns={2}>
              <FormField label="Row band height" constraintText="Lines whose bottoms fall in the same band of this many points form one row." errorText={err('spec.grid.rowSnap')}>
                <Input type="number" inputMode="decimal" value={d.rowSnap} onChange={(e) => set({ rowSnap: e.detail.value })} />
              </FormField>
              <FormField
                label="Characters to remove"
                constraintText="Optional. Removed from the text before it is read, e.g. thousands separators and currency signs."
                errorText={err('spec.stripCharacters')}
              >
                <Input value={d.stripCharacters} onChange={(e) => set({ stripCharacters: e.detail.value })} placeholder=",$" nativeInputAttributes={{ maxLength: 20 }} />
              </FormField>
            </ColumnLayout>
          </SpaceBetween>
        </Container>

        <Container
          header={
            <Header variant="h2" description='Read from a line like "Statement from Dec 15 to Jan 14 2026". Needed when transaction dates have no year.'>
              Statement period
            </Header>
          }
        >
          <SpaceBetween size="l">
            <FormField errorText={err('spec.period')}>
              <Toggle checked={d.hasPeriod} onChange={(e) => set({ hasPeriod: e.detail.checked })}>
                Statements show their period
              </Toggle>
            </FormField>
            {d.hasPeriod && (
              <ColumnLayout columns={3}>
                <FormField label="Text before the dates" constraintText="Optional" errorText={err('spec.period.prefix')}>
                  <Input
                    value={d.periodPrefix}
                    onChange={(e) => set({ periodPrefix: e.detail.value })}
                    placeholder="e.g. Statement from"
                    nativeInputAttributes={{ maxLength: PDF_LAYOUT_LIMITS.label }}
                  />
                </FormField>
                <FormField label="Word between the dates" errorText={err('spec.period.separator')}>
                  <Input
                    value={d.periodSeparator}
                    onChange={(e) => set({ periodSeparator: e.detail.value })}
                    placeholder="e.g. to"
                    nativeInputAttributes={{ maxLength: PDF_LAYOUT_LIMITS.label }}
                  />
                </FormField>
                <FormField
                  label="Date format"
                  constraintText="With the year. The start date may leave it out."
                  errorText={err('spec.period.dateFormat')}
                >
                  <Input value={d.periodDateFormat} onChange={(e) => set({ periodDateFormat: e.detail.value })} placeholder="e.g. %B %d %Y" nativeInputAttributes={{ maxLength: 100 }} />
                </FormField>
              </ColumnLayout>
            )}
          </SpaceBetween>
        </Container>

        <Container header={<Header variant="h2" description="Count columns from 1, as in the text grid.">Transactions</Header>}>
          <SpaceBetween size="l">
            <ColumnLayout columns={2}>
              {columnInput('spec.transactions.dateColumn', 'Date column', d.dateColumn, (v) => set({ dateColumn: v }))}
              <FormField
                label="Date format"
                constraintText="%d day, %b month name (Jan), %B full month name, %m month number, %Y year. Without a year, dates take the statement period's year."
                errorText={err('spec.transactions.dateFormat')}
              >
                <Input value={d.dateFormat} onChange={(e) => set({ dateFormat: e.detail.value })} placeholder="e.g. %b %d" nativeInputAttributes={{ maxLength: 100 }} />
              </FormField>
              {columnInput('spec.transactions.descriptionColumn', 'Description column', d.descriptionColumn, (v) => set({ descriptionColumn: v }))}
            </ColumnLayout>
            <FormField label="Amounts">
              <RadioGroup
                value={d.amountStyle}
                onChange={(e) => set({ amountStyle: e.detail.value as Draft['amountStyle'] })}
                items={[
                  { value: 'split', label: 'Separate debit and credit columns' },
                  { value: 'signed', label: 'One signed amount column' },
                ]}
              />
            </FormField>
            {d.amountStyle === 'split' ? (
              <ColumnLayout columns={2}>
                {columnInput('spec.transactions.amounts.debitColumn', 'Debit column', d.debitColumn, (v) => set({ debitColumn: v }), 'Money out: withdrawals or charges.')}
                {columnInput('spec.transactions.amounts.creditColumn', 'Credit column', d.creditColumn, (v) => set({ creditColumn: v }), 'Money in: deposits, payments or refunds.')}
              </ColumnLayout>
            ) : (
              <ColumnLayout columns={2}>
                {columnInput('spec.transactions.amounts.column', 'Amount column', d.signedColumn, (v) => set({ signedColumn: v }))}
                <FormField label="Positive amounts are">
                  <SegmentedControl
                    selectedId={d.positive}
                    onChange={(e) => set({ positive: e.detail.selectedId as Draft['positive'] })}
                    options={[
                      { id: 'debit', text: 'Debits' },
                      { id: 'credit', text: 'Credits' },
                    ]}
                  />
                </FormField>
              </ColumnLayout>
            )}
            <FormField label="Rows" stretch>
              <Tiles
                value={d.rowStyle}
                onChange={(e) => set({ rowStyle: e.detail.value as Draft['rowStyle'] })}
                columns={2}
                items={[
                  {
                    value: 'everyRow',
                    label: 'Every transaction has its own date',
                    description: 'The description may continue on the lines below. Lines after the amount are ignored, unless descriptions continue below the amount.',
                  },
                  {
                    value: 'dayGroups',
                    label: "A date starts a day's transactions",
                    description: 'Transactions without a date share the one above. Description lines are held until the line with the amount.',
                  },
                ]}
              />
            </FormField>
            {d.rowStyle === 'everyRow' && (
              <FormField errorText={err('spec.transactions.descriptionAfterAmount')}>
                <Checkbox
                  checked={d.descriptionAfterAmount}
                  onChange={(e) => set({ descriptionAfterAmount: e.detail.checked })}
                  description="For statements that print the amount on a transaction's first line and its details on the lines below. Those lines are joined to it up to the next date, a total or the end of the page. Leave off when the lines below are reference numbers."
                >
                  Description continues below the amount
                </Checkbox>
              </FormField>
            )}
            <FormField errorText={err('spec.transactions.splitMergedDates')}>
              <Checkbox
                checked={d.splitMergedDates}
                onChange={(e) => set({ splitMergedDates: e.detail.checked })}
                description="When a date and its description are printed as one piece of text, the date is split back out using the date format."
              >
                Split dates that ran into the description
              </Checkbox>
            </FormField>
          </SpaceBetween>
        </Container>

        <Container
          header={
            <Header
              variant="h2"
              counter={`(${d.fields.length})`}
              description="Values read next to a label: the last non-empty cell of a row whose label matches. Totals are checked against the transactions found."
            >
              Statement fields
            </Header>
          }
        >
          {fieldsRules}
        </Container>

        <Container
          header={
            <Header
              variant="h2"
              description="Runs the layout as it is now, before saving, against sample statements. Samples are only read for the test and never stored."
              actions={
                <Button loading={testing} onClick={() => void runTest()}>
                  Run test
                </Button>
              }
            >
              Test with a sample PDF
            </Header>
          }
        >
          <SpaceBetween size="l">
            <SampleUpload
              files={files}
              onChange={(f) => {
                setFiles(f);
                setTestError(undefined);
              }}
              errorText={filesError}
            />
            {testError && <Alert type="error">{testError}</Alert>}
            {results && (
              <SpaceBetween size="l">
                {results.samples.map((s, i) => (
                  <SampleResultView
                    key={`${i}-${s.fileName}`}
                    spec={results.spec}
                    sample={s}
                    roles={columnRoles(toSpec(d))}
                    stops={{ odd: parseStops(d.oddStops), even: parseStops(evenStopsOf(d)), same: d.sameStops }}
                    scale={gridScale}
                    onScaleChange={setGridScale}
                    onStopChange={moveStop}
                  />
                ))}
              </SpaceBetween>
            )}
          </SpaceBetween>
        </Container>
      </SpaceBetween>
    </Form>
  );

  const title = editingId !== null ? 'Edit PDF layout' : 'Create PDF layout';
  return (
    <ContentLayout
      header={
        <Header
          variant="h1"
          description={
            step === 'start'
              ? 'Start from sample statements, or set the layout up by hand.'
              : 'Everything needed to read one family of PDF statements. Test it against sample statements before saving.'
          }
        >
          {editingId !== null ? `${title}: ${initial?.name ?? ''}` : title}
        </Header>
      }
    >
      {step === 'start' ? (
        <Form actions={actions}>
          <Container>{startStep}</Container>
        </Form>
      ) : (
        editStep
      )}
    </ContentLayout>
  );
}
