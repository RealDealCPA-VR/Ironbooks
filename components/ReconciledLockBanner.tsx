'use client';
/**
 * Shared reconciled-lock UX components so every transaction form communicates reconciliation
 * constraints and live split-allocation tolerances consistently (matching Write Checks & Deposits).
 */
import * as React from 'react';
import Link from 'next/link';
import { Lock } from 'lucide-react';
import { formatDate } from '@/lib/dates';
import { formatCurrency, Money } from '@/lib/money';

export interface ReconciledLockInfo {
  isReconciled: true;
  statementDate: string;
  glAccountName?: string;
  reconciledAmount?: string;
}

export function ReconciledLockBanner({
  kindLabel,
  info,
  currency,
  lockedFields = 'Date, bank/card account, and total amount',
  allowedGuidance,
  testId,
}: {
  /** e.g. "Reconciled bill payment", "Reconciled sales receipt", "Reconciled transfer". */
  kindLabel: string;
  info: ReconciledLockInfo;
  currency?: string | null;
  lockedFields?: string;
  /** Plain-language explanation of what can still be edited safely. */
  allowedGuidance: React.ReactNode;
  testId?: string;
}) {
  const amt = info.reconciledAmount ? formatCurrency(info.reconciledAmount, currency || undefined) : null;
  return (
    <div
      className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950"
      data-testid={testId ?? 'reconciled-banner'}
    >
      <Lock className="h-4 w-4 mt-0.5 shrink-0 text-amber-700" aria-hidden="true" />
      <div className="space-y-0.5">
        <p className="font-semibold">
          {kindLabel} — statement date {formatDate(info.statementDate)}
          {info.glAccountName || amt ? ` (${[info.glAccountName, amt].filter(Boolean).join(', ')})` : ''}
        </p>
        <p className="text-amber-900/90">
          {lockedFields} are locked until you{' '}
          <Link href="/reconcile" className="font-semibold underline hover:text-amber-950">
            Undo Reconciliation
          </Link>
          . {allowedGuidance}
        </p>
      </div>
    </div>
  );
}

/**
 * Compute remaining allocation against a reconciled total (exact decimal math).
 * Returns `{ remaining: string; mismatch: boolean }` or null if not reconciled.
 */
export function reconciledAllocationDelta(
  reconciledAmount: string | null | undefined,
  currentTotal: string | number,
): { remaining: string; mismatch: boolean } | null {
  if (!reconciledAmount) return null;
  const cur = typeof currentTotal === 'number' ? currentTotal.toFixed(2) : currentTotal;
  const rem = Money.round2(Money.sub(reconciledAmount, cur));
  return { remaining: rem.toFixed(2), mismatch: !rem.isZero() };
}

export function ReconciledAllocationBadge({
  reconciledAmount,
  currentTotal,
  currency,
}: {
  reconciledAmount: string;
  currentTotal: string | number;
  currency?: string | null;
}) {
  const delta = reconciledAllocationDelta(reconciledAmount, currentTotal);
  if (!delta) return null;
  const cur = currency || undefined;
  return (
    <span
      className={`text-xs font-medium px-2.5 py-1 rounded-full ${
        delta.mismatch
          ? 'bg-red-50 text-red-700 border border-red-200'
          : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
      }`}
      data-testid="reconciled-split-status"
    >
      {delta.mismatch
        ? `Reconciled total: ${formatCurrency(reconciledAmount, cur)} — Remaining to allocate: ${formatCurrency(delta.remaining, cur)}`
        : `Matches reconciled total (${formatCurrency(reconciledAmount, cur)})`}
    </span>
  );
}
