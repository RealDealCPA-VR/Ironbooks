'use client';

/**
 * Instant Firm Company Switcher Modal (`Ctrl+Shift+C`) — components/CompanySwitcherModal.tsx
 *
 * Lists every active company file the signed-in user belongs to, with instant search filter,
 * live health badges (unreviewed bank count, open attention count, last reconciled date,
 * closed-through date), per-company accent color dot, and 1-click / Enter switching.
 */
import * as React from 'react';
import Link from 'next/link';
import { AlertCircle, Building2, Check, Landmark, Lock, Search, X } from 'lucide-react';
import { Badge, Spinner, toast } from '@/components/ui';
import { api } from '@/lib/client';
import type { FirmCompanyOverviewRow, FirmOverviewResponse } from '@/lib/services/firmOverview';

export interface CompanySwitcherModalProps {
  open: boolean;
  onClose: () => void;
  currentCompanyId?: string | null;
}

export function CompanySwitcherModal({
  open,
  onClose,
  currentCompanyId,
}: CompanySwitcherModalProps) {
  const [rows, setRows] = React.useState<FirmCompanyOverviewRow[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [activeIdx, setActiveIdx] = React.useState(0);
  const [switchingId, setSwitchingId] = React.useState<string | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setQuery('');
    setActiveIdx(0);
    setLoading(true);

    (async () => {
      try {
        const overview = await api.get<FirmOverviewResponse>('/api/companies/firm-overview').catch(() => null);
        if (!cancelled && overview?.companies) {
          setRows(overview.companies);
          return;
        }
        // Fallback if firm-overview is unavailable (e.g. first run).
        const basic = await api
          .get<Array<{ id: string; name: string; accentColor?: string | null; createdAt?: string; settings?: Record<string, unknown> }>>('/api/companies')
          .catch(() => []);
        if (!cancelled) {
          setRows(
            basic.map((c) => ({
              companyId: c.id,
              name: c.name,
              accentColor: c.accentColor ?? null,
              isActive: c.id === currentCompanyId,
              isAdmin: true,
              unreviewedBankCount: 0,
              uncategorizedBankCount: 0,
              openAttentionCount: 0,
              openClientQuestionsCount: 0,
              lastReconciledDate: null,
              closingDate: typeof c.settings?.closingDate === 'string' ? c.settings.closingDate : null,
              closedThroughDate: typeof c.settings?.closingDate === 'string' ? c.settings.closingDate : null,
              lastOpenedAt: typeof c.settings?.lastOpenedAt === 'string' ? c.settings.lastOpenedAt : null,
              createdAt: c.createdAt ?? '',
            })),
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    const t = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [open, currentCompanyId]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        (r.role ?? '').toLowerCase().includes(q) ||
        (r.closedThroughDate ?? '').includes(q),
    );
  }, [rows, query]);

  React.useEffect(() => {
    setActiveIdx((idx) => Math.min(idx, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  const switchTo = React.useCallback(
    async (company: FirmCompanyOverviewRow) => {
      if (switchingId) return;
      if (company.isActive || company.companyId === currentCompanyId) {
        onClose();
        return;
      }
      setSwitchingId(company.companyId);
      try {
        const res = await fetch('/api/companies/select', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ companyId: company.companyId }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        window.location.reload();
      } catch (err) {
        setSwitchingId(null);
        toast(err instanceof Error ? err.message : 'Could not switch company', 'danger');
      }
    },
    [currentCompanyId, onClose, switchingId],
  );

  React.useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
      } else if (e.key === 'Enter' && filtered[activeIdx]) {
        e.preventDefault();
        void switchTo(filtered[activeIdx]);
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, filtered, activeIdx, onClose, switchTo]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Switch company"
      data-company-switcher-modal=""
      className="print-hidden fixed inset-x-0 bottom-0 top-[var(--titlebar-h)] z-[70] flex items-start justify-center bg-black/40 px-4 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Search header */}
        <div className="flex items-center gap-2.5 border-b border-slate-200 px-4 py-3">
          <Search className="h-4 w-4 text-electric shrink-0" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="Switch company… (type a client or company name)"
            aria-label="Filter companies"
            className="flex-1 rounded bg-transparent text-sm text-navy placeholder:text-navy/40 outline-none focus-visible:ring-2 focus-visible:ring-electric/40"
          />
          <kbd className="hidden sm:inline-block rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-navy/50">
            Ctrl+Shift+C
          </kbd>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close company switcher"
            className="rounded-lg p-1 text-navy/40 hover:bg-slate-100 hover:text-navy"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Company list */}
        <div className="max-h-[55vh] overflow-y-auto p-2">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-navy/50">
              <Spinner className="h-4 w-4 text-electric" /> Loading firm companies…
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-10 text-center text-sm text-navy/50">
              No matching companies found.
            </div>
          ) : (
            <ul role="listbox" aria-label="Companies" className="space-y-1">
              {filtered.map((c, idx) => {
                const selected = idx === activeIdx;
                const isCurrent = Boolean(c.isActive || c.companyId === currentCompanyId);
                return (
                  <li key={c.companyId}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      disabled={switchingId !== null}
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => void switchTo(c)}
                      className={`w-full rounded-xl px-3.5 py-2.5 text-left transition-colors flex items-center justify-between gap-3 ${
                        selected
                          ? 'bg-electric/[0.09] ring-1 ring-electric/30'
                          : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span
                          className="h-3 w-3 rounded-full shrink-0 border border-navy/15"
                          style={{ backgroundColor: c.accentColor || 'rgb(var(--slate-300))' }}
                          aria-hidden="true"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-sm text-navy truncate">{c.name}</span>
                            {isCurrent && (
                              <Badge tone="info">
                                <Check className="h-3 w-3 mr-0.5 inline" /> Active
                              </Badge>
                            )}
                            {switchingId === c.companyId && (
                              <span className="text-xs text-electric font-medium">Switching…</span>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-navy/55">
                            {c.lastReconciledDate ? (
                              <span>Last rec: {c.lastReconciledDate}</span>
                            ) : (
                              <span>Not yet reconciled</span>
                            )}
                            {c.closedThroughDate && (
                              <span className="inline-flex items-center gap-1 text-navy/65">
                                <Lock className="h-3 w-3" aria-hidden="true" />
                                Closed {c.closedThroughDate}
                              </span>
                            )}
                            {c.role && <span className="capitalize text-navy/45">{c.role}</span>}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          title={`${c.unreviewedBankCount} unreviewed bank transactions`}
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
                            c.unreviewedBankCount > 0
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-emerald/15 text-emerald'
                          }`}
                        >
                          <Landmark className="h-3 w-3" aria-hidden="true" />
                          {c.unreviewedBankCount > 0 ? `${c.unreviewedBankCount} bank` : '0 bank'}
                        </span>
                        {(c.openAttentionCount ?? 0) > 0 && (
                          <span
                            title={`${c.openAttentionCount} open attention items`}
                            className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-semibold text-red-700 tabular-nums"
                          >
                            <AlertCircle className="h-3 w-3" aria-hidden="true" />
                            {c.openAttentionCount}
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50/70 px-4 py-2 text-[11px] text-navy/55">
          <span>↑↓ Navigate · Enter Switch · Esc Close</span>
          <Link
            href="/companies"
            onClick={onClose}
            className="inline-flex items-center gap-1 font-semibold text-electric hover:underline"
          >
            <Building2 className="h-3.5 w-3.5" aria-hidden="true" />
            Manage companies &amp; Firm Hub →
          </Link>
        </div>
      </div>
    </div>
  );
}

export default CompanySwitcherModal;
