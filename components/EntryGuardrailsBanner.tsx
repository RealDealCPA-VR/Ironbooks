'use client';
/**
 * <EntryGuardrailsBanner /> — sleek, dismissible, non-blocking inline pre-save warnings (Pillar 3).
 *
 * Never prevents Save. Offers:
 *  - 1-click "Inspect" button/link for duplicate warnings (`relatedEntryId` / `relatedHref`)
 *  - 1-click "Switch to <Account>" callback for vendor coding memory (`suggestedAccountId`)
 *  - Individual dismiss (`×`) per warning
 */
import Link from 'next/link';
import { AlertTriangle, ExternalLink, Sparkles, X } from 'lucide-react';
import type { GuardrailWarning } from '@/lib/services/entryGuardrails';
import { cn } from '@/lib/utils';

export interface EntryGuardrailsBannerProps {
  warnings: GuardrailWarning[];
  onDismiss?: (id: string) => void;
  /** 1-click switch for vendor coding memory (`unusual_account`). */
  onSwitchAccount?: (accountId: string, accountLabel: string, warning: GuardrailWarning) => void;
  /** Optional in-place entry inspector (e.g. EntryDetailModal); falls back to <Link> when omitted. */
  onInspectEntry?: (entryId: string, href?: string) => void;
  className?: string;
}

export function EntryGuardrailsBanner({
  warnings,
  onDismiss,
  onSwitchAccount,
  onInspectEntry,
  className,
}: EntryGuardrailsBannerProps) {
  if (!warnings || warnings.length === 0) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-entry-guardrails=""
      className={cn('space-y-2 print-hidden', className)}
    >
      {warnings.map((w) => {
        const isInfo = w.severity === 'info';
        const relatedEntryId = w.relatedEntryId ?? w.relatedId;
        const relatedHref = w.relatedHref ?? w.href;
        const suggestedAccountId =
          w.suggestedAccountId ??
          (typeof w.metadata?.suggestedAccountId === 'string' ? w.metadata.suggestedAccountId : undefined);
        const suggestedAccountLabel =
          w.suggestedAccountLabel ??
          (typeof w.metadata?.suggestedAccountLabel === 'string' ? w.metadata.suggestedAccountLabel : undefined);

        return (
          <div
            key={w.id}
            data-guardrail-code={w.code}
            className={cn(
              'flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs',
              isInfo
                ? 'border-electric/30 bg-electric/5 text-navy'
                : 'border-amber-300 bg-amber-50/90 text-amber-950',
            )}
          >
            <div className="flex items-start gap-2 min-w-0 flex-1">
              {isInfo ? (
                <Sparkles className="h-4 w-4 mt-0.5 shrink-0 text-electric" aria-hidden="true" />
              ) : (
                <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-600" aria-hidden="true" />
              )}
              <div className="min-w-0">
                <span className="font-semibold">{w.title}:</span>{' '}
                <span>{w.message}</span>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {w.code === 'duplicate' && relatedEntryId && onInspectEntry ? (
                <button
                  type="button"
                  onClick={() => onInspectEntry(relatedEntryId, relatedHref)}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-400/70 bg-white px-2.5 py-1 text-xs font-semibold text-amber-950 hover:bg-amber-100/80 transition-colors"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" /> Inspect
                </button>
              ) : w.code === 'duplicate' && relatedHref ? (
                <Link
                  href={relatedHref}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-400/70 bg-white px-2.5 py-1 text-xs font-semibold text-amber-950 hover:bg-amber-100/80 transition-colors"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" /> Inspect
                </Link>
              ) : null}

              {w.code === 'unusual_account' && suggestedAccountId && suggestedAccountLabel && onSwitchAccount && (
                <button
                  type="button"
                  onClick={() => onSwitchAccount(suggestedAccountId, suggestedAccountLabel, w)}
                  className="inline-flex items-center gap-1 rounded-md border border-electric/40 bg-white px-2.5 py-1 text-xs font-semibold text-electric hover:bg-electric hover:text-white transition-colors"
                >
                  Switch to {suggestedAccountLabel}
                </button>
              )}

              {onDismiss && (
                <button
                  type="button"
                  aria-label={`Dismiss ${w.title}`}
                  title="Dismiss"
                  onClick={() => onDismiss(w.id)}
                  className={cn(
                    'rounded p-1 transition-colors',
                    isInfo ? 'text-navy/45 hover:bg-electric/10 hover:text-navy' : 'text-amber-700 hover:bg-amber-200/70',
                  )}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default EntryGuardrailsBanner;
