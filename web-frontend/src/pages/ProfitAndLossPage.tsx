import { useState } from 'react';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import ContentLayout from '@cloudscape-design/components/content-layout';
import FormField from '@cloudscape-design/components/form-field';
import Header from '@cloudscape-design/components/header';
import SegmentedControl from '@cloudscape-design/components/segmented-control';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Table from '@cloudscape-design/components/table';
import { MONTH_NAMES, PNL_PERIODS, UNCATEGORIZED, type PnlPeriod, type PnlRow } from '../../../shared/types';
import { api } from '../api/client';
import { EmptyState, RouterLink } from '../components/common';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { useAsync } from '../hooks/useAsync';
import { useUrlParams } from '../hooks/useUrlParams';
import { formatAccounting, formatMoney, pluralize } from '../utils/format';

const DEFAULTS = { period: PNL_PERIODS[0] as string };

const periodOptions = (calendar: 'fiscal' | 'calendar'): { id: PnlPeriod; text: string }[] => [
  { id: `current-${calendar}-year`, text: 'Current year' },
  { id: `last-${calendar}-year`, text: 'Last year' },
  { id: `current-${calendar}-quarter`, text: 'Current quarter' },
  { id: `last-${calendar}-quarter`, text: 'Last quarter' },
];

const MONTH_OPTIONS = MONTH_NAMES.map((label, i) => ({ value: String(i + 1), label }));

/** One half of the period choice; nothing is selected in it while the period is in the other half. */
function PeriodControl({ calendar, label, value, onChange }: { calendar: 'fiscal' | 'calendar'; label: string; value: PnlPeriod; onChange: (p: PnlPeriod) => void }) {
  const options = periodOptions(calendar);
  return (
    <SpaceBetween size="xxs">
      <Box variant="awsui-key-label">{label}</Box>
      <SegmentedControl
        label={label}
        selectedId={options.some((o) => o.id === value) ? value : null}
        options={options}
        onChange={(e) => onChange(e.detail.selectedId as PnlPeriod)}
      />
    </SpaceBetween>
  );
}

export default function ProfitAndLossPage() {
  const { notify, notifyError } = useApp();
  const { canEdit } = useAuth();
  const [p, setP] = useUrlParams(DEFAULTS);
  const period = PNL_PERIODS.find((x) => x === p.period) ?? PNL_PERIODS[0];
  const report = useAsync(() => api.reports.profitAndLoss(period), [period]);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);

  const r = report.error ? undefined : report.data;
  const setPeriod = (next: PnlPeriod) => setP({ period: next });
  const range = r ? `&from=${r.startDate}&to=${r.endDate}` : '';

  const saveFiscalYearEnd = async (month: number) => {
    setSaving(true);
    try {
      await api.reports.setFiscalYearEnd({ month });
      notify('success', `The fiscal year now ends in ${MONTH_NAMES[month - 1]}.`, 'Fiscal year end updated');
      report.reload();
    } catch (e) {
      notifyError(e, 'Could not save the fiscal year end');
    } finally {
      setSaving(false);
    }
  };

  const exportPdf = async () => {
    setExporting(true);
    try {
      await api.reports.downloadProfitAndLossPdf(period);
    } catch (e) {
      notifyError(e, 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  return (
    <ContentLayout
      header={
        <Header
          variant="h1"
          description="Revenue and expenses on corporate accounts, without transfers."
          actions={
            <Button iconName="download" loading={exporting} disabled={!r?.hasTransactions || report.loading} onClick={() => void exportPdf()}>
              Export to PDF
            </Button>
          }
        >
          Profit and loss
        </Header>
      }
    >
      <SpaceBetween size="l">
        <Container header={<Header variant="h2">Period</Header>}>
          <SpaceBetween size="m">
            <SpaceBetween direction="horizontal" size="l">
              <PeriodControl calendar="fiscal" label="Fiscal" value={period} onChange={setPeriod} />
              <FormField label="Fiscal year ends at the end of">
                <Select
                  selectedOption={MONTH_OPTIONS.find((o) => o.value === String(report.data?.fiscalYearEndMonth)) ?? null}
                  options={MONTH_OPTIONS}
                  readOnly={!canEdit}
                  disabled={saving || !report.data}
                  placeholder="Month"
                  onChange={(e) => void saveFiscalYearEnd(Number(e.detail.selectedOption.value))}
                />
              </FormField>
            </SpaceBetween>
            <PeriodControl calendar="calendar" label="Calendar" value={period} onChange={setPeriod} />
          </SpaceBetween>
        </Container>

        {report.error && (
          <Alert type="error" header="Could not load the report" action={<Button onClick={report.reload}>Retry</Button>}>
            {report.error}
          </Alert>
        )}

        {r && !report.loading && r.unreviewedDeposits.count + r.uncategorizedExpenses.count > 0 && (
          <Alert type="warning" header="Some transactions still need a review">
            The result may change once they are classified. Until then, they count in full:
            {r.unreviewedDeposits.count > 0 && (
              <div>
                <RouterLink href={`/deposits?scope=corporate&reviewed=unreviewed${range}`}>{pluralize(r.unreviewedDeposits.count, 'unreviewed deposit')}</RouterLink>,{' '}
                {formatMoney(r.unreviewedDeposits.total)}
              </div>
            )}
            {r.uncategorizedExpenses.count > 0 && (
              <div>
                <RouterLink href={`/expenses?scope=corporate&category=${UNCATEGORIZED}${range}`}>
                  {pluralize(r.uncategorizedExpenses.count, 'uncategorized expense')}
                </RouterLink>
                , {formatMoney(r.uncategorizedExpenses.total)}
              </div>
            )}
          </Alert>
        )}

        <Table<PnlRow>
          variant="container"
          loading={report.loading}
          loadingText="Loading the statement"
          items={r?.hasTransactions ? r.rows : []}
          header={
            <Header variant="h2" description={r?.basis}>
              {r?.heading ?? 'Statement'}
            </Header>
          }
          empty={<EmptyState title="No transactions" subtitle="There are no corporate deposits or expenses in this period." />}
          columnDefinitions={[
            {
              id: 'item',
              header: 'Item',
              isRowHeader: true,
              cell: (x) => (
                <Box fontWeight={x.kind === 'line' ? 'normal' : 'bold'} padding={{ left: x.kind === 'line' || x.kind === 'subtotal' ? 'l' : 'n' }}>
                  {x.label}
                </Box>
              ),
            },
            {
              id: 'amount',
              header: <Box textAlign="right" fontWeight="bold" color="inherit">Amount</Box>,
              cell: (x) =>
                x.amount === null ? null : (
                  <Box textAlign="right" fontWeight={x.kind === 'line' ? 'normal' : 'bold'}>
                    {formatAccounting(x.amount)}
                  </Box>
                ),
            },
          ]}
        />
      </SpaceBetween>
    </ContentLayout>
  );
}
