import { useEffect, useState, type ReactNode } from 'react';
import Autosuggest from '@cloudscape-design/components/autosuggest';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Form from '@cloudscape-design/components/form';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Modal from '@cloudscape-design/components/modal';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Toggle from '@cloudscape-design/components/toggle';
import { TEXT_LIMITS, type Payee, type PayeeInput } from '../../../shared/types';
import { api } from '../api/client';
import { useApp } from '../context/AppContext';
import { errorMessage } from '../utils/format';

const PERIODS = [
  { value: '1', label: 'Monthly' },
  { value: '2', label: 'Every 2 months' },
  { value: '3', label: 'Quarterly' },
  { value: '6', label: 'Every 6 months' },
  { value: '12', label: 'Annually' },
];

export const periodLabel = (n: number) => PERIODS.find((p) => p.value === String(n))?.label ?? `Every ${n} months`;

const blank: PayeeInput = { payee: '', accountNum: '', isActive: true, payeeCategory: '', paymentPeriod: 1 };

export default function PayeeModal({ payee, visible, onDismiss, onSaved }: { payee: Payee | null; visible: boolean; onDismiss: () => void; onSaved: () => void }) {
  const { meta, notify } = useApp();
  const [form, setForm] = useState<PayeeInput>(blank);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setForm(payee ? { payee: payee.payee, accountNum: payee.accountNum, isActive: payee.isActive, payeeCategory: payee.payeeCategory, paymentPeriod: payee.paymentPeriod } : blank);
    setError(undefined);
    setSubmitted(false);
  }, [visible, payee]);

  const periodOptions = PERIODS.some((p) => p.value === String(form.paymentPeriod))
    ? PERIODS
    : [...PERIODS, { value: String(form.paymentPeriod), label: periodLabel(form.paymentPeriod) }];

  const nameError = form.payee.trim() ? undefined : 'Enter a name';

  const save = async () => {
    setSubmitted(true);
    if (nameError) return;
    setSaving(true);
    try {
      const saved = payee ? await api.payees.update(payee.payeeIdx, form) : await api.payees.create(form);
      notify('success', saved.payee, payee ? 'Payee updated' : 'Payee created');
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      visible={visible}
      onDismiss={onDismiss}
      header={payee ? 'Edit payee' : 'Create payee'}
      footer={
        <Box float="right">
          <SpaceBetween direction="horizontal" size="xs">
            <Button variant="link" onClick={onDismiss}>
              Cancel
            </Button>
            <Button variant="primary" loading={saving} onClick={save}>
              Save
            </Button>
          </SpaceBetween>
        </Box>
      }
    >
      <Form errorText={error}>
        <SpaceBetween size="m">
          <FormField label="Payee" errorText={submitted ? nameError : undefined}>
            <Input value={form.payee} onChange={(e) => setForm({ ...form, payee: e.detail.value })} autoFocus nativeInputAttributes={{ maxLength: TEXT_LIMITS.payee }} />
          </FormField>
          <FormField label="Account number with payee" description="Your customer or policy number with this payee.">
            <Input value={form.accountNum} onChange={(e) => setForm({ ...form, accountNum: e.detail.value })} nativeInputAttributes={{ maxLength: TEXT_LIMITS.payeeAccountNum }} />
          </FormField>
          <FormField label="Category">
            <Autosuggest
              value={form.payeeCategory}
              onChange={(e) => setForm({ ...form, payeeCategory: e.detail.value })}
              options={(meta?.payeeCategories ?? []).map((c) => ({ value: c }))}
              enteredTextLabel={(v) => `Use "${v}"`}
              placeholder="e.g. Utilities"
              nativeInputAttributes={{ maxLength: TEXT_LIMITS.category }}
            />
          </FormField>
          <FormField label="Payment frequency" description="Used to work out when the next payment is due.">
            <Select
              selectedOption={periodOptions.find((p) => p.value === String(form.paymentPeriod)) ?? null}
              options={periodOptions}
              onChange={(e) => setForm({ ...form, paymentPeriod: Number(e.detail.selectedOption.value) })}
            />
          </FormField>
          <Toggle checked={form.isActive} onChange={(e) => setForm({ ...form, isActive: e.detail.checked })}>
            Active
          </Toggle>
        </SpaceBetween>
      </Form>
    </Modal>
  );
}

/**
 * Opens the edit dialog for a payee known only by id, as in lists of bills, which carry only part
 * of each payee. It fetches the full record first, as there is no endpoint for a single payee.
 * Render the returned `modal` once on the page.
 */
export function usePayeeEditor(onSaved: () => void): { edit: (payeeIdx: number) => Promise<void>; modal: ReactNode } {
  const { notifyError, reloadMeta } = useApp();
  const [editing, setEditing] = useState<Payee | null>(null);

  const edit = async (payeeIdx: number) => {
    try {
      const payee = (await api.payees.list()).find((p) => p.payeeIdx === payeeIdx);
      if (!payee) throw new Error('This payee no longer exists.');
      setEditing(payee);
    } catch (e) {
      notifyError(e, 'Could not open payee');
    }
  };

  const modal = (
    <PayeeModal
      visible={editing !== null}
      payee={editing}
      onDismiss={() => setEditing(null)}
      onSaved={() => {
        setEditing(null);
        reloadMeta();
        onSaved();
      }}
    />
  );

  return { edit, modal };
}
