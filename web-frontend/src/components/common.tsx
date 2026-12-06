import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import Autosuggest from '@cloudscape-design/components/autosuggest';
// eslint-disable-next-line no-restricted-imports -- the app-wide Badge wrapper below is the one sanctioned use.
import CloudscapeBadge, { type BadgeProps } from '@cloudscape-design/components/badge';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import DateRangePicker, { type DateRangePickerProps } from '@cloudscape-design/components/date-range-picker';
// eslint-disable-next-line no-restricted-imports -- the app-wide RouterLink and EditLink wrappers below are the sanctioned uses.
import Link, { type LinkProps } from '@cloudscape-design/components/link';
import Modal from '@cloudscape-design/components/modal';
import Multiselect, { type MultiselectProps } from '@cloudscape-design/components/multiselect';
import SegmentedControl from '@cloudscape-design/components/segmented-control';
import Select, { type SelectProps } from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import { TEXT_LIMITS, type Scope } from '../../../shared/types';
import { useApp } from '../context/AppContext';

/**
 * Cloudscape Badge whose label never wraps. Cloudscape sets white-space: normal on
 * the badge, so in narrow table columns (e.g. on mobile) a label like "Expense"
 * breaks mid-word. The inner span overrides the inherited value using only the
 * public `children` API. Use this instead of importing Cloudscape's Badge directly
 * (enforced by ESLint).
 */
export function Badge({ children, ...rest }: BadgeProps) {
  return (
    <CloudscapeBadge {...rest}>
      <span style={{ whiteSpace: 'nowrap' }}>{children}</span>
    </CloudscapeBadge>
  );
}

/**
 * Cloudscape link that navigates client-side. Defaults to the primary (always underlined)
 * variant: Cloudscape's default variant shows its underline only on hover, except inside
 * tables, so links would otherwise look different depending on where they sit. Use this
 * instead of importing Cloudscape's Link directly (enforced by ESLint).
 */
export function RouterLink({ href, children, variant = 'primary', ...rest }: Omit<LinkProps, 'onFollow'> & { href: string; children: ReactNode }) {
  const navigate = useNavigate();
  return (
    <Link
      {...rest}
      variant={variant}
      href={href}
      onFollow={(e) => {
        e.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </Link>
  );
}

/**
 * Link styled like RouterLink that runs an action instead of navigating. Tables use it on each
 * row's name to open that row's edit dialog, as the PDF layouts table links each layout to its editor.
 * The placeholder href matters: without one, Cloudscape styles the link as a button (bold, no
 * underline), so it would look unlike every other link.
 */
export function EditLink({ onClick, children, ariaLabel }: { onClick: () => void; children: ReactNode; ariaLabel?: string }) {
  return (
    <Link
      variant="primary"
      href="#"
      ariaLabel={ariaLabel}
      onFollow={(e) => {
        e.preventDefault();
        onClick();
      }}
    >
      {children}
    </Link>
  );
}

export function ScopeControl({ value, onChange, includeAll = true }: { value: Scope; onChange: (s: Scope) => void; includeAll?: boolean }) {
  const options = [
    { id: 'personal', text: 'Personal' },
    { id: 'corporate', text: 'Corporate' },
    ...(includeAll ? [{ id: 'all', text: 'All' }] : []),
  ];
  return <SegmentedControl selectedId={value} options={options} onChange={(e) => onChange(e.detail.selectedId as Scope)} />;
}

interface AccountSelectProps {
  value: number | null;
  onChange: (accountIdx: number | null) => void;
  /** Adds an "All accounts" option that maps to null. */
  allowAll?: boolean;
  activeOnly?: boolean;
  scope?: Scope;
  invalid?: boolean;
  placeholder?: string;
}

export function AccountSelect({ value, onChange, allowAll, activeOnly, scope = 'all', invalid, placeholder = 'Choose an account' }: AccountSelectProps) {
  const { meta } = useApp();
  const options: SelectProps.Options = useMemo(() => {
    const accounts = (meta?.accounts ?? []).filter(
      (a) => (!activeOnly || a.isActive || a.accountIdx === value) && (scope === 'all' || a.isCorporate === (scope === 'corporate')),
    );
    const toOpt = (a: (typeof accounts)[number]): SelectProps.Option => ({
      value: String(a.accountIdx),
      label: a.name,
      tags: [a.isCorporate ? 'Corporate' : 'Personal', ...(a.isCreditCard ? ['Credit card'] : []), ...(a.isActive ? [] : ['Inactive'])],
    });
    const active = accounts.filter((a) => a.isActive).map(toOpt);
    const inactive = accounts.filter((a) => !a.isActive).map(toOpt);
    const all: SelectProps.Option[] = allowAll ? [{ value: '', label: 'All accounts' }] : [];
    return inactive.length
      ? [...all, { label: 'Active', options: active }, { label: 'Inactive', options: inactive }]
      : [...all, ...active];
  }, [meta, activeOnly, scope, allowAll, value]);

  const flat: SelectProps.Option[] = options.flatMap((o) => ('options' in o ? [...o.options] : [o]));
  const selected = flat.find((o) => o.value === (value === null ? '' : String(value))) ?? null;

  return (
    <Select
      selectedOption={selected}
      options={options}
      filteringType="auto"
      placeholder={placeholder}
      invalid={invalid}
      statusType={meta ? 'finished' : 'loading'}
      onChange={(e) => onChange(e.detail.selectedOption.value ? Number(e.detail.selectedOption.value) : null)}
    />
  );
}

export interface FilterMultiselectProps {
  options: MultiselectProps.Options;
  /** Selected option values, or null for all of them. */
  selected: readonly string[] | null;
  /** Called with the new selection, or null when every option is selected. */
  onChange: (selected: string[] | null) => void;
  /** Singular and plural noun for the options, e.g. ['category', 'categories']. */
  noun: [string, string];
  /** Show the text filter. Defaults to true; turn it off for very short lists. */
  filtering?: boolean;
  loading?: boolean;
  empty?: ReactNode;
  ariaLabel?: string;
}

/**
 * Multi-select filter in the style of the dashboard charts' group filter: options are checkboxes with
 * "Select all" and (optionally) text filtering, and the trigger summarizes the selection as
 * "All N things" or "K of N things" instead of listing tokens.
 */
export function FilterMultiselect({ options, selected, onChange, noun: [one, many], filtering = true, loading, empty, ariaLabel }: FilterMultiselectProps) {
  const flat = options.flatMap((o) => ('options' in o ? [...o.options] : [o]));
  const chosen = selected === null ? flat : flat.filter((o) => selected.includes(o.value!));
  // Keep the summary steady while reloading; only say "Loading" before there is anything to count.
  const label = loading && flat.length === 0
    ? `Loading ${many}`
    : flat.length === 0
      ? `No ${many}`
      : chosen.length === flat.length
        ? `All ${flat.length} ${many}`
        : `${chosen.length} of ${flat.length} ${many}`;
  return (
    <Multiselect
      options={options}
      selectedOptions={chosen}
      onChange={(e) => {
        const values = e.detail.selectedOptions.map((o) => o.value!);
        onChange(values.length === flat.length ? null : values);
      }}
      placeholder={label}
      hideTokens
      enableSelectAll
      filteringType={filtering ? 'auto' : 'none'}
      filteringPlaceholder={`Find a ${one}`}
      statusType={loading ? 'loading' : 'finished'}
      loadingText={`Loading ${many}`}
      empty={empty ?? `No ${many}`}
      expandToViewport
      ariaLabel={ariaLabel ?? `Filter by ${one}`}
      i18nStrings={{ selectAllText: 'Select all' }}
    />
  );
}

/** Account filter for transaction lists: every account in `scope`, grouped into active and inactive. */
export function AccountMultiselect({ selected, onChange, scope = 'all' }: { selected: readonly number[] | null; onChange: (accountIdx: number[] | null) => void; scope?: Scope }) {
  const { meta } = useApp();
  const options: MultiselectProps.Options = useMemo(() => {
    const accounts = (meta?.accounts ?? []).filter((a) => scope === 'all' || a.isCorporate === (scope === 'corporate'));
    const toOpt = (a: (typeof accounts)[number]): MultiselectProps.Option => ({
      value: String(a.accountIdx),
      label: a.name,
      tags: [a.isCorporate ? 'Corporate' : 'Personal', ...(a.isCreditCard ? ['Credit card'] : []), ...(a.isActive ? [] : ['Inactive'])],
    });
    const active = accounts.filter((a) => a.isActive).map(toOpt);
    const inactive = accounts.filter((a) => !a.isActive).map(toOpt);
    return inactive.length ? [{ label: 'Active', options: active }, { label: 'Inactive', options: inactive }] : active;
  }, [meta, scope]);
  return (
    <FilterMultiselect
      options={options}
      selected={selected === null ? null : selected.map(String)}
      onChange={(v) => onChange(v === null ? null : v.map(Number))}
      noun={['account', 'accounts']}
      loading={!meta}
    />
  );
}

export function CategoryInput({
  value,
  onChange,
  scope,
  placeholder = 'Category',
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  scope: Scope;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  const { meta } = useApp();
  const options = useMemo(() => {
    const p = meta?.categories.personal ?? [];
    const c = meta?.categories.corporate ?? [];
    const list = scope === 'personal' ? p : scope === 'corporate' ? c : [...new Set([...p, ...c])].sort();
    return list.map((v) => ({ value: v }));
  }, [meta, scope]);
  return (
    <Autosuggest
      value={value}
      onChange={(e) => onChange(e.detail.value)}
      options={options}
      placeholder={placeholder}
      enteredTextLabel={(v) => `Use "${v}"`}
      empty="No matching categories"
      autoFocus={autoFocus}
      expandToViewport
      nativeInputAttributes={{ maxLength: TEXT_LIMITS.category }}
    />
  );
}

export interface IsoRange {
  from?: string;
  to?: string;
}

export function DateRangeFilter({ value, onChange, placeholder = 'Filter by date' }: { value: IsoRange; onChange: (r: IsoRange) => void; placeholder?: string }) {
  const v: DateRangePickerProps.Value | null = value.from && value.to ? { type: 'absolute', startDate: value.from, endDate: value.to } : null;
  return (
    <DateRangePicker
      value={v}
      dateOnly
      rangeSelectorMode="absolute-only"
      placeholder={placeholder}
      relativeOptions={[]}
      expandToViewport
      isValidRange={(r) => {
        if (r?.type === 'absolute' && (!r.startDate || !r.endDate)) return { valid: false, errorMessage: 'Choose a start and end date.' };
        return { valid: true };
      }}
      onChange={(e) => {
        const d = e.detail.value;
        if (d?.type === 'absolute') onChange({ from: d.startDate.slice(0, 10), to: d.endDate.slice(0, 10) });
        else onChange({});
      }}
    />
  );
}

export function ConfirmModal({
  visible,
  header,
  children,
  confirmText = 'Delete',
  onConfirm,
  onDismiss,
}: {
  visible: boolean;
  header: string;
  children: ReactNode;
  confirmText?: string;
  onConfirm: () => Promise<void>;
  onDismiss: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      visible={visible}
      onDismiss={onDismiss}
      header={header}
      footer={
        <Box float="right">
          <SpaceBetween direction="horizontal" size="xs">
            <Button variant="link" onClick={onDismiss}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onConfirm();
                } finally {
                  setBusy(false);
                }
              }}
            >
              {confirmText}
            </Button>
          </SpaceBetween>
        </Box>
      }
    >
      {children}
    </Modal>
  );
}

/**
 * Table empty state (SPEC N7a): title, optional subtitle and optional action, stacked and centred.
 * The strong variant renders an inline <strong>, so it is forced to block display; otherwise the
 * action button would sit on the title's line.
 */
export function EmptyState({ title, subtitle, action }: { title: string; subtitle?: string; action?: ReactNode }) {
  return (
    <Box textAlign="center" color="inherit">
      <Box variant="strong" display="block" textAlign="center" color="inherit" padding={{ bottom: !subtitle && action ? 's' : 'n' }}>
        {title}
      </Box>
      {subtitle && (
        <Box variant="p" padding={{ bottom: action ? 's' : 'n' }} color="inherit">
          {subtitle}
        </Box>
      )}
      {action}
    </Box>
  );
}

/** Removes inline-edit affordances from table columns for users who can't change data. */
export function editableColumns<T extends { editConfig?: unknown }>(canEdit: boolean, columns: T[]): T[] {
  return canEdit ? columns : columns.map(({ editConfig: _omit, ...rest }) => rest as T);
}
