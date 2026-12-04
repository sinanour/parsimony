import type { ReactNode } from 'react';
import Box from '@cloudscape-design/components/box';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import KeyValuePairs from '@cloudscape-design/components/key-value-pairs';
import { UNCATEGORIZED, type DateRange, type HuquqReport } from '../../../shared/types';
import { RouterLink } from './common';
import { formatMoney } from '../utils/format';

/** The day before an exclusive end date, so a range reads as its first and last day. */
function lastDay(exclusiveEnd: string): string {
  const d = new Date(`${exclusiveEnd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** "2026-01-01 to 2026-12-31": both ends inclusive. */
export const formatPeriod = (r: DateRange) => `${r.startDate} to ${lastDay(r.endDate)}`;

/**
 * The Huqúqu'lláh payment estimate (G1). The `dashboard` variant (D2a) is titled for context,
 * shows the report's period read-only and links to the report, where the period is edited.
 */
export function HuquqPaymentEstimate({
  report,
  loading,
  error,
  variant = 'report',
}: {
  report: HuquqReport | undefined;
  loading: boolean;
  error?: string | null;
  variant?: 'report' | 'dashboard';
}) {
  const p = report?.payment;
  const r = report?.range;
  const onDashboard = variant === 'dashboard';
  const uncatHref = r ? `/expenses?scope=personal&category=${UNCATEGORIZED}&from=${r.startDate}&to=${r.endDate}` : '/expenses';
  const unrevHref = r ? `/deposits?scope=personal&reviewed=unreviewed&from=${r.startDate}&to=${r.endDate}` : '/deposits';

  const items: { label: string; value: ReactNode }[] = p
    ? [
        { label: 'Estimated payment', value: <Box variant="h2" tagOverride="span">{formatMoney(p.estimatedPayment)}</Box> },
        { label: 'Range', value: `${formatMoney(p.minPayment)} – ${formatMoney(p.maxPayment)}` },
        { label: 'Total income', value: formatMoney(p.totalIncome) },
        { label: 'Total exemptions', value: formatMoney(p.totalExemptions) },
        { label: 'Total expenses', value: formatMoney(p.totalExpenses) },
        { label: 'Uncategorized expenses', value: p.uncategorizedExpenses ? <RouterLink href={uncatHref}>{formatMoney(p.uncategorizedExpenses)}</RouterLink> : formatMoney(0) },
        { label: 'Unreviewed income', value: p.uncategorizedIncome ? <RouterLink href={unrevHref}>{formatMoney(p.uncategorizedIncome)}</RouterLink> : formatMoney(0) },
        ...(onDashboard && r ? [{ label: 'Period', value: formatPeriod(r) }] : []),
      ]
    : [];

  const header = onDashboard ? (
    <Header
      variant="h2"
      description="19% of income less exempt expenses, for personal accounts"
      actions={<RouterLink href="/reports/huquq">Huqúqu'lláh report</RouterLink>}
    >
      Huqúqu'lláh payment estimate
    </Header>
  ) : (
    <Header variant="h2">Payment estimate</Header>
  );

  return (
    <Container header={header}>
      {p ? (
        <KeyValuePairs columns={4} items={items} />
      ) : (
        <Box color="text-status-inactive">
          {loading ? 'Loading…' : error ?? (onDashboard && r ? `No data for ${formatPeriod(r)}.` : 'No data for this period.')}
        </Box>
      )}
      {p && (p.uncategorizedExpenses > 0 || p.uncategorizedIncome > 0) && (
        <Box variant="small" padding={{ top: 's' }}>
          The range assumes uncategorized expenses could all be exempt (minimum) and unreviewed deposits could all be income (maximum). Categorize them to narrow it.
        </Box>
      )}
    </Container>
  );
}
