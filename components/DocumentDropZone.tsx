'use client';

/**
 * <DocumentDropZone kind="bill" … /> — drag a vendor's bill (or the document behind an invoice)
 * onto a NEW bill / invoice form, or choose the file. The file is read by
 * POST /api/{bills|invoices}/read-document (on this computer: PDF text, offline OCR or the
 * company's local vision model; then the company's AI on the text when one is set up) and the
 * form is filled for review. Nothing is saved until the person saves the form, which then files
 * the dropped file to the record (uploadFiles in components/AttachmentPanel.tsx).
 *
 * The whole dialog the zone sits in takes the drop, so the file can land anywhere on the form.
 * The zone carries `data-own-drop`, which keeps the app-wide receipt drop zone
 * (components/ReceiptDropZone.tsx) out of the way.
 */
import * as React from 'react';
import { FileText, FileUp, Sparkles, X } from 'lucide-react';
import { Button, Spinner } from '@/components/ui';
import { looksLikeReceiptFile } from '@/components/ReceiptDropZone';
import { RECEIPT_ACCEPT, RECEIPT_MAX_BYTES } from '@/lib/receipts/files';
import { cn } from '@/lib/utils';
import type { DocumentReading } from '@/lib/services/documentCapture';

export type { DocumentReading };

const METHOD_LABEL: Record<DocumentReading['method'], string> = {
  'pdf-text': 'Read from the PDF text',
  ocr: 'Read with offline text recognition (OCR)',
  vision: 'Read by your local vision model',
  none: 'The text could not be read',
};

/** Send one file to the read-document route. Throws an Error with a plain message. */
export async function readDocumentFile(kind: 'bill' | 'invoice', file: File): Promise<DocumentReading> {
  const form = new FormData();
  form.append('file', file, file.name);
  let res: Response;
  try {
    res = await fetch(`/api/${kind === 'bill' ? 'bills' : 'invoices'}/read-document`, { method: 'POST', body: form });
  } catch {
    throw new Error('Could not reach Ironbooks.');
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `The file could not be read (${res.status}).`);
  return body.reading as DocumentReading;
}

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}

export interface DocumentDropZoneProps {
  kind: 'bill' | 'invoice';
  /** The file waiting to be attached when the record is saved (null: none). */
  file: File | null;
  onFileChange: (file: File | null) => void;
  /** What was read: the form fills itself from it (never saves). */
  onRead: (reading: DocumentReading) => void;
  /** Read the file as soon as it is dropped (bills); otherwise offer a "Fill" button (invoices). */
  readOnDrop?: boolean;
  disabled?: boolean;
  className?: string;
}

export default function DocumentDropZone({
  kind,
  file,
  onFileChange,
  onRead,
  readOnDrop = kind === 'bill',
  disabled = false,
  className,
}: DocumentDropZoneProps) {
  const zoneRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [reading, setReading] = React.useState<DocumentReading | null>(null);
  const noun = kind === 'bill' ? 'bill' : 'document';

  // A new form (the file was cleared by the page): forget the last reading.
  React.useEffect(() => {
    if (!file) {
      setReading(null);
      setError('');
    }
  }, [file]);

  const read = React.useCallback(
    async (f: File) => {
      setBusy(true);
      setError('');
      try {
        const r = await readDocumentFile(kind, f);
        setReading(r);
        onRead(r);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'The file could not be read.');
      } finally {
        setBusy(false);
      }
    },
    [kind, onRead],
  );

  const take = React.useCallback(
    (files: File[]) => {
      if (disabled || busy || !files.length) return;
      const f = files[0];
      if (!looksLikeReceiptFile(f)) {
        setError('Drop a PDF or a photo (JPG, PNG or WebP).');
        return;
      }
      if (f.size > RECEIPT_MAX_BYTES) {
        setError('That file is bigger than 25 MB.');
        return;
      }
      setReading(null);
      setError(files.length > 1 ? `Only the first file (${f.name}) was taken.` : '');
      onFileChange(f);
      if (readOnDrop) void read(f);
    },
    [disabled, busy, onFileChange, readOnDrop, read],
  );

  // The whole dialog takes the drop (the zone shows it), not only the box itself.
  const takeRef = React.useRef(take);
  takeRef.current = take;
  React.useEffect(() => {
    const zone = zoneRef.current;
    const area: HTMLElement | null = (zone?.closest('[role="dialog"]') as HTMLElement | null) ?? zone;
    if (!area || disabled) return;
    let depth = 0;
    // A file input or another screen-owned drop target keeps its own behaviour.
    const foreign = (t: EventTarget | null) => {
      const el = t instanceof Element ? t : null;
      const own = el?.closest('input[type="file"], [data-own-drop]');
      return Boolean(own && own !== zone);
    };
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e) || foreign(e.target)) return;
      depth += 1;
      setDragging(true);
    };
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e) || e.defaultPrevented || foreign(e.target)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      setDragging(true);
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      depth = 0;
      setDragging(false);
      if (!hasFiles(e) || e.defaultPrevented || foreign(e.target)) return;
      e.preventDefault();
      takeRef.current(Array.from(e.dataTransfer?.files ?? []));
    };
    area.addEventListener('dragenter', onEnter);
    area.addEventListener('dragover', onOver);
    area.addEventListener('dragleave', onLeave);
    area.addEventListener('drop', onDrop);
    return () => {
      area.removeEventListener('dragenter', onEnter);
      area.removeEventListener('dragover', onOver);
      area.removeEventListener('dragleave', onLeave);
      area.removeEventListener('drop', onDrop);
    };
  }, [disabled]);

  const aiLine = reading
    ? reading.ai.used
      ? `Your AI helped read it (${reading.ai.locality === 'cloud' ? 'cloud' : 'on your own computer or network'}).`
      : reading.method === 'none'
        ? null
        : `Filled in without AI${reading.ai.note ? ` (${reading.ai.note.replace(/\.$/, '')})` : ''}.`
    : null;

  return (
    <div
      ref={zoneRef}
      data-own-drop=""
      data-testid={`${kind}-document-drop`}
      className={cn(
        'rounded-xl border-2 border-dashed px-3 py-2.5 text-sm transition-colors',
        dragging ? 'border-electric bg-electric/10' : 'border-slate-200 bg-slate-50/60',
        className,
      )}
    >
      <input
        ref={inputRef}
        type="file"
        accept={RECEIPT_ACCEPT}
        className="hidden"
        aria-label={kind === 'bill' ? 'Choose the bill file' : 'Choose the document file'}
        onChange={(e) => {
          take(Array.from(e.target.files ?? []));
          e.target.value = '';
        }}
      />
      {!file ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="flex items-center gap-2 text-navy/70">
            <FileUp className="h-4 w-4 shrink-0 text-electric" />
            {dragging ? (
              <span className="font-semibold text-navy">Drop to {kind === 'bill' ? 'read the bill' : 'attach it'}</span>
            ) : kind === 'bill' ? (
              <span>
                <span className="font-semibold text-navy">Drag the vendor&apos;s bill here</span> (PDF or photo) and it is read to fill in this bill.
              </span>
            ) : (
              <span>
                <span className="font-semibold text-navy">Drag a document here</span> (PDF or photo) to attach it, and fill the invoice from it if you like.
              </span>
            )}
          </p>
          <Button type="button" size="sm" variant="secondary" disabled={disabled} onClick={() => inputRef.current?.click()}>
            Choose a file
          </Button>
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex min-w-0 items-center gap-2 text-navy">
              <FileText className="h-4 w-4 shrink-0 text-electric" />
              <span className="truncate font-semibold" title={file.name}>{file.name}</span>
              <span className="shrink-0 text-xs text-navy/50">attached when you save</span>
            </p>
            <span className="flex items-center gap-1">
              {busy ? (
                <span className="flex items-center gap-1.5 text-xs text-navy/60" role="status">
                  <Spinner className="h-3.5 w-3.5" /> Reading the {noun}…
                </span>
              ) : (
                <Button type="button" size="sm" variant={reading ? 'ghost' : 'secondary'} disabled={disabled} onClick={() => void read(file)}>
                  <Sparkles className="h-3.5 w-3.5" /> {reading ? 'Read again' : kind === 'bill' ? 'Fill the bill from it' : 'Fill the invoice from it'}
                </Button>
              )}
              <button
                type="button"
                onClick={() => onFileChange(null)}
                disabled={busy}
                className="rounded p-1 text-navy/40 hover:bg-navy/5 hover:text-navy outline-none focus-visible:ring-2 focus-visible:ring-electric/50"
                aria-label="Remove the file"
                title="Remove the file (it will not be attached)"
              >
                <X className="h-4 w-4" />
              </button>
            </span>
          </div>
          {reading && (
            <div className="text-xs text-navy/60" role="status">
              <p>
                {METHOD_LABEL[reading.method]}. {aiLine} <span className="font-semibold text-navy/80">Check every field before you save.</span>
              </p>
              {reading.message && <p className="mt-0.5 text-amber-700">{reading.message}</p>}
              {reading.notes.map((n) => (
                <p key={n} className="mt-0.5 text-amber-700">{n}</p>
              ))}
            </div>
          )}
        </div>
      )}
      {error && <p className="mt-1 text-xs text-red-600" role="alert">{error}</p>}
    </div>
  );
}
