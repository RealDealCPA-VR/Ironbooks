'use client';
/**
 * The Actions cell of a Chart of Accounts row: Register / QuickReport, Reclassify (for active
 * non-control accounts), Edit, and Make Inactive for an active account or Make Active for an
 * inactive one (QB "Make Account Inactive" / "Make Account Active").
 */
import Link from 'next/link';
import { ArrowLeftRight, BookOpen, FileText, Pencil, RotateCcw, Trash2 } from 'lucide-react';

export interface AccountRowActionsProps {
  /** Account name, for the buttons' accessible names. */
  name: string;
  isActive: boolean;
  /** Balance-sheet accounts open their Register; P&L accounts open their QuickReport. */
  registerHref?: string;
  isBalanceSheet?: boolean;
  /** Optional explicit link to Reclassify Transactions for this account (non-control active accounts). */
  reclassifyHref?: string;
  onEdit: () => void;
  onDeactivate: () => void;
  onReactivate: () => void;
  /** True while a change of this account is being saved. */
  busy?: boolean;
}

/** Derive `/accountant/reclassify?accountId=...` for P&L accounts from QuickReport href when not explicitly passed. */
function inferReclassifyHref(registerHref?: string, isBalanceSheet?: boolean): string | null {
  if (!registerHref || isBalanceSheet) return null;
  const qIdx = registerHref.indexOf('?');
  if (qIdx < 0) return null;
  const accountId = new URLSearchParams(registerHref.slice(qIdx + 1)).get('accountId');
  return accountId ? `/accountant/reclassify?accountId=${encodeURIComponent(accountId)}` : null;
}

export default function AccountRowActions({
  name,
  isActive,
  registerHref,
  isBalanceSheet = false,
  reclassifyHref,
  onEdit,
  onDeactivate,
  onReactivate,
  busy,
}: AccountRowActionsProps) {
  const effectiveReclassHref = isActive ? (reclassifyHref ?? inferReclassifyHref(registerHref, isBalanceSheet)) : null;

  return (
    <span className="inline-flex items-center gap-0.5" onDoubleClick={(e) => e.stopPropagation()}>
      {registerHref && (
        <Link
          href={registerHref}
          className="p-1.5 rounded-lg text-navy/40 hover:text-electric hover:bg-electric/10 transition-colors"
          title={isBalanceSheet ? `Use Register for ${name} (Enter / Ctrl+R)` : `QuickReport for ${name} (Enter / Ctrl+Q)`}
          aria-label={isBalanceSheet ? `Open register for ${name}` : `QuickReport for ${name}`}
          onClick={(e) => e.stopPropagation()}
        >
          {isBalanceSheet ? (
            <BookOpen className="h-4 w-4" aria-hidden="true" />
          ) : (
            <FileText className="h-4 w-4" aria-hidden="true" />
          )}
        </Link>
      )}
      {effectiveReclassHref && (
        <Link
          href={effectiveReclassHref}
          className="p-1.5 rounded-lg text-navy/40 hover:text-electric hover:bg-electric/10 transition-colors"
          title={`Reclassify transactions in ${name}`}
          aria-label={`Reclassify ${name}`}
          onClick={(e) => e.stopPropagation()}
        >
          <ArrowLeftRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      )}
      <button
        type="button"
        className="p-1.5 rounded-lg text-navy/40 hover:text-electric hover:bg-electric/10 transition-colors"
        title="Edit account (Ctrl+E)"
        aria-label={`Edit ${name}`}
        onClick={(e) => {
          e.stopPropagation();
          onEdit();
        }}
      >
        <Pencil className="h-4 w-4" aria-hidden="true" />
      </button>
      {isActive ? (
        <button
          type="button"
          className="p-1.5 rounded-lg text-red-400 hover:text-red-600 hover:bg-red-50 transition-colors"
          title="Make account inactive"
          aria-label={`Make ${name} inactive`}
          onClick={(e) => {
            e.stopPropagation();
            onDeactivate();
          }}
          disabled={busy}
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
        </button>
      ) : (
        <button
          type="button"
          className="p-1.5 rounded-lg text-navy/40 hover:text-emerald hover:bg-emerald/10 transition-colors"
          title="Make account active"
          aria-label={`Make ${name} active`}
          onClick={(e) => {
            e.stopPropagation();
            onReactivate();
          }}
          disabled={busy}
        >
          <RotateCcw className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
