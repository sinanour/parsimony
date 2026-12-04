import { useMemo, useState } from 'react';
import BarChart, { type BarChartProps } from '@cloudscape-design/components/bar-chart';
import Box from '@cloudscape-design/components/box';
import Container from '@cloudscape-design/components/container';
import ContentLayout from '@cloudscape-design/components/content-layout';
import Grid from '@cloudscape-design/components/grid';
import Header from '@cloudscape-design/components/header';
import KeyValuePairs from '@cloudscape-design/components/key-value-pairs';
import PieChart, { type PieChartProps } from '@cloudscape-design/components/pie-chart';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Table, { type TableProps } from '@cloudscape-design/components/table';
import { colorChartsStatusNeutral } from '@cloudscape-design/design-tokens';
import { INCOME_NO_DESCRIPTION, UNCATEGORIZED } from '../../../shared/types';
import { api } from '../api/client';
import { RouterLink } from '../components/common';
import { RangeEditor } from '../components/RangeEditor';
import { useApp } from '../context/AppContext';
import { useAsync } from '../hooks/useAsync';
import { formatMoney } from '../utils/format';

interface CategoryRow {
  category: string;
  exempt: number;
  nonExempt: number;
  uncategorized: number;
  /** exempt + nonExempt + uncategorized. */
  total: number;
  /** The column-totals row at the bottom of the table. */
  isTotal?: boolean;
}

interface IncomeRow {
  description: string;
  totalIncome: number;
  /** The totals row at the bottom of the table. */
  isTotal?: boolean;
}

interface Sorting<T> {
  col: TableProps.SortingColumn<T>;
  desc: boolean;
}

/** Rows sorted by the column's field: numbers numerically, text by locale. */
function sortRows<T>(rows: T[], { col, desc }: Sorting<T>): T[] {
  const field = col.sortingField as keyof T;
  return [...rows].sort((a, b) => {
    const x = a[field];
    const y = b[field];
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''));
    return desc ? -c : c;
  });
}

const right = (n: number, bold = false) => (
  <Box textAlign="right" fontWeight={bold ? 'bold' : undefined}>
    {formatMoney(n)}
  </Box>
);

/** `grouped` lists the categories folded into an "Other" slice. */
type Slice = PieChartProps.Datum & { grouped?: string[] };

/** Most slices a chart shows, counting "Other". */
const MAX_SLICES = 7;
/** Slices below this share of the chart's total go into "Other". */
const MIN_SHARE = 0.03;
/** Legend entry for uncategorized expenses and unreviewed income on the bar chart. */
const UNCATEGORIZED_TITLE = 'Uncategorized';

/**
 * Slices largest first; non-positive totals can't be drawn. Small slices are grouped into
 * "Other", but only when that groups at least two of them.
 */
function toSlices(items: { title: string; value: number }[]): Slice[] {
  const all = items.filter((x) => x.value > 0).sort((a, b) => b.value - a.value);
  const total = all.reduce((s, x) => s + x.value, 0);
  let keep = all.findIndex((x, i) => i >= MAX_SLICES - 1 || x.value < total * MIN_SHARE);
  if (keep === -1 || all.length - keep < 2) return all;
  keep = Math.max(keep, 1);
  const rest = all.slice(keep);
  return [
    ...all.slice(0, keep),
    { title: 'Other', value: rest.reduce((s, x) => s + x.value, 0), grouped: rest.map((x) => x.title) },
  ];
}

/** Category slices for one exemption class. */
const slicesFor = (rows: CategoryRow[], key: 'exempt' | 'nonExempt') => toSlices(rows.map((c) => ({ title: c.category, value: c[key] })));

const share = (v: number, sum: number) => `${sum ? ((v / sum) * 100).toFixed(1) : 0}%`;

function Donut({ title, data, total, totalLabel, noun, loading }: { title: string; data: Slice[]; total: number; totalLabel: string; noun: string; loading: boolean }) {
  return (
    <Container fitHeight header={<Header variant="h2">{title}</Header>}>
      <PieChart
        variant="donut"
        size="medium"
        fitHeight
        hideFilter
        statusType={loading ? 'loading' : 'finished'}
        data={data}
        innerMetricValue={formatMoney(total)}
        innerMetricDescription={totalLabel}
        segmentDescription={(d, sum) => `${formatMoney(d.value)} (${share(d.value, sum)})`}
        detailPopoverContent={(d, sum) => [
          { key: 'Amount', value: formatMoney(d.value) },
          { key: 'Share', value: share(d.value, sum) },
          ...(d.grouped ? [{ key: `${d.grouped.length} ${noun}`, value: d.grouped.join(', ') }] : []),
        ]}
        ariaLabel={title}
        loadingText="Loading chart"
        i18nStrings={{ chartAriaRoleDescription: 'donut chart', segmentAriaRoleDescription: 'segment' }}
        empty={
          <Box textAlign="center" color="inherit">
            No data for this period.
          </Box>
        }
      />
    </Container>
  );
}

export default function HuquqReportPage() {
  const { notify } = useApp();
  const report = useAsync(() => api.reports.huquq(), []);
  const r = report.data;

  const byCategory = useMemo(() => {
    const m = new Map<string, CategoryRow>();
    for (const s of r?.expenseSummary ?? []) {
      const key = s.category || 'Uncategorized';
      const row = m.get(key) ?? { category: key, exempt: 0, nonExempt: 0, uncategorized: 0, total: 0 };
      if (s.exemptionClassification === 'Exempt') row.exempt += s.total;
      else if (s.exemptionClassification === 'Non-Exempt') row.nonExempt += s.total;
      else row.uncategorized += s.total;
      row.total += s.total;
      m.set(key, row);
    }
    return [...m.values()];
  }, [r]);

  const totals = useMemo<CategoryRow>(() => {
    const t: CategoryRow = { category: 'Total', exempt: 0, nonExempt: 0, uncategorized: 0, total: 0, isTotal: true };
    for (const c of byCategory) {
      t.exempt += c.exempt;
      t.nonExempt += c.nonExempt;
      t.uncategorized += c.uncategorized;
      t.total += c.total;
    }
    return t;
  }, [byCategory]);

  const incomeRows = useMemo<IncomeRow[]>(() => r?.income ?? [], [r]);
  const incomeTotal = useMemo<IncomeRow>(
    () => ({ description: 'Total', totalIncome: incomeRows.reduce((s, i) => s + i.totalIncome, 0), isTotal: true }),
    [incomeRows],
  );

  // Both tables default to their dollar total, largest first (G1b).
  const [incomeSorting, setIncomeSorting] = useState<Sorting<IncomeRow>>({ col: { sortingField: 'totalIncome' }, desc: true });
  const [categorySorting, setCategorySorting] = useState<Sorting<CategoryRow>>({ col: { sortingField: 'total' }, desc: true });
  const sortedIncome = useMemo(() => sortRows(incomeRows, incomeSorting), [incomeRows, incomeSorting]);
  const sortedCategories = useMemo(() => sortRows(byCategory, categorySorting), [byCategory, categorySorting]);

  const p = r?.payment;

  // Income on the left; expenses plus the estimated payment stacked on the right, so the
  // right bar standing taller than the left one means the period was overspent. One gray
  // "Uncategorized" series (unreviewed deposits, uncategorized expenses) goes last so it tops
  // both bars.
  const spendingSeries = useMemo<BarChartProps<string>['series']>(() => {
    if (!p) return [];
    const bar = (title: string, points: [string, number][], color?: string) => ({
      type: 'bar' as const,
      title,
      data: points.filter(([, y]) => y > 0).map(([x, y]) => ({ x, y })),
      valueFormatter: formatMoney,
      ...(color ? { color } : {}),
    });
    return [
      bar('Income', [['Income', p.totalIncome]]),
      bar('Exempt', [['Expenses', totals.exempt]]),
      bar('Non-exempt', [['Expenses', totals.nonExempt]]),
      bar('Estimated payment', [['Expenses', p.estimatedPayment]]),
      bar(UNCATEGORIZED_TITLE, [['Income', p.uncategorizedIncome], ['Expenses', totals.uncategorized]], colorChartsStatusNeutral),
    ].filter((b) => b.data.length > 0);
  }, [p, totals]);
  // Reviewed income by description; unreviewed deposits appear only on the bar chart.
  const incomeSlices = useMemo(
    () => toSlices(incomeRows.map((i) => ({ title: i.description || INCOME_NO_DESCRIPTION, value: i.totalIncome }))),
    [incomeRows],
  );
  const exemptSlices = useMemo(() => slicesFor(byCategory, 'exempt'), [byCategory]);
  const nonExemptSlices = useMemo(() => slicesFor(byCategory, 'nonExempt'), [byCategory]);
  const sum = (d: Slice[]) => d.reduce((s, x) => s + x.value, 0);
  const uncatHref = r ? `/expenses?scope=personal&category=${UNCATEGORIZED}&from=${r.range.startDate}&to=${r.range.endDate}` : '/expenses';
  const unrevHref = r ? `/deposits?scope=personal&reviewed=unreviewed&from=${r.range.startDate}&to=${r.range.endDate}` : '/deposits';

  return (
    <ContentLayout
      header={
        <Header variant="h1" description="19% of income less exempt expenses, for personal accounts over the period below.">
          Huqúqu'lláh
        </Header>
      }
    >
      <SpaceBetween size="l">
        <Container header={<Header variant="h2">Period</Header>}>
          <RangeEditor
            value={r?.range}
            onSave={async (range) => {
              await api.reports.setHuquqRange(range);
              notify('success', `${range.startDate} to ${range.endDate}`, 'Period updated');
              report.reload();
            }}
          />
        </Container>

        <Container header={<Header variant="h2">Payment estimate</Header>}>
          {p ? (
            <KeyValuePairs
              columns={4}
              items={[
                { label: 'Estimated payment', value: <Box variant="h2" tagOverride="span">{formatMoney(p.estimatedPayment)}</Box> },
                { label: 'Range', value: `${formatMoney(p.minPayment)} – ${formatMoney(p.maxPayment)}` },
                { label: 'Total income', value: formatMoney(p.totalIncome) },
                { label: 'Total exemptions', value: formatMoney(p.totalExemptions) },
                { label: 'Total expenses', value: formatMoney(p.totalExpenses) },
                { label: 'Uncategorized expenses', value: p.uncategorizedExpenses ? <RouterLink href={uncatHref}>{formatMoney(p.uncategorizedExpenses)}</RouterLink> : formatMoney(0) },
                { label: 'Unreviewed income', value: p.uncategorizedIncome ? <RouterLink href={unrevHref}>{formatMoney(p.uncategorizedIncome)}</RouterLink> : formatMoney(0) },
              ]}
            />
          ) : (
            <Box color="text-status-inactive">{report.loading ? 'Loading…' : report.error ?? 'No data for this period.'}</Box>
          )}
          {p && (p.uncategorizedExpenses > 0 || p.uncategorizedIncome > 0) && (
            <Box variant="small" padding={{ top: 's' }}>
              The range assumes uncategorized expenses could all be exempt (minimum) and unreviewed deposits could all be income (maximum). Categorize them to narrow it.
            </Box>
          )}
        </Container>

        {/* One column, two by two, or four across. Grid breakpoints track the content width. */}
        <Grid gridDefinition={[0, 1, 2, 3].map(() => ({ colspan: { default: 12, s: 6, l: 3 } }))}>
          <Container fitHeight header={<Header variant="h2">Income and expenses</Header>}>
            <BarChart
              series={spendingSeries}
              xDomain={['Income', 'Expenses']}
              xScaleType="categorical"
              stackedBars
              hideFilter
              height={250}
              fitHeight
              statusType={report.loading ? 'loading' : 'finished'}
              loadingText="Loading chart"
              ariaLabel="Income and expenses"
              i18nStrings={{ yTickFormatter: (v) => formatMoney(v) }}
              empty={
                <Box textAlign="center" color="inherit">
                  No data for this period.
                </Box>
              }
            />
          </Container>
          <Donut title="Income" data={incomeSlices} total={sum(incomeSlices)} totalLabel="Income" noun="sources" loading={report.loading} />
          <Donut title="Exempt expenses" data={exemptSlices} total={sum(exemptSlices)} totalLabel="Exempt" noun="categories" loading={report.loading} />
          <Donut title="Non-exempt expenses" data={nonExemptSlices} total={sum(nonExemptSlices)} totalLabel="Non-exempt" noun="categories" loading={report.loading} />
        </Grid>

        <Table<IncomeRow>
          variant="container"
          loading={report.loading}
          // Same totals-row treatment as the expenses table below.
          items={sortedIncome.length ? [...sortedIncome, incomeTotal] : []}
          sortingColumn={incomeSorting.col}
          sortingDescending={incomeSorting.desc}
          onSortingChange={(e) => setIncomeSorting({ col: e.detail.sortingColumn, desc: !!e.detail.isDescending })}
          trackBy={(i) => (i.isTotal ? '\u0000total' : i.description)}
          header={<Header variant="h2" counter={`(${incomeRows.length})`}>Income (reviewed deposits)</Header>}
          columnDefinitions={[
            { id: 'description', header: 'Description', cell: (i) => (i.isTotal ? <Box fontWeight="bold">{i.description}</Box> : i.description), sortingField: 'description', isRowHeader: true },
            { id: 'total', header: 'Income', cell: (i) => right(i.totalIncome, i.isTotal), sortingField: 'totalIncome' },
          ]}
        />

        <Table<CategoryRow>
          variant="container"
          loading={report.loading}
          // Column totals go in a last row so each lines up under its column. Rows are sorted
          // here, before the totals row is appended, so it stays at the bottom.
          items={sortedCategories.length ? [...sortedCategories, totals] : []}
          sortingColumn={categorySorting.col}
          sortingDescending={categorySorting.desc}
          onSortingChange={(e) => setCategorySorting({ col: e.detail.sortingColumn, desc: !!e.detail.isDescending })}
          trackBy={(c) => (c.isTotal ? '\u0000total' : c.category)}
          header={<Header variant="h2" counter={`(${byCategory.length})`}>Expenses by category</Header>}
          columnDefinitions={[
            { id: 'category', header: 'Category', cell: (c) => (c.isTotal ? <Box fontWeight="bold">{c.category}</Box> : c.category), sortingField: 'category', isRowHeader: true },
            { id: 'exempt', header: 'Exempt', cell: (c) => right(c.exempt, c.isTotal), sortingField: 'exempt' },
            { id: 'nonExempt', header: 'Non-exempt', cell: (c) => right(c.nonExempt, c.isTotal), sortingField: 'nonExempt' },
            { id: 'uncategorized', header: 'Uncategorized', cell: (c) => (c.uncategorized || c.isTotal ? right(c.uncategorized, c.isTotal) : ''), sortingField: 'uncategorized' },
            { id: 'total', header: 'Total', cell: (c) => right(c.total, c.isTotal), sortingField: 'total' },
          ]}
        />
      </SpaceBetween>
    </ContentLayout>
  );
}
