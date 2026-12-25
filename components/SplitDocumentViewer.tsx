'use client';
/**
 * <SplitDocumentViewer> — reusable side-by-side PDF & image viewer for statements, vendor bills,
 * and receipts.
 *
 * Supports:
 *  - PDFs (`<iframe>` with smooth 50%–250% zoom) and raster images (`<img>` with zoom + 90° rotate);
 *  - Zoom In / Zoom Out / Reset (50%–250%), Rotate 90°, Download, Open External, and Hide/Show;
 *  - Safe URL validation (same-origin relative paths and local `blob:` URLs only; never SVG/HTML);
 *  - Light & dark theme styling matching Ironbooks' surface/slate tokens.
 */
import * as React from 'react';
import {
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  RotateCcw,
  RotateCw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';

export const ZOOM_MIN = 50;
export const ZOOM_MAX = 250;
export const ZOOM_STEP = 25;
export const ZOOM_DEFAULT = 100;

export type DocumentKind = 'pdf' | 'image' | 'unsupported';

/** Clamp a zoom percentage into the supported 50%–250% window. */
export function clampZoom(pct: number): number {
  if (!Number.isFinite(pct)) return ZOOM_DEFAULT;
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(pct)));
}

/** Rotate clockwise by 90°, normalizing into {0, 90, 180, 270}. */
export function nextRotation(deg: number): number {
  const normalized = ((Math.round(deg) % 360) + 360) % 360;
  return (normalized + 90) % 360;
}

/** Determine whether a document can be safely previewed inline as a PDF or raster image. */
export function detectDocumentKind(mimeType?: string | null, filename?: string | null): DocumentKind {
  const mime = (mimeType ?? '').trim().toLowerCase();
  if (mime === 'application/pdf') return 'pdf';
  if (/^image\/(jpeg|jpg|png|webp|gif|bmp|avif)$/.test(mime)) return 'image';

  const name = (filename ?? '').trim().toLowerCase();
  if (name.endsWith('.pdf')) return 'pdf';
  if (/\.(jpe?g|png|webp|gif|bmp|avif)$/.test(name)) return 'image';
  return 'unsupported';
}

const SAFE_BLOB_URL_RE = /^blob:https?:\/\/[^/\s]+\//i;

/** Allow only same-origin relative URLs (`/api/...`) or same-origin `blob:http(s)://...` URLs. */
export function isSafeViewerUrl(url: string | null | undefined): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.startsWith('blob:')) {
    if (!SAFE_BLOB_URL_RE.test(trimmed)) return false;
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
      return trimmed.startsWith(`blob:${window.location.origin}/`);
    }
    return true;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) return true;
  return false;
}

/** Derive a clean download URL from an inline `/api/attachments/:id?inline=1` URL. */
function defaultDownloadUrl(src: string): string {
  if (!src.startsWith('/api/attachments/')) return src;
  return src.replace(/[?&]inline=1(&|$)/, (_m, tail: string) => (tail === '&' ? '?' : '')).replace(/\?$/, '');
}

export interface SplitDocumentViewerProps {
  /** Safe document URL (`/api/attachments/:id?inline=1` or `blob:...`), or null when none picked. */
  src: string | null;
  /** Optional explicit download href (defaults to `src` without `?inline=1`). */
  downloadUrl?: string | null;
  filename?: string | null;
  mimeType?: string | null;
  /** Optional callback invoked when the user clicks Hide (controlled visibility). */
  onHide?: () => void;
  /** Initial collapsed state when uncontrolled (default false). */
  defaultHidden?: boolean;
  /** Label shown on the collapsed bar when hidden (default "Show document"). */
  showLabel?: string;
  /** Extra controls placed inside the viewer toolbar (e.g. file picker / attachment selector). */
  toolbarExtra?: React.ReactNode;
  /** Content rendered inside the viewport when `src` is null. */
  emptyState?: React.ReactNode;
  /** Height / sizing classes for the scrollable preview area (default `h-[68vh]`). */
  viewportClassName?: string;
  className?: string;
}

export function SplitDocumentViewer({
  src,
  downloadUrl,
  filename,
  mimeType,
  onHide,
  defaultHidden = false,
  showLabel = 'Show document',
  toolbarExtra,
  emptyState,
  viewportClassName = 'h-[68vh]',
  className,
}: SplitDocumentViewerProps) {
  const [hidden, setHidden] = React.useState(defaultHidden);
  const [zoom, setZoom] = React.useState(ZOOM_DEFAULT);
  const [rotation, setRotation] = React.useState(0);

  // Reset zoom and rotation whenever the viewed document changes.
  React.useEffect(() => {
    setZoom(ZOOM_DEFAULT);
    setRotation(0);
  }, [src]);

  const safeSrc = src && isSafeViewerUrl(src) ? src : null;
  const safeDownload =
    downloadUrl && isSafeViewerUrl(downloadUrl)
      ? downloadUrl
      : safeSrc
        ? defaultDownloadUrl(safeSrc)
        : null;
  const kind = safeSrc ? detectDocumentKind(mimeType, filename) : 'unsupported';

  function handleHide() {
    if (onHide) onHide();
    else setHidden(true);
  }

  function handleOpenExternal() {
    if (!safeSrc || typeof window === 'undefined') return;
    window.open(safeSrc, '_blank', 'noopener,noreferrer');
  }

  if (hidden && !onHide) {
    return (
      <div
        data-split-document-viewer="hidden"
        className={cn(
          'flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-navy/70 shadow-sm',
          className,
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5 truncate">
          <FileText className="h-3.5 w-3.5 shrink-0 text-electric" aria-hidden="true" />
          <span className="truncate">{filename || 'Document hidden'}</span>
        </span>
        <Button type="button" size="sm" variant="secondary" onClick={() => setHidden(false)}>
          <Eye className="h-3.5 w-3.5" aria-hidden="true" /> {showLabel}
        </Button>
      </div>
    );
  }

  const isQuarterTurn = rotation === 90 || rotation === 270;

  return (
    <div
      data-split-document-viewer="open"
      className={cn(
        'flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm',
        className,
      )}
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FileText className="h-4 w-4 shrink-0 text-electric" aria-hidden="true" />
          <span className="truncate text-xs font-semibold text-navy" title={filename ?? undefined}>
            {filename || 'Document preview'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {toolbarExtra}

          {safeSrc && kind !== 'unsupported' && (
            <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5">
              <button
                type="button"
                aria-label="Zoom out"
                title="Zoom out"
                disabled={zoom <= ZOOM_MIN}
                onClick={() => setZoom((z) => clampZoom(z - ZOOM_STEP))}
                className="rounded p-1 text-navy/70 hover:bg-slate-100 hover:text-navy disabled:opacity-35 disabled:pointer-events-none"
              >
                <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Reset zoom"
                title="Reset zoom to 100%"
                onClick={() => setZoom(ZOOM_DEFAULT)}
                className="min-w-[44px] rounded px-1.5 py-0.5 text-center text-[11px] font-semibold tabular-nums text-navy hover:bg-slate-100"
              >
                {zoom}%
              </button>
              <button
                type="button"
                aria-label="Zoom in"
                title="Zoom in"
                disabled={zoom >= ZOOM_MAX}
                onClick={() => setZoom((z) => clampZoom(z + ZOOM_STEP))}
                className="rounded p-1 text-navy/70 hover:bg-slate-100 hover:text-navy disabled:opacity-35 disabled:pointer-events-none"
              >
                <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {safeSrc && kind !== 'unsupported' && (
            <button
              type="button"
              aria-label="Rotate 90 degrees"
              title={rotation ? `Rotate 90° (currently ${rotation}°)` : 'Rotate 90°'}
              onClick={() => setRotation((r) => nextRotation(r))}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-navy/75 hover:bg-slate-100 hover:text-navy"
            >
              <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
              {rotation > 0 && <span className="tabular-nums text-[11px]">{rotation}°</span>}
            </button>
          )}

          {safeSrc && (zoom !== ZOOM_DEFAULT || rotation !== 0) && (
            <button
              type="button"
              aria-label="Reset view"
              title="Reset zoom and rotation"
              onClick={() => {
                setZoom(ZOOM_DEFAULT);
                setRotation(0);
              }}
              className="rounded-lg border border-slate-200 bg-white p-1.5 text-navy/70 hover:bg-slate-100 hover:text-navy"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}

          {safeSrc && (
            <button
              type="button"
              aria-label="Open in new window"
              title="Open in new window"
              onClick={handleOpenExternal}
              className="rounded-lg border border-slate-200 bg-white p-1.5 text-navy/70 hover:bg-slate-100 hover:text-electric"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}

          {safeDownload && (
            <a
              href={safeDownload}
              download={filename || undefined}
              aria-label="Download document"
              title="Download"
              className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white p-1.5 text-navy/70 hover:bg-slate-100 hover:text-electric"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
          )}

          <button
            type="button"
            aria-label="Hide document"
            title="Hide document viewer"
            onClick={handleHide}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-navy/70 hover:bg-slate-100 hover:text-navy"
          >
            <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Hide</span>
          </button>
        </div>
      </div>

      {/* Document canvas */}
      <div className={cn('relative overflow-auto bg-slate-50', viewportClassName)}>
        {!safeSrc ? (
          emptyState ?? (
            <div className="flex h-full flex-col items-center justify-center p-6 text-center text-sm text-navy/50">
              <FileText className="mb-2 h-8 w-8 text-navy/25" aria-hidden="true" />
              <p>No document selected.</p>
            </div>
          )
        ) : kind === 'image' ? (
          <div className="flex min-h-full min-w-full items-center justify-center p-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={safeSrc}
              alt={filename ? `Preview of ${filename}` : 'Document preview'}
              className="max-w-none rounded shadow-sm transition-transform duration-150"
              style={{
                width: isQuarterTurn ? undefined : `${zoom}%`,
                maxWidth: isQuarterTurn ? `${zoom}%` : undefined,
                maxHeight: isQuarterTurn ? `${Math.round((zoom / 100) * 62)}vh` : undefined,
                transform: rotation ? `rotate(${rotation}deg)` : undefined,
                transformOrigin: 'center center',
              }}
            />
          </div>
        ) : kind === 'pdf' ? (
          <div
            className="min-h-full min-w-full"
            style={{
              width: zoom > 100 ? `${zoom}%` : '100%',
              height: zoom > 100 ? `${zoom}%` : '100%',
            }}
          >
            <iframe
              src={safeSrc}
              title={filename ? `PDF preview of ${filename}` : 'PDF preview'}
              className="h-full w-full border-0 bg-white"
              style={
                zoom < 100 || rotation
                  ? {
                      transform: [zoom < 100 ? `scale(${zoom / 100})` : '', rotation ? `rotate(${rotation}deg)` : '']
                        .filter(Boolean)
                        .join(' '),
                      transformOrigin: rotation ? 'center center' : 'top left',
                      width: zoom < 100 ? `${Math.round(10000 / zoom)}%` : '100%',
                      height: zoom < 100 ? `${Math.round(10000 / zoom)}%` : '100%',
                    }
                  : undefined
              }
            />
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-navy/65">
            <FileText className="h-8 w-8 text-navy/30" aria-hidden="true" />
            <p>Inline preview isn&apos;t available for this file type.</p>
            {safeDownload && (
              <a
                href={safeDownload}
                download={filename || undefined}
                className="font-semibold text-electric hover:underline"
              >
                Download {filename || 'file'}
              </a>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default SplitDocumentViewer;
