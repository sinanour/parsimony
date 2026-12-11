import { useState } from 'react';
import Box from '@cloudscape-design/components/box';
import Container from '@cloudscape-design/components/container';
import ContentLayout from '@cloudscape-design/components/content-layout';
import Grid from '@cloudscape-design/components/grid';
import Header from '@cloudscape-design/components/header';
import KeyValuePairs from '@cloudscape-design/components/key-value-pairs';
import SpaceBetween from '@cloudscape-design/components/space-between';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import Table from '@cloudscape-design/components/table';
import { UNCATEGORIZED, type Payee } from '../../../shared/types';
import { api } from '../api/client';
import { EditLink, RouterLink } from '../components/common';
import { DueStatus } from '../components/DueStatus';
import { HuquqPaymentEstimate } from '../components/HuquqPaymentEstimate';
import { ResponsiveButton } from '../components/ResponsiveButton';
import PayeeModal from '../components/PayeeModal';
import PaymentModal from '../components/PaymentModal';
import PeriodTotalsChart from '../components/PeriodTotalsChart';
import { useAsync } from '../hooks/useAsync';
import { formatMoney } from '../utils/format';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';

export default function DashboardPage() {
  const { canEdit } = useAuth();
  const dash = useAsync(() => api.dashboard(), []);
  const huquq = useAsync(() => api.reports.huquq(), []);
  const { notifyError, reloadMeta } = useApp();
  const [payFor, setPayFor] = useState<number | null>(null);
  const [editing, setEditing] = useState<Payee | null>(null);
  const d = dash.data;

  // The bills list carries only part of each payee, so fetch the full record before opening the dialog.
  const editPayee = async (payeeIdx: number) => {
    try {
      const payee = (await api.payees.list()).find((p) => p.payeeIdx === payeeIdx);
      if (!payee) throw new Error('This payee no longer exists.');
      setEditing(payee);
    } catch (e) {
      notifyError(e, 'Could not open payee');
    }
  };

  const countLink = (n: number | undefined, href: string) =>
    n === undefined ? '—' : n === 0 ? <StatusIndicator type="success">0</StatusIndicator> : <RouterLink href={href} fontSize="display-l">{n.toLocaleString()}</RouterLink>;

  return (
    <ContentLayout header={<Header variant="h1">Dashboard</Header>}>
      <SpaceBetween size="l">
        <Grid gridDefinition={[{ colspan: { default: 12, m: 6 } }, { colspan: { default: 12, m: 6 } }]}>
          <Container header={<Header variant="h2" description="Expenses without a category">Uncategorized expenses</Header>}>
            <KeyValuePairs
              columns={2}
              items={[
                { label: 'Personal', value: countLink(d?.uncategorizedExpenses.personal, `/expenses?scope=personal&category=${UNCATEGORIZED}`) },
                { label: 'Corporate', value: countLink(d?.uncategorizedExpenses.corporate, `/expenses?scope=corporate&category=${UNCATEGORIZED}`) },
              ]}
            />
          </Container>
          <Container header={<Header variant="h2" description="Deposits not yet classified as income or transfer">Unreviewed deposits</Header>}>
            <KeyValuePairs
              columns={2}
              items={[
                { label: 'Personal', value: countLink(d?.unreviewedDeposits.personal, '/deposits?scope=personal&reviewed=unreviewed') },
                { label: 'Corporate', value: countLink(d?.unreviewedDeposits.corporate, '/deposits?scope=corporate&reviewed=unreviewed') },
              ]}
            />
          </Container>
        </Grid>

        <Table
          header={
            <Header variant="h2" counter={d ? `(${d.upcoming.length})` : undefined} description="Bills due within 15 days (30 for annual bills), and overdue bills" actions={<RouterLink href="/payments">All payments</RouterLink>}>
              Bills due
            </Header>
          }
          loading={dash.loading}
          loadingText="Loading bills"
          items={d?.upcoming ?? []}
          trackBy="payeeIdx"
          variant="container"
          empty={<Box textAlign="center" color="inherit">Nothing due soon.</Box>}
          columnDefinitions={[
            {
              id: 'payee',
              header: 'Payee',
              cell: (p) => (canEdit ? <EditLink onClick={() => editPayee(p.payeeIdx)} ariaLabel={`Edit payee ${p.payee}`}>{p.payee}</EditLink> : p.payee),
              isRowHeader: true,
            },
            { id: 'due', header: 'Due', cell: (p) => p.nextPaymentDate },
            { id: 'status', header: 'Status', cell: (p) => <DueStatus p={p} /> },
            { id: 'last', header: 'Last payment', cell: (p) => `${formatMoney(p.amount)} on ${p.lastPaymentDate}` },
            { id: 'from', header: 'Paid from', cell: (p) => p.payerAccountName },
            {
              id: 'actions',
              header: 'Actions',
              cell: (p) =>
                canEdit && (
                  <ResponsiveButton
                    iconName="add-plus"
                    mobileIcon="add-plus"
                    mobileAriaLabel={`Record payment to ${p.payee}`}
                    onClick={() => setPayFor(p.payeeIdx)}
                  >
                    Record payment
                  </ResponsiveButton>
                ),
            },
          ]}
        />

        <HuquqPaymentEstimate variant="dashboard" report={huquq.data} loading={huquq.loading} error={huquq.error} />

        <PeriodTotalsChart
          title="Spending"
          load={api.reports.spending}
          note="excluding transfers"
          noun={['category', 'categories']}
          emptyText="No categorized spending in this range"
        />

        <PeriodTotalsChart
          title="Income"
          load={api.reports.income}
          note="reviewed income by description, unreviewed deposits in full"
          noun={['source', 'sources']}
          emptyText="No income in this range"
        />

        <Table
          header={
            <Header variant="h2" description={d ? `Active accounts with no transactions since ${d.lastMonth}, or with gaps` : undefined} actions={<RouterLink href="/import">Import statements</RouterLink>}>
              Statements to import
            </Header>
          }
          loading={dash.loading}
          items={d?.coverage ?? []}
          variant="container"
          trackBy="accountIdx"
          empty={<Box textAlign="center" color="inherit">All active accounts are up to date.</Box>}
          columnDefinitions={[
            { id: 'name', header: 'Account', cell: (c) => c.accountName, isRowHeader: true },
            { id: 'last', header: 'Last transaction month', cell: (c) => c.lastTransactionMonth },
            {
              id: 'missing',
              header: 'Missing months',
              cell: (c) => (c.missingMonthCount > 0 ? <StatusIndicator type="warning">{c.missingMonthCount}</StatusIndicator> : '0'),
            },
          ]}
        />
      </SpaceBetween>

      <PayeeModal
        visible={editing !== null}
        payee={editing}
        onDismiss={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          dash.reload();
          reloadMeta();
        }}
      />

      <PaymentModal
        visible={payFor !== null}
        payeeIdx={payFor}
        onDismiss={() => setPayFor(null)}
        onSaved={() => {
          setPayFor(null);
          dash.reload();
        }}
      />
    </ContentLayout>
  );
}
