import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import Alert from '@cloudscape-design/components/alert';
import Button from '@cloudscape-design/components/button';
import SpaceBetween from '@cloudscape-design/components/space-between';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import type { PdfLayout } from '../../../shared/types';
import { api } from '../api/client';
import { PdfLayoutEditor } from '../components/PdfLayoutEditor';
import { useAsync } from '../hooks/useAsync';

/** A path inside the app to go back to (anything else is ignored, so the link can't send people off-site). */
function localPath(p: string | null): string | null {
  return p && p.startsWith('/') && !p.startsWith('//') ? p : null;
}

/**
 * Creating, editing and duplicating a PDF layout, on a page of its own:
 * - `/pdf-layouts/new?start=samples|manual` — a new layout,
 * - `/pdf-layouts/new?duplicate=<key>` — a copy of an existing one,
 * - `/pdf-layouts/<key>` — edit.
 * `returnTo` (a path in the app) is where Cancel and Save go; Save adds `pdfLayout=<key>` so the page there
 * can pick up the new layout (the statement format dialog does).
 */
export default function PdfLayoutEditorPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const duplicate = id ? null : params.get('duplicate');
  const start = params.get('start') === 'manual' ? 'manual' : 'samples';
  const returnTo = localPath(params.get('returnTo'));
  const source = useAsync<PdfLayout | null>(() => (id ? api.pdfLayouts.get(id) : duplicate ? api.pdfLayouts.get(duplicate) : Promise.resolve(null)), [id, duplicate]);

  const back = (saved?: PdfLayout) => {
    if (!returnTo) return navigate('/pdf-layouts');
    navigate(saved ? `${returnTo}${returnTo.includes('?') ? '&' : '?'}pdfLayout=${encodeURIComponent(saved.id)}` : returnTo);
  };

  if (source.loading) return <StatusIndicator type="loading">Loading the PDF layout</StatusIndicator>;
  if (source.error) {
    return (
      <SpaceBetween size="m">
        <Alert type="error" header="Couldn't load the PDF layout">
          {source.error}
        </Alert>
        <Button onClick={() => back()}>Back</Button>
      </SpaceBetween>
    );
  }
  const layout = source.data ?? null;
  const initial = layout && duplicate ? { name: `${layout.name} (copy)`, description: layout.description, spec: layout.spec } : layout;
  return (
    <PdfLayoutEditor
      // A new route (another layout, or a new one) starts the editor over.
      key={`${id ?? ''}:${duplicate ?? ''}:${start}`}
      initial={initial}
      editingId={id ?? null}
      startWith={duplicate ? 'manual' : start}
      onCancel={() => back()}
      onSaved={(saved) => back(saved)}
    />
  );
}
