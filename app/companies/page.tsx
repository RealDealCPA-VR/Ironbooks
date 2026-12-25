'use client';

/**
 * Firm Multi-Company Hub — /companies
 *
 * Shows every company file the signed-in user belongs to with live health indicators
 * (unreviewed bank count, open attention items, last reconciled date, closed-through date,
 * active company badge), per-company accent color picker, inline rename, archive/restore,
 * and cross-company setup template copy (Chart of Accounts, Bank Rules, Memorized Reports).
 */
import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  Building2,
  Check,
  Copy,
  Landmark,
  LayoutGrid,
  List,
  Lock,
  Palette,
  Pencil,
  Plus,
  X,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Input,
  Label,
  Modal,
  PageHeader,
  PageSkeleton,
  Select,
  Table,
  Td,
  Th,
  Tr,
  toast,
  toastError,
} from '@/components/ui';
import { api } from '@/lib/client';
import { formatDate } from '@/lib/utils';
import { COMPANY_ACCENT_PRESETS } from '@/lib/types/uxSuite';
import { COMPANY_ACCENT_EVENT } from '@/components/AppShell';
import type { FirmCompanyOverviewRow, FirmOverviewResponse } from '@/lib/services/firmOverview';
import type { CopyCompanyTemplateResult } from '@/lib/services/companyTemplateCopy';

interface Company {
  id: string;
  name: string;
  accentColor?: string | null;
  createdAt: string;
  settings?: {
    archived?: boolean;
    archivedAt?: string;
    lastOpenedAt?: string;
    closingDate?: string;
    [key: string]: unknown;
  } | null;
}

interface EnrichedCompany extends Company {
  health?: FirmCompanyOverviewRow;
}

export default function CompaniesPage() {
  const [companies, setCompanies] = useState<Company[]>([]);
  const [overviewMap, setOverviewMap] = useState<Record<string, FirmCompanyOverviewRow>>({});
  const [activeCompanyId, setActiveCompanyId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<'table' | 'cards'>('table');

  // Create new company modal
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);

  // Inline rename state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [renaming, setRenaming] = useState(false);

  // Accent color popover state
  const [accentPickerId, setAccentPickerId] = useState<string | null>(null);
  const [savingAccentId, setSavingAccentId] = useState<string | null>(null);

  // Archive confirm state (typed-name destructive confirm)
  const [archiveTarget, setArchiveTarget] = useState<Company | null>(null);
  const [confirmName, setConfirmName] = useState('');
  const [archiving, setArchiving] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);

  // Cross-company Copy Setup from Template modal
  const [copyOpen, setCopyOpen] = useState(false);
  const [copySourceId, setCopySourceId] = useState('');
  const [copyTargetId, setCopyTargetId] = useState('');
  const [copyCoa, setCopyCoa] = useState(true);
  const [copyRules, setCopyRules] = useState(true);
  const [copyReports, setCopyReports] = useState(true);
  const [copying, setCopying] = useState(false);
  const [copyResult, setCopyResult] = useState<CopyCompanyTemplateResult | null>(null);

  async function load(withArchived = showArchived) {
    setLoading(true);
    try {
      const [list, overview] = await Promise.all([
        api.get<Company[]>(`/api/companies${withArchived ? '?includeArchived=1' : ''}`),
        api.get<FirmOverviewResponse>('/api/companies/firm-overview').catch(() => null),
      ]);
      setCompanies(Array.isArray(list) ? list : []);
      if (overview?.companies) {
        const map: Record<string, FirmCompanyOverviewRow> = {};
        for (const row of overview.companies) map[row.companyId] = row;
        setOverviewMap(map);
        setActiveCompanyId(overview.activeCompanyId);
      } else {
        setOverviewMap({});
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed to load', 'danger');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const archived = useMemo(() => companies.filter((c) => c.settings?.archived), [companies]);

  const visible = useMemo<EnrichedCompany[]>(() => {
    return companies
      .filter((c) => !c.settings?.archived)
      .map((c) => ({ ...c, health: overviewMap[c.id] }))
      .sort((a, b) => {
        const aAct = a.id === activeCompanyId || Boolean(a.health?.isActive);
        const bAct = b.id === activeCompanyId || Boolean(b.health?.isActive);
        if (aAct !== bAct) return aAct ? -1 : 1;
        const ao = a.settings?.lastOpenedAt ?? '';
        const bo = b.settings?.lastOpenedAt ?? '';
        if (ao !== bo) return bo.localeCompare(ao);
        return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
      });
  }, [companies, overviewMap, activeCompanyId]);

  const totals = useMemo(() => {
    let unreviewedBank = 0;
    let attention = 0;
    let withClosingDate = 0;
    for (const c of visible) {
      unreviewedBank += c.health?.unreviewedBankCount ?? 0;
      attention += c.health?.openAttentionCount ?? 0;
      if (c.health?.closedThroughDate || c.settings?.closingDate) withClosingDate += 1;
    }
    return { unreviewedBank, attention, withClosingDate };
  }, [visible]);

  async function create() {
    if (!name.trim()) return;
    setSaving(true);
    try {
      const created = await api.post<{ id: string }>('/api/companies', { name });
      await api.post('/api/companies/select', { companyId: created.id });
      toast('Company created', 'success');
      window.location.href = '/onboarding?new=1';
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed', 'danger');
    } finally {
      setSaving(false);
    }
  }

  async function open_(id: string) {
    try {
      await api.post('/api/companies/select', { companyId: id });
      toast('Switched company', 'success');
      window.location.href = '/dashboard';
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed', 'danger');
    }
  }

  function startRename(c: Company) {
    setEditingId(c.id);
    setEditName(c.name);
  }

  async function saveRename() {
    if (!editingId) return;
    const next = editName.trim();
    if (!next) {
      toast('Company name is required', 'danger');
      return;
    }
    setRenaming(true);
    try {
      await api.patch(`/api/companies/${editingId}`, { name: next });
      toast('Company renamed', 'success');
      setEditingId(null);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Rename failed', 'danger');
    } finally {
      setRenaming(false);
    }
  }

  async function setAccent(company: EnrichedCompany, hex: string | null) {
    setSavingAccentId(company.id);
    try {
      const updated = await api.patch<{ id: string; accentColor: string | null }>(
        `/api/companies/${company.id}/accent`,
        { accentColor: hex },
      );
      setCompanies((prev) =>
        prev.map((c) => (c.id === company.id ? { ...c, accentColor: updated.accentColor } : c)),
      );
      setOverviewMap((prev) =>
        prev[company.id]
          ? { ...prev, [company.id]: { ...prev[company.id], accentColor: updated.accentColor } }
          : prev,
      );
      window.dispatchEvent(
        new CustomEvent(COMPANY_ACCENT_EVENT, {
          detail: { id: company.id, accentColor: updated.accentColor },
        }),
      );
      setAccentPickerId(null);
      toast(updated.accentColor ? 'Company accent color updated.' : 'Company accent color cleared.', 'success');
    } catch (err) {
      toastError(err, 'Could not update accent color.');
    } finally {
      setSavingAccentId(null);
    }
  }

  async function archive() {
    if (!archiveTarget) return;
    if (confirmName.trim() !== archiveTarget.name) {
      toast('Type the company name exactly to confirm', 'danger');
      return;
    }
    setArchiving(true);
    try {
      await api.del(
        `/api/companies/${archiveTarget.id}?confirm=${encodeURIComponent(confirmName.trim())}`,
      );
      toast('Company archived', 'success');
      setArchiveTarget(null);
      setConfirmName('');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Archive failed', 'danger');
    } finally {
      setArchiving(false);
    }
  }

  async function restore(c: Company) {
    setRestoring(c.id);
    try {
      await api.patch(`/api/companies/${c.id}`, { archived: false });
      toast(`${c.name} is back in your company list`, 'success');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Restore failed', 'danger');
    } finally {
      setRestoring(null);
    }
  }

  function toggleArchived() {
    const next = !showArchived;
    setShowArchived(next);
    void load(next);
  }

  function openCopyModal() {
    setCopyResult(null);
    if (visible.length >= 2) {
      setCopySourceId((prev) => prev || visible[0].id);
      setCopyTargetId((prev) => prev || visible[1].id);
    }
    setCopyOpen(true);
  }

  async function runCopyTemplate(e: React.FormEvent) {
    e.preventDefault();
    if (!copySourceId || !copyTargetId || copySourceId === copyTargetId) {
      toast('Select two different companies.', 'danger');
      return;
    }
    if (!copyCoa && !copyRules && !copyReports) {
      toast('Choose at least one setup area to copy.', 'danger');
      return;
    }
    setCopying(true);
    setCopyResult(null);
    try {
      const res = await api.post<CopyCompanyTemplateResult>('/api/companies/copy-template', {
        sourceCompanyId: copySourceId,
        targetCompanyId: copyTargetId,
        chartOfAccounts: copyCoa,
        bankRules: copyRules,
        memorizedReports: copyReports,
      });
      setCopyResult(res);
      toast(
        `Copied ${res.accountsCopied} accounts, ${res.rulesCopied} bank rules, and ${res.reportsCopied} memorized reports.`,
        'success',
      );
    } catch (err) {
      toastError(err, 'Could not copy setup templates.');
    } finally {
      setCopying(false);
    }
  }

  function renderAccentControl(c: EnrichedCompany) {
    const currentHex = c.health?.accentColor ?? c.accentColor ?? null;
    const isOpen = accentPickerId === c.id;
    const isAdmin = c.health ? c.health.isAdmin : true;
    return (
      <div className="relative inline-flex items-center">
        <button
          type="button"
          disabled={!isAdmin || savingAccentId === c.id}
          onClick={() => setAccentPickerId(isOpen ? null : c.id)}
          title={isAdmin ? 'Set company accent color' : 'Only a company Admin can change the accent color'}
          aria-label={`Set accent color for ${c.name}`}
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40"
        >
          {currentHex ? (
            <span
              className="h-3.5 w-3.5 rounded-full border border-black/15"
              style={{ backgroundColor: currentHex }}
            />
          ) : (
            <Palette className="h-3.5 w-3.5 text-navy/45" />
          )}
        </button>
        {isOpen && (
          <div className="absolute right-0 top-8 z-30 w-52 rounded-xl border border-slate-200 bg-white p-2.5 shadow-xl">
            <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-navy/60">
              <span>Top-bar accent color</span>
              <button
                type="button"
                onClick={() => setAccentPickerId(null)}
                aria-label="Close color picker"
                className="text-navy/40 hover:text-navy"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {COMPANY_ACCENT_PRESETS.map((preset) => {
                const chosen = currentHex?.toLowerCase() === preset.hex.toLowerCase();
                return (
                  <button
                    key={preset.id}
                    type="button"
                    title={preset.label}
                    aria-label={preset.label}
                    onClick={() => void setAccent(c, preset.hex)}
                    className={`flex h-8 w-full items-center justify-center rounded-lg border transition-transform hover:scale-105 ${
                      chosen ? 'border-navy ring-2 ring-navy/30' : 'border-black/10'
                    }`}
                    style={{ backgroundColor: preset.hex }}
                  >
                    {chosen && <Check className="h-3.5 w-3.5 text-white" />}
                  </button>
                );
              })}
            </div>
            {currentHex && (
              <button
                type="button"
                onClick={() => void setAccent(c, null)}
                className="mt-2 w-full rounded-md py-1 text-center text-xs text-navy/60 hover:bg-slate-100 hover:text-navy"
              >
                Clear accent color
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Companies"
        icon={Building2}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {visible.length >= 2 && (
              <Button variant="secondary" onClick={openCopyModal}>
                <Copy className="h-4 w-4" /> Copy Setup from Template…
              </Button>
            )}
            <Button variant="secondary" onClick={toggleArchived} aria-pressed={showArchived}>
              <ArchiveRestore className="h-4 w-4" /> {showArchived ? 'Hide archived' : 'Show archived'}
            </Button>
            <Button onClick={() => setOpen(true)}>
              <Plus className="h-4 w-4" /> New Company
            </Button>
          </div>
        }
      />

      {!loading && visible.length > 0 && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div className="grid flex-1 min-w-[260px] grid-cols-2 sm:grid-cols-4 gap-3">
            <Card className="p-3.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Active Companies</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-navy">{visible.length}</div>
            </Card>
            <Card className="p-3.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Unreviewed Bank Txns</div>
              <div className={`mt-1 text-2xl font-bold tabular-nums ${totals.unreviewedBank > 0 ? 'text-amber-600' : 'text-emerald'}`}>
                {totals.unreviewedBank}
              </div>
            </Card>
            <Card className="p-3.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Open Attention Items</div>
              <div className={`mt-1 text-2xl font-bold tabular-nums ${totals.attention > 0 ? 'text-rose-600' : 'text-emerald'}`}>
                {totals.attention}
              </div>
            </Card>
            <Card className="p-3.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">With Closing Date</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-navy">
                {totals.withClosingDate} / {visible.length}
              </div>
            </Card>
          </div>

          <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 self-start">
            <button
              type="button"
              onClick={() => setViewMode('table')}
              aria-pressed={viewMode === 'table'}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold ${
                viewMode === 'table' ? 'bg-electric text-white' : 'text-navy/60 hover:text-navy'
              }`}
            >
              <List className="h-3.5 w-3.5" /> Firm Table
            </button>
            <button
              type="button"
              onClick={() => setViewMode('cards')}
              aria-pressed={viewMode === 'cards'}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold ${
                viewMode === 'cards' ? 'bg-electric text-white' : 'text-navy/60 hover:text-navy'
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" /> Cards
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <PageSkeleton rows={4} />
      ) : visible.length === 0 ? (
        <Card>
          <EmptyState
            icon={Building2}
            title="No companies yet"
            message="Create your first company file to get started."
            action={
              <Button onClick={() => setOpen(true)}>
                <Plus className="h-4 w-4" /> New Company
              </Button>
            }
          />
        </Card>
      ) : viewMode === 'table' ? (
        <Card className="p-0 overflow-visible">
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th>Company</Th>
                  <Th>Bank Review</Th>
                  <Th>Attention</Th>
                  <Th>Last Reconciled</Th>
                  <Th>Closed Through</Th>
                  <Th>Accent</Th>
                  <Th className="text-right">Actions</Th>
                </tr>
              </thead>
              <tbody>
                {visible.map((c) => {
                  const isActive = c.id === activeCompanyId || Boolean(c.health?.isActive);
                  const accent = c.health?.accentColor ?? c.accentColor ?? null;
                  const unreviewed = c.health?.unreviewedBankCount ?? 0;
                  const attention = c.health?.openAttentionCount ?? 0;
                  const closedThrough = c.health?.closedThroughDate ?? c.settings?.closingDate ?? null;
                  const lastRec = c.health?.lastReconciledDate ?? null;

                  return (
                    <Tr key={c.id} className={isActive ? 'bg-electric/[0.04]' : ''}>
                      <Td>
                        <div className="flex items-center gap-2.5 min-w-[220px]">
                          <span
                            className="h-8 w-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: accent || '#cbd5e1' }}
                            aria-hidden="true"
                          />
                          <div className="min-w-0 flex-1">
                            {editingId === c.id ? (
                              <form
                                className="flex items-center gap-1"
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void saveRename();
                                }}
                              >
                                <Input
                                  value={editName}
                                  onChange={(e) => setEditName(e.target.value)}
                                  autoFocus
                                  aria-label="Company name"
                                  className="py-1 text-sm"
                                />
                                <Button type="submit" size="sm" loading={renaming} aria-label="Save name">
                                  <Check className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setEditingId(null)}
                                  aria-label="Cancel rename"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </Button>
                              </form>
                            ) : (
                              <div className="flex items-center gap-1.5">
                                <span className="font-semibold text-navy truncate">{c.name}</span>
                                {isActive && <Badge tone="info">Active</Badge>}
                                <button
                                  type="button"
                                  className="text-navy/35 hover:text-navy p-0.5"
                                  onClick={() => startRename(c)}
                                  title="Rename company"
                                  aria-label={`Rename ${c.name}`}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            )}
                            <div className="text-[11px] text-navy/45">
                              {c.settings?.lastOpenedAt
                                ? `Last opened ${formatDate(c.settings.lastOpenedAt)}`
                                : `Created ${formatDate(c.createdAt)}`}
                              {c.health?.role ? ` · ${c.health.role}` : ''}
                            </div>
                          </div>
                        </div>
                      </Td>
                      <Td>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums ${
                            unreviewed > 0 ? 'bg-amber-100 text-amber-800' : 'bg-emerald/15 text-emerald'
                          }`}
                        >
                          <Landmark className="h-3 w-3" aria-hidden="true" />
                          {unreviewed > 0 ? `${unreviewed} unreviewed` : 'All caught up'}
                        </span>
                      </Td>
                      <Td>
                        {attention > 0 ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2.5 py-0.5 text-xs font-semibold text-rose-700 tabular-nums">
                            <AlertCircle className="h-3 w-3" aria-hidden="true" />
                            {attention} open
                          </span>
                        ) : (
                          <span className="text-xs text-navy/45">None</span>
                        )}
                      </Td>
                      <Td className="text-xs text-navy/70 tabular-nums whitespace-nowrap">
                        {lastRec ?? <span className="text-navy/40">Never</span>}
                      </Td>
                      <Td className="text-xs text-navy/70 tabular-nums whitespace-nowrap">
                        {closedThrough ? (
                          <span className="inline-flex items-center gap-1">
                            <Lock className="h-3 w-3 text-navy/45" aria-hidden="true" />
                            {closedThrough}
                          </span>
                        ) : (
                          <span className="text-navy/40">Open</span>
                        )}
                      </Td>
                      <Td>{renderAccentControl(c)}</Td>
                      <Td className="text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            variant={isActive ? 'primary' : 'secondary'}
                            size="sm"
                            onClick={() => void open_(c.id)}
                          >
                            <Check className="h-3.5 w-3.5" /> Open
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setConfirmName('');
                              setArchiveTarget(c);
                            }}
                            title="Archive company"
                            aria-label={`Archive ${c.name}`}
                          >
                            <Archive className="h-4 w-4" />
                          </Button>
                        </div>
                      </Td>
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
          </div>
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {visible.map((c) => {
            const isActive = c.id === activeCompanyId || Boolean(c.health?.isActive);
            const accent = c.health?.accentColor ?? c.accentColor ?? null;
            const unreviewed = c.health?.unreviewedBankCount ?? 0;
            const attention = c.health?.openAttentionCount ?? 0;
            const closedThrough = c.health?.closedThroughDate ?? c.settings?.closingDate ?? null;
            const lastRec = c.health?.lastReconciledDate ?? null;

            return (
              <Card key={c.id} className="overflow-visible p-0 flex flex-col">
                <div
                  className="h-1.5 w-full rounded-t-2xl"
                  style={{ backgroundColor: accent || '#e2e8f0' }}
                  aria-hidden="true"
                />
                <div className="p-5 flex flex-col gap-3 flex-1">
                  <div className="flex items-start gap-3">
                    <div
                      className="rounded-xl h-10 w-10 shrink-0 flex items-center justify-center"
                      style={{ backgroundColor: accent || '#1d4ed8' }}
                    >
                      <Building2 className="text-white h-5 w-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      {editingId === c.id ? (
                        <form
                          className="flex items-center gap-1"
                          onSubmit={(e) => {
                            e.preventDefault();
                            void saveRename();
                          }}
                        >
                          <Input
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            autoFocus
                            aria-label="Company name"
                          />
                          <Button type="submit" size="sm" loading={renaming} aria-label="Save name">
                            <Check className="h-4 w-4" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setEditingId(null)}
                            aria-label="Cancel rename"
                          >
                            <X className="h-4 w-4" />
                          </Button>
                        </form>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <div className="font-bold text-navy truncate">{c.name}</div>
                          {isActive && <Badge tone="info">Active</Badge>}
                          <button
                            type="button"
                            className="text-navy/40 hover:text-navy p-1"
                            onClick={() => startRename(c)}
                            title="Rename company"
                            aria-label={`Rename ${c.name}`}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                      <div className="text-xs text-navy/40">
                        {c.settings?.lastOpenedAt
                          ? `Last opened ${formatDate(c.settings.lastOpenedAt)}`
                          : `Created ${formatDate(c.createdAt)}`}
                      </div>
                    </div>
                    {renderAccentControl(c)}
                  </div>

                  {/* Live health indicators */}
                  <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-50 border border-slate-100 p-2.5 text-xs">
                    <div>
                      <span className="text-navy/45 block text-[10px] uppercase font-semibold">Bank Review</span>
                      <span className={`font-semibold tabular-nums ${unreviewed > 0 ? 'text-amber-700' : 'text-emerald'}`}>
                        {unreviewed} unreviewed
                      </span>
                    </div>
                    <div>
                      <span className="text-navy/45 block text-[10px] uppercase font-semibold">Attention</span>
                      <span className={`font-semibold tabular-nums ${attention > 0 ? 'text-rose-600' : 'text-navy/70'}`}>
                        {attention} open
                      </span>
                    </div>
                    <div>
                      <span className="text-navy/45 block text-[10px] uppercase font-semibold">Last Reconciled</span>
                      <span className="text-navy/75 tabular-nums">{lastRec ?? 'Never'}</span>
                    </div>
                    <div>
                      <span className="text-navy/45 block text-[10px] uppercase font-semibold">Closed Through</span>
                      <span className="text-navy/75 tabular-nums">{closedThrough ?? 'Open'}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 mt-auto">
                    <Button variant={isActive ? 'primary' : 'secondary'} size="sm" className="flex-1" onClick={() => void open_(c.id)}>
                      <Check className="h-4 w-4" /> Open
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setConfirmName('');
                        setArchiveTarget(c);
                      }}
                      title="Archive company"
                      aria-label={`Archive ${c.name}`}
                    >
                      <Archive className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {showArchived && !loading && (
        <section className="mt-8" aria-labelledby="archived-companies">
          <h2 id="archived-companies" className="mb-3 text-sm font-bold text-navy">
            Archived companies
          </h2>
          {archived.length === 0 ? (
            <p className="text-sm text-navy/50">No archived company files.</p>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">
              {archived.map((c) => (
                <li key={c.id} className="flex items-center gap-3 px-4 py-3">
                  <Archive className="h-4 w-4 text-navy/40" aria-hidden />
                  <span className="flex-1 truncate text-navy">{c.name}</span>
                  <span className="text-xs text-navy/40">
                    {typeof c.settings?.archivedAt === 'string' ? `Archived ${formatDate(c.settings.archivedAt)}` : 'Archived'}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={restoring === c.id}
                    onClick={() => void restore(c)}
                    aria-label={`Restore ${c.name}`}
                  >
                    <ArchiveRestore className="h-4 w-4" /> Restore
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* New Company Modal */}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="New Company"
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="new-company-form" loading={saving}>
              Create
            </Button>
          </>
        }
      >
        <form
          id="new-company-form"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <Label htmlFor="company-name">Company name</Label>
          <Input id="company-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Inc." autoFocus />
          <p className="mt-2 text-xs text-navy/40">A default Chart of Accounts will be created for you.</p>
        </form>
      </Modal>

      {/* Copy Setup from Template Modal */}
      <Modal
        open={copyOpen}
        onClose={() => setCopyOpen(false)}
        title="Copy Setup from Template"
        confirmChanges={false}
        showReturnLink={false}
        footer={
          <>
            <Button variant="secondary" type="button" onClick={() => setCopyOpen(false)} disabled={copying}>
              Close
            </Button>
            <Button
              type="submit"
              form="copy-template-form"
              loading={copying}
              disabled={!copySourceId || !copyTargetId || copySourceId === copyTargetId || (!copyCoa && !copyRules && !copyReports)}
            >
              <Copy className="h-4 w-4" /> Copy selected setup
            </Button>
          </>
        }
      >
        <form id="copy-template-form" onSubmit={runCopyTemplate} className="space-y-4">
          <p className="text-xs text-navy/60">
            Standardize new client files by copying Chart of Accounts, Bank Feed Rules, and Memorized Reports
            from an existing template company. Existing duplicates in the destination are automatically skipped.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label htmlFor="copy-src">Source template company</Label>
              <Select
                id="copy-src"
                value={copySourceId}
                onChange={(e) => {
                  setCopySourceId(e.target.value);
                  setCopyResult(null);
                }}
              >
                <option value="">Choose source…</option>
                {visible.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="copy-tgt">Destination company</Label>
              <Select
                id="copy-tgt"
                value={copyTargetId}
                onChange={(e) => {
                  setCopyTargetId(e.target.value);
                  setCopyResult(null);
                }}
              >
                <option value="">Choose destination…</option>
                {visible
                  .filter((c) => c.id !== copySourceId)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </Select>
            </div>
          </div>

          <fieldset className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
            <legend className="text-xs font-semibold text-navy px-1">Artifacts to copy</legend>
            <label className="flex items-start gap-2 text-sm text-navy cursor-pointer">
              <input type="checkbox" className="mt-1" checked={copyCoa} onChange={(e) => setCopyCoa(e.target.checked)} />
              <span>
                <strong className="font-medium">Chart of Accounts</strong>
                <span className="block text-xs text-navy/55">Copies missing accounts (preserving parent hierarchy &amp; tax lines, skipping matching codes/names).</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm text-navy cursor-pointer">
              <input type="checkbox" className="mt-1" checked={copyRules} onChange={(e) => setCopyRules(e.target.checked)} />
              <span>
                <strong className="font-medium">Bank Feed Rules</strong>
                <span className="block text-xs text-navy/55">Copies active rules and remaps target accounts &amp; classes into the destination company.</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm text-navy cursor-pointer">
              <input type="checkbox" className="mt-1" checked={copyReports} onChange={(e) => setCopyReports(e.target.checked)} />
              <span>
                <strong className="font-medium">Memorized Reports</strong>
                <span className="block text-xs text-navy/55">Copies saved report configurations, remapping account filters cleanly.</span>
              </span>
            </label>
          </fieldset>

          {copyResult && (
            <div className="rounded-xl border border-emerald/30 bg-emerald/10 p-3 text-xs text-emerald space-y-1">
              <div className="font-semibold">Template copy complete:</div>
              <div>
                Copied {copyResult.accountsCopied} accounts, {copyResult.rulesCopied} bank rules, and{' '}
                {copyResult.reportsCopied} memorized reports ({copyResult.skipped.total} skipped as duplicates or unmapped).
              </div>
              {copyResult.skipped.details.length > 0 && (
                <ul className="list-disc list-inside text-amber-800 pt-1">
                  {copyResult.skipped.details.slice(0, 5).map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </form>
      </Modal>

      {/* Archive confirmation dialog */}
      <ConfirmDialog
        open={archiveTarget !== null}
        title="Archive company"
        tone="danger"
        confirmLabel="Archive"
        loading={archiving}
        onClose={() => {
          setArchiveTarget(null);
          setConfirmName('');
        }}
        onConfirm={archive}
        message={
          archiveTarget ? (
            <span className="block space-y-3">
              <span className="block">
                Archiving hides <strong>{archiveTarget.name}</strong> from your company list. Your
                books are preserved and the file can be restored later. To confirm, type the
                company name exactly:
              </span>
              <Input
                value={confirmName}
                onChange={(e) => setConfirmName(e.target.value)}
                placeholder={archiveTarget.name}
                autoFocus
                aria-label="Type the company name to confirm"
              />
            </span>
          ) : null
        }
      />
    </main>
  );
}
