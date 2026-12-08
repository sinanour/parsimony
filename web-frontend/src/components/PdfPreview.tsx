import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { Document, Page, pdfjs } from 'react-pdf';
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Pagination from '@cloudscape-design/components/pagination';
import SpaceBetween from '@cloudscape-design/components/space-between';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import * as tokens from '@cloudscape-design/design-tokens';
import type { PdfRowRole, PdfSampleResult } from '../../../shared/types';

/*
 * The PDF layout editor's page preview: a sample statement's pages drawn with react-pdf, with the layout's
 * columns shaded over them, their boundaries as dashed lines to drag, and the rows the statement period and
 * fields were read from outlined. Loaded on its own (pdf.js is large), only when the editor has a sample.
 *
 * Positions are in PDF points from the page's top-left corner, as the page is displayed; on screen they are
 * multiplied by the current scale (screen pixels per point).
 */

// pdf.js parses in a worker. Bundled by Vite as a same-origin script, so the CSP (script-src 'self') allows it.
// One worker serves every document; created once, even across hot reloads.
if (!pdfjs.GlobalWorkerOptions.workerPort) pdfjs.GlobalWorkerOptions.workerPort = new PdfWorker();

/** pdf.js options. The CSP forbids eval, so pdf.js isn't left to find that out. Stable, as react-pdf requires. */
const DOCUMENT_OPTIONS = { isEvalSupported: false };

/** Zoom, relative to fitting the page to the preview's width. Remembered in this browser. */
const ZOOM = { levels: [0.5, 0.75, 1, 1.25, 1.5, 2, 3], initial: 1, storageKey: 'parsimony.pdfPreviewZoom' } as const;
/** Height of the strip of column titles above the page, in pixels. */
const TITLE_STRIP_PX = 26;
/** Width of a boundary's drag target, in pixels; wider on touch screens. */
const HANDLE_PX = { fine: 12, coarse: 24 };
/** Boundaries keep at least this many points from their neighbours and the page edges. */
const MIN_GAP_PT = 1;
/** Until the page reports its size: US Letter. */
const LETTER = { width: 612, height: 792 };

/** Cloudscape's categorical chart palette, one colour per column. */
const PALETTE = [
  tokens.colorChartsPaletteCategorical1,
  tokens.colorChartsPaletteCategorical2,
  tokens.colorChartsPaletteCategorical3,
  tokens.colorChartsPaletteCategorical4,
  tokens.colorChartsPaletteCategorical5,
  tokens.colorChartsPaletteCategorical6,
  tokens.colorChartsPaletteCategorical7,
  tokens.colorChartsPaletteCategorical8,
  tokens.colorChartsPaletteCategorical9,
  tokens.colorChartsPaletteCategorical10,
];
export const columnColor = (c: number) => PALETTE[c % PALETTE.length];

/** A colour at the given opacity; works with the tokens' CSS variables, so it follows light and dark mode. */
export const withAlpha = (color: string, alpha: number) => `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, transparent)`;

export const ROLE_LABELS: Record<PdfRowRole, string> = {
  period: 'Statement period',
  accountNumber: 'Account number',
  totalDebits: 'Total debits',
  totalCredits: 'Total credits',
};
/** Highlights use the status colours, apart from the columns' categorical ones. */
export const ROLE_COLORS: Record<PdfRowRole, string> = {
  period: tokens.colorChartsStatusMedium,
  accountNumber: tokens.colorChartsStatusNeutral,
  totalDebits: tokens.colorChartsStatusHigh,
  totalCredits: tokens.colorChartsStatusPositive,
};
const ROLE_ORDER: PdfRowRole[] = ['period', 'accountNumber', 'totalDebits', 'totalCredits'];

export type Parity = 'odd' | 'even';
export const parityOf = (page: number): Parity => (page % 2 === 1 ? 'odd' : 'even');

export interface PdfPreviewProps {
  file: File;
  /** The layout's last result for this file (null while there is none); its rows place the highlights. */
  sample: PdfSampleResult | null;
  /** Column boundaries for odd and even pages (the same list when even pages share them); null: not valid. */
  stops: Record<Parity, number[] | null>;
  /** Even pages use the odd pages' boundaries. */
  sameStops: boolean;
  /** What the layout reads from a column (zero-based), e.g. "Date"; undefined when it reads nothing there. */
  columnRole: (column: number) => string | undefined;
  /** A boundary was moved (dragged, or nudged with the arrow keys) to `x` points. */
  onStopChange: (parity: Parity, index: number, x: number) => void;
}

function useZoom(): [number, (zoom: number) => void] {
  const [zoom, setZoom] = useState<number>(() => {
    const stored = Number(localStorage.getItem(ZOOM.storageKey));
    return (ZOOM.levels as readonly number[]).includes(stored) ? stored : ZOOM.initial;
  });
  const set = (z: number) => {
    setZoom(z);
    localStorage.setItem(ZOOM.storageKey, String(z));
  };
  return [zoom, set];
}

/** The element's content width in pixels, ignoring changes of a few pixels (each new width redraws the page). */
function useWidth<T extends HTMLElement>(): [RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let frame = 0;
    const observer = new ResizeObserver(([entry]) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const w = Math.floor(entry.contentRect.width);
        setWidth((prev) => (Math.abs(prev - w) >= 4 ? w : prev));
      });
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);
  return [ref, width];
}

const coarsePointer = () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

export default function PdfPreview({ file, sample, stops, sameStops, columnRole, onStopChange }: PdfPreviewProps) {
  const [pages, setPages] = useState(0);
  const [pageNo, setPageNo] = useState(1);
  const [size, setSize] = useState<{ width: number; height: number }>(LETTER);
  const [loadError, setLoadError] = useState<string>();
  const [zoom, setZoom] = useZoom();
  const [frameRef, frameWidth] = useWidth<HTMLDivElement>();

  const scale = frameWidth > 0 ? (frameWidth / size.width) * zoom : 1;
  const parity = parityOf(pageNo);
  const pageStops = stops[parity];

  // Highlights, by row (a row can give more than one value, e.g. both totals), and the pages they are on.
  const rows = useMemo(() => {
    const byRow = new Map<number, PdfRowRole[]>();
    for (const h of sample?.highlights ?? []) byRow.set(h.row, [...(byRow.get(h.row) ?? []), h.role]);
    return [...byRow].flatMap(([i, roles]) => {
      const row = sample?.grid[i];
      return row ? [{ ...row, roles: ROLE_ORDER.filter((r) => roles.includes(r)) }] : [];
    });
  }, [sample]);
  const found = ROLE_ORDER.flatMap((role) => {
    const on = [...new Set(rows.filter((r) => r.roles.includes(role)).map((r) => r.page))];
    return on.length ? [{ role, pages: on }] : [];
  });

  const zoomIndex = (ZOOM.levels as readonly number[]).indexOf(zoom);
  const boundaries = sameStops ? 'All pages use the same column boundaries' : `${parity === 'odd' ? 'Odd' : 'Even'}-page column boundaries`;

  return (
    <SpaceBetween size="s">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <SpaceBetween direction="horizontal" size="xs" alignItems="center">
          <Pagination
            currentPageIndex={pageNo}
            pagesCount={Math.max(pages, 1)}
            disabled={pages < 2}
            onChange={(e) => setPageNo(e.detail.currentPageIndex)}
            ariaLabels={{ nextPageLabel: 'Next page', previousPageLabel: 'Previous page', pageLabel: (n) => `Page ${n} of ${pages}` }}
          />
          <Box variant="small" color="text-body-secondary">
            {pages > 0 && `Page ${pageNo} of ${pages} (${parity}). `}
            {boundaries}.
          </Box>
        </SpaceBetween>
        <SpaceBetween direction="horizontal" size="xxs" alignItems="center">
          <Button variant="icon" iconName="zoom-out" ariaLabel="Zoom out" disabled={zoomIndex <= 0} onClick={() => setZoom(ZOOM.levels[zoomIndex - 1])} />
          <Box variant="small" display="inline-block">
            <span aria-live="polite">{Math.round(zoom * 100)}%</span>
          </Box>
          <Button variant="icon" iconName="zoom-in" ariaLabel="Zoom in" disabled={zoomIndex >= ZOOM.levels.length - 1} onClick={() => setZoom(ZOOM.levels[zoomIndex + 1])} />
          <Button variant="icon" iconName="zoom-to-fit" ariaLabel="Fit the page to the width" disabled={zoom === 1} onClick={() => setZoom(1)} />
        </SpaceBetween>
      </div>

      {found.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px' }}>
          {found.map(({ role, pages: on }) => (
            <span key={role} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span aria-hidden style={{ ...hatched(ROLE_COLORS[role]), width: 14, height: 10, border: `2px solid ${ROLE_COLORS[role]}`, borderRadius: 2 }} />
              <Box variant="small">{ROLE_LABELS[role]}</Box>
              {on.map((p) => (
                <Button key={p} variant="inline-link" disabled={p === pageNo} onClick={() => setPageNo(p)} ariaLabel={`${ROLE_LABELS[role]}: go to page ${p}`}>
                  <Box variant="small" color="inherit">
                    page {p}
                  </Box>
                </Button>
              ))}
            </span>
          ))}
        </div>
      )}

      {pageStops === null && <Alert type="warning">Fix the {sameStops ? '' : `${parity}-page `}column boundaries in the page grid to see the columns here.</Alert>}

      {/* The frame sets the width to fit; zoomed in, the page scrolls sideways within it. */}
      <div ref={frameRef} style={{ width: '100%', overflowX: 'auto', overflowY: 'hidden' }}>
        {loadError ? (
          <Alert type="error" header="Couldn't show this PDF">
            {loadError}
          </Alert>
        ) : (
          <Document
            file={file}
            options={DOCUMENT_OPTIONS}
            onLoadSuccess={(doc) => {
              setPages(doc.numPages);
              setPageNo((n) => Math.min(n, doc.numPages));
            }}
            onLoadError={(e) => setLoadError(e.message)}
            loading={<StatusIndicator type="loading">Loading the PDF</StatusIndicator>}
            error={<span />}
          >
            {frameWidth > 0 && (
              <div style={{ position: 'relative', width: size.width * scale, paddingTop: TITLE_STRIP_PX }}>
                <div
                  style={{
                    position: 'relative',
                    width: size.width * scale,
                    height: size.height * scale,
                    boxShadow: `0 0 0 1px ${tokens.colorBorderDividerDefault}`,
                    background: 'white',
                  }}
                >
                  <Page
                    pageNumber={pageNo}
                    scale={scale}
                    renderTextLayer={false}
                    renderAnnotationLayer={false}
                    onLoadSuccess={(p) => setSize((s) => (s.width === p.originalWidth && s.height === p.originalHeight ? s : { width: p.originalWidth, height: p.originalHeight }))}
                    loading={<span />}
                  />
                  {rows
                    .filter((r) => r.page === pageNo)
                    .map((r, i) => (
                      <Highlight key={i} box={r.box} roles={r.roles} scale={scale} pageWidth={size.width} />
                    ))}
                </div>
                {pageStops && (
                  <ColumnOverlay
                    // Starts over (dropping any drag) on another page or file.
                    key={`${file.name}:${pageNo}`}
                    stops={pageStops}
                    pageWidth={size.width}
                    pageHeight={size.height}
                    scale={scale}
                    columnRole={columnRole}
                    onStopChange={(index, x) => onStopChange(parity, index, x)}
                  />
                )}
              </div>
            )}
          </Document>
        )}
      </div>
    </SpaceBetween>
  );
}

/** Diagonal stripes, so highlighted rows stand apart from the columns' flat shading. */
function hatched(color: string): CSSProperties {
  return { display: 'inline-block', backgroundImage: `repeating-linear-gradient(135deg, ${withAlpha(color, 0.35)} 0 4px, ${withAlpha(color, 0.1)} 4px 8px)` };
}

/**
 * A row the statement period or a field was read from: outlined, striped, and labelled beside it (to its right
 * when there is room on the page, else to its left). A row too wide for that goes without: a label anywhere
 * else would cover the statement's text, and the legend above the page names the colours.
 */
function Highlight({ box, roles, scale, pageWidth }: { box: PdfSampleResult['grid'][number]['box']; roles: PdfRowRole[]; scale: number; pageWidth: number }) {
  const color = ROLE_COLORS[roles[0]];
  const pad = 3;
  const label = roles.map((r) => ROLE_LABELS[r]).join(' · ');
  /** About how wide the label is, in pixels (11 px bold text). */
  const labelWidth = label.length * 6.5 + 12;
  const gap = 6;
  const side: CSSProperties | null =
    box.x1 * scale + pad + gap + labelWidth <= pageWidth * scale
      ? { left: '100%', marginLeft: gap }
      : box.x0 * scale - pad - gap - labelWidth >= 0
        ? { right: '100%', marginRight: gap }
        : null;
  return (
    <div
      title={label}
      style={{
        ...hatched(color),
        position: 'absolute',
        left: box.x0 * scale - pad,
        top: box.top * scale - pad,
        width: (box.x1 - box.x0) * scale + 2 * pad,
        height: (box.bottom - box.top) * scale + 2 * pad,
        border: `2px solid ${color}`,
        borderRadius: 3,
        boxSizing: 'border-box',
        pointerEvents: 'none',
        zIndex: 2,
      }}
    >
      {side && (
        <span
          style={{
            position: 'absolute',
            ...side,
            top: '50%',
            transform: 'translateY(-50%)',
            padding: '0 4px',
            whiteSpace: 'nowrap',
            fontSize: 11,
            lineHeight: '15px',
            fontWeight: tokens.fontWeightBold,
            color: tokens.colorTextBodyDefault,
            background: tokens.colorBackgroundContainerContent,
            border: `1px solid ${color}`,
            borderRadius: 3,
          }}
        >
          {label}
        </span>
      )}
    </div>
  );
}

const round = (x: number) => Math.round(x * 2) / 2;
const formatPt = (x: number) => `${Number.isInteger(x) ? x : x.toFixed(1)} pt`;

/**
 * The columns between the page's boundaries: each shaded in its palette colour and titled in the strip above
 * the page, with a dashed line at each boundary to drag (or focus and move with the arrow keys).
 */
function ColumnOverlay({
  stops,
  pageWidth,
  pageHeight,
  scale,
  columnRole,
  onStopChange,
}: {
  stops: number[];
  pageWidth: number;
  pageHeight: number;
  scale: number;
  columnRole: (column: number) => string | undefined;
  onStopChange: (index: number, x: number) => void;
}) {
  const [drag, setDrag] = useState<{ index: number; x: number; from: number; clientX: number } | null>(null);
  const [hover, setHover] = useState<{ index: number; y: number } | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const handle = coarsePointer() ? HANDLE_PX.coarse : HANDLE_PX.fine;
  // A drag in progress shows where it is; a committed one arrives back through `stops`.
  const shown = stops.map((x, i) => (drag?.index === i ? drag.x : x));
  const edges = [0, ...shown, Math.max(pageWidth, (shown.at(-1) ?? 0) + MIN_GAP_PT)];
  const title = (c: number) => `${c + 1} · ${columnRole(c) ?? 'not read'}`;
  const limits = (i: number): [number, number] => [(i > 0 ? stops[i - 1] : 0) + MIN_GAP_PT, (i < stops.length - 1 ? stops[i + 1] : pageWidth) - MIN_GAP_PT];
  const clamp = (i: number, x: number) => {
    const [lo, hi] = limits(i);
    return Math.min(hi, Math.max(lo, round(x)));
  };

  // A drag ends if the boundaries change under it (e.g. typed into the page grid meanwhile).
  const key = stops.join(',');
  const [dragKey, setDragKey] = useState(key);
  if (dragKey !== key) {
    setDragKey(key);
    if (drag) setDrag(null);
  }

  const start = (i: number, e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    setDrag({ index: i, x: stops[i], from: stops[i], clientX: e.clientX });
  };
  const move = (i: number, e: PointerEvent<HTMLDivElement>) => {
    const y = e.clientY - (e.currentTarget.parentElement?.getBoundingClientRect().top ?? 0);
    setHover({ index: i, y });
    if (drag?.index === i) setDrag({ ...drag, x: clamp(i, drag.from + (e.clientX - drag.clientX) / scale) });
  };
  const end = (i: number, commit: boolean) => {
    if (drag?.index !== i) return;
    if (commit && drag.x !== drag.from) onStopChange(i, drag.x);
    setDrag(null);
  };
  const nudge = (i: number, e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 1;
    const [lo, hi] = limits(i);
    const target = { ArrowLeft: stops[i] - step, ArrowRight: stops[i] + step, ArrowDown: stops[i] - step, ArrowUp: stops[i] + step, Home: lo, End: hi }[e.key];
    if (target === undefined) return;
    e.preventDefault();
    const x = clamp(i, target);
    if (x !== stops[i]) onStopChange(i, x);
  };

  const active = drag?.index ?? focused ?? hover?.index ?? null;
  const height = TITLE_STRIP_PX + pageHeight * scale;
  return (
    <div style={{ position: 'absolute', inset: 0, height, pointerEvents: 'none', zIndex: 3 }}>
      {edges.slice(0, -1).map((lo, c) => {
        const left = lo * scale;
        const width = Math.max(0, (edges[c + 1] - lo) * scale);
        const color = columnColor(c);
        return (
          <div key={c}>
            <div
              title={title(c)}
              style={{
                position: 'absolute',
                left,
                width,
                top: 0,
                height: TITLE_STRIP_PX - 2,
                boxSizing: 'border-box',
                padding: '3px 4px 0',
                borderTop: `4px solid ${color}`,
                background: withAlpha(color, 0.25),
                overflow: 'hidden',
                whiteSpace: 'nowrap',
                textOverflow: 'ellipsis',
                fontSize: 12,
                lineHeight: '16px',
                fontWeight: columnRole(c) ? tokens.fontWeightBold : undefined,
                color: columnRole(c) ? tokens.colorTextBodyDefault : tokens.colorTextBodySecondary,
                pointerEvents: 'auto',
              }}
            >
              {title(c)}
            </div>
            <div style={{ position: 'absolute', left, width, top: TITLE_STRIP_PX, bottom: 0, background: withAlpha(color, 0.25) }} />
          </div>
        );
      })}

      {shown.map((x, i) => {
        const isActive = active === i;
        const lineColor = isActive ? tokens.colorTextAccent : tokens.colorTextBodyDefault;
        const between = `${columnRole(i) ?? `column ${i + 1}`} and ${columnRole(i + 1) ?? `column ${i + 2}`}`;
        const [lo, hi] = limits(i);
        const tipY = drag?.index === i || hover?.index === i ? Math.min(Math.max(hover?.y ?? 0, TITLE_STRIP_PX + 4), height - 40) : TITLE_STRIP_PX + 4;
        const flip = x * scale > pageWidth * scale - 180;
        return (
          <div
            key={i}
            role="slider"
            tabIndex={0}
            aria-label={`Boundary between ${between}`}
            aria-orientation="horizontal"
            aria-valuemin={lo}
            aria-valuemax={hi}
            aria-valuenow={x}
            aria-valuetext={formatPt(x)}
            onPointerDown={(e) => start(i, e)}
            onPointerMove={(e) => move(i, e)}
            onPointerUp={() => end(i, true)}
            onPointerCancel={() => end(i, false)}
            onPointerLeave={() => setHover((h) => (h?.index === i ? null : h))}
            onKeyDown={(e) => nudge(i, e)}
            onFocus={() => setFocused(i)}
            onBlur={() => setFocused((f) => (f === i ? null : f))}
            style={{
              position: 'absolute',
              left: x * scale - handle / 2,
              width: handle,
              top: 0,
              height,
              cursor: 'col-resize',
              touchAction: 'none',
              pointerEvents: 'auto',
              outline: 'none',
              zIndex: isActive ? 4 : 3,
            }}
          >
            <div
              style={{
                position: 'absolute',
                left: handle / 2 - 1,
                top: 0,
                bottom: 0,
                borderLeft: `2px dashed ${lineColor}`,
                boxShadow: focused === i ? `0 0 0 2px ${tokens.colorBorderItemFocused}` : undefined,
              }}
            />
            {isActive && (
              <div
                style={{
                  position: 'absolute',
                  top: tipY,
                  ...(flip ? { right: handle / 2 + 6 } : { left: handle / 2 + 6 }),
                  padding: '4px 8px',
                  whiteSpace: 'nowrap',
                  fontSize: 12,
                  lineHeight: '16px',
                  color: tokens.colorTextNotificationDefault,
                  background: tokens.colorBackgroundNotificationGrey,
                  borderRadius: 4,
                  pointerEvents: 'none',
                }}
              >
                <div style={{ fontWeight: tokens.fontWeightBold }}>
                  {columnRole(i) ?? `Column ${i + 1}`} | {columnRole(i + 1) ?? `Column ${i + 2}`}
                </div>
                <div>{formatPt(x)}</div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
