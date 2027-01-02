import { lazy, Suspense, useEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import AttributeEditor from "@cloudscape-design/components/attribute-editor";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import Checkbox from "@cloudscape-design/components/checkbox";
import ColumnLayout from "@cloudscape-design/components/column-layout";
import ContentLayout from "@cloudscape-design/components/content-layout";
import Container from "@cloudscape-design/components/container";
import FileUpload from "@cloudscape-design/components/file-upload";
import Form from "@cloudscape-design/components/form";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import Input from "@cloudscape-design/components/input";
import KeyValuePairs from "@cloudscape-design/components/key-value-pairs";
import PanelLayout from "@cloudscape-design/components/panel-layout";
import RadioGroup from "@cloudscape-design/components/radio-group";
import SegmentedControl from "@cloudscape-design/components/segmented-control";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import Table from "@cloudscape-design/components/table";
import Textarea from "@cloudscape-design/components/textarea";
import Tiles from "@cloudscape-design/components/tiles";
import Toggle from "@cloudscape-design/components/toggle";
import type {
  PdfFieldName,
  PdfFieldRule,
  PdfFieldRuleTarget,
  PdfLayout,
  PdfLayoutInput,
  PdfLayoutSpec,
  PdfSampleFile,
  PdfSampleResult,
  StatementParserKind,
} from "../../../shared/types";
import {
  accountNumberFormatError,
  strippedCharacterHint,
  strippedCharacterIssues,
} from "../../../shared/pdf-layout-checks";
import { dateFormatError, hasYear } from "../../../shared/date-format";
import { numberFormatError } from "../../../shared/number-format";
import { ApiError, api, toSampleFiles } from "../api/client";
import { useApp } from "../context/AppContext";
import { BREAKPOINTS, useMediaQuery } from "../hooks/useMediaQuery";
import { errorMessage, formatMoney, pluralize } from "../utils/format";
import { EmptyState } from "./common";
import { DateFormatHelp, dateFormatExampleText } from "./DateFormatHelp";
import {
  NumberFormatHelp,
  numberFormatExampleText,
} from "./NumberFormatHelp";
import type { Parity } from "./PdfPreview";

/** The page preview, with pdf.js: loaded only once the editor has a sample to show. */
const PdfPreview = lazy(() => import("./PdfPreview"));

/** Server limits (backend-api/src/services/statements/pdf-layouts.ts). */
export const PDF_LAYOUT_LIMITS = {
  name: 200,
  description: 1_000,
  label: 200,
  labels: 10,
  rules: 20,
  stops: 30,
  samples: 5,
} as const;
/** The JSON body limit is 10 MB and base64 adds a third, so samples are capped below that. */
const MAX_SAMPLE_BYTES = 7 * 1024 * 1024;
/** How long after the last change to the layout (a dragged boundary, a field) the samples are read again. */
const RETEST_DELAY_MS = 500;

export const KIND_LABELS: Record<StatementParserKind, string> = {
  bank: "Bank account",
  card: "Credit card",
};

const FIELD_LABELS: Record<PdfFieldName, string> = {
  accountNumber: "Account number",
  totalDebits: "Total debits",
  totalCredits: "Total credits",
};
const FIELD_NAMES: PdfFieldName[] = [
  "accountNumber",
  "totalDebits",
  "totalCredits",
];
/** What a field rule can read: a field, or both totals from one line. */
const TARGET_LABELS: Record<PdfFieldRuleTarget, string> = {
  ...FIELD_LABELS,
  totals: "Total debits and credits (one line)",
};
const TARGET_DESCRIPTIONS: Partial<Record<PdfFieldRuleTarget, string>> = {
  totals:
    "Read from the debit and credit columns; the line isn't a transaction",
};
const TARGET_NAMES: PdfFieldRuleTarget[] = [...FIELD_NAMES, "totals"];
const TOTALS_NEED_SPLIT =
  "Needs separate debit and credit columns, which the two totals are read from";
const MATCH_LABELS: Record<PdfFieldRule["match"], string> = {
  startsWith: "Starts with",
  endsWith: "Ends with",
  equals: "Equals",
  contains: "Contains",
};
const SOURCE_LABELS: Record<PdfFieldRule["labelSource"], string> = {
  previousCell: "Cell just before the value",
  allBefore: "All cells before the value",
};
const COMBINE_LABELS: Record<PdfFieldRule["combine"], string> = {
  set: "Sets the value",
  add: "Adds to the value",
};

/** A starting point for a layout written by hand. */
export const DEFAULT_PDF_LAYOUT_SPEC: PdfLayoutSpec = {
  kind: "bank",
  grid: {
    oddPages: [80, 300, 400, 500],
    evenPages: [80, 300, 400, 500],
    rowSnap: 4,
  },
  stripCharacters: ",$",
  period: { prefix: "", separator: "to", dateFormat: "mmm d yyyy" },
  fields: [],
  transactions: {
    dateColumn: 0,
    dateFormat: "mmm d",
    descriptionColumn: 1,
    amounts: { style: "split", debitColumn: 2, creditColumn: 3 },
    rowStyle: "dayGroups",
    splitMergedDates: false,
  },
};

const NEW_LAYOUT: PdfLayoutInput = {
  name: "",
  description: "",
  spec: DEFAULT_PDF_LAYOUT_SPEC,
};

/** Column roles by zero-based column, for the transactions summary and the page preview's column titles. */
export function columnRoles(spec: PdfLayoutSpec): Map<number, string> {
  const t = spec.transactions;
  const roles = new Map<number, string>();
  const add = (c: number, role: string) =>
    roles.set(c, roles.has(c) ? `${roles.get(c)}, ${role}` : role);
  add(t.dateColumn, "Date");
  add(t.descriptionColumn, "Description");
  if (t.amounts.style === "split") {
    add(t.amounts.debitColumn, "Debit");
    add(t.amounts.creditColumn, "Credit");
  } else add(t.amounts.column, "Amount");
  return roles;
}

// ---------- draft ----------

interface FieldDraft {
  field: PdfFieldRuleTarget;
  /** One label per line, kept as written (spaces at the ends can matter). */
  labels: string;
  match: PdfFieldRule["match"];
  labelSource: PdfFieldRule["labelSource"];
  caseSensitive: boolean;
  ignoreSign: boolean;
  combine: PdfFieldRule["combine"];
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
  /** `endOnly`: statements only print the end date; the separator is kept while it's picked. */
  periodDates: "range" | "endOnly";
  periodPrefix: string;
  periodSeparator: string;
  periodDateFormat: string;
  /** Column numbers are one-based here, as people count columns; the spec is zero-based. */
  dateColumn: string;
  dateFormat: string;
  descriptionColumn: string;
  amountStyle: "split" | "signed";
  debitColumn: string;
  creditColumn: string;
  signedColumn: string;
  positive: "debit" | "credit";
  /** `plain`: signed numbers. `custom`: an Excel number format, kept while plain is picked. */
  amountParsing: "plain" | "custom";
  amountFormat: string;
  rowStyle: "everyRow" | "dayGroups";
  descriptionAfterAmount: boolean;
  splitMergedDates: boolean;
  fields: FieldDraft[];
  /** Bank statements holding several accounts, each headed by its number in this format. */
  hasSections: boolean;
  sectionFormat: string;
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
    oddStops: s.grid.oddPages.join(", "),
    evenStops: s.grid.evenPages.join(", "),
    sameStops: s.grid.oddPages.join(",") === s.grid.evenPages.join(","),
    rowSnap: String(s.grid.rowSnap),
    stripCharacters: s.stripCharacters,
    hasPeriod: s.period !== null,
    periodDates: s.period && s.period.separator === null ? "endOnly" : "range",
    periodPrefix: s.period?.prefix ?? "",
    periodSeparator: s.period?.separator ?? "to",
    periodDateFormat: s.period?.dateFormat ?? "mmm d yyyy",
    dateColumn: oneBased(t.dateColumn),
    dateFormat: t.dateFormat,
    descriptionColumn: oneBased(t.descriptionColumn),
    amountStyle: a.style,
    debitColumn: oneBased(a.style === "split" ? a.debitColumn : a.column),
    creditColumn: a.style === "split" ? oneBased(a.creditColumn) : "",
    signedColumn: oneBased(a.style === "split" ? a.debitColumn : a.column),
    positive: a.style === "signed" ? a.positive : "debit",
    amountParsing: t.amountFormat ? "custom" : "plain",
    amountFormat: t.amountFormat ?? "",
    rowStyle: t.rowStyle,
    descriptionAfterAmount: t.descriptionAfterAmount ?? false,
    splitMergedDates: t.splitMergedDates,
    fields: s.fields.map((f) => ({ ...f, labels: f.labels.join("\n") })),
    hasSections: !!s.accountSections,
    sectionFormat: s.accountSections?.numberFormat ?? "",
  };
}

/** Label lines as written; only blank lines are dropped. */
const labelLines = (s: string) =>
  s.split(/\r?\n/).filter((l) => l.trim() !== "");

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
    grid: {
      oddPages: parseStops(d.oddStops) ?? [],
      evenPages: parseStops(evenStopsOf(d)) ?? [],
      rowSnap: Number(d.rowSnap),
    },
    stripCharacters: d.stripCharacters,
    period: d.hasPeriod
      ? {
          prefix: d.periodPrefix,
          separator:
            d.periodDates === "range" ? d.periodSeparator.trim() : null,
          dateFormat: d.periodDateFormat.trim(),
        }
      : null,
    fields: d.fields.map((f) => ({ ...f, labels: labelLines(f.labels) })),
    transactions: {
      dateColumn: col(d.dateColumn),
      dateFormat: d.dateFormat.trim(),
      descriptionColumn: col(d.descriptionColumn),
      amounts:
        d.amountStyle === "split"
          ? {
              style: "split",
              debitColumn: col(d.debitColumn),
              creditColumn: col(d.creditColumn),
            }
          : {
              style: "signed",
              column: col(d.signedColumn),
              positive: d.positive,
            },
      amountFormat:
        d.amountParsing === "custom" ? d.amountFormat.trim() : null,
      rowStyle: d.rowStyle,
      descriptionAfterAmount:
        d.rowStyle === "everyRow" && d.descriptionAfterAmount,
      splitMergedDates: d.splitMergedDates,
    },
    accountSections:
      d.kind === "bank" && d.hasSections
        ? { numberFormat: d.sectionFormat.trim() }
        : null,
  };
}

function stopsError(s: string): string | undefined {
  const stops = parseStops(s);
  if (stops === null) return "Enter numbers separated by commas";
  if (stops.length > PDF_LAYOUT_LIMITS.stops)
    return `At most ${PDF_LAYOUT_LIMITS.stops} boundaries`;
  if (stops.some((x, i) => i > 0 && x <= stops[i - 1]))
    return "Boundaries must increase from left to right";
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
  if (!d.name.trim()) e.name = "Enter a name";

  const odd = stopsError(d.oddStops);
  if (odd) e["spec.grid.oddPages"] = odd;
  const even = d.sameStops ? undefined : stopsError(d.evenStops);
  if (even) e["spec.grid.evenPages"] = even;
  const snap = Number(d.rowSnap);
  if (!d.rowSnap.trim() || !Number.isFinite(snap) || snap < 0.5 || snap > 50)
    e["spec.grid.rowSnap"] = "Enter a number from 0.5 to 50";
  if (/[\s\d]/.test(d.stripCharacters))
    e["spec.stripCharacters"] = "Digits and spaces can’t be stripped";

  if (d.hasPeriod) {
    if (d.periodDates === "endOnly") {
      if (!d.periodPrefix.trim())
        e["spec.period.prefix"] = "Enter the text before the end date";
    } else if (!d.periodSeparator.trim())
      e["spec.period.separator"] = "Enter the word between the dates";
    const f = dateFormatError(d.periodDateFormat, "dayMonthAndYear");
    if (f) e["spec.period.dateFormat"] = f;
  } else if (!hasYear(d.dateFormat)) {
    e["spec.period"] =
      "Transaction dates have no year, so the layout needs the statement period to date them";
  }

  const tf = dateFormatError(d.dateFormat, "dayAndMonth");
  if (tf) e["spec.transactions.dateFormat"] = tf;
  if (d.amountParsing === "custom") {
    const nf = numberFormatError(d.amountFormat);
    if (nf) e["spec.transactions.amountFormat"] = nf;
  }
  const cells = cellCount(d);
  const columns: [string, string][] = [
    ["spec.transactions.dateColumn", d.dateColumn],
    ["spec.transactions.descriptionColumn", d.descriptionColumn],
    ...((d.amountStyle === "split"
      ? [
          ["spec.transactions.amounts.debitColumn", d.debitColumn],
          ["spec.transactions.amounts.creditColumn", d.creditColumn],
        ]
      : [["spec.transactions.amounts.column", d.signedColumn]]) as [
      string,
      string,
    ][]),
  ];
  const seen = new Set<number>();
  for (const [path, v] of columns) {
    const n = /^\d+$/.test(v.trim()) ? Number(v) : 0;
    if (n < 1) e[path] = "Enter a column number (1 or more)";
    else if (cells !== null && n > cells)
      e[path] = `Pages have ${pluralize(cells, "column")}`;
    else if (seen.has(n)) e[path] = "Already used for another value";
    seen.add(n);
  }
  if (
    d.splitMergedDates &&
    !e["spec.transactions.dateColumn"] &&
    !e["spec.transactions.descriptionColumn"] &&
    Number(d.dateColumn) >= Number(d.descriptionColumn)
  ) {
    e["spec.transactions.splitMergedDates"] =
      "Needs the date column before the description";
  }

  if (d.kind === "bank" && d.hasSections) {
    const sections = accountNumberFormatError(d.sectionFormat);
    if (sections) e["spec.accountSections.numberFormat"] = sections;
  }

  d.fields.forEach((f, i) => {
    const labels = labelLines(f.labels);
    if (!labels.length) e[`spec.fields.${i}.labels`] = "Add at least one label";
    else if (labels.length > PDF_LAYOUT_LIMITS.labels)
      e[`spec.fields.${i}.labels`] =
        `At most ${PDF_LAYOUT_LIMITS.labels} labels`;
    else if (labels.some((l) => l.length > PDF_LAYOUT_LIMITS.label))
      e[`spec.fields.${i}.labels`] =
        `Labels can have at most ${PDF_LAYOUT_LIMITS.label} characters`;
    if (f.field === "accountNumber" && f.combine === "add")
      e[`spec.fields.${i}.combine`] = "An account number can only be set";
    if (f.field === "totals" && d.amountStyle !== "split")
      e[`spec.fields.${i}.field`] = TOTALS_NEED_SPLIT;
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
  /^spec\.transactions\.(dateColumn|dateFormat|descriptionColumn|amounts\.(debitColumn|creditColumn|column)|amountFormat|splitMergedDates|descriptionAfterAmount)$/,
  /^spec\.fields\.\d+\.labels(\.\d+)?$/,
  /^spec\.fields\.\d+\.combine$/,
  /^spec\.fields\.\d+\.field$/,
  /^spec\.accountSections(\.numberFormat)?$/,
];

/** Field errors from a server validation response, keyed by path (e.g. "spec.transactions.dateColumn"). */
function serverFieldErrors(e: unknown): Record<string, string> {
  if (!(e instanceof ApiError)) return {};
  if (e.status === 409) return { name: e.message };
  if (!Array.isArray(e.details)) return {};
  return Object.fromEntries(
    (e.details as { path?: (string | number)[]; message?: string }[])
      .filter((i) => i.path?.length)
      .map((i) => [i.path!.join("."), i.message ?? "is invalid"]),
  );
}

function sampleFilesError(files: File[]): string | undefined {
  if (files.length > PDF_LAYOUT_LIMITS.samples)
    return `Add at most ${PDF_LAYOUT_LIMITS.samples} files`;
  if (files.reduce((n, f) => n + f.size, 0) > MAX_SAMPLE_BYTES)
    return "The samples can be at most 7 MB in total";
  return undefined;
}

// ---------- sample results ----------

/** What the layout read from one sample: warnings, the period and fields, and the transactions. */
function SampleResultView({
  spec,
  sample,
  stale,
}: {
  spec: PdfLayoutSpec;
  sample: PdfSampleResult;
  stale: boolean;
}) {
  const transactions = sample.transactions.map((t, i) => ({ i, ...t }));
  const foundFields = FIELD_NAMES.filter((f) => sample.fields[f] !== undefined);
  return (
    <Container
      header={
        <Header
          variant="h2"
          description={
            stale
              ? "Reading the sample again with the changed layout…"
              : `Read from ${sample.fileName} with the layout as it is now.`
          }
        >
          Results
        </Header>
      }
    >
      <SpaceBetween size="m">
        {sample.warnings.length > 0 && (
          <Alert
            type="warning"
            header={pluralize(sample.warnings.length, "warning")}
          >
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
              label: "Statement period",
              value: sample.period
                ? sample.period.start
                  ? `${sample.period.start} to ${sample.period.end}`
                  : `Ends ${sample.period.end}`
                : spec.period
                  ? "Not found"
                  : "Not read by this layout",
            },
            {
              label: "Statement fields",
              value: foundFields.length ? (
                <SpaceBetween size="xxs">
                  {foundFields.map((f) => (
                    <Box key={f}>
                      {FIELD_LABELS[f]}: {sample.fields[f]}
                    </Box>
                  ))}
                </SpaceBetween>
              ) : (
                "None found"
              ),
            },
            {
              label: "Transactions",
              value: String(sample.transactions.length),
            },
          ]}
        />
        {sample.sections.length > 0 && (
          <Table
            variant="embedded"
            header={
              <Header
                variant="h3"
                counter={`(${sample.sections.length})`}
                description="Each account's transactions, and the totals its section lists."
              >
                Accounts
              </Header>
            }
            items={sample.sections.map((x, i) => ({ i, ...x }))}
            trackBy="i"
            columnDefinitions={[
              {
                id: "account",
                header: "Account number",
                cell: (x) => x.accountNumber,
              },
              {
                id: "transactions",
                header: "Transactions",
                cell: (x) => x.transactions,
                width: 130,
              },
              {
                id: "debits",
                header: "Total debits",
                cell: (x) =>
                  x.totalDebits === null
                    ? "Not listed"
                    : formatMoney(Number(x.totalDebits)),
                width: 140,
              },
              {
                id: "credits",
                header: "Total credits",
                cell: (x) =>
                  x.totalCredits === null
                    ? "Not listed"
                    : formatMoney(Number(x.totalCredits)),
                width: 140,
              },
            ]}
          />
        )}
        <Table
          variant="embedded"
          header={
            <Header variant="h3" counter={`(${transactions.length})`}>
              Transactions
            </Header>
          }
          items={transactions}
          trackBy="i"
          wrapLines
          loading={stale && transactions.length === 0}
          loadingText="Reading the sample"
          empty={
            <EmptyState
              title="No transactions found"
              subtitle="Check the columns, the date format and the page grid against the page preview."
            />
          }
          columnDefinitions={[
            // Fits beside the layout fields on a wide screen: long descriptions wrap (the other columns have room).
            { id: "date", header: "Date", cell: (t) => t.date, width: 120 },
            {
              id: "description",
              header: "Description",
              cell: (t) => t.description,
              minWidth: 160,
            },
            {
              id: "debit",
              header: "Debit",
              cell: (t) => (t.debit === null ? "" : formatMoney(t.debit)),
              width: 104,
            },
            {
              id: "credit",
              header: "Credit",
              cell: (t) => (t.credit === null ? "" : formatMoney(t.credit)),
              width: 104,
            },
            ...(spec.kind === "bank"
              ? [
                  {
                    id: "account",
                    header: "Account",
                    cell: (t: (typeof transactions)[number]) =>
                      t.accountNumber ?? "",
                    width: 160,
                  },
                ]
              : []),
          ]}
        />
      </SpaceBetween>
    </Container>
  );
}

function SampleUpload({
  files,
  onChange,
  errorText,
}: {
  files: File[];
  onChange: (files: File[]) => void;
  errorText?: string;
}) {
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
      i18nStrings={{
        uploadButtonText: (multiple) =>
          multiple ? "Choose PDFs" : "Choose PDF",
      }}
    />
  );
}

// ---------- editor ----------

type Step = "start" | "edit";
type Submitted = "none" | "spec" | "all";

export interface PdfLayoutEditorProps {
  /** The layout to edit, or to duplicate when `editingId` is null. Null: a new layout. */
  initial: PdfLayoutInput | null;
  editingId: string | null;
  /** For a new layout: start with sample PDFs (the default, after a choice step) or go straight to the manual editor. */
  startWith?: "samples" | "manual";
  onCancel: () => void;
  onSaved: (layout: PdfLayout) => void;
}

/** The PDF layout editor, as the content of its own page (remount it with a `key` to start over). */
export function PdfLayoutEditor({
  initial,
  editingId,
  startWith,
  onCancel,
  onSaved,
}: PdfLayoutEditorProps) {
  const { notify } = useApp();
  const [step, setStep] = useState<Step>(() =>
    !initial && editingId === null && startWith !== "manual" ? "start" : "edit",
  );
  const [source, setSource] = useState<"samples" | "manual">(
    startWith ?? "samples",
  );
  const [kindHint, setKindHint] = useState<"detect" | StatementParserKind>(
    "detect",
  );
  const [files, setFiles] = useState<File[]>([]);
  const [analyzing, setAnalyzing] = useState(false);
  const [startError, setStartError] = useState<string>();
  const [notes, setNotes] = useState<string[]>([]);
  const [d, setD] = useState<Draft>(() => toDraft(initial ?? NEW_LAYOUT));
  const [submitted, setSubmitted] = useState<Submitted>("none");
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string>();
  const [saving, setSaving] = useState(false);
  /** Test (or analysis) results: the spec that produced them (and its JSON as the draft gives it), and the files read. */
  const [results, setResults] = useState<{
    key: string;
    spec: PdfLayoutSpec;
    files: File[];
    samples: PdfSampleResult[];
  } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string>();
  /** The sample shown in the preview, by index into `files`. */
  const [shown, setShown] = useState(0);
  /** The latest test (older answers are dropped). */
  const testSeq = useRef(0);
  /** The samples, base64-encoded once per selection rather than on every re-test. */
  const encoded = useRef<{
    files: File[];
    data: Promise<PdfSampleFile[]>;
  } | null>(null);
  const wide = useMediaQuery(BREAKPOINTS.wide);

  const sampleFiles = () => {
    if (encoded.current?.files !== files)
      encoded.current = { files, data: toSampleFiles(files) };
    return encoded.current.data;
  };

  const set = (patch: Partial<Draft>) => {
    setD((prev) => ({ ...prev, ...patch }));
    setServerErrors({});
  };
  const setField = (i: number, patch: Partial<FieldDraft>) =>
    set({ fields: d.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) });

  const clientErrors = validate(d);
  /** `nested`: also show server errors on the value's items (e.g. one label, one boundary). */
  const err = (path: string, nested = false): string | undefined => {
    const client =
      submitted === "all" || (submitted === "spec" && path.startsWith("spec."))
        ? clientErrors[path]
        : undefined;
    return (
      client ??
      serverErrors[path] ??
      (nested
        ? Object.entries(serverErrors).find(([k]) =>
            k.startsWith(`${path}.`),
          )?.[1]
        : undefined)
    );
  };
  /**
   * Warnings, by error path: text the layout looks for that holds a character "Characters to remove" takes out
   * of the statement first, so it can never match. Shown as you type; saving is still allowed.
   */
  const stripped = strippedCharacterIssues(toSpec(d));
  const warn = (path: string): string | undefined => {
    const issue = stripped.find((i) => i.path === path);
    return issue ? strippedCharacterHint(issue.characters) : undefined;
  };
  const filesError = sampleFilesError(files);
  const cells = cellCount(d);
  const endOnly = d.periodDates === "endOnly";
  /** The layout as JSON, when it can be tested (null: its fields have errors). */
  const specKey = Object.keys(clientErrors).some((k) => k.startsWith("spec."))
    ? null
    : JSON.stringify(toSpec(d));
  /** The results are for the layout and the samples as they are now. */
  const upToDate =
    results !== null && results.files === files && results.key === specKey;

  const applyServerErrors = (e: unknown) => {
    const fields = serverFieldErrors(e);
    setServerErrors(fields);
    const unshown = Object.entries(fields).filter(
      ([k]) => !SHOWN.some((re) => re.test(k)),
    );
    if (!Object.keys(fields).length) return errorMessage(e);
    return unshown.length
      ? `Check the highlighted fields. ${unshown.map(([k, m]) => `${k}: ${m}`).join("; ")}`
      : "Check the highlighted fields.";
  };

  const analyze = async () => {
    if (!files.length) return setStartError("Add at least one sample PDF.");
    if (filesError) return;
    setAnalyzing(true);
    setStartError(undefined);
    try {
      const a = await api.pdfLayouts.analyze({
        files: await sampleFiles(),
        ...(kindHint === "detect" ? {} : { kind: kindHint }),
      });
      const draft = toDraft({
        name: a.suggestedName.slice(0, PDF_LAYOUT_LIMITS.name),
        description: "",
        spec: a.spec,
      });
      setD(draft);
      setNotes(a.notes);
      setResults({
        key: JSON.stringify(toSpec(draft)),
        spec: a.spec,
        files,
        samples: a.samples,
      });
      setStep("edit");
    } catch (e) {
      setStartError(errorMessage(e));
    } finally {
      setAnalyzing(false);
    }
  };

  /** Reads the samples with `spec` (`key`: its JSON). */
  const test = async (spec: PdfLayoutSpec, key: string) => {
    const tested = files;
    const seq = ++testSeq.current;
    setTesting(true);
    try {
      const samples = await api.pdfLayouts.test({
        spec,
        files: await sampleFiles(),
      });
      if (seq !== testSeq.current) return;
      setResults({ key, spec, files: tested, samples });
      setTestError(undefined);
    } catch (e) {
      if (seq === testSeq.current) setTestError(applyServerErrors(e));
    } finally {
      if (seq === testSeq.current) setTesting(false);
    }
  };

  /** The "Read again" button: like the automatic test, but says why it can't run. */
  const runTest = () => {
    setTestError(undefined);
    if (!files.length) return setTestError("Add at least one sample PDF.");
    if (filesError) return;
    if (specKey === null) {
      if (submitted === "none") setSubmitted("spec");
      return setTestError("Fix the highlighted fields before testing.");
    }
    void test(toSpec(d), specKey);
  };

  // Whenever the layout (a dragged boundary, any field) or the samples change, read the samples again once
  // the changes pause. Only a layout without errors is tested; the results stay until the next test.
  const latestTest = useRef(test);
  useEffect(() => {
    latestTest.current = test;
  });
  useEffect(() => {
    if (
      step !== "edit" ||
      specKey === null ||
      !files.length ||
      filesError ||
      upToDate
    )
      return;
    const timer = window.setTimeout(
      () =>
        void latestTest.current(JSON.parse(specKey) as PdfLayoutSpec, specKey),
      RETEST_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [step, specKey, files, filesError, upToDate]);

  /** A boundary dragged in the preview: the layout changes, and the samples are read again (above). */
  const moveStop = (parity: Parity, index: number, x: number) => {
    const key = parity === "even" && !d.sameStops ? "evenStops" : "oddStops";
    const stops = parseStops(d[key]) ?? [];
    stops[index] = x;
    set({ [key]: stops.join(", ") });
  };

  const save = async () => {
    setSubmitted("all");
    if (Object.keys(clientErrors).length) return;
    setSaving(true);
    setFormError(undefined);
    try {
      const input: PdfLayoutInput = {
        name: d.name.trim(),
        description: d.description.trim(),
        spec: toSpec(d),
      };
      const saved =
        editingId !== null
          ? await api.pdfLayouts.update(editingId, input)
          : await api.pdfLayouts.create(input);
      notify(
        "success",
        saved.name,
        editingId !== null ? "PDF layout updated" : "PDF layout created",
      );
      onSaved(saved);
    } catch (e) {
      setFormError(applyServerErrors(e));
    } finally {
      setSaving(false);
    }
  };

  // Fields laid out side by side keep their help text below the input, so the inputs of one row line up.
  const columnInput = (
    path: string,
    label: string,
    value: string,
    onChange: (v: string) => void,
    help?: string,
  ) => (
    <FormField label={label} constraintText={help} errorText={err(path)}>
      <Input
        type="number"
        inputMode="numeric"
        value={value}
        onChange={(e) => onChange(e.detail.value)}
        placeholder="Column number"
      />
    </FormField>
  );

  // The same buttons at the top of the page (in its header) and at the bottom (under the form).
  const actionButtons = (
    <SpaceBetween direction="horizontal" size="xs">
      <Button variant="link" onClick={onCancel}>
        Cancel
      </Button>
      {step === "start" ? (
        source === "samples" ? (
          <Button variant="primary" loading={analyzing} onClick={analyze}>
            Analyze
          </Button>
        ) : (
          <Button variant="primary" onClick={() => setStep("edit")}>
            Continue
          </Button>
        )
      ) : (
        <Button variant="primary" loading={saving} onClick={save}>
          Save
        </Button>
      )}
    </SpaceBetween>
  );
  const actions = <Box float="right">{actionButtons}</Box>;

  const startStep = (
    <SpaceBetween size="l">
      <FormField label="How do you want to start?">
        <Tiles
          value={source}
          onChange={(e) => setSource(e.detail.value as "samples" | "manual")}
          columns={2}
          items={[
            {
              value: "samples",
              label: "From sample PDFs",
              description:
                "Upload a few statements of the same kind. Their columns, dates, amounts and totals are worked out for you to check and correct.",
            },
            {
              value: "manual",
              label: "Manually",
              description:
                "Start from a basic layout and set the page grid, columns and formats yourself.",
            },
          ]}
        />
      </FormField>
      {source === "samples" && (
        <>
          <FormField
            label="Sample statements"
            description="Several statements from the same bank and account type give the best results."
          >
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
              onChange={(e) =>
                setKindHint(e.detail.selectedId as typeof kindHint)
              }
              options={[
                { id: "detect", text: "Detect" },
                { id: "bank", text: "Bank account" },
                { id: "card", text: "Credit card" },
              ]}
            />
          </FormField>
          {analyzing && (
            <Alert type="info">
              Reading the samples. This can take a few seconds.
            </Alert>
          )}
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
          label: "Field",
          errorText: (_f, i) => err(`spec.fields.${i}.field`, true),
          constraintText: (f) =>
            f.field === "totals"
              ? "For a line listing both totals, e.g. “Closing totals 1,565.00 4,227.23”. They are read from the debit and credit columns, and lines with this label are never read as transactions."
              : undefined,
          control: (f, i) => (
            <Select
              selectedOption={{ value: f.field, label: TARGET_LABELS[f.field] }}
              options={TARGET_NAMES.map((n) => ({
                value: n,
                label: TARGET_LABELS[n],
                description: TARGET_DESCRIPTIONS[n],
                disabled:
                  (n === "accountNumber" && d.kind === "card") ||
                  (n === "totals" && d.amountStyle !== "split"),
                disabledReason:
                  n === "totals" ? TOTALS_NEED_SPLIT : undefined,
              }))}
              onChange={(e) => {
                const field = e.detail.selectedOption
                  .value as PdfFieldRuleTarget;
                setField(i, {
                  field,
                  ...(field === "accountNumber"
                    ? { combine: "set" as const }
                    : {}),
                });
              }}
            />
          ),
        },
        {
          label: "Labels",
          constraintText:
            "One per line. Compared as written, including spaces at the ends.",
          errorText: (_f, i) => err(`spec.fields.${i}.labels`, true),
          warningText: (_f, i) => warn(`spec.fields.${i}.labels`),
          control: (f, i) => (
            <Textarea
              value={f.labels}
              rows={2}
              onChange={(e) => setField(i, { labels: e.detail.value })}
              placeholder={
                f.field === "totals"
                  ? "e.g. Closing totals"
                  : "e.g. Total deposits\nTotal credits"
              }
            />
          ),
        },
        {
          label: "Label match",
          control: (f, i) => (
            <Select
              selectedOption={{ value: f.match, label: MATCH_LABELS[f.match] }}
              options={(
                Object.keys(MATCH_LABELS) as PdfFieldRule["match"][]
              ).map((m) => ({ value: m, label: MATCH_LABELS[m] }))}
              onChange={(e) =>
                setField(i, {
                  match: e.detail.selectedOption.value as PdfFieldRule["match"],
                })
              }
            />
          ),
        },
        {
          label: "Label location",
          control: (f, i) => (
            <Select
              selectedOption={{
                value: f.labelSource,
                label: SOURCE_LABELS[f.labelSource],
              }}
              options={(
                Object.keys(SOURCE_LABELS) as PdfFieldRule["labelSource"][]
              ).map((m) => ({
                value: m,
                label: SOURCE_LABELS[m],
                description:
                  m === "allBefore" ? "Joined without spaces" : undefined,
              }))}
              onChange={(e) =>
                setField(i, {
                  labelSource: e.detail.selectedOption
                    .value as PdfFieldRule["labelSource"],
                })
              }
            />
          ),
        },
        {
          label: "Options",
          control: (f, i) => (
            <SpaceBetween size="xxs">
              <Checkbox
                checked={f.caseSensitive}
                onChange={(e) =>
                  setField(i, { caseSensitive: e.detail.checked })
                }
              >
                Case-sensitive
              </Checkbox>
              {f.field !== "accountNumber" && (
                <Checkbox
                  checked={f.ignoreSign}
                  onChange={(e) =>
                    setField(i, { ignoreSign: e.detail.checked })
                  }
                >
                  Ignore sign
                </Checkbox>
              )}
            </SpaceBetween>
          ),
        },
        {
          label: "Each match",
          errorText: (_f, i) => err(`spec.fields.${i}.combine`),
          control: (f, i) => (
            <Select
              selectedOption={{
                value: f.combine,
                label: COMBINE_LABELS[f.combine],
              }}
              options={(
                Object.keys(COMBINE_LABELS) as PdfFieldRule["combine"][]
              ).map((m) => ({
                value: m,
                label: COMBINE_LABELS[m],
                description:
                  m === "set"
                    ? "The first readable match wins"
                    : "Once set, later matches are added (e.g. interest and fees)",
                disabled: m === "add" && f.field === "accountNumber",
              }))}
              onChange={(e) =>
                setField(i, {
                  combine: e.detail.selectedOption
                    .value as PdfFieldRule["combine"],
                })
              }
            />
          ),
        },
      ]}
      gridLayout={[
        {
          breakpoint: "s",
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
              field:
                d.kind === "bank" &&
                !d.fields.some((f) => f.field === "accountNumber")
                  ? "accountNumber"
                  : "totalDebits",
              labels: "",
              match: "startsWith",
              labelSource: "previousCell",
              caseSensitive: false,
              ignoreSign: false,
              combine: "set",
            },
          ],
        })
      }
      onRemoveButtonClick={(e) =>
        set({ fields: d.fields.filter((_, i) => i !== e.detail.itemIndex) })
      }
      disableAddButton={d.fields.length >= PDF_LAYOUT_LIMITS.rules}
      addButtonText="Add field rule"
      removeButtonText="Remove"
      empty="No statement fields are read."
      additionalInfo={
        d.fields.length >= PDF_LAYOUT_LIMITS.rules
          ? `A layout can have at most ${PDF_LAYOUT_LIMITS.rules} rules.`
          : undefined
      }
    />
  );

  const fieldsSection = (
    <SpaceBetween size="l">
      <Container header={<Header variant="h2">Basics</Header>}>
        <SpaceBetween size="l">
          <ColumnLayout columns={2}>
            <FormField label="Name" errorText={err("name")}>
              <Input
                value={d.name}
                onChange={(e) => set({ name: e.detail.value })}
                placeholder="e.g. Example Bank chequing statement"
                nativeInputAttributes={{ maxLength: PDF_LAYOUT_LIMITS.name }}
              />
            </FormField>
            <FormField
              label="Description"
              constraintText="Optional"
              errorText={err("description")}
            >
              <Input
                value={d.description}
                onChange={(e) => set({ description: e.detail.value })}
                nativeInputAttributes={{
                  maxLength: PDF_LAYOUT_LIMITS.description,
                }}
              />
            </FormField>
          </ColumnLayout>
          <FormField label="Statement kind" stretch>
            <Tiles
              value={d.kind}
              onChange={(e) =>
                set({ kind: e.detail.value as StatementParserKind })
              }
              columns={2}
              items={[
                {
                  value: "bank",
                  label: "Bank account",
                  description:
                    "Rows carry the statement's account number. Money in becomes a deposit and money out an expense.",
                },
                {
                  value: "card",
                  label: "Credit card",
                  description:
                    "One account per file. Rows are expenses, credits are refunds, and card payments are skipped.",
                },
              ]}
            />
          </FormField>
        </SpaceBetween>
      </Container>

      <Container
        header={
          <Header
            variant="h2"
            description="Column boundaries are x positions in points (72 per inch), from left to right. Or drag the dashed lines in the sample's page preview."
          >
            Page grid
          </Header>
        }
      >
        <SpaceBetween size="l">
          <ColumnLayout columns={2}>
            <FormField
              label={
                d.sameStops ? "Column boundaries" : "Odd-page column boundaries"
              }
              constraintText={
                cells !== null
                  ? `Rows are cut into ${pluralize(cells, "column")}.`
                  : undefined
              }
              errorText={
                err("spec.grid.oddPages", true) ??
                (d.sameStops ? err("spec.grid.evenPages", true) : undefined)
              }
            >
              <Input
                value={d.oddStops}
                onChange={(e) => set({ oddStops: e.detail.value })}
                placeholder="e.g. 80, 300, 400, 500"
              />
            </FormField>
            {!d.sameStops && (
              <FormField
                label="Even-page column boundaries"
                errorText={err("spec.grid.evenPages", true)}
              >
                <Input
                  value={d.evenStops}
                  onChange={(e) => set({ evenStops: e.detail.value })}
                  placeholder="e.g. 70, 290, 390, 490"
                />
              </FormField>
            )}
          </ColumnLayout>
          <Toggle
            checked={d.sameStops}
            onChange={(e) =>
              set({
                sameStops: e.detail.checked,
                ...(e.detail.checked ? {} : { evenStops: d.oddStops }),
              })
            }
          >
            Even pages use the same boundaries
          </Toggle>
          <ColumnLayout columns={2}>
            <FormField
              label="Row band height"
              constraintText="Lines whose bottoms fall in the same band of this many points form one row."
              errorText={err("spec.grid.rowSnap")}
            >
              <Input
                type="number"
                inputMode="decimal"
                value={d.rowSnap}
                onChange={(e) => set({ rowSnap: e.detail.value })}
              />
            </FormField>
            <FormField
              label="Characters to remove"
              constraintText="Optional. Removed from the text before it is read, e.g. thousands separators and currency signs."
              errorText={err("spec.stripCharacters")}
              warningText={
                stripped.length > 0
                  ? `Also in text the layout looks for, which then can’t match: ${stripped.map((i) => `${i.what.charAt(0).toLowerCase()}${i.what.slice(1)} (${i.characters.join(" ")})`).join("; ")}.`
                  : undefined
              }
            >
              <Input
                value={d.stripCharacters}
                onChange={(e) => set({ stripCharacters: e.detail.value })}
                placeholder=",$"
                nativeInputAttributes={{ maxLength: 20 }}
              />
            </FormField>
          </ColumnLayout>
        </SpaceBetween>
      </Container>

      <Container
        header={
          <Header
            variant="h2"
            description='Read from a line like "Statement from Dec 15 to Jan 14 2026", or "Statement date: Jan 14 2026". Needed when transaction dates have no year.'
          >
            Statement period
          </Header>
        }
      >
        <SpaceBetween size="l">
          <FormField errorText={err("spec.period")}>
            <Toggle
              checked={d.hasPeriod}
              onChange={(e) => set({ hasPeriod: e.detail.checked })}
            >
              Statements show their period
            </Toggle>
          </FormField>
          {d.hasPeriod && (
            <FormField label="Dates shown">
              <RadioGroup
                value={d.periodDates}
                onChange={(e) =>
                  set({
                    periodDates: e.detail.value as Draft["periodDates"],
                  })
                }
                items={[
                  {
                    value: "range",
                    label: "Start and end dates",
                  },
                  {
                    value: "endOnly",
                    label: "Only the end date",
                    description:
                      "Transaction dates without a year are taken from the 11 months up to it.",
                  },
                ]}
              />
            </FormField>
          )}
          {d.hasPeriod && (
            <ColumnLayout columns={endOnly ? 2 : 3}>
              <FormField
                label={
                  endOnly ? "Text before the end date" : "Text before the dates"
                }
                constraintText={
                  endOnly
                    ? "As printed, with any colon. It tells the end date from other dates."
                    : "Optional"
                }
                errorText={err("spec.period.prefix")}
                warningText={warn("spec.period.prefix")}
              >
                <Input
                  value={d.periodPrefix}
                  onChange={(e) => set({ periodPrefix: e.detail.value })}
                  placeholder={
                    endOnly ? "e.g. Statement date:" : "e.g. Statement from"
                  }
                  nativeInputAttributes={{ maxLength: PDF_LAYOUT_LIMITS.label }}
                />
              </FormField>
              {!endOnly && (
                <FormField
                  label="Word between the dates"
                  errorText={err("spec.period.separator")}
                  warningText={warn("spec.period.separator")}
                >
                  <Input
                    value={d.periodSeparator}
                    onChange={(e) => set({ periodSeparator: e.detail.value })}
                    placeholder="e.g. to"
                    nativeInputAttributes={{
                      maxLength: PDF_LAYOUT_LIMITS.label,
                    }}
                  />
                </FormField>
              )}
              <FormField
                label="Date format"
                info={<DateFormatHelp use={endOnly ? "endDate" : "period"} />}
                constraintText={
                  dateFormatExampleText(
                    d.periodDateFormat,
                    endOnly ? "endDate" : "period",
                  ) ??
                  (endOnly
                    ? "With the year."
                    : "With the year. The start date may leave it out.")
                }
                errorText={err("spec.period.dateFormat")}
                warningText={warn("spec.period.dateFormat")}
              >
                <Input
                  value={d.periodDateFormat}
                  onChange={(e) => set({ periodDateFormat: e.detail.value })}
                  placeholder="e.g. mmmm d yyyy"
                  nativeInputAttributes={{ maxLength: 100 }}
                />
              </FormField>
            </ColumnLayout>
          )}
        </SpaceBetween>
      </Container>

      {d.kind === "bank" && (
        <Container
          header={
            <Header
              variant="h2"
              description="For statements that hold several accounts (chequing, savings…), each in a section headed by its account number."
            >
              Accounts
            </Header>
          }
        >
          <SpaceBetween size="l">
            <FormField errorText={err("spec.accountSections")}>
              <Toggle
                checked={d.hasSections}
                onChange={(e) => set({ hasSections: e.detail.checked })}
                description="Each account's transactions are imported to the account with its number. Statement totals are read and checked for each account."
              >
                Statements hold several accounts
              </Toggle>
            </FormField>
            {d.hasSections && (
              <FormField
                label="Account number format"
                description="How each section's account number is printed, on a line of its own. A line in this format starts that account's section; its transactions are those below it, up to the next account."
                constraintText="# a digit, ? a letter or digit; other characters as written (spaces are optional). Put * at the start or end for other text on the line that isn't part of the number."
                errorText={err("spec.accountSections.numberFormat")}
                warningText={warn("spec.accountSections.numberFormat")}
              >
                <Input
                  value={d.sectionFormat}
                  onChange={(e) => set({ sectionFormat: e.detail.value })}
                  placeholder="e.g. ############ (###)"
                  nativeInputAttributes={{ maxLength: 100 }}
                />
              </FormField>
            )}
            {d.hasSections &&
              d.fields.some((f) => f.field === "accountNumber") && (
                <Box color="text-body-secondary" variant="small">
                  The account number rule under Statement fields only applies
                  before the first account&apos;s section; each section has its
                  own number.
                </Box>
              )}
          </SpaceBetween>
        </Container>
      )}

      <Container
        header={
          <Header
            variant="h2"
            description="Count columns from 1, as numbered in the page preview."
          >
            Transactions
          </Header>
        }
      >
        <SpaceBetween size="l">
          <ColumnLayout columns={2}>
            {columnInput(
              "spec.transactions.dateColumn",
              "Date column",
              d.dateColumn,
              (v) => set({ dateColumn: v }),
            )}
            <FormField
              label="Date format"
              info={<DateFormatHelp use="transaction" />}
              constraintText={
                dateFormatExampleText(d.dateFormat, "transaction") ??
                "Excel date codes, e.g. mmm d. Without a year, dates take the statement period's year."
              }
              errorText={err("spec.transactions.dateFormat")}
              warningText={warn("spec.transactions.dateFormat")}
            >
              <Input
                value={d.dateFormat}
                onChange={(e) => set({ dateFormat: e.detail.value })}
                placeholder="e.g. mmm d"
                nativeInputAttributes={{ maxLength: 100 }}
              />
            </FormField>
            {columnInput(
              "spec.transactions.descriptionColumn",
              "Description column",
              d.descriptionColumn,
              (v) => set({ descriptionColumn: v }),
            )}
          </ColumnLayout>
          <FormField label="Amounts">
            <RadioGroup
              value={d.amountStyle}
              onChange={(e) =>
                set({ amountStyle: e.detail.value as Draft["amountStyle"] })
              }
              items={[
                { value: "split", label: "Separate debit and credit columns" },
                { value: "signed", label: "One signed amount column" },
              ]}
            />
          </FormField>
          {d.amountStyle === "split" ? (
            <ColumnLayout columns={2}>
              {columnInput(
                "spec.transactions.amounts.debitColumn",
                "Debit column",
                d.debitColumn,
                (v) => set({ debitColumn: v }),
                "Money out: withdrawals or charges.",
              )}
              {columnInput(
                "spec.transactions.amounts.creditColumn",
                "Credit column",
                d.creditColumn,
                (v) => set({ creditColumn: v }),
                "Money in: deposits, payments or refunds.",
              )}
            </ColumnLayout>
          ) : (
            <ColumnLayout columns={2}>
              {columnInput(
                "spec.transactions.amounts.column",
                "Amount column",
                d.signedColumn,
                (v) => set({ signedColumn: v }),
              )}
              <FormField label="Positive amounts are">
                <SegmentedControl
                  selectedId={d.positive}
                  onChange={(e) =>
                    set({ positive: e.detail.selectedId as Draft["positive"] })
                  }
                  options={[
                    { id: "debit", text: "Debits" },
                    { id: "credit", text: "Credits" },
                  ]}
                />
              </FormField>
            </ColumnLayout>
          )}
          <ColumnLayout columns={2}>
            <FormField label="Amounts are written as">
              <RadioGroup
                value={d.amountParsing}
                onChange={(e) =>
                  set({
                    amountParsing: e.detail.value as Draft["amountParsing"],
                  })
                }
                items={[
                  {
                    value: "plain",
                    label: "Plain numbers",
                    description: "Such as 1234.56 and -28.30.",
                  },
                  {
                    value: "custom",
                    label: "A custom number format",
                    description:
                      "For negative amounts in parentheses, marked CR, and so on.",
                  },
                ]}
              />
            </FormField>
            {d.amountParsing === "custom" && (
              <FormField
                label="Number format"
                info={<NumberFormatHelp />}
                constraintText={
                  numberFormatExampleText(d.amountFormat) ??
                  "Excel number codes, e.g. 0.00;0.00 \"CR\" or #,##0.00;(#,##0.00)."
                }
                errorText={err("spec.transactions.amountFormat")}
                warningText={warn("spec.transactions.amountFormat")}
              >
                <Input
                  value={d.amountFormat}
                  onChange={(e) => set({ amountFormat: e.detail.value })}
                  placeholder='e.g. 0.00;0.00 "CR"'
                  nativeInputAttributes={{ maxLength: 100 }}
                />
              </FormField>
            )}
          </ColumnLayout>
          <FormField label="Rows" stretch>
            <Tiles
              value={d.rowStyle}
              onChange={(e) =>
                set({ rowStyle: e.detail.value as Draft["rowStyle"] })
              }
              columns={2}
              items={[
                {
                  value: "everyRow",
                  label: "Every transaction has its own date",
                  description:
                    "The description may continue on the lines below. Lines after the amount are ignored, unless descriptions continue below the amount.",
                },
                {
                  value: "dayGroups",
                  label: "A date starts a day's transactions",
                  description:
                    "Transactions without a date share the one above. Description lines are held until the line with the amount.",
                },
              ]}
            />
          </FormField>
          {d.rowStyle === "everyRow" && (
            <FormField
              errorText={err("spec.transactions.descriptionAfterAmount")}
            >
              <Checkbox
                checked={d.descriptionAfterAmount}
                onChange={(e) =>
                  set({ descriptionAfterAmount: e.detail.checked })
                }
                description="For statements that print the amount on a transaction's first line and its details on the lines below. Those lines are joined to it up to the next date, a total or the end of the page. Leave off when the lines below are reference numbers."
              >
                Description continues below the amount
              </Checkbox>
            </FormField>
          )}
          <FormField errorText={err("spec.transactions.splitMergedDates")}>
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
            description="Values read next to a label: the last non-empty cell of a row whose label matches, or both totals from the debit and credit columns when one line lists them. Totals are checked against the transactions found."
          >
            Statement fields
          </Header>
        }
      >
        {fieldsRules}
      </Container>
    </SpaceBetween>
  );

  const shownIndex = Math.min(shown, Math.max(files.length - 1, 0));
  const shownFile = files[shownIndex] as File | undefined;
  /** The last result for the file shown (its rows place the highlights), even while a newer test runs. */
  const shownSample =
    results && results.files === files
      ? (results.samples[shownIndex] ?? null)
      : null;
  const roles = columnRoles(toSpec(d));
  const validStops = (v: string) => (stopsError(v) ? null : parseStops(v));
  const specHasErrors = specKey === null;

  const previewSection = (
    <SpaceBetween size="l">
      <Container
        header={
          <Header
            variant="h2"
            description="Drag a dashed line to move a column boundary. The samples are read again after every change to the layout; they are only read for this and never stored."
            actions={
              <SpaceBetween
                direction="horizontal"
                size="xs"
                alignItems="center"
              >
                {testing && (
                  <StatusIndicator type="loading">Reading</StatusIndicator>
                )}
                <Button onClick={runTest} disabled={testing}>
                  Read again
                </Button>
              </SpaceBetween>
            }
          >
            Sample statement
          </Header>
        }
      >
        <SpaceBetween size="m">
          <SampleUpload
            files={files}
            onChange={(f) => {
              setFiles(f);
              setTestError(undefined);
            }}
            errorText={filesError}
          />
          {files.length > 1 && (
            <FormField label="Sample shown">
              <Select
                selectedOption={{
                  value: String(shownIndex),
                  label: files[shownIndex]?.name,
                }}
                options={files.map((f, i) => ({
                  value: String(i),
                  label: f.name,
                }))}
                onChange={(e) =>
                  setShown(Number(e.detail.selectedOption.value))
                }
              />
            </FormField>
          )}
          {testError && <Alert type="error">{testError}</Alert>}
          {specHasErrors && files.length > 0 && (
            <Alert
              type="warning"
              action={
                submitted === "none" ? (
                  <Button onClick={() => setSubmitted("spec")}>
                    Show the problems
                  </Button>
                ) : undefined
              }
            >
              The layout has errors, so the sample isn’t read again until
              they’re fixed. The preview shows the last result.
            </Alert>
          )}
          {shownFile ? (
            <Suspense
              fallback={
                <StatusIndicator type="loading">
                  Loading the PDF viewer
                </StatusIndicator>
              }
            >
              <PdfPreview
                // Another file starts the preview over (first page, its own size).
                key={`${shownIndex}:${shownFile.name}:${shownFile.size}:${shownFile.lastModified}`}
                file={shownFile}
                sample={shownSample}
                stops={{
                  odd: validStops(d.oddStops),
                  even: validStops(evenStopsOf(d)),
                }}
                sameStops={d.sameStops}
                columnRole={(c) => roles.get(c)}
                onStopChange={moveStop}
              />
            </Suspense>
          ) : (
            <EmptyState
              title="No sample"
              subtitle="Add a sample PDF statement to see its pages here, with the layout's columns over them."
            />
          )}
        </SpaceBetween>
      </Container>
      {shownSample && results && (
        <SampleResultView
          spec={results.spec}
          sample={shownSample}
          stale={!upToDate && !specHasErrors}
        />
      )}
    </SpaceBetween>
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
        {wide ? (
          // Wide screens: the preview takes most of the width, with the layout's fields in a resizable panel
          // beside it. Each side scrolls on its own, within a height that (scrolled to) leaves the top navigation
          // and the form's buttons in view.
          <div style={{ height: "max(560px, calc(100vh - 170px))" }}>
            <PanelLayout
              panelPosition="side-end"
              resizable
              scrollable
              defaultPanelSize={460}
              minPanelSize={340}
              maxPanelSize={900}
              i18nStrings={{
                resizeHandleAriaLabel: "Resize the layout fields panel",
                resizeHandleTooltipText: "Drag or select to resize",
              }}
              mainContent={<div style={{ padding: 4 }}>{previewSection}</div>}
              panelContent={<div style={{ padding: 4 }}>{fieldsSection}</div>}
            />
          </div>
        ) : (
          <>
            {fieldsSection}
            {previewSection}
          </>
        )}
      </SpaceBetween>
    </Form>
  );

  const title = editingId !== null ? "Edit PDF layout" : "Create PDF layout";
  return (
    <ContentLayout
      header={
        <Header
          variant="h1"
          actions={actionButtons}
          description={
            step === "start"
              ? "Start from sample statements, or set the layout up by hand."
              : "Everything needed to read one family of PDF statements, checked against sample statements as you change it."
          }
        >
          {editingId !== null ? `${title}: ${initial?.name ?? ""}` : title}
        </Header>
      }
    >
      {step === "start" ? (
        <Form actions={actions}>
          <Container>{startStep}</Container>
        </Form>
      ) : (
        editStep
      )}
    </ContentLayout>
  );
}
