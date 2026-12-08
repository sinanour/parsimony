import { useMemo, useState } from 'react';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Checkbox from '@cloudscape-design/components/checkbox';
import Container from '@cloudscape-design/components/container';
import CopyToClipboard from '@cloudscape-design/components/copy-to-clipboard';
import ContentLayout from '@cloudscape-design/components/content-layout';
import ExpandableSection from '@cloudscape-design/components/expandable-section';
import FileUpload from '@cloudscape-design/components/file-upload';
import Form from '@cloudscape-design/components/form';
import FormField from '@cloudscape-design/components/form-field';
import Header from '@cloudscape-design/components/header';
import KeyValuePairs from '@cloudscape-design/components/key-value-pairs';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import Table from '@cloudscape-design/components/table';
import { UNCATEGORIZED, type ImportCommitResponse, type ImportParseResponse, type ImportRecord, type StatementFormat } from '../../../shared/types';
import { api } from '../api/client';
import { AccountSelect, Badge, RouterLink } from '../components/common';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { useAsync, type AsyncState } from '../hooks/useAsync';
import { errorMessage, formatMoney, pluralize } from '../utils/format';

interface ParsedFile extends ImportParseResponse {
  /** Unique across files. */
  id: string;
  /** The upload, kept so the file can be parsed again with a statement format the user picks. */
  file: File;
  /** The statement format the user picked, when the file name matched none. */
  chosenFormatIdx?: number;
  /** Being parsed again with a newly picked format. */
  reparsing?: boolean;
  error?: string;
}

const recordKey = (fileId: string, r: ImportRecord) => `${fileId}:${r.key}`;

const fileTypeOf = (name: string) => (name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'csv');

/** Parses one upload; failures become a file with an error rather than a rejected promise. */
async function parseFile(id: string, file: File, accountIdx: number | null, formatIdx?: number): Promise<ParsedFile> {
  try {
    const r = await api.imports.parse(file, accountIdx ?? undefined, formatIdx);
    return { ...r, id, file, chosenFormatIdx: formatIdx };
  } catch (e) {
    return { id, file, chosenFormatIdx: formatIdx, fileName: file.name, formatName: null, records: [], warnings: [], unknownAccountNumbers: [], error: errorMessage(e) };
  }
}

const newRecordKeys = (p: ParsedFile) => p.records.filter((r) => !r.isDuplicate).map((r) => recordKey(p.id, r));

/** Lets the user pick the statement format for a file whose name matched none. */
function FormatPicker({ file, formats, onChoose }: { file: ParsedFile; formats: AsyncState<StatementFormat[]>; onChoose: (formatIdx: number) => void }) {
  const { loading, error } = formats;
  const type = fileTypeOf(file.fileName);
  const options = (formats.data ?? [])
    .filter((f) => f.isActive && f.fileType === type)
    .map((f) => ({ value: String(f.statementFormatIdx), label: f.name, description: f.fileNamePattern ? `File name pattern: ${f.fileNamePattern}` : 'No file name pattern' }));
  const selected = options.find((o) => o.value === String(file.chosenFormatIdx)) ?? null;
  if (!loading && !error && options.length === 0) {
    return (
      <Alert type="info" header="Unrecognised file name">
        No active {type.toUpperCase()} <RouterLink href="/statement-formats">statement format</RouterLink> exists yet. Create one, then preview the file again.
      </Alert>
    );
  }
  return (
    <Alert type="info" header={file.chosenFormatIdx === undefined ? 'Unrecognised file name' : 'Statement format chosen manually'}>
      <SpaceBetween size="s">
        <Box>
          {file.chosenFormatIdx === undefined
            ? `No statement format's pattern appears in this file's name. Choose the format to read it with.`
            : `This file's name matches no statement format, so it was read with the one chosen below.`}{' '}
          To have such files recognised automatically, give a <RouterLink href="/statement-formats">statement format</RouterLink> a pattern that appears in their names.
        </Box>
        <FormField label="Statement format">
          <Select
            selectedOption={selected}
            options={options}
            onChange={(e) => onChoose(Number(e.detail.selectedOption.value))}
            placeholder={`Choose a ${type.toUpperCase()} statement format`}
            statusType={loading ? 'loading' : error ? 'error' : 'finished'}
            loadingText="Loading statement formats"
            errorText={`Couldn't load statement formats: ${error}`}
            recoveryText="Retry"
            onLoadItems={() => error && formats.reload()}
            disabled={file.reparsing}
            // The alert clips overflowing content, so render the dropdown at the top of the page instead.
            expandToViewport
            filteringType={options.length > 8 ? 'auto' : 'none'}
          />
        </FormField>
        {file.reparsing && <StatusIndicator type="loading">Reading the statement</StatusIndicator>}
      </SpaceBetween>
    </Alert>
  );
}

/** A parse warning, with each of the given account numbers shown with a button that copies it. */
function WarningText({ text, copyable }: { text: string; copyable: string[] }) {
  // Longest first, so a number that contains another is matched whole.
  const numbers = [...new Set(copyable)].filter(Boolean).sort((a, b) => b.length - a.length);
  if (numbers.length === 0) return <>{text}</>;
  const escape = (n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = text.split(new RegExp(`(${numbers.map(escape).join('|')})`));
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <CopyToClipboard
            key={i}
            variant="inline"
            textToCopy={part}
            textToDisplay={<Box variant="code">{part}</Box>}
            copyButtonAriaLabel={`Copy account number ${part}`}
            copySuccessText={`Copied account number ${part}`}
            copyErrorText="Couldn't copy the account number"
          />
        ) : (
          part
        ),
      )}
    </>
  );
}

export default function ImportPage() {
  const { canEdit } = useAuth();
  return canEdit ? <ImportStatements /> : <Alert type="info" header="Read-only access">Importing statements needs the Editor or Administrator role.</Alert>;
}

function ImportStatements() {
  const { notifyError, reloadMeta } = useApp();
  const [files, setFiles] = useState<File[]>([]);
  const [accountIdx, setAccountIdx] = useState<number | null>(null);
  const [parsing, setParsing] = useState(false);
  const [parsed, setParsed] = useState<ParsedFile[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [runRules, setRunRules] = useState(true);
  const [committing, setCommitting] = useState(false);
  const [result, setResult] = useState<ImportCommitResponse | null>(null);
  const formats = useAsync(() => api.statementFormats.list(), []);

  const parse = async () => {
    setParsing(true);
    setResult(null);
    const out: ParsedFile[] = [];
    for (const [i, f] of files.entries()) out.push(await parseFile(`${i}`, f, accountIdx));
    setParsed(out);
    setSelected(new Set(out.flatMap(newRecordKeys)));
    setParsing(false);
  };

  /** Reads one file again with the statement format the user picked, replacing its records. */
  const chooseFormat = async (p: ParsedFile, formatIdx: number) => {
    setParsed((all) => all.map((x) => (x.id === p.id ? { ...x, chosenFormatIdx: formatIdx, reparsing: true } : x)));
    const next = await parseFile(p.id, p.file, accountIdx, formatIdx);
    // Ignore the answer if the files were re-previewed, imported or replaced meanwhile.
    let current = false;
    setParsed((all) =>
      all.map((x) => {
        if (x.id !== p.id || x.file !== p.file || x.chosenFormatIdx !== formatIdx) return x;
        current = true;
        return next;
      }),
    );
    if (!current) return;
    setSelected((sel) => {
      const out = new Set([...sel].filter((k) => !k.startsWith(`${p.id}:`)));
      newRecordKeys(next).forEach((k) => out.add(k));
      return out;
    });
  };

  const chosen = useMemo(() => parsed.flatMap((p) => p.records.filter((r) => selected.has(recordKey(p.id, r)))), [parsed, selected]);

  const commit = async () => {
    setCommitting(true);
    try {
      const res = await api.imports.commit({
        runRules,
        records: chosen.map((r) => ({
          type: r.type,
          transactionDate: r.transactionDate,
          description: r.description,
          amount: r.amount,
          accountIdx: r.accountIdx,
          category: r.category,
          exemption: r.exemption,
          incomeAmount: r.incomeAmount,
        })),
      });
      setResult(res);
      setParsed([]);
      setFiles([]);
      setSelected(new Set());
      reloadMeta();
    } catch (e) {
      notifyError(e, 'Import failed — nothing was saved');
    } finally {
      setCommitting(false);
    }
  };

  const categorized = result?.rules.reduce((s, r) => s + r.totalRows, 0) ?? 0;

  return (
    <ContentLayout
      header={
        <Header
          variant="h1"
          description={
            <>
              Upload CSV or PDF statements. The file name picks the <RouterLink href="/statement-formats">statement format</RouterLink> (e.g. “RBC Personal Visa
              2026-02.pdf”); when it matches none, you can choose one.
            </>
          }
        >
          Import statements
        </Header>
      }
    >
      <SpaceBetween size="l">
        {result && (
          <Alert type="success" header="Import complete" dismissible onDismiss={() => setResult(null)}>
            <SpaceBetween size="xs">
              <Box>
                Added {pluralize(result.expensesInserted, 'expense')} and {pluralize(result.depositsInserted, 'deposit')}
                {result.rules.length > 0 && `; categorization rules categorized ${pluralize(categorized, 'expense')}`}.
              </Box>
              <SpaceBetween direction="horizontal" size="m">
                <RouterLink href={`/expenses?category=${UNCATEGORIZED}`}>Review uncategorized expenses</RouterLink>
                <RouterLink href="/deposits?reviewed=unreviewed">Review unreviewed deposits</RouterLink>
              </SpaceBetween>
            </SpaceBetween>
          </Alert>
        )}

        <Container header={<Header variant="h2">1. Choose statements</Header>}>
          <Form
            actions={
              <Button variant="primary" loading={parsing} disabled={files.length === 0} onClick={parse}>
                Preview
              </Button>
            }
          >
            <SpaceBetween size="m">
              <FormField label="Statement files" description="Nothing is written to the database until you confirm the preview.">
                <FileUpload
                  value={files}
                  onChange={(e) => {
                    setFiles(e.detail.value);
                    setParsed([]);
                  }}
                  multiple
                  accept=".csv,.pdf"
                  showFileSize
                  showFileLastModified
                  constraintText="CSV or PDF, up to 50 MB each"
                />
              </FormField>
              <FormField
                label="Account override"
                description="Only needed when the account can't be worked out from the statement: bank statements match on the account number, card statements on the account's statement file pattern."
              >
                <AccountSelect value={accountIdx} onChange={setAccountIdx} allowAll placeholder="Detect from statement" />
              </FormField>
            </SpaceBetween>
          </Form>
        </Container>

        {parsed.length > 0 && (
          <Container
            header={
              <Header
                variant="h2"
                description="Records that already exist in the database are flagged as duplicates and left unselected."
                actions={
                  <SpaceBetween direction="horizontal" size="m" alignItems="center">
                    <Checkbox checked={runRules} onChange={(e) => setRunRules(e.detail.checked)}>
                      Run categorization rules afterwards
                    </Checkbox>
                    <Button variant="primary" loading={committing} disabled={chosen.length === 0} onClick={commit}>
                      Import {pluralize(chosen.length, 'record')}
                    </Button>
                  </SpaceBetween>
                }
              >
                2. Review and import
              </Header>
            }
          >
            <SpaceBetween size="l">
              {parsed.map((p) => {
                const dupes = p.records.filter((r) => r.isDuplicate).length;
                const exp = p.records.filter((r) => r.type === 'expense');
                const dep = p.records.filter((r) => r.type === 'deposit');
                const fileSelected = p.records.filter((r) => selected.has(recordKey(p.id, r)));
                return (
                  <ExpandableSection
                    key={p.id}
                    variant="container"
                    defaultExpanded
                    headerText={p.fileName}
                    headerCounter={`(${p.records.length})`}
                    headerDescription={
                      p.error
                        ? 'Could not be parsed'
                        : `${p.formatName ? `${p.formatName} · ` : ''}${pluralize(exp.length, 'expense')}, ${pluralize(dep.length, 'deposit')}, ${pluralize(dupes, 'duplicate')}`
                    }
                  >
                    <SpaceBetween size="m">
                      {p.error && (
                        <Alert type="error" header="Parser error">
                          {p.error}
                        </Alert>
                      )}
                      {((!p.error && !p.formatName) || p.chosenFormatIdx !== undefined) && (
                        <FormatPicker file={p} formats={formats} onChoose={(idx) => chooseFormat(p, idx)} />
                      )}
                      {p.formatName && p.warnings.length > 0 && (
                        <Alert type="warning" header="Check these before importing">
                          <SpaceBetween size="xxs">
                            {p.warnings.map((w, i) => (
                              <Box key={i}>
                                <WarningText text={w} copyable={p.unknownAccountNumbers} />
                              </Box>
                            ))}
                          </SpaceBetween>
                        </Alert>
                      )}
                      {p.records.length > 0 && (
                        <KeyValuePairs
                          columns={3}
                          items={[
                            { label: 'Expenses total', value: formatMoney(exp.reduce((s, r) => s + r.amount, 0)) },
                            { label: 'Deposits total', value: formatMoney(dep.reduce((s, r) => s + r.amount, 0)) },
                            { label: 'Date range', value: `${p.records.map((r) => r.transactionDate).sort()[0]} – ${p.records.map((r) => r.transactionDate).sort().at(-1)}` },
                          ]}
                        />
                      )}
                      {p.records.length > 0 && (
                        <Table<ImportRecord>
                          variant="embedded"
                          items={p.records}
                          trackBy="key"
                          selectionType="multi"
                          selectedItems={fileSelected}
                          onSelectionChange={(e) => {
                            const next = new Set(selected);
                            p.records.forEach((r) => next.delete(recordKey(p.id, r)));
                            e.detail.selectedItems.forEach((r) => next.add(recordKey(p.id, r)));
                            setSelected(next);
                          }}
                          columnDefinitions={[
                            { id: 'type', header: 'Type', cell: (r) => <Badge color={r.type === 'expense' ? 'grey' : 'green'}>{r.type === 'expense' ? 'Expense' : 'Deposit'}</Badge>, width: 110 },
                            { id: 'date', header: 'Date', cell: (r) => r.transactionDate, width: 120 },
                            { id: 'description', header: 'Description', cell: (r) => r.description, isRowHeader: true },
                            { id: 'amount', header: 'Amount', cell: (r) => <Box textAlign="right">{formatMoney(r.amount)}</Box>, width: 120 },
                            { id: 'income', header: 'Income', cell: (r) => (r.type === 'deposit' ? formatMoney(r.incomeAmount) : ''), width: 110 },
                            { id: 'account', header: 'Account', cell: (r) => r.accountName },
                            {
                              id: 'status',
                              header: 'Status',
                              cell: (r) => (r.isDuplicate ? <StatusIndicator type="stopped">Already imported</StatusIndicator> : <StatusIndicator type="success">New</StatusIndicator>),
                              width: 160,
                            },
                          ]}
                        />
                      )}
                    </SpaceBetween>
                  </ExpandableSection>
                );
              })}
            </SpaceBetween>
          </Container>
        )}
      </SpaceBetween>
    </ContentLayout>
  );
}
