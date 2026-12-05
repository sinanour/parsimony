import { z } from 'zod';
import type { PdfLayout, PdfLayoutAnalysis, PdfSampleResult } from '../../../shared/types';
import { badRequest } from '../http';
import { analyzePdfSamples } from '../services/statements/pdf-analyzer';
import { applyLayout } from '../services/statements/pdf-engine';
import { createLayout, deleteLayout, getLayout, listLayouts, pdfLayoutInput, pdfLayoutSpec, updateLayout } from '../services/statements/pdf-layouts';
import { extractPdfPages, type PdfPage } from '../services/statements/pdf-text';
import type { RouteModule } from './common';

export const MAX_SAMPLE_FILES = 5;
/** Cap on the pages read from one sample: statements are a few pages; this bounds the work one request can cause. */
const MAX_SAMPLE_PAGES = 50;

const keyParam = z.string().min(1).max(100);
const files = z
  .array(z.object({ name: z.string().trim().min(1).max(255), data: z.string().min(1) }))
  .min(1, 'Add at least one sample PDF')
  .max(MAX_SAMPLE_FILES, `At most ${MAX_SAMPLE_FILES} sample files`);

/** Reads the samples' text; a file that isn't a readable PDF is a 400 naming it. */
async function readSamples(input: { name: string; data: string }[]): Promise<{ fileName: string; pages: PdfPage[] }[]> {
  const out = [];
  for (const f of input) {
    let pages: PdfPage[];
    try {
      pages = await extractPdfPages(new Uint8Array(Buffer.from(f.data, 'base64')));
    } catch (e) {
      throw badRequest(`${f.name} could not be read as a PDF: ${e instanceof Error ? e.message : e}`);
    }
    if (pages.length > MAX_SAMPLE_PAGES) throw badRequest(`${f.name} has ${pages.length} pages; samples may have at most ${MAX_SAMPLE_PAGES}.`);
    out.push({ fileName: f.name, pages });
  }
  return out;
}

export const pdfLayoutRoutes: RouteModule = (r, { db }) => {
  r.get('/api/pdf-layouts', (): PdfLayout[] => listLayouts(db));
  r.get('/api/pdf-layouts/:id', ({ params }) => getLayout(db, keyParam.parse(params.id)));
  // Saving compiles date formats, so writes share the per-user `heavy` budget, as statement formats do.
  r.post('/api/pdf-layouts', ({ body }) => createLayout(db, pdfLayoutInput.parse(body)), { limit: 'heavy' });
  r.put('/api/pdf-layouts/:id', ({ params, body }) => updateLayout(db, keyParam.parse(params.id), pdfLayoutInput.parse(body)), { limit: 'heavy' });
  r.delete('/api/pdf-layouts/:id', ({ params }) => deleteLayout(db, keyParam.parse(params.id)));

  // Samples are read in memory and never stored. Neither route changes data, so neither is audited.
  r.post(
    '/api/pdf-layouts/analyze',
    async ({ body }): Promise<PdfLayoutAnalysis> => {
      const input = z.object({ files, kind: z.enum(['bank', 'card']).optional() }).parse(body);
      return analyzePdfSamples(await readSamples(input.files), input.kind);
    },
    { limit: 'heavy', audit: false },
  );
  r.post(
    '/api/pdf-layouts/test',
    async ({ body }): Promise<PdfSampleResult[]> => {
      const input = z.object({ spec: pdfLayoutSpec, files }).parse(body);
      return (await readSamples(input.files)).map(({ fileName, pages }) => {
        const { warnings, detail } = applyLayout(input.spec, pages, fileName);
        return { fileName, warnings, ...detail };
      });
    },
    { limit: 'heavy', audit: false },
  );
};
