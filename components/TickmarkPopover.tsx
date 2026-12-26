'use client';

/**
 * TickmarkPopover (Pillar 2A) — compact `.print-hidden` accountant review stamp for GL and
 * detail report rows (`Reviewed ✓`, `Needs Client ?`, `Adjusted`, or Clear) with internal
 * workpaper note and client question editor.
 *
 * Renders the editor popover into `document.body` (position: fixed) so report scroll containers
 * never clip it, and stops click / double-click propagation so stamping never triggers QuickZoom.
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, HelpCircle, Sparkles, Tag, Trash2, X } from 'lucide-react';
import { Button, Label, toast, toastError } from '@/components/ui';
import { api } from '@/lib/client';
import type { ReviewTickmarkDTO, TickmarkEntityType, TickmarkStatus } from '@/lib/types/uxSuite';

export interface TickmarkPopoverProps {
  entityType: TickmarkEntityType;
  entityKey: string;
  /** Current tickmark for this row, if stamped. */
  tickmark?: ReviewTickmarkDTO | null;
  /** Short context label shown in the popover header (e.g. "Check #1042 · Acme Corp"). */
  rowSummary?: string;
  /** When false, shows a read-only status pill without the edit popover. */
  canEdit?: boolean;
  /** Called after saving a tickmark. */
  onSaved: (tickmark: ReviewTickmarkDTO) => void;
  /** Called after clearing/deleting a tickmark. */
  onDeleted: (entityType: TickmarkEntityType, entityKey: string) => void;
}

const STATUS_META: Record<
  TickmarkStatus,
  { label: string; short: string; pillClass: string; activeBtnClass: string }
> = {
  reviewed: {
    label: 'Reviewed ✓',
    short: '✓',
    pillClass: 'bg-emerald/15 text-emerald border-emerald/30 hover:bg-emerald/25',
    activeBtnClass: 'bg-emerald/20 text-emerald border-emerald ring-1 ring-emerald/40',
  },
  needs_client: {
    label: 'Needs Client ?',
    short: '?',
    pillClass: 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100',
    activeBtnClass: 'bg-amber-100 text-amber-900 border-amber-400 ring-1 ring-amber-400/40',
  },
  adjusted: {
    label: 'Adjusted',
    short: 'Adj',
    pillClass: 'bg-electric/10 text-electric border-electric/30 hover:bg-electric/20',
    activeBtnClass: 'bg-electric/15 text-electric border-electric ring-1 ring-electric/40',
  },
};

export function TickmarkPopover({
  entityType,
  entityKey,
  tickmark,
  rowSummary,
  canEdit = true,
  onSaved,
  onDeleted,
}: TickmarkPopoverProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const questionRef = useRef<HTMLTextAreaElement | null>(null);

  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [status, setStatus] = useState<TickmarkStatus>(tickmark?.status ?? 'reviewed');
  const [note, setNote] = useState(tickmark?.note ?? '');
  const [clientQuestion, setClientQuestion] = useState(tickmark?.clientQuestion ?? '');
  const [saving, setSaving] = useState(false);

  const openPopover = () => {
    if (!canEdit) return;
    setStatus(tickmark?.status ?? 'reviewed');
    setNote(tickmark?.note ?? '');
    setClientQuestion(tickmark?.clientQuestion ?? '');
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect && typeof window !== 'undefined') {
      const panelW = 320;
      const panelH = 310;
      const left = Math.max(8, Math.min(rect.right - panelW, window.innerWidth - panelW - 8));
      const openAbove = rect.bottom + panelH > window.innerHeight - 12 && rect.top > panelH;
      const top = openAbove ? Math.max(8, rect.top - panelH - 6) : Math.min(window.innerHeight - panelH - 8, rect.bottom + 6);
      setPos({ left, top });
    }
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  async function save(nextStatus: TickmarkStatus = status) {
    setSaving(true);
    try {
      const saved = await api.post<ReviewTickmarkDTO>('/api/accountant/tickmarks', {
        entityType,
        entityKey,
        status: nextStatus,
        note: note.trim() || null,
        clientQuestion: clientQuestion.trim() || null,
      });
      onSaved(saved);
      setOpen(false);
      toast(
        nextStatus === 'needs_client'
          ? 'Flagged for Client Questions.'
          : nextStatus === 'adjusted'
            ? 'Marked Adjusted.'
            : 'Marked Reviewed ✓.',
        'success',
      );
    } catch (err) {
      toastError(err, 'Could not save review tickmark.');
    } finally {
      setSaving(false);
    }
  }

  async function clear() {
    setSaving(true);
    try {
      const qs = tickmark?.id
        ? `id=${encodeURIComponent(tickmark.id)}`
        : `entityType=${encodeURIComponent(entityType)}&entityKey=${encodeURIComponent(entityKey)}`;
      await api.del(`/api/accountant/tickmarks?${qs}`);
      onDeleted(entityType, entityKey);
      setOpen(false);
      toast('Tickmark cleared.', 'info');
    } catch (err) {
      toastError(err, 'Could not clear review tickmark.');
    } finally {
      setSaving(false);
    }
  }

  const meta = tickmark ? STATUS_META[tickmark.status] : null;
  const tooltip = tickmark
    ? [
        STATUS_META[tickmark.status].label,
        tickmark.clientQuestion ? `Question: ${tickmark.clientQuestion}` : '',
        tickmark.note ? `Note: ${tickmark.note}` : '',
        tickmark.updatedBy ? `By ${tickmark.updatedBy}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : 'Stamp review tickmark (Reviewed / Needs Client / Adjusted)';

  if (!canEdit && !tickmark) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          if (open) setOpen(false);
          else openPopover();
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        disabled={!canEdit}
        title={tooltip}
        aria-label={meta ? `Review status: ${meta.label}` : 'Add review tickmark'}
        aria-expanded={open}
        className={
          meta
            ? `print-hidden inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold leading-none transition-colors ${meta.pillClass}`
            : 'print-hidden opacity-0 group-hover:opacity-100 focus:opacity-100 rounded p-0.5 text-navy/40 hover:text-electric hover:bg-electric/10 transition-opacity'
        }
      >
        {meta ? (
          <span>{meta.label}</span>
        ) : (
          <Tag className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>

      {open &&
        pos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label="Review tickmark editor"
            data-filter-form=""
            style={{ position: 'fixed', left: pos.left, top: pos.top }}
            className="z-[70] w-80 rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xl print-hidden text-left font-sans"
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-2 mb-2.5">
              <div className="min-w-0">
                <div className="text-xs font-bold text-navy">Review Tickmark</div>
                {rowSummary && <div className="text-[11px] text-navy/55 truncate">{rowSummary}</div>}
              </div>
              <button
                type="button"
                aria-label="Close tickmark editor"
                onClick={() => setOpen(false)}
                className="rounded p-0.5 text-navy/45 hover:bg-slate-100 hover:text-navy"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            {/* Status quick-select pills */}
            <div className="grid grid-cols-3 gap-1.5 mb-3">
              {(['reviewed', 'needs_client', 'adjusted'] as const).map((s) => {
                const active = status === s;
                return (
                  <button
                    key={s}
                    type="button"
                    onClick={() => {
                      setStatus(s);
                      if (s === 'needs_client') {
                        requestAnimationFrame(() => questionRef.current?.focus());
                      }
                    }}
                    className={`inline-flex items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                      active
                        ? STATUS_META[s].activeBtnClass
                        : 'border-slate-200 bg-slate-50 text-navy/75 hover:bg-slate-100'
                    }`}
                  >
                    {s === 'reviewed' && <Check className="h-3 w-3" aria-hidden="true" />}
                    {s === 'needs_client' && <HelpCircle className="h-3 w-3" aria-hidden="true" />}
                    {s === 'adjusted' && <Sparkles className="h-3 w-3" aria-hidden="true" />}
                    {s === 'reviewed' ? 'Reviewed' : s === 'needs_client' ? 'Client ?' : 'Adjusted'}
                  </button>
                );
              })}
            </div>

            <div className="space-y-2.5">
              <div>
                <Label htmlFor={`tm-q-${entityKey}`} className="text-[11px]">
                  Question for client {status === 'needs_client' ? '(included in packet)' : '(optional)'}
                </Label>
                <textarea
                  ref={questionRef}
                  id={`tm-q-${entityKey}`}
                  rows={2}
                  maxLength={2000}
                  value={clientQuestion}
                  onChange={(e) => setClientQuestion(e.target.value)}
                  placeholder="e.g. What was this charge for? Please confirm account or receipt."
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-navy placeholder:text-navy/40 outline-none focus:border-electric focus:ring-2 focus:ring-electric/20"
                />
              </div>

              <div>
                <Label htmlFor={`tm-n-${entityKey}`} className="text-[11px]">
                  Internal workpaper note
                </Label>
                <textarea
                  id={`tm-n-${entityKey}`}
                  rows={2}
                  maxLength={4000}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Internal review note (not exported to client)…"
                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-navy placeholder:text-navy/40 outline-none focus:border-electric focus:ring-2 focus:ring-electric/20"
                />
              </div>

              {tickmark?.clientAnswer && (
                <div className="rounded-lg border border-emerald/30 bg-emerald/10 px-2.5 py-1.5 text-[11px] text-navy">
                  <span className="font-semibold text-emerald">Client answer:</span> {tickmark.clientAnswer}
                </div>
              )}
            </div>

            <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-100 pt-2.5">
              {tickmark ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => void clear()}
                  className="text-red-600 hover:bg-red-50 hover:text-red-700"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Clear
                </Button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-1.5">
                <Button type="button" size="sm" variant="secondary" disabled={saving} onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button type="button" size="sm" loading={saving} onClick={() => void save()}>
                  Save
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

export default TickmarkPopover;
