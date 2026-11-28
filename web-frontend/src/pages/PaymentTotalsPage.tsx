import { useMemo } from 'react';
import Box from '@cloudscape-design/components/box';
import ContentLayout from '@cloudscape-design/components/content-layout';
import Header from '@cloudscape-design/components/header';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Table from '@cloudscape-design/components/table';
import type { PaymentTotalRow, Scope } from '../../../shared/types';
import { api } from '../api/client';
import { ScopeControl } from '../components/common';
import { useAsync } from '../hooks/useAsync';
import { useUrlParams } from '../hooks/useUrlParams';
import { formatMoney } from '../utils/format';

/** `isTotal` marks the column-total row at the bottom of the table. */
type Row = PaymentTotalRow & { isTotal?: boolean };

const DEFAULTS ={ scope: 'all', year: '' };

export default function PaymentTotalsPage() {
  const [p, setP] = useUrlParams(DEFAULTS);
  const scope = p.scope as Scope;
  const totals = useAsync(() => api.reports.paymentTotals(scope), [scope]);
  const years = useMemo(() => [...new Set((totals.data ?? []).map((t) => t.year))].sort().reverse(), [totals.data]);
  // Fall back to the latest year when the chosen one has no payments in this scope.
  const current = p.year && years.includes(p.year) ? p.year : (years[0] ?? null);
  const rows = useMemo(() => (totals.data ?? []).filter((t) => t.year === current).sort((a, b) => b.total - a.total), [totals.data, current]);
  const totalRow = useMemo<Row>(() => ({ year: current ?? '', recipient: 'Total', total: rows.reduce((s, r) => s + r.total, 0), isTotal: true }), [rows, current]);

  return (
    <ContentLayout header={<Header variant="h1" description="Total paid to each payee per calendar year.">Payment totals</Header>}>
      <Table<Row>
        variant="container"
        loading={totals.loading}
        // The total goes in a last row so it lines up under its column; the table isn't
        // sortable, so the row stays at the bottom.
        items={rows.length ? [...rows, totalRow] : []}
        trackBy={(r) => (r.isTotal ? '\u0000total' : r.recipient)}
        header={
          <Header
            variant="h2"
            counter={`(${rows.length})`}
            actions={
              <SpaceBetween direction="horizontal" size="xs" alignItems="center">
                <ScopeControl value={scope} onChange={(s) => setP({ scope: s })} />
                <Select
                  selectedOption={current ? { value: current, label: current } : null}
                  options={years.map((y) => ({ value: y, label: y }))}
                  onChange={(e) => setP({ year: e.detail.selectedOption.value })}
                  placeholder="Year"
                />
              </SpaceBetween>
            }
          >
            {current ?? 'Payments'}
          </Header>
        }
        columnDefinitions={[
          { id: 'recipient', header: 'Payee', cell: (r) => (r.isTotal ? <Box fontWeight="bold">{r.recipient}</Box> : r.recipient), isRowHeader: true },
          {
            id: 'total',
            header: 'Total paid',
            cell: (r) => (
              <Box textAlign="right" fontWeight={r.isTotal ? 'bold' : undefined}>
                {formatMoney(r.total)}
              </Box>
            ),
          },
        ]}
      />
    </ContentLayout>
  );
}
