import { useMemo, useState } from 'react';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Header from '@cloudscape-design/components/header';
import SegmentedControl from '@cloudscape-design/components/segmented-control';
import SpaceBetween from '@cloudscape-design/components/space-between';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import Table, { type TableProps } from '@cloudscape-design/components/table';
import TextFilter from '@cloudscape-design/components/text-filter';
import type { Payee } from '../../../shared/types';
import { api } from '../api/client';
import { ConfirmModal, EditLink, EmptyState } from '../components/common';
import PayeeModal, { periodLabel } from '../components/PayeeModal';
import PaymentModal from '../components/PaymentModal';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { useAsync } from '../hooks/useAsync';
import { formatMoney, pluralize } from '../utils/format';

type Filter = 'active' | 'inactive' | 'all';

export default function PayeesPage() {
  const { notify, notifyError, reloadMeta } = useApp();
  const { canEdit } = useAuth();
  const payees = useAsync(() => api.payees.list(), []);
  const [filter, setFilter] = useState<Filter>('active');
  const [text, setText] = useState('');
  const [selected, setSelected] = useState<Payee[]>([]);
  const [editing, setEditing] = useState<Payee | null | undefined>(undefined);
  const [deleting, setDeleting] = useState<Payee | null>(null);
  const [paying, setPaying] = useState<number | null>(null);
  const [sorting, setSorting] = useState<{ col: TableProps.SortingColumn<Payee>; desc: boolean }>({ col: { sortingField: 'payee' }, desc: false });

  const items = useMemo(() => {
    const t = text.toLowerCase();
    const f = (payees.data ?? []).filter(
      (p) => (filter === 'all' || p.isActive === (filter === 'active')) && (!t || `${p.payee} ${p.payeeCategory} ${p.accountNum}`.toLowerCase().includes(t)),
    );
    const field = sorting.col.sortingField as keyof Payee;
    return [...f].sort((a, b) => {
      const x = a[field] ?? '';
      const y = b[field] ?? '';
      const c = x < y ? -1 : x > y ? 1 : 0;
      return sorting.desc ? -c : c;
    });
  }, [payees.data, filter, text, sorting]);

  const refresh = () => {
    setSelected([]);
    payees.reload();
    reloadMeta();
  };
  const one = selected[0];

  return (
    <>
      <Table
        variant="full-page"
        stickyHeader
        resizableColumns
        loading={payees.loading}
        loadingText="Loading payees"
        items={items}
        trackBy="payeeIdx"
        selectionType={canEdit ? 'single' : undefined}
        selectedItems={selected}
        onSelectionChange={(e) => setSelected(e.detail.selectedItems)}
        onRowClick={(e) => canEdit && setSelected([e.detail.item])}
        sortingColumn={sorting.col}
        sortingDescending={sorting.desc}
        onSortingChange={(e) => setSorting({ col: e.detail.sortingColumn, desc: !!e.detail.isDescending })}
        header={
          <Header
            variant="awsui-h1-sticky"
            counter={`(${items.length})`}
            description="Who you pay bills to, and how often."
            actions={
              canEdit && (
              <SpaceBetween direction="horizontal" size="xs">
                <Button disabled={!one} onClick={() => setDeleting(one)}>
                  Delete
                </Button>
                <Button disabled={!one} onClick={() => setEditing(one)}>
                  Edit
                </Button>
                <Button disabled={!one || !one.isActive} onClick={() => setPaying(one.payeeIdx)}>
                  Record payment
                </Button>
                <Button variant="primary" onClick={() => setEditing(null)}>
                  Create payee
                </Button>
              </SpaceBetween>
              )
            }
          >
            Payees
          </Header>
        }
        filter={
          <SpaceBetween direction="horizontal" size="s" alignItems="center">
            <TextFilter filteringText={text} onChange={(e) => setText(e.detail.filteringText)} filteringPlaceholder="Find payees" countText={pluralize(items.length, 'match', 'matches')} />
            <SegmentedControl
              label="Status"
              selectedId={filter}
              onChange={(e) => setFilter(e.detail.selectedId as Filter)}
              options={[
                { id: 'active', text: 'Active' },
                { id: 'inactive', text: 'Inactive' },
                { id: 'all', text: 'All' },
              ]}
            />
          </SpaceBetween>
        }
        empty={<EmptyState title="No payees" action={canEdit && <Button onClick={() => setEditing(null)}>Create payee</Button>} />}
        columnDefinitions={[
          { id: 'payee', header: 'Payee', cell: (p) => (canEdit ? <EditLink onClick={() => setEditing(p)}>{p.payee}</EditLink> : p.payee), sortingField: 'payee', isRowHeader: true, width: 300 },
          { id: 'category', header: 'Category', cell: (p) => p.payeeCategory || '—', sortingField: 'payeeCategory' },
          { id: 'period', header: 'Frequency', cell: (p) => periodLabel(p.paymentPeriod), sortingField: 'paymentPeriod' },
          { id: 'status', header: 'Status', cell: (p) => <StatusIndicator type={p.isActive ? 'success' : 'stopped'}>{p.isActive ? 'Active' : 'Inactive'}</StatusIndicator> },
          { id: 'last', header: 'Last payment', cell: (p) => (p.lastPaymentDate ? `${p.lastPaymentDate} · ${formatMoney(p.lastPaymentAmount)}` : '—'), sortingField: 'lastPaymentDate' },
          { id: 'next', header: 'Next due', cell: (p) => (p.isActive ? (p.nextPaymentDate ?? '—') : '—'), sortingField: 'nextPaymentDate' },
          { id: 'count', header: 'Payments', cell: (p) => p.paymentCount, sortingField: 'paymentCount' },
        ]}
      />

      <PayeeModal
        visible={editing !== undefined}
        payee={editing ?? null}
        onDismiss={() => setEditing(undefined)}
        onSaved={() => {
          setEditing(undefined);
          refresh();
        }}
      />

      <PaymentModal
        visible={paying !== null}
        payeeIdx={paying}
        onDismiss={() => setPaying(null)}
        onSaved={() => {
          setPaying(null);
          refresh();
        }}
      />

      <ConfirmModal
        visible={!!deleting}
        header="Delete payee"
        onDismiss={() => setDeleting(null)}
        onConfirm={async () => {
          try {
            await api.payees.remove(deleting!.payeeIdx);
            notify('success', deleting!.payee, 'Payee deleted');
            refresh();
          } catch (e) {
            notifyError(e, 'Could not delete payee');
          }
          setDeleting(null);
        }}
      >
        Delete <Box variant="span" fontWeight="bold">{deleting?.payee}</Box>? Payees with payments can't be deleted; deactivate them instead.
      </ConfirmModal>
    </>
  );
}
