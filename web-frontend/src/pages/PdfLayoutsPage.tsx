import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import ButtonDropdown from '@cloudscape-design/components/button-dropdown';
import Header from '@cloudscape-design/components/header';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Table from '@cloudscape-design/components/table';
import TextFilter from '@cloudscape-design/components/text-filter';
import type { PdfLayout, PdfLayoutSpec } from '../../../shared/types';
import { api } from '../api/client';
import { ConfirmModal, EmptyState, RouterLink } from '../components/common';
import { KIND_LABELS } from '../components/PdfLayoutEditor';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { useAsync } from '../hooks/useAsync';
import { pluralize } from '../utils/format';

/** e.g. "Date col 1 (%b %d) · Description col 2 · Debit 3, Credit 4". Columns are shown one-based. */
function describeTransactions(spec: PdfLayoutSpec): string {
  const t = spec.transactions;
  const amounts = t.amounts.style === 'split' ? `Debit ${t.amounts.debitColumn + 1}, Credit ${t.amounts.creditColumn + 1}` : `Amount ${t.amounts.column + 1}`;
  return `Date col ${t.dateColumn + 1} (${t.dateFormat}) · Description col ${t.descriptionColumn + 1} · ${amounts}`;
}

export default function PdfLayoutsPage() {
  const { notify, notifyError } = useApp();
  const { canEdit } = useAuth();
  const layouts = useAsync(() => api.pdfLayouts.list(), []);
  const [text, setText] = useState('');
  const [selected, setSelected] = useState<PdfLayout[]>([]);
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState<PdfLayout | null>(null);

  const items = useMemo(() => {
    const t = text.toLowerCase();
    return (layouts.data ?? []).filter((l) => !t || `${l.name} ${l.description} ${l.usedBy.join(' ')}`.toLowerCase().includes(t));
  }, [layouts.data, text]);
  const one = selected[0];
  const refresh = () => {
    setSelected([]);
    layouts.reload();
  };
  const create = (startWith: 'samples' | 'manual') => navigate(`/pdf-layouts/new?start=${startWith}`);
  const edit = (l: PdfLayout) => navigate(`/pdf-layouts/${encodeURIComponent(l.id)}`);

  return (
    <>
      <Table
        variant="full-page"
        stickyHeader
        resizableColumns
        loading={layouts.loading}
        loadingText="Loading PDF layouts"
        items={items}
        trackBy="id"
        selectionType={canEdit ? 'single' : undefined}
        selectedItems={selected}
        onSelectionChange={(e) => setSelected(e.detail.selectedItems)}
        onRowClick={(e) => canEdit && setSelected([e.detail.item])}
        header={
          <Header
            variant="awsui-h1-sticky"
            counter={`(${items.length})`}
            description={
              <>
                How PDF statements are read: the page grid, statement period, statement fields and transaction columns. Each PDF{' '}
                <RouterLink href="/statement-formats">statement format</RouterLink> chooses a layout.
              </>
            }
            actions={
              canEdit && (
                <SpaceBetween direction="horizontal" size="xs">
                  <Button disabled={!one} onClick={() => setDeleting(one)}>
                    Delete
                  </Button>
                  <Button disabled={!one} onClick={() => navigate(`/pdf-layouts/new?duplicate=${encodeURIComponent(one.id)}`)}>
                    Duplicate
                  </Button>
                  <Button disabled={!one} onClick={() => edit(one)}>
                    Edit
                  </Button>
                  <ButtonDropdown
                    variant="primary"
                    items={[
                      { id: 'samples', text: 'From sample PDFs', description: 'Infer the layout from up to 5 statements' },
                      { id: 'manual', text: 'Manually', description: 'Start from a basic layout' },
                    ]}
                    onItemClick={(e) => create(e.detail.id as 'samples' | 'manual')}
                  >
                    Create layout
                  </ButtonDropdown>
                </SpaceBetween>
              )
            }
          >
            PDF layouts
          </Header>
        }
        filter={
          <TextFilter filteringText={text} onChange={(e) => setText(e.detail.filteringText)} filteringPlaceholder="Find layouts" countText={pluralize(items.length, 'match', 'matches')} />
        }
        empty={
          <EmptyState
            title="No PDF layouts"
            subtitle={canEdit ? 'Create one from a few sample statements.' : undefined}
            action={canEdit && <Button onClick={() => create('samples')}>Create layout</Button>}
          />
        }
        columnDefinitions={[
          {
            id: 'name',
            header: 'Name',
            cell: (l) =>
              canEdit ? (
                <RouterLink href={`/pdf-layouts/${encodeURIComponent(l.id)}`}>{l.name}</RouterLink>
              ) : (
                l.name
              ),
            isRowHeader: true,
            width: 260,
          },
          { id: 'kind', header: 'Statement kind', cell: (l) => KIND_LABELS[l.spec.kind], width: 150 },
          { id: 'description', header: 'Description', cell: (l) => l.description || '—', width: 300 },
          { id: 'transactions', header: 'Transactions', cell: (l) => describeTransactions(l.spec), width: 420 },
          { id: 'usedBy', header: 'Used by', cell: (l) => (l.usedBy.length ? l.usedBy.join(', ') : '—') },
        ]}
      />

      {layouts.error && <Alert type="error">{layouts.error}</Alert>}

      <ConfirmModal
        visible={!!deleting}
        header="Delete PDF layout"
        onDismiss={() => setDeleting(null)}
        onConfirm={async () => {
          try {
            await api.pdfLayouts.remove(deleting!.id);
            notify('success', deleting!.name, 'PDF layout deleted');
            refresh();
          } catch (e) {
            notifyError(e, 'Could not delete the PDF layout');
          }
          setDeleting(null);
        }}
      >
        {deleting && deleting.usedBy.length > 0 ? (
          <>
            <Box variant="span" fontWeight="bold">
              {deleting.name}
            </Box>{' '}
            is used by {pluralize(deleting.usedBy.length, 'statement format')} ({deleting.usedBy.join(', ')}). Choose another layout for them before deleting it.
          </>
        ) : (
          <>
            Delete <Box variant="span" fontWeight="bold">{deleting?.name}</Box>? This can’t be undone.
          </>
        )}
      </ConfirmModal>
    </>
  );
}
