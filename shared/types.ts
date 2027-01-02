// API contract shared by server and web. Dates are ISO "YYYY-MM-DD" strings.

export type Scope = 'personal' | 'corporate' | 'all';

export interface Paged<T> {
  items: T[];
  total: number;
  /** Sum of `amount` across all filtered rows (expenses and deposits only). */
  totalAmount?: number;
}

export interface Account {
  accountIdx: number;
  name: string;
  isCreditCard: boolean;
  isCorporate: boolean;
  isActive: boolean;
  accountNumbers: string[];
  /** Case-insensitive text matched against uploaded statement file names to pick this account. */
  statementFilePattern: string | null;
  firstTransactionMonth: string | null;
  lastTransactionMonth: string | null;
  missingMonthCount: number | null;
  transactionCount: number;
  paymentCount: number;
}

export interface AccountInput {
  name: string;
  isCreditCard: boolean;
  isCorporate: boolean;
  isActive: boolean;
  accountNumbers: string[];
  statementFilePattern?: string | null;
}

export interface Payee {
  payeeIdx: number;
  payee: string;
  accountNum: string;
  isActive: boolean;
  payeeCategory: string;
  paymentPeriod: number;
  lastPaymentDate: string | null;
  lastPaymentAmount: number | null;
  nextPaymentDate: string | null;
  paymentCount: number;
}

export interface PayeeInput {
  payee: string;
  accountNum: string;
  isActive: boolean;
  payeeCategory: string;
  paymentPeriod: number;
}

export interface Payment {
  paymentIdx: number;
  payeeIdx: number;
  payeeName: string;
  payeeCategory: string;
  transactionDate: string;
  amount: number;
  confirmation: string | null;
  payerAccountIdx: number;
  payerAccountName: string;
}

export interface PaymentInput {
  payeeIdx: number;
  transactionDate: string;
  amount: number;
  confirmation: string | null;
  payerAccountIdx: number;
}

export type DueStatus = 'overdue' | 'due-soon' | 'scheduled';

export interface UpcomingPayment {
  paymentIdx: number;
  payeeIdx: number;
  payee: string;
  payeeCategory: string;
  lastPaymentDate: string;
  nextPaymentDate: string;
  amount: number;
  confirmation: string | null;
  payerAccountIdx: number;
  payerAccountName: string;
  paymentPeriod: number;
  daysUntilDue: number;
  status: DueStatus;
  /** Matches the legacy vw_upcoming_payments window. */
  isUpcoming: boolean;
}

export interface Expense {
  expenseIdx: number;
  transactionDate: string;
  category: string | null;
  exemption: number | null;
  exemptAmount: number;
  description: string;
  amount: number;
  accountIdx: number;
  accountName: string;
  isCorporate: boolean;
  comment: string | null;
}

export interface ExpenseInput {
  transactionDate: string;
  category: string | null;
  exemption: number | null;
  description: string;
  amount: number;
  accountIdx: number;
  comment: string | null;
}

export type ExpensePatch = Partial<ExpenseInput>;

export interface Deposit {
  depositIdx: number;
  transactionDate: string;
  description: string | null;
  amount: number;
  incomeAmount: number;
  reviewed: boolean;
  comment: string | null;
  accountIdx: number;
  accountName: string;
  isCorporate: boolean;
}

export interface DepositInput {
  transactionDate: string;
  description: string | null;
  amount: number;
  incomeAmount: number;
  reviewed: boolean;
  comment: string | null;
  accountIdx: number;
}

export type DepositPatch = Partial<DepositInput>;

export interface TransactionQuery {
  scope?: Scope;
  /** Repeated in the query string. Absent means every account; an empty list matches nothing. */
  accountIdx?: number[];
  /** Category names, including "__uncategorized__". Expenses only. Absent means every category; an empty list matches nothing. */
  category?: string[];
  /** Deposits only. Absent means both; an empty list matches nothing. */
  reviewed?: ('reviewed' | 'unreviewed')[];
  from?: string;
  to?: string;
  q?: string;
  page?: number;
  pageSize?: number;
  sort?: string;
  dir?: 'asc' | 'desc';
}

export const UNCATEGORIZED = '__uncategorized__';

/**
 * Maximum lengths (in characters, after trimming) of the free-text fields the ledger stores. The API
 * rejects longer values with 400; statement import truncates parsed descriptions to `description`.
 * Shared values every user loads (category lists, rule match counts) also leave out legacy rows that
 * exceed these, so one oversized value can't bloat or slow them. Chosen with wide headroom over real
 * bank data (the longest stored descriptions are well under 100 characters).
 */
export const TEXT_LIMITS = {
  /** Expense and deposit descriptions (also import records). */
  description: 500,
  /** Expense and rule categories, and payee categories. */
  category: 100,
  /** Expense and deposit comments (rule runs write ~300–550 character comments). */
  comment: 2000,
  /** A rule's description filter (a SQL LIKE pattern). */
  ruleFilter: 200,
  accountName: 100,
  /** One account number (whitespace removed). */
  accountNumber: 64,
  /** Account numbers per account. */
  accountNumbersPerAccount: 20,
  statementFilePattern: 200,
  payee: 200,
  payeeAccountNum: 64,
  /** Payment confirmation numbers / notes. */
  confirmation: 200,
  /** Free-text search (`q`) and other text filters in list queries. */
  search: 200,
} as const;

export interface Rule {
  ruleIdx: number;
  descriptionFilter: string;
  minimumAmount: number | null;
  maximumAmount: number | null;
  category: string | null;
  exemption: number | null;
  isCorporate: boolean;
  /** Uncategorized expenses this rule matches on its own (ignores earlier rules). */
  matchCount: number;
}

export interface RuleInput {
  descriptionFilter: string;
  minimumAmount: number | null;
  maximumAmount: number | null;
  category: string;
  exemption: number | null;
  isCorporate: boolean;
}

export interface RuleMatch {
  expenseIdx: number;
  transactionDate: string;
  description: string;
  amount: number;
  accountName: string;
}

export interface RuleRunResult {
  ruleIdx: number;
  descriptionFilter: string;
  category: string | null;
  exemption: number | null;
  rowCount: number;
  /** Predicate with bind values inlined, as written to expense.comment. */
  predicate: string;
  matches: RuleMatch[];
}

export interface RuleRunResponse {
  scope: 'personal' | 'corporate';
  dryRun: boolean;
  timestamp: string;
  totalRows: number;
  results: RuleRunResult[];
}

export type ImportRecordType = 'expense' | 'deposit';

export interface ImportRecord {
  /** Client-side key, unique within one parse response. */
  key: string;
  type: ImportRecordType;
  transactionDate: string;
  description: string;
  amount: number;
  accountIdx: number;
  accountName: string;
  /** Expenses: category/exemption as set by the parser (normally null). */
  category: string | null;
  exemption: number | null;
  /** Deposits: income amount as set by the parser. */
  incomeAmount: number | null;
  isDuplicate: boolean;
}

export interface ImportParseResponse {
  fileName: string;
  /** The statement format chosen from the file name, if any. */
  formatName: string | null;
  records: ImportRecord[];
  warnings: string[];
  /** Account numbers, exactly as written in the statement, whose rows were skipped because no account has them. */
  unknownAccountNumbers: string[];
}

export type StatementFileType = 'csv' | 'pdf';
/**
 * `card`: one account per file (credit-card exports); every row is an expense, credits are refunds.
 * `bank`: each row carries an account number; positive amounts are deposits, negative are expenses.
 */
export type StatementParserKind = 'card' | 'bank';
/** A PDF layout's stable key (e.g. `rbc-bank-statement`), referenced by PDF statement formats. */
export type PdfLayoutId = string;

/** Zero-based column positions; null when the statement has no such column. */
export interface StatementColumns {
  date: number | null;
  description: number | null;
  /** Card: the charge amount. Bank: withdrawals, or the signed amount when there's no credit column. */
  debit: number | null;
  /** Card: credits (stored as negative expenses). Bank: deposits. May equal `debit` for a signed amount. */
  credit: number | null;
  /** Bank only: the account number, matched against the accounts' numbers. */
  account: number | null;
  /** Bank only: cheque number, appended to "Cheque" descriptions. */
  cheque: number | null;
}

export interface StatementFormatSettings {
  /** Rows to skip at the top of the file. */
  headerRows: number;
  /** Rows with a different number of columns are ignored. Null: the next row is a header, and columns are found by `headerNames`. */
  columnCount: number | null;
  columns: StatementColumns;
  /** Column titles to look for when `columnCount` is null (matched ignoring case and surrounding spaces). */
  headerNames: Partial<Record<keyof StatementColumns, string>> | null;
  /** strptime-style formats (e.g. %Y-%m-%d, %m/%d/%Y, %d-%b-%Y), tried in order. */
  dateFormats: string[];
}

export interface StatementFormatInput {
  name: string;
  /**
   * Matched case-insensitively against the uploaded file's name; the longest matching pattern wins.
   * Empty for none: the format is then only used when chosen on the import page.
   */
  fileNamePattern: string;
  fileType: StatementFileType;
  /** CSV formats only. */
  parser: StatementParserKind | null;
  settings: StatementFormatSettings | null;
  /** PDF formats only. */
  pdfLayout: PdfLayoutId | null;
  isActive: boolean;
}

export interface StatementFormat extends StatementFormatInput {
  statementFormatIdx: number;
}

/** Column boundaries (x positions in points, ascending) that cut each page into cells. */
export interface PdfGrid {
  oddPages: number[];
  evenPages: number[];
  /** Lines whose bottoms fall in the same band of this many points form one row. */
  rowSnap: number;
}

/**
 * How a statement prints its period: "<prefix> <start date> <separator> <end date>", e.g. "STATEMENT FROM DEC 15
 * TO JAN 14 2026", or only its end, "<prefix> <end date>", e.g. "Statement date: January 14, 2026".
 */
export interface PdfPeriodSpec {
  /**
   * Text just before the first date; empty when the dates aren't introduced by a label. Required when only the
   * end date is printed, since nothing else tells it from the statement's other dates.
   */
  prefix: string;
  /** The word between the two dates, e.g. "to"; null when the statement only prints the end date. */
  separator: string | null;
  /** Excel date format of a date with its year (the start date may leave the year out), e.g. "mmmm d yyyy". */
  dateFormat: string;
}

export type PdfFieldName = 'accountNumber' | 'totalDebits' | 'totalCredits';

/**
 * What a field rule reads: one statement field, or `totals`, a single line holding both the total debits and the
 * total credits ("Nov 18  Closing totals  1,565.00  4,227.23").
 */
export type PdfFieldRuleTarget = PdfFieldName | 'totals';

/**
 * Reads statement-level values (account number, totals) from a row with a label. The value is the last non-empty
 * cell; for `totals`, the values are the cells in the layout's debit and credit columns (so the amounts must be
 * `split`), the label is what comes before the first of them, and a row with the label is never a transaction.
 */
export interface PdfFieldRule {
  field: PdfFieldRuleTarget;
  /** Label texts; any of them may match. */
  labels: string[];
  match: 'startsWith' | 'endsWith' | 'equals' | 'contains';
  /** `previousCell`: the label is the non-empty cell just before the value. `allBefore`: all non-empty cells before it, joined without spaces. */
  labelSource: 'previousCell' | 'allBefore';
  caseSensitive: boolean;
  /** Totals: drop "+" and "-" from the value before reading it. */
  ignoreSign: boolean;
  /** `set`: the first readable match sets the field. `add`: once the field is set, matches add to it (e.g. interest and fees on top of purchases). */
  combine: 'set' | 'add';
}

export type PdfAmountSpec =
  | { style: 'split'; debitColumn: number; creditColumn: number }
  | { style: 'signed'; column: number; positive: 'debit' | 'credit' };

export interface PdfTransactionSpec {
  /** Zero-based cell index of the date. */
  dateColumn: number;
  /** Excel date format; without a year (e.g. "d mmm"), dates take the year that puts them inside the statement period (or, when only its end is printed, in the months up to it). */
  dateFormat: string;
  descriptionColumn: number;
  amounts: PdfAmountSpec;
  /**
   * How amount cells are written, as an Excel number format (see shared/number-format.ts), e.g.
   * `0.00;0.00 "CR"` for credits marked "CR", or `#,##0.00;(#,##0.00)` for negatives in parentheses. Amounts
   * written as negative are read as negative numbers, then taken as debits or credits as `amounts` says.
   * Absent (in layouts saved before it existed) or null: plain numbers, with an optional leading "-".
   */
  amountFormat?: string | null;
  /**
   * `everyRow`: every transaction starts on a line with its own date; its description may continue on the
   * lines below, up to the amount, and lines after the amount are ignored.
   * `dayGroups`: a date starts a day; transactions without a date share it, and description lines are held
   * until the line with the amount.
   */
  rowStyle: 'everyRow' | 'dayGroups';
  /**
   * `everyRow` only: description lines after the amount belong to the transaction too, up to the next date
   * (amount on the first line, details below it). Off: lines after the amount (e.g. reference numbers) are
   * ignored. Absent in layouts saved before it existed, which means off.
   */
  descriptionAfterAmount?: boolean;
  /** Leading date cells that ran into the description (one text run) are split back out with `dateFormat`. */
  splitMergedDates: boolean;
}

/**
 * Bank statements holding several accounts (chequing, savings, a child's account…), each in a section headed by
 * its account number. A cell matching `numberFormat` starts a section: the rows below it belong to that account,
 * up to the next one, and statement totals are read and checked per section.
 */
export interface PdfAccountSections {
  /**
   * The account number as printed, as a pattern for a whole cell: `#` a digit, `?` a letter or digit, other
   * characters as written (spaces are optional). `*` at the start or end stands for other text in the cell,
   * which isn't part of the number. E.g. "############ (###)", or "* #####-#######" for "Chequing 00011-1234567".
   */
  numberFormat: string;
}

/** Everything the generic PDF engine needs to read one family of statements. */
export interface PdfLayoutSpec {
  kind: StatementParserKind;
  grid: PdfGrid;
  /** Characters removed from the statement text before it is read (thousands separators, currency signs). */
  stripCharacters: string;
  period: PdfPeriodSpec | null;
  fields: PdfFieldRule[];
  transactions: PdfTransactionSpec;
  /** Bank statements only. Absent (in layouts saved before it existed) or null: the statement is one account. */
  accountSections?: PdfAccountSections | null;
}

export interface PdfLayoutInput {
  name: string;
  description: string;
  spec: PdfLayoutSpec;
}

export interface PdfLayout extends PdfLayoutInput {
  id: PdfLayoutId;
  /** Names of the statement formats that use this layout. */
  usedBy: string[];
  updatedAt: string;
}

/** A sample PDF sent for analysis or testing (at most 5 per request). */
export interface PdfSampleFile {
  name: string;
  /** The file's bytes, base64-encoded. */
  data: string;
}

/** Where a grid row's text sits on its page: points from the page's top-left corner, as the page is displayed. */
export interface PdfRowBox {
  x0: number;
  x1: number;
  top: number;
  bottom: number;
}

/** What a grid row was read as, besides transactions: the statement period, or one of the statement fields. */
export type PdfRowRole = 'period' | PdfFieldName;

export interface PdfSampleResult {
  fileName: string;
  /** The text grid as the layout cuts it: one entry per row, with its page (one-based), cells and position. */
  grid: { page: number; cells: string[]; box: PdfRowBox }[];
  /** Rows that gave the statement period, a statement field's value or an account section's number, and every row left out of the transactions as a totals line, by index into `grid`. */
  highlights: { row: number; role: PdfRowRole }[];
  /** With account sections: each section found, in order, with its transactions and the totals read in it. */
  sections: { accountNumber: string; transactions: number; totalDebits: string | null; totalCredits: string | null }[];
  /** Rows the layout extracted, in the row parser's column order. */
  transactions: { date: string; description: string; debit: number | null; credit: number | null; accountNumber: string | null }[];
  /** `start` is null when the statement only prints the end of its period. */
  period: { start: string | null; end: string } | null;
  fields: Partial<Record<PdfFieldName, string>>;
  warnings: string[];
}

export interface PdfLayoutTestRequest {
  spec: PdfLayoutSpec;
  files: PdfSampleFile[];
}

export interface PdfLayoutAnalyzeRequest {
  files: PdfSampleFile[];
  /** Optional hint; inferred when absent. */
  kind?: StatementParserKind;
}

export interface PdfLayoutAnalysis {
  spec: PdfLayoutSpec;
  /** Suggested layout name (from the samples' common text), possibly empty. */
  suggestedName: string;
  /** What couldn't be inferred, or was guessed. */
  notes: string[];
  samples: PdfSampleResult[];
}

export interface ImportCommitRequest {
  records: Omit<ImportRecord, 'key' | 'isDuplicate' | 'accountName'>[];
  runRules: boolean;
}

export interface ImportCommitResponse {
  expensesInserted: number;
  depositsInserted: number;
  rules: RuleRunResponse[];
}

export interface RulePreview {
  total: number;
  items: RuleMatch[];
}

export interface Meta {
  categories: { personal: string[]; corporate: string[] };
  payeeCategories: string[];
  accounts: { accountIdx: number; name: string; isActive: boolean; isCorporate: boolean; isCreditCard: boolean }[];
}

export interface DashboardData {
  uncategorizedExpenses: { personal: number; corporate: number };
  unreviewedDeposits: { personal: number; corporate: number };
  upcoming: UpcomingPayment[];
  coverage: CoverageRow[];
  lastMonth: string;
}

export interface CoverageRow {
  accountIdx: number;
  accountName: string;
  isActive: boolean;
  firstTransactionMonth: string;
  lastTransactionMonth: string;
  distinctMonthCount: number;
  missingMonthCount: number;
}

export type PeriodGrouping = 'month' | 'quarter' | 'year';

/**
 * Query for the period-totals reports (GET /api/reports/spending and /api/reports/income): either
 * `months` (counted back from the scope's latest transaction) or both dates.
 */
export interface PeriodTotalsQuery {
  scope: 'personal' | 'corporate';
  grouping: PeriodGrouping;
  months?: number;
  startDate?: string;
  endDate?: string;
}

export interface PeriodTotalsRow {
  /** `2026-03`, `2026 Q1` or `2026`, depending on the grouping. */
  period: string;
  /** Expense category (spending) or income source (income). */
  group: string;
  total: number;
}

export interface PeriodTotalsReport {
  /** The resolved, inclusive range. */
  startDate: string;
  endDate: string;
  grouping: PeriodGrouping;
  /** Every period in the range, in order, including periods with no transactions. */
  periods: string[];
  rows: PeriodTotalsRow[];
}

/** Most periods one period-totals report may span. */
export const PERIOD_TOTALS_MAX_PERIODS = 240;

/** Income source for unreviewed deposits, and for reviewed deposits without a description. */
export const INCOME_UNREVIEWED = 'Unreviewed';
export const INCOME_NO_DESCRIPTION = 'No description';

export interface DateRange {
  startDate: string;
  endDate: string;
}

export interface HuquqReport {
  range: DateRange;
  payment: {
    totalIncome: number;
    totalExpenses: number;
    totalExemptions: number;
    uncategorizedIncome: number;
    uncategorizedExpenses: number;
    minPayment: number;
    estimatedPayment: number;
    maxPayment: number;
  } | null;
  expenseSummary: { exemptionClassification: string; category: string; total: number }[];
  income: { description: string; totalIncome: number }[];
}

export interface CorporateRow {
  category: string;
  subcategory: string | null;
  accountType: string;
  accountNum: string | null;
  transactionDate: string;
  cheque: string;
  description: string | null;
  description2: string | null;
  amount: number;
  adjustment: number | null;
}

export interface CorporateReport {
  range: DateRange;
  rows: CorporateRow[];
}

/** The relative periods the profit and loss report offers (SPEC G5a); the first is the default. */
export const PNL_PERIODS = ['current-fiscal-year', 'last-fiscal-year', 'current-fiscal-quarter', 'last-fiscal-quarter'] as const;
export type PnlPeriod = (typeof PNL_PERIODS)[number];

/** What the profit and loss report covers: a relative period, or any dates (both inclusive). */
export type PnlRange = PnlPeriod | DateRange;

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Days in each month, in a leap year. */
export const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** The sections of the profit and loss statement an expense category can be in, in the statement's order. */
export const PNL_SECTIONS = ['costOfGoodsSold', 'costOfServices', 'operating', 'other', 'incomeTax'] as const;
export type PnlSection = (typeof PNL_SECTIONS)[number];
export const PNL_SECTION_LABELS: Record<PnlSection, string> = {
  costOfGoodsSold: 'Cost of goods sold',
  costOfServices: 'Cost of services rendered',
  operating: 'Operating expenses',
  other: 'Other expenses',
  incomeTax: 'Income tax expense',
};

/** A corporate expense category and the section it is in. */
export interface PnlCategory {
  category: string;
  section: PnlSection;
  /** Whether the section was chosen, rather than picked from the category's name. */
  isChosen: boolean;
  /** Corporate expenses in this category. */
  expenseCount: number;
}

export interface PnlCategoryUpdate {
  categories: string[];
  /** Null goes back to the section picked from the name. */
  section: PnlSection | null;
}

/** One printed row of the profit and loss statement. */
export interface PnlRow {
  /** `section`: a heading; `line`: an income source or expense category; `subtotal`: a section's total; `total`: a result, such as gross profit. */
  kind: 'section' | 'line' | 'subtotal' | 'total';
  label: string;
  /** Null for section headings. Expenses are positive; a net refund, or a loss, is negative. */
  amount: number | null;
}

export interface ProfitAndLossReport {
  /** Null when the report was asked for by its dates. */
  period: PnlPeriod | null;
  /** Both ends inclusive. */
  startDate: string;
  endDate: string;
  /** Whether the period includes today, so its figures are to date. */
  inProgress: boolean;
  fiscalYearEnd: FiscalYearEnd;
  /** "For the fiscal year ended December 31, 2025", or "For the period from February 1, 2025 to March 15, 2025". */
  heading: string;
  /** "Unaudited · Cash basis · Amounts in CAD". */
  basis: string;
  /** The statement, top to bottom. */
  rows: PnlRow[];
  /** Whether the period has any transactions to report. */
  hasTransactions: boolean;
  /** Transactions still to be classified, which are part of the figures. */
  unreviewedDeposits: { count: number; total: number };
  uncategorizedExpenses: { count: number; total: number };
}

export interface FiscalYearEnd {
  /** 1–12. */
  month: number;
  /** Null for the last day of the month. */
  day: number | null;
}

export interface PaymentTotalRow {
  year: string;
  recipient: string;
  total: number;
}

export interface ApiError {
  error: string;
  details?: unknown;
}

// ---------- users & auth ----------

export type Role = 'ADMINISTRATOR' | 'EDITOR' | 'READ_ONLY';
export const ROLES: Role[] = ['ADMINISTRATOR', 'EDITOR', 'READ_ONLY'];

export interface AuthUser {
  userId: number;
  email: string;
  displayName: string | null;
  role: Role;
}

export interface User extends AuthUser {
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
  activeSessions: number;
}

export interface PublicConfig {
  /** True until the first administrator exists. */
  setupRequired: boolean;
  passwordResetEnabled: boolean;
  currency: string;
  locale: string;
  version: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface SetupRequest {
  setupCode: string;
  email: string;
  password: string;
  displayName?: string | null;
}

/** Returned by sign-in, setup, refresh and password change. The refresh token travels in an HttpOnly cookie. */
export interface AuthSession {
  accessToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
  user: AuthUser;
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

export interface UserInput {
  email: string;
  displayName?: string | null;
  role: Role;
  password: string;
}

export interface UserPatch {
  displayName?: string | null;
  role?: Role;
  /** Admin password reset; revokes the user's sessions. */
  password?: string;
}

export interface AuditEntry {
  auditIdx: number;
  at: string;
  userId: number | null;
  userEmail: string | null;
  action: string;
  method: string | null;
  path: string | null;
  status: number | null;
  ip: string | null;
  details: string | null;
}
