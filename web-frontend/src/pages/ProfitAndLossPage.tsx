import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import ContentLayout from '@cloudscape-design/components/content-layout';
import DateRangePicker, { type DateRangePickerProps } from '@cloudscape-design/components/date-range-picker';
import FormField from '@cloudscape-design/components/form-field';
import Header from '@cloudscape-design/components/header';
import RadioGroup from '@cloudscape-design/components/radio-group';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Table from '@cloudscape-design/components/table';
import { dateRangeError, readPnlRange, writePnlRange } from '../../../shared/pnl-range';
import { MONTH_DAYS, MONTH_NAMES, PNL_PERIODS, UNCATEGORIZED, type FiscalYearEnd, type PnlPeriod, type PnlRange, type PnlRow } from '../../../shared/types';
import { api } from '../api/client';
import { EmptyState, RouterLink } from '../components/common';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { useAsync } from '../hooks/useAsync';
import { useUrlParams } from '../hooks/useUrlParams';
import { formatAccounting, formatMoney, pluralize } from '../utils/format';

const DEFAULTS = { period: PNL_PERIODS[0] as string, from: '', to: '' };

const PERIOD_LABELS: Record<PnlPeriod, string> = {
  'current-fiscal-year': 'Current fiscal year',
  'last-fiscal-year': 'Last fiscal year',
  'current-fiscal-quarter': 'Current fiscal quarter',
  'last-fiscal-quarter': 'Last fiscal quarter',
};
const PERIOD_OPTIONS = PNL_PERIODS.map((value) => ({ value, label: PERIOD_LABELS[value] }));

/**
 * A fiscal period as the date range picker holds relative ranges. The key identifies it; the server works
 * out its dates, so the length is only there because the picker requires one.
 */
const relativeValue = (period: PnlPeriod): DateRangePickerProps.RelativeOption => ({
  key: period,
  type: 'relative',
  ...(period.endsWith('year') ? { amount: 1, unit: 'year' } : { amount: 3, unit: 'month' }),
});
const RELATIVE_OPTIONS = PNL_PERIODS.map(relativeValue);

const periodOf = (v: DateRangePickerProps.RelativeValue | null) => PNL_PERIODS.find((p) => p === v?.key);

/** The report's range: a fiscal period in relative mode, or any dates in absolute mode (SPEC G5a). */
function RangePicker({ value, onChange }: { value: PnlRange; onChange: (r: PnlRange) => void }) {
  return (
    <DateRangePicker
      value={typeof value === 'string' ? relativeValue(value) : { type: 'absolute', ...value }}
      relativeOptions={RELATIVE_OPTIONS}
      // The picker's own list always ends in "Custom range" (the last N days), which isn't a fiscal period.
      renderRelativeRangeContent={(selected, setSelected) => (
        <FormField label="Choose a period">
          <RadioGroup value={periodOf(selected) ?? null} items={PERIOD_OPTIONS} onChange={(e) => setSelected(relativeValue(e.detail.value as PnlPeriod))} />
        </FormField>
      )}
      i18nStrings={{ formatRelativeRange: (v) => PERIOD_LABELS[periodOf(v) ?? PNL_PERIODS[0]] }}
      dateOnly
      absoluteFormat="iso"
      dateInputFormat="iso"
      showClearButton={false}
      expandToViewport
      isValidRange={(v) => {
        const error = v?.type === 'absolute' ? dateRangeError(v.startDate, v.endDate) : v ? null : 'Choose a period.';
        return error ? { valid: false, errorMessage: error } : { valid: true };
      }}
      onChange={(e) => {
        const v = e.detail.value;
        if (v?.type === 'absolute') onChange({ startDate: v.startDate, endDate: v.endDate });
        else onChange(periodOf(v) ?? PNL_PERIODS[0]);
      }}
    />
  );
}

const MONTH_OPTIONS = MONTH_NAMES.map((label, i) => ({ value: String(i + 1), label }));

const LAST_DAY = { value: '', label: 'Last day' };

const describeYearEnd = ({ month, day }: FiscalYearEnd) => (day === null ? `the last day of ${MONTH_NAMES[month - 1]}` : `${MONTH_NAMES[month - 1]} ${day}`);

/** The month and day the fiscal year ends; saved with Apply, since it changes the report for every user. */
function FiscalYearEndEditor({ value, onSave }: { value: FiscalYearEnd; onSave: (v: FiscalYearEnd) => Promise<void> }) {
  const { canEdit } = useAuth();
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  // The last day by number isn't offered: "Last day" stands for it.
  const lastDay = MONTH_DAYS[draft.month - 1];
  const days = [LAST_DAY, ...Array.from({ length: lastDay - 1 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))];
  const dirty = draft.month !== value.month || draft.day !== value.day;

  return (
    <SpaceBetween direction="horizontal" size="xs" alignItems="end">
      <FormField label="Fiscal year ends in">
        <Select
          selectedOption={MONTH_OPTIONS[draft.month - 1]}
          options={MONTH_OPTIONS}
          readOnly={!canEdit}
          onChange={(e) => {
            const month = Number(e.detail.selectedOption.value);
            setDraft({ month, day: draft.day !== null && draft.day < MONTH_DAYS[month - 1] ? draft.day : null });
          }}
        />
      </FormField>
      <FormField label="On day">
        <Select
          selectedOption={days.find((d) => d.value === String(draft.day ?? '')) ?? null}
          options={days}
          readOnly={!canEdit}
          onChange={(e) => setDraft({ ...draft, day: e.detail.selectedOption.value ? Number(e.detail.selectedOption.value) : null })}
        />
      </FormField>
      {canEdit && (
        <Button
          disabled={!dirty}
          loading={saving}
          onClick={async () => {
            setSaving(true);
            await onSave(draft);
            setSaving(false);
          }}
        >
          Apply
        </Button>
      )}
    </SpaceBetween>
  );
}

export default function ProfitAndLossPage() {
  const { notify, notifyError } = useApp();
  const { canEdit } = useAuth();
  const [p, setP] = useUrlParams(DEFAULTS);
  const range = readPnlRange(p);
  // The key captures all of the range, so the report is loaded again exactly when it changes.
  const report = useAsync(() => api.reports.profitAndLoss(range), [JSON.stringify(range)]);
  const navigate = useNavigate();
  const [exporting, setExporting] = useState(false);

  const r = report.error ? undefined : report.data;
  const linkDates = r ? `&from=${r.startDate}&to=${r.endDate}` : '';

  const saveFiscalYearEnd = async (end: FiscalYearEnd) => {
    try {
      await api.reports.setFiscalYearEnd(end);
      notify('success', `The fiscal year now ends on ${describeYearEnd(end)}.`, 'Fiscal year end updated');
      report.reload();
    } catch (e) {
      notifyError(e, 'Could not save the fiscal year end');
    }
  };

  const exportPdf = async () => {
    setExporting(true);
    try {
      await api.reports.downloadProfitAndLossPdf(range);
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
        <Container>
          <SpaceBetween direction="horizontal" size="l" alignItems="end">
            <FormField label="Period">
              <RangePicker value={range} onChange={(v) => setP(writePnlRange(v))} />
            </FormField>
            {/* Keyed by the saved value, so a change made elsewhere resets the fields. */}
            {report.data && (
              <FiscalYearEndEditor
                key={`${report.data.fiscalYearEnd.month}-${report.data.fiscalYearEnd.day}`}
                value={report.data.fiscalYearEnd}
                onSave={saveFiscalYearEnd}
              />
            )}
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
                <RouterLink href={`/deposits?scope=corporate&reviewed=unreviewed${linkDates}`}>{pluralize(r.unreviewedDeposits.count, 'unreviewed deposit')}</RouterLink>,{' '}
                {formatMoney(r.unreviewedDeposits.total)}
              </div>
            )}
            {r.uncategorizedExpenses.count > 0 && (
              <div>
                <RouterLink href={`/expenses?scope=corporate&category=${UNCATEGORIZED}${linkDates}`}>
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
            <Header variant="h2" description={r?.basis} actions={canEdit && <Button onClick={() => navigate('/pnl-sections')}>Edit sections</Button>}>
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
