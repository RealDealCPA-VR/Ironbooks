'use client';
/**
 * The conversion report card (lib/services/conversion/reportCard.ts): Ironbooks against QuickBooks
 * after a conversion. Shown by the Conversion Assistant after Rehearse and after Convert, and by
 * Reports > Conversion Report Card for a saved run.
 *
 *   - the verdict, and each difference in plain words;
 *   - the headline checks (Trial Balance totals, A/R, A/P, each bank and credit card account);
 *   - what is in the books now, and anything a step left out;
 *   - the Trial Balance line by line (`expanded` shows every line, for the printed page).
 */
import * as React from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Badge } from '@/components/ui';
import { formatCurrency } from '@/lib/money';
import type { ReportCard } from '@/lib/services/conversion/reportCard';
import { reportCardChecks, reportCardCountsLine, reportCardVerdict } from '@/lib/services/conversion/reportCardChecks';

const isZero = (v: string) => Number(v) === 0;

export function ReportCardView({
  card,
  rehearsal = false,
  expanded = false,
  formatAmount,
  tableClass = '',
}: {
  card: ReportCard;
  rehearsal?: boolean;
  /** Every Trial Balance line, always open (the Reports page and its printout). */
  expanded?: boolean;
  /** The Reports page passes its Fonts & Numbers format (useReportNumbers); default: currency. */
  formatAmount?: (v: string) => React.ReactNode;
  tableClass?: string;
}) {
  const money = (v: string | null): React.ReactNode => (v === null ? '' : formatAmount ? formatAmount(v) : formatCurrency(v));
  const [onlyDifferent, setOnlyDifferent] = React.useState(false);
  const checks = reportCardChecks(card);
  const tb = card.trialBalance;
  const lines = onlyDifferent ? tb.lines.filter((l) => !isZero(l.difference)) : tb.lines;
  // Entries dated after the card's date (a card saved before 1.8.13 has no such list). They are
  // outside the comparison, so a card with any is never shown as a plain green "matches".
  const later = card.later ?? [];
  const clean = card.matches && later.length === 0;

  const table = (
    <div className="overflow-x-auto">
      <table className={`w-full text-sm ${tableClass}`} aria-label="Trial Balance, line by line">
        <thead>
          <tr className="border-b border-slate-200 text-left text-navy/60">
            <th className="py-1 pr-3 font-medium">QuickBooks line</th>
            <th className="py-1 pr-3 font-medium">Ironbooks account</th>
            <th className="py-1 pr-3 text-right font-medium">QuickBooks</th>
            <th className="py-1 pr-3 text-right font-medium">Ironbooks</th>
            <th className="py-1 text-right font-medium">Difference</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={`${l.label}|${l.account}`} className={`border-b border-slate-100 ${isZero(l.difference) ? '' : 'bg-amber-50'}`}>
              <td className="py-1 pr-3 text-navy">{l.label}</td>
              <td className="py-1 pr-3 text-navy/70">{l.account}</td>
              <td className="py-1 pr-3 text-right tabular-nums">{money(l.quickbooks)}</td>
              <td className="py-1 pr-3 text-right tabular-nums">{money(l.ironbooks)}</td>
              <td className="py-1 text-right tabular-nums font-medium text-amber-800">{isZero(l.difference) ? '' : money(l.difference)}</td>
            </tr>
          ))}
          {lines.length === 0 && (
            <tr>
              <td colSpan={5} className="py-2 text-navy/60">
                No line is different.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <p className="mt-1 text-xs text-navy/50">A credit balance has a minus sign.</p>
    </div>
  );

  return (
    <div className="space-y-4" data-testid="conversion-report-card">
      <div
        role="status"
        className={`flex items-start gap-2 rounded-lg p-3 text-sm ${clean ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900'}`}
      >
        {clean ? <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" /> : <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />}
        <div>
          <p className="font-semibold">{reportCardVerdict(card, { rehearsal })}</p>
          {card.differences.length > 0 && (
            <ul className="mt-1 list-disc pl-5" aria-label="Differences">
              {card.differences.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          )}
          {later.length > 0 && (
            <div data-testid="conversion-later">
              {/* A card that matches has just said so in its verdict; one with differences has not. */}
              <p className="mt-2 font-semibold">
                {card.matches
                  ? `Dated after ${card.asOf}, not compared:`
                  : `${later.length === 1 ? 'One account has' : `${later.length} accounts have`} entries dated after ${card.asOf}. They are not part of this comparison:`}
              </p>
              <ul className="mt-1 list-disc pl-5" aria-label="Entries after the conversion date">
                {later.map((l) => (
                  <li key={l.account}>{l.message}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      <table className={`w-full text-sm ${tableClass}`} aria-label="Checks">
        <thead>
          <tr className="border-b border-slate-200 text-left text-navy/60">
            <th className="py-1 pr-3 font-medium">Check</th>
            <th className="py-1 pr-3 text-right font-medium">QuickBooks</th>
            <th className="py-1 pr-3 text-right font-medium">Ironbooks</th>
            <th className="py-1 font-medium">Result</th>
          </tr>
        </thead>
        <tbody>
          {checks.map((c) => (
            <tr key={c.label} className="border-b border-slate-100">
              <td className="py-1 pr-3 text-navy">{c.label}</td>
              <td className="py-1 pr-3 text-right tabular-nums">{c.quickbooks === null ? (c.quickbooksNote ?? '') : money(c.quickbooks)}</td>
              <td className="py-1 pr-3 text-right tabular-nums">{money(c.ironbooks)}</td>
              <td className="py-1">
                <Badge tone={c.ok ? 'success' : 'warning'}>{c.ok ? 'Matches' : 'Different'}</Badge>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <p className="text-sm text-navy/70">
        <b className="text-navy">In the books{rehearsal ? ' after converting' : ''}:</b> {reportCardCountsLine(card)}.
      </p>

      {card.skipped.length > 0 && (
        <div className="text-sm">
          <p className="font-medium text-navy">Left out or worth a look</p>
          <ul className="mt-1 list-disc pl-5 text-navy/70" aria-label="Left out">
            {card.skipped.map((s, i) => (
              <li key={`${s.step}|${s.name}|${i}`}>
                <b>{s.step}:</b> {s.name ? `${s.name}: ` : ''}
                {s.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {expanded ? (
        <div>
          <h3 className="mb-1 font-semibold text-navy">Trial Balance, line by line</h3>
          {table}
        </div>
      ) : (
        <details className="text-sm" open={tb.differences > 0}>
          <summary className="cursor-pointer font-medium text-electric">Trial Balance, line by line ({tb.lines.length})</summary>
          <label className="mt-2 flex items-center gap-2 text-navy/70">
            <input type="checkbox" checked={onlyDifferent} onChange={(e) => setOnlyDifferent(e.target.checked)} />
            Only the lines that differ
          </label>
          <div className="mt-2">{table}</div>
        </details>
      )}
    </div>
  );
}
