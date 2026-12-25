'use client';

/**
 * Reusable Row Drag-Drop Attachment Handler & Wrapper (Pillar 4) — components/RowDropAttach.tsx
 *
 * Drag any PDF or image onto a transaction row to highlight the row (`Drop to attach to CHK-101…`)
 * and upload directly via `POST /api/attachments` linked to that transaction.
 *
 * Marks target elements with `data-own-drop=""` so Ironbooks' global `ReceiptDropZone` steps
 * aside automatically whenever the pointer hovers over a row.
 */
import * as React from 'react';
import { Paperclip } from 'lucide-react';
import { api } from '@/lib/client';
import { toast, toastError } from '@/components/ui';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_EXT_RE = /\.(pdf|png|jpe?g|webp|gif|heic|heif|tiff?)$/i;
const ALLOWED_MIME_RE = /^(application\/pdf|image\/(png|jpeg|webp|gif|heic|heif|tiff))$/i;
const MAX_BYTES = 25 * 1024 * 1024;

/**
 * Maps journal `sourceRef` prefixes to `attachments.entityType` values accepted by `lib/services/attachments.ts`.
 * Note: `customer:<customerId>` and `vendor:<vendorId>` carry the customer/vendor UUID rather than a
 * payment/bill-payment row ID, so they intentionally omit a mapping here and fall back cleanly to `journal_entry`.
 */
const SOURCE_TO_ENTITY_TYPE: Record<string, string> = {
  expense: 'expense',
  bill: 'bill',
  invoice: 'invoice',
  deposit: 'deposit',
  salesreceipt: 'sales_receipt',
  credit_memo: 'credit_memo',
  vendor_credit: 'vendor_credit',
  payment: 'payment_received',
  paycheck: 'paycheck',
  item_receipt: 'item_receipt',
};

export interface AttachmentTarget {
  entityType: string;
  entityId: string;
}

/** Resolve the best `attachments` `(entityType, entityId)` target for a transaction row. */
export function resolveAttachmentTarget(
  sourceRef: string | null | undefined,
  journalEntryId?: string | null,
): AttachmentTarget | null {
  if (sourceRef) {
    const idx = sourceRef.indexOf(':');
    if (idx > 0) {
      const prefix = sourceRef.slice(0, idx);
      const id = sourceRef.slice(idx + 1);
      const mapped = SOURCE_TO_ENTITY_TYPE[prefix];
      if (mapped && UUID_RE.test(id)) {
        return { entityType: mapped, entityId: id };
      }
    }
  }
  if (journalEntryId && UUID_RE.test(journalEntryId)) {
    return { entityType: 'journal_entry', entityId: journalEntryId };
  }
  return null;
}

function isSupportedAttachFile(file: File): boolean {
  return ALLOWED_MIME_RE.test(file.type) || ALLOWED_EXT_RE.test(file.name);
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

export interface UploadedRowAttachment {
  id: string;
  filename: string;
  entityType: string;
  entityId: string;
}

export interface UseRowDropAttachOptions {
  entityType: string | null | undefined;
  entityId: string | null | undefined;
  /** Friendly identifier shown in the drag highlight and toast, e.g. "CHK-101". */
  label: string;
  disabled?: boolean;
  onAttached?: (uploaded: UploadedRowAttachment[]) => void;
}

export interface RowDropAttachState {
  isDragOver: boolean;
  uploading: boolean;
  dropLabel: string;
  dragProps: {
    'data-own-drop': '';
    onDragEnter: (e: React.DragEvent) => void;
    onDragOver: (e: React.DragEvent) => void;
    onDragLeave: (e: React.DragEvent) => void;
    onDrop: (e: React.DragEvent) => void;
  };
}

function hasDraggedFiles(e: React.DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}

/** Hook that turns any `<tr>` or row container into a direct drag-and-drop attachment target. */
export function useRowDropAttach({
  entityType,
  entityId,
  label,
  disabled = false,
  onAttached,
}: UseRowDropAttachOptions): RowDropAttachState {
  const [isDragOver, setIsDragOver] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const depthRef = React.useRef(0);

  const enabled = Boolean(!disabled && entityType && entityId);
  const cleanLabel = label.trim() || 'transaction';

  const onDragEnter = React.useCallback(
    (e: React.DragEvent) => {
      if (!enabled || !hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      depthRef.current += 1;
      setIsDragOver(true);
    },
    [enabled],
  );

  const onDragOver = React.useCallback(
    (e: React.DragEvent) => {
      if (!enabled || !hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      if (!isDragOver) setIsDragOver(true);
    },
    [enabled, isDragOver],
  );

  const onDragLeave = React.useCallback(
    (e: React.DragEvent) => {
      if (!enabled || !hasDraggedFiles(e)) return;
      e.stopPropagation();
      depthRef.current = Math.max(0, depthRef.current - 1);
      if (depthRef.current === 0) setIsDragOver(false);
    },
    [enabled],
  );

  const onDrop = React.useCallback(
    async (e: React.DragEvent) => {
      depthRef.current = 0;
      setIsDragOver(false);
      if (!enabled || !hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();

      const files = Array.from(e.dataTransfer?.files ?? []);
      if (!files.length || !entityType || !entityId) return;

      setUploading(true);
      const uploaded: UploadedRowAttachment[] = [];
      try {
        for (const file of files) {
          if (!isSupportedAttachFile(file)) {
            toast(`${file.name}: only PDF and image files can be attached by drag-and-drop.`, 'danger');
            continue;
          }
          if (file.size > MAX_BYTES) {
            toast(`${file.name}: file exceeds the 25 MB attachment limit.`, 'danger');
            continue;
          }
          const base64 = await fileToBase64(file);
          const row = await api.post<{ id: string; filename: string }>('/api/attachments', {
            entityType,
            entityId,
            filename: file.name,
            mimeType: file.type || 'application/octet-stream',
            base64,
          });
          uploaded.push({
            id: row.id,
            filename: row.filename ?? file.name,
            entityType,
            entityId,
          });
        }
        if (uploaded.length === 1) {
          toast(`Attached ${uploaded[0].filename} to ${cleanLabel}.`, 'success');
        } else if (uploaded.length > 1) {
          toast(`Attached ${uploaded.length} files to ${cleanLabel}.`, 'success');
        }
        if (uploaded.length > 0) onAttached?.(uploaded);
      } catch (err) {
        toastError(err, `Could not attach file to ${cleanLabel}.`);
      } finally {
        setUploading(false);
      }
    },
    [enabled, entityType, entityId, cleanLabel, onAttached],
  );

  return {
    isDragOver,
    uploading,
    dropLabel: `Drop to attach to ${cleanLabel}…`,
    dragProps: {
      'data-own-drop': '',
      onDragEnter,
      onDragOver,
      onDragLeave,
      onDrop,
    },
  };
}

export interface RowDropAttachTrProps extends React.HTMLAttributes<HTMLTableRowElement> {
  entityType: string | null | undefined;
  entityId: string | null | undefined;
  attachLabel: string;
  disabled?: boolean;
  onAttached?: (uploaded: UploadedRowAttachment[]) => void;
  children: React.ReactNode;
}

/**
 * Drop-ready `<tr>` wrapper for table-based views (Registers, GL, Expenses, Bills).
 * Highlights the row on file drag and shows a crisp `"Drop to attach to <label>…"` badge.
 */
export function RowDropAttachTr({
  entityType,
  entityId,
  attachLabel,
  disabled,
  onAttached,
  className = '',
  children,
  ...rest
}: RowDropAttachTrProps) {
  const { isDragOver, uploading, dropLabel, dragProps } = useRowDropAttach({
    entityType,
    entityId,
    label: attachLabel,
    disabled,
    onAttached,
  });

  return (
    <tr
      {...rest}
      {...dragProps}
      data-row-drop-active={isDragOver ? '1' : undefined}
      className={`${className} ${
        isDragOver
          ? 'relative bg-electric/15 ring-2 ring-inset ring-electric transition-colors'
          : uploading
            ? 'opacity-70 transition-opacity'
            : ''
      }`}
    >
      {children}
      {(isDragOver || uploading) && (
        <td className="print-hidden pointer-events-none fixed bottom-16 left-1/2 -translate-x-1/2 z-50 rounded-full bg-electric px-4 py-1.5 text-xs font-semibold text-white shadow-xl flex items-center gap-1.5 border border-white/20">
          <Paperclip className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{uploading ? `Attaching to ${attachLabel}…` : dropLabel}</span>
        </td>
      )}
    </tr>
  );
}

export default RowDropAttachTr;
