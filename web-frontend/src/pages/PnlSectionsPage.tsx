import { useMemo, useState } from 'react';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import ButtonDropdown from '@cloudscape-design/components/button-dropdown';
import Header from '@cloudscape-design/components/header';
import Table, { type TableProps } from '@cloudscape-design/components/table';
import TextFilter from '@cloudscape-design/components/text-filter';
import { PNL_SECTIONS, PNL_SECTION_LABELS, type PnlCategory, type PnlSection } from '../../../shared/types';
import { api } from '../api/client';
import { EmptyState, RouterLink } from '../components/common';
import { useApp } from '../context/AppContext';
import { useAsync } from '../hooks/useAsync';
import { pluralize } from '../utils/format';

const AUTOMATIC = 'automatic';

/** Sections sort in the order the statement prints them. */
const byName = (a: PnlCategory, b: PnlCategory) => a.category.localeCompare(b.category);
const bySection = (a: PnlCategory, b: PnlCategory) => PNL_SECTIONS.indexOf(a.section) - PNL_SECTIONS.indexOf(b.section);

const COLUMNS: TableProps.ColumnDefinition<PnlCategory>[] = [
  { id: 'category', header: 'Category', cell: (c) => c.category, isRowHeader: true, sortingComparator: byName },
  { id: 'section', header: 'P&L section', cell: (c) => PNL_SECTION_LABELS[c.section], sortingComparator: bySection },
  {
    id: 'chosen',
    header: 'Placed',
    cell: (c) => (c.isChosen ? 'Chosen' : <Box color="text-status-inactive">Automatic</Box>),
    sortingComparator: (a, b) => Number(b.isChosen) - Number(a.isChosen),
  },
  { id: 'count', header: 'Expenses', cell: (c) => c.expenseCount.toLocaleString(), sortingComparator: (a, b) => a.expenseCount - b.expenseCount },
];

/** Chooses which section of the profit and loss statement each corporate expense category is in (SPEC G5f). */
export default function PnlSectionsPage() {
  const { notify, notifyError } = useApp();
  const categories = useAsync(() => api.reports.pnlSections(), []);
  const [text, setText] = useState('');
  const [selected, setSelected] = useState<PnlCategory[]>([]);
  const [saving, setSaving] = useState(false);
  const [sort, setSort] = useState<{ id: string; descending: boolean }>({ id: 'section', descending: false });
  const sortingColumn = COLUMNS.find((c) => c.id === sort.id)!;

  const items = useMemo(() => {
    const t = text.toLowerCase();
    const compare = COLUMNS.find((c) => c.id === sort.id)!.sortingComparator!;
    return (categories.data ?? [])
      .filter((c) => !t || `${c.category} ${PNL_SECTION_LABELS[c.section]}`.toLowerCase().includes(t))
      .sort((a, b) => (sort.descending ? -1 : 1) * compare(a, b) || byName(a, b));
  }, [categories.data, text, sort]);

  const move = async (section: PnlSection | null) => {
    setSaving(true);
    try {
      const updated = await api.reports.setPnlSection({ categories: selected.map((c) => c.category), section });
      categories.setData(() => updated);
      const what = pluralize(selected.length, 'category', 'categories');
      notify('success', section ? `${what} moved to ${PNL_SECTION_LABELS[section]}.` : `${what} placed automatically.`, 'P&L sections updated');
      setSelected([]);
    } catch (e) {
      notifyError(e, 'Could not change the section');
    } finally {
      setSaving(false);
    }
  };

  if (categories.error) {
    return (
      <Alert type="error" header="Could not load the categories" action={<Button onClick={categories.reload}>Retry</Button>}>
        {categories.error}
      </Alert>
    );
  }

  return (
    <Table<PnlCategory>
      variant="full-page"
      stickyHeader
      loading={categories.loading}
      loadingText="Loading categories"
      items={items}
      trackBy="category"
      selectionType="multi"
      selectedItems={selected}
      onSelectionChange={(e) => setSelected(e.detail.selectedItems)}
      ariaLabels={{
        selectionGroupLabel: 'Categories',
        allItemsSelectionLabel: () => 'Select all categories',
        itemSelectionLabel: (_, c) => `Select ${c.category}`,
      }}
      sortingColumn={sortingColumn}
      sortingDescending={sort.descending}
      onSortingChange={(e) => {
        const id = COLUMNS.find((c) => c.sortingComparator === e.detail.sortingColumn.sortingComparator)?.id;
        if (id) setSort({ id, descending: e.detail.isDescending ?? false });
      }}
      header={
        <Header
          variant="awsui-h1-sticky"
          counter={`(${items.length})`}
          description={
            <>
              Where each corporate expense category goes on the <RouterLink href="/reports/profit-and-loss">profit and loss</RouterLink> statement. Personal expenses aren’t affected.
            </>
          }
          actions={
            <ButtonDropdown
              variant="primary"
              disabled={selected.length === 0}
              loading={saving}
              onItemClick={(e) => void move(e.detail.id === AUTOMATIC ? null : (e.detail.id as PnlSection))}
              items={[
                { text: 'Sections', items: PNL_SECTIONS.map((id) => ({ id, text: PNL_SECTION_LABELS[id] })) },
                { id: AUTOMATIC, text: 'Automatic (by name)' },
              ]}
            >
              Move to
            </ButtonDropdown>
          }
        >
          P&amp;L sections
        </Header>
      }
      filter={
        <TextFilter
          filteringText={text}
          filteringPlaceholder="Find categories"
          countText={pluralize(items.length, 'match', 'matches')}
          onChange={(e) => {
            setText(e.detail.filteringText);
            // Rows out of sight must not be moved with the visible ones.
            setSelected([]);
          }}
        />
      }
      empty={<EmptyState title="No categories" subtitle={text ? 'No category matches the filter.' : 'Categories appear here once corporate expenses use them.'} />}
      columnDefinitions={COLUMNS}
    />
  );
}
