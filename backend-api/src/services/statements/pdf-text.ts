import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
// @ts-expect-error: pdfjs-dist ships no type declarations for its worker module.
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';

// In Node, pdfjs runs its worker on the main thread. Handing it the worker module here saves it from importing
// pdf.worker.mjs by path at runtime, which fails in the bundled standalone binary.
(globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = pdfjsWorker;

/**
 * Column boundaries (x positions in points) for turning a statement page into tab-separated text.
 * Odd and even pages can differ because statements often alternate margins.
 */
export interface TabStops {
  oddPages: number[];
  evenPages: number[];
  /** Text whose bottoms fall in the same band of this many points is treated as one row. */
  rowSnap: number;
}

type Matrix = [number, number, number, number, number, number];

const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];

/** pdfminer's page transform: origin at the media box's lower-left corner, honouring /Rotate. */
function pageMatrix(view: number[], rotate: number): Matrix {
  const [x0, y0, x1, y1] = view;
  switch (((rotate % 360) + 360) % 360) {
    case 90:
      return [0, -1, 1, 0, -y0, x1];
    case 180:
      return [-1, 0, 0, -1, x1, y1];
    case 270:
      return [0, 1, -1, 0, y1, -x0];
    default:
      return [1, 0, 0, 1, -x0, -y0];
  }
}

/** A run of text as drawn, with the bounding box pdfminer would give its characters. */
interface Run {
  text: string;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** Average character width, standing in for pdfminer's per-character widths. */
  charWidth: number;
  /** Character height (the font size in page units). */
  size: number;
}

interface Line {
  text: string;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  last: Run;
}

// pdfminer's default layout parameters.
const LINE_OVERLAP = 0.5;
const CHAR_MARGIN = 2.0;
const WORD_MARGIN = 0.1;

/** pdfminer's test for whether the next character continues the current text line. */
function continuesLine(a: Run, b: Run): boolean {
  const overlapsVertically = b.y0 <= a.y1 && a.y0 <= b.y1;
  if (!overlapsVertically) return false;
  const vOverlap = Math.abs(Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  if (!(Math.min(a.size, b.size) * LINE_OVERLAP < vOverlap)) return false;
  // Compare the last character of `a` with the first character of `b`.
  const aLeft = a.x1 - a.charWidth;
  const bRight = b.x0 + b.charWidth;
  const hDistance = b.x0 <= a.x1 && aLeft <= bRight ? 0 : Math.min(Math.abs(aLeft - bRight), Math.abs(a.x1 - b.x0));
  return hDistance < Math.max(a.charWidth, b.charWidth) * CHAR_MARGIN;
}

/** Groups runs into text lines the way pdfminer's layout analysis does (consecutive, aligned characters). */
function groupLines(runs: Run[]): Line[] {
  const lines: Line[] = [];
  let line: Line | null = null;
  for (const run of runs) {
    if (line && continuesLine(line.last, run)) {
      // pdfminer inserts a space where the gap is wider than a tenth of a character.
      if (line.x1 < run.x0 - WORD_MARGIN * Math.max(run.charWidth, run.size)) line.text += ' ';
      line.text += run.text;
      line.x0 = Math.min(line.x0, run.x0);
      line.x1 = Math.max(line.x1, run.x1);
      line.y0 = Math.min(line.y0, run.y0);
      line.y1 = Math.max(line.y1, run.y1);
      line.last = run;
    } else {
      line = { text: run.text, x0: run.x0, x1: run.x1, y0: run.y0, y1: run.y1, last: run };
      lines.push(line);
    }
  }
  return lines;
}

const tabStopFor = (x: number, stops: number[]) => {
  let lower = 0;
  for (const [i, upper] of stops.entries()) {
    if (lower <= x && x < upper) return i;
    lower = upper;
  }
  return stops.length;
};

/** A text line as pdfminer's layout analysis groups it: trimmed text, its horizontal extent, its bottom and its top. */
export interface PdfLine {
  text: string;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** One page's upright text lines, in drawing order. */
export interface PdfPage {
  /** One-based. */
  pageNo: number;
  /** As displayed, in points (after the page's /Rotate). */
  width: number;
  height: number;
  lines: PdfLine[];
}

/**
 * Reads a PDF's upright text as lines grouped with pdfminer's rules. Text that isn't upright (e.g. rotated
 * margin notes) is ignored. Throws when the data isn't a readable PDF.
 */
export async function extractPdfPages(data: Uint8Array): Promise<PdfPage[]> {
  const task = getDocument({ data, disableFontFace: true, verbosity: 0 });
  try {
    const doc = await task.promise;
    const pages: PdfPage[] = [];
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const ctm = pageMatrix(page.view, page.rotate);
      const content = await page.getTextContent();
      const runs: Run[] = [];
      for (const item of content.items) {
        const t = item as TextItem;
        // pdfjs adds zero-height spacer items between runs; pdfminer has no such characters.
        if (typeof t.str !== 'string' || t.str === '' || !t.height) continue;
        const [a, b, c, d, e, f] = multiply(t.transform as Matrix, ctm);
        if (!(a * d > 0 && b * c <= 0)) continue;
        const size = Math.abs(d);
        // NaN, not undefined, for a font that doesn't state its descent (Type 3 fonts have no font descriptor).
        // pdfminer takes 0 then; left as NaN, every line of the page would land in the same row.
        const descent = (content.styles[t.fontName]?.descent || 0) * size;
        const chars = [...t.str].length;
        runs.push({ text: t.str, x0: e, x1: e + t.width, y0: f + descent, y1: f + descent + size, charWidth: t.width / chars, size });
      }
      page.cleanup();
      const [vx0, vy0, vx1, vy1] = page.view;
      const lines = groupLines(runs)
        .map(({ text, x0, x1, y0, y1 }) => ({ text: text.trim(), x0, x1, y0, y1 }))
        .filter((l) => l.text);
      // Turned a quarter, the page's width and height trade places (as it is displayed, and in `lines`).
      const sideways = page.rotate % 180 !== 0;
      const [w, h] = [Math.abs(vx1 - vx0), Math.abs(vy1 - vy0)];
      pages.push({ pageNo, width: sideways ? h : w, height: sideways ? w : h, lines });
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

/** Where a row's text sits on its page, in points from the page's top-left corner. */
export interface PdfRowBox {
  x0: number;
  x1: number;
  top: number;
  bottom: number;
}

/** One row of a page's grid: its cells, and the box around the text in it. */
export interface PdfGridRow {
  cells: string[];
  box: PdfRowBox;
}

/**
 * Cuts a page into rows (top to bottom) of cells between the tab stops: lines whose bottoms fall in the same
 * band of `rowSnap` points share a row, and lines in the same cell are joined (with a space where they don't touch).
 */
export function pageGridRows(page: PdfPage, stops: TabStops): PdfGridRow[] {
  const tabStops = page.pageNo % 2 === 0 ? stops.evenPages : stops.oddPages;
  const rows = new Map<number, { cells: string[]; rightEdges: (number | null)[]; x0: number; x1: number; y0: number; y1: number }>();
  for (const line of page.lines) {
    const y = line.y0 - (((line.y0 % stops.rowSnap) + stops.rowSnap) % stops.rowSnap);
    let row = rows.get(y);
    if (!row) {
      row = { cells: Array(tabStops.length + 1).fill(''), rightEdges: Array(tabStops.length + 1).fill(null), x0: line.x0, x1: line.x1, y0: line.y0, y1: line.y1 };
      rows.set(y, row);
    }
    const col = tabStopFor(line.x0, tabStops);
    const right = row.rightEdges[col];
    if (right !== null && line.x0 - right >= 0.5) row.cells[col] += ' ';
    row.cells[col] += line.text;
    row.rightEdges[col] = line.x1;
    row.x0 = Math.min(row.x0, line.x0);
    row.x1 = Math.max(row.x1, line.x1);
    row.y0 = Math.min(row.y0, line.y0);
    row.y1 = Math.max(row.y1, line.y1);
  }
  const round = (n: number) => Math.round(n * 10) / 10;
  return [...rows.keys()]
    .sort((p, q) => q - p)
    .map((y) => {
      const r = rows.get(y)!;
      return { cells: r.cells, box: { x0: round(r.x0), x1: round(r.x1), top: round(page.height - r.y1), bottom: round(page.height - r.y0) } };
    });
}

/** The page's rows of cells, top to bottom (see pageGridRows). */
export const pageRows = (page: PdfPage, stops: TabStops): string[][] => pageGridRows(page, stops).map((r) => r.cells);

/** A page as tab-separated text: one line per row, cells separated by tabs. */
export const pageText = (page: PdfPage, stops: TabStops) =>
  pageRows(page, stops)
    .map((cells) => cells.join('\t'))
    .join('\n');

/**
 * Extracts a PDF statement as text: one line per visual row (top to bottom), with the text of each
 * column (between tab stops) separated by tabs. This is the same grid the original pdfminer-based parser built.
 */
export async function extractTabbedText(data: Uint8Array, stops: TabStops): Promise<string> {
  return (await extractPdfPages(data)).map((p) => pageText(p, stops)).join('\n');
}
