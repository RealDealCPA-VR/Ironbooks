'use client';

/**
 * Bank Review — QB Bank Feeds-style review screen for staged bank transactions.
 *
 * Per-row mode chooser (QB style):
 *  - Add:     categorize into a GL account (posts a NEW journal entry).
 *  - Match:   link to an EXISTING posted journal entry (no new posting) —
 *             ranked candidates with confidence, one-click confirm.
 *  - Exclude: drop the row from the review queue (duplicate / personal).
 *
 * Filters: To Review (unreviewed) / Matched / Excluded.
 * Auto-suggest: when exactly one HIGH-confidence match candidate exists for a
 * row, the row opens in Match mode with that candidate preselected.
 * Matched rows offer Unmatch (voids the entry only if categorize created it).
 *
 * AI (team ai): the local learned categorizer pre-selects an account for rows without a
 * rule suggestion and shows its calibrated confidence; low-confidence rows can "Ask AI"
 * (LLM router, existing accounts only, never auto-posted); "Auto-apply confident" posts
 * rows at/above the company threshold through the normal categorize service.
 *
 * Bank rules (team bankrules): every row shows ONE suggestion with a confidence % and the reason
 * (rule > your history > AI, see /api/bank-transactions/suggestions). Tick rows and "Accept
 * selected", or "Accept all high-confidence (>=90%)" — each line posts through the normal
 * categorize service in its own transaction; failures are listed and skipped. Repeating a choice
 * triggers "Always categorize SHELL OIL as Fuel?" which creates a rule in one click. Rules set to
 * "Add automatically" run when the account is opened.
 *
 * "Create rule" on a line opens the rule editor (components/BankRuleEditor.tsx) filled in from that
 * line: "description or payee contains <the line's text>", money in or out as the line is, and the
 * account picked on the row. The text is there to be shortened ("AMAZON MKTPL" to "AMAZON") before
 * saving. A line a rule already covers offers "Edit rule" for that rule instead.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckCircle,
  ChevronDown,
  CreditCard,
  ExternalLink,
  Inbox,
  Link2,
  Plus,
  RotateCcw,
  Scale,
  Search,
  SlidersHorizontal,
  Sparkles,
  Split,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  AmountInput,
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Label,
  Modal,
  PageHeader,
  Select,
  Spinner,
  Table,
  Td,
  Th,
  Tr,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { usePreferences } from '@/lib/usePreferences';
import { useRangeSelection } from '@/lib/useRangeSelection';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/dates';
import { sourceFormHref } from '@/lib/reports/drilldown';
import { mergePrefills, patternOf } from '@/lib/bankRules/core';
import { isBankAccount, isCreditCardAccount } from '@/lib/accountTypes';
import { subledgerAccountReason } from '@/lib/registerEntryPlan';
import { normalizeRulePayee, recordPayeeCoding } from '@/lib/ruleSuggestion';
import { AccountSelect } from '@/components/AccountSelect';
import { BankRuleDialog, draftFromRule, emptyDraft, type Draft as RuleDraft, type Rule as BankRule } from '@/components/BankRuleEditor';
import { SampleBankLines } from '@/components/SampleBankLines';
import { SplitTemplatePicker } from '@/components/SplitTemplatePicker';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string;
}

interface BankAccount {
  id: string;
  accountId?: string;
  bankName: string;
  accountNumber: string;
  glAccountName: string;
  glAccountCode: string;
  /** p1 fx: account currency (null = home); feed amounts are in it. */
  currency?: string | null;
}

interface BankTransaction {
  id: string;
  date: string;
  description: string | null;
  payee: string | null;
  checkNumber?: string | null;
  trnType?: string | null;
  amount: string;
  matched: boolean;
  matchedEntryId: string | null;
  excluded: boolean;
  suggestedAccountId: string | null;
}

interface MatchCandidate {
  entryId: string;
  entryNumber: number;
  date: string;
  description: string;
  reference: string | null;
  sourceRef: string | null;
  amount: string;
  dateDiffDays: number;
  referenceMatch: boolean;
  confidence: 'high' | 'medium' | 'low';
  score: number;
}

interface AiSuggestion {
  bankTransactionId: string;
  accountId: string | null;
  confidence: number;
  source: 'rule' | 'model' | 'llm' | null;
  autoApplyEligible: boolean;
  reason?: string;
}

interface AiSuggestionsResponse {
  suggestions: AiSuggestion[];
  threshold: number;
  autoApplyEnabled: boolean;
}

/** bankrules: one merged suggestion per line (rule > history > AI) with confidence + reason. */
interface LineSuggestion {
  bankTransactionId: string;
  pattern: string;
  accountId: string | null;
  accountName: string | null;
  classId: string | null;
  payee: string | null;
  memo: string | null;
  splits: { accountId: string; classId?: string | null; percent: string }[] | null;
  confidence: number;
  reason: string;
  source: 'rule' | 'history' | 'ai' | null;
  ruleId: string | null;
  ruleName: string | null;
}

interface RuleOffer {
  pattern: string;
  direction: 'in' | 'out';
  accountId: string;
  accountName: string;
  count: number;
  question: string;
}

/** A rule saved (or moved to the new account) when a payee was categorized (bankRules.learnRuleFromChoice). */
interface LearnedRule {
  action: 'created' | 'updated';
  ruleId: string;
  name: string;
  pattern: string;
  accountName: string;
}

interface BulkResult {
  accepted: { bankTransactionId: string }[];
  failed: { bankTransactionId: string; reason: string }[];
  offers: RuleOffer[];
  learnedRules?: LearnedRule[];
}

/** "Rule saved: future SHELL OIL lines will suggest Fuel." */
function learnedRuleMessage(r: LearnedRule): string {
  return r.action === 'created'
    ? `Rule saved: future ${r.pattern} lines will suggest ${r.accountName}.`
    : `Rule updated: future ${r.pattern} lines will now suggest ${r.accountName}.`;
}

interface ClassRow {
  id: string;
  name: string;
  isActive?: boolean;
}

interface VendorRow {
  id: string;
  displayName: string;
  isActive?: boolean;
}

interface OtherNameRow {
  id: string;
  name: string;
  isActive?: boolean;
}

interface ManualSplitDraftLine {
  accountId: string;
  amount: string;
  classId: string;
  memo: string;
}

type ReviewTab = 'unreviewed' | 'matched' | 'excluded';
type RowMode = 'add' | 'match';

// ---------------------------------------------------------------------------
// Small bits
// ---------------------------------------------------------------------------

function ConfidenceBadge({ c }: { c: MatchCandidate }) {
  const tone = c.confidence === 'high' ? 'success' : c.confidence === 'medium' ? 'info' : 'neutral';
  return (
    <Badge tone={tone}>
      {c.referenceMatch ? `Ref ${c.reference} · ` : ''}
      {c.confidence} ({c.score})
    </Badge>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function BankReviewPage() {
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  const [allAccounts, setAllAccounts] = useState<Account[]>([]);
  // Find-as-you-type account choices for each line (type a name or number, then Tab).
  const accountChoices = useMemo(
    () => allAccounts.map((a) => ({ id: a.id, label: `${a.code} — ${a.name}`, terms: [a.code, a.name] })),
    [allAccounts],
  );
  const [selectedBankAccountId, setSelectedBankAccountId] = useState('');
  const [transactions, setTransactions] = useState<BankTransaction[]>([]);
  const [tab, setTab] = useState<ReviewTab>('unreviewed');
  // ?tab=matched (the Home AI card's "undo with Unmatch" link) opens that tab, after the first render.
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t === 'matched' || t === 'excluded') setTab(t);
  }, []);

  // Per-row state
  const [rowAccountId, setRowAccountId] = useState<Record<string, string>>({});
  // Rows whose account / class picker the user set by hand: suggestions never overwrite those.
  const touchedAccount = useRef<Set<string>>(new Set());
  const touchedClass = useRef<Set<string>>(new Set());
  const [rowMode, setRowMode] = useState<Record<string, RowMode>>({});
  // Rows where the user clicked "Add" themself although a match was offered: only those may be
  // added by "Accept selected" when they look like a transaction already in the books.
  const choseAdd = useRef<Set<string>>(new Set());
  const [rowCandidates, setRowCandidates] = useState<Record<string, MatchCandidate[]>>({});
  const [rowCandidateId, setRowCandidateId] = useState<Record<string, string>>({});

  const [loadingBankAccounts, setLoadingBankAccounts] = useState(true);
  const [loadingTxns, setLoadingTxns] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkRunning, setBulkRunning] = useState(false);

  // AI suggestions (learned categorizer / LLM second opinion)
  const [aiSugg, setAiSugg] = useState<Record<string, AiSuggestion>>({});
  const [aiMeta, setAiMeta] = useState<{ threshold: number; autoApplyEnabled: boolean }>({
    threshold: 0.95,
    autoApplyEnabled: false,
  });
  const [askingId, setAskingId] = useState<string | null>(null);
  // bankrules: merged suggestions, selection for bulk accept, learning offers, classes.
  const [sugg, setSugg] = useState<Record<string, LineSuggestion>>({});
  const [highConfidence, setHighConfidence] = useState(90);
  const [offers, setOffers] = useState<RuleOffer[]>([]);
  const [bulkFailures, setBulkFailures] = useState<BulkResult['failed']>([]);
  // Search, filter, sort, expandable row details, More menu, and sticky bulk-edit bar state.
  const [searchText, setSearchText] = useState('');
  const [dirFilter, setDirFilter] = useState<'all' | 'out' | 'in'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'needs_account' | 'suggested' | 'match_found'>('all');
  const [sortBy, setSortBy] = useState<'date' | 'payee' | 'amount'>('date');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const [bulkAccountId, setBulkAccountId] = useState('');
  const [bulkPayeeRef, setBulkPayeeRef] = useState('');
  const [bulkClassId, setBulkClassId] = useState('');
  /** The rule editor opened from a line: a new rule filled in from it, or the rule that covers it. */
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);
  const [openingRuleFor, setOpeningRuleFor] = useState<string | null>(null);
  const [classList, setClassList] = useState<ClassRow[]>([]);
  const [vendorsList, setVendorsList] = useState<VendorRow[]>([]);
  const [otherNamesList, setOtherNamesList] = useState<OtherNameRow[]>([]);
  // Optional per-row payee link ("vendor:<id>" | "other:<id>"), memo override, and check/ref #.
  const [rowPayeeRef, setRowPayeeRef] = useState<Record<string, string>>({});
  const [rowMemo, setRowMemo] = useState<Record<string, string>>({});
  const [rowReference, setRowReference] = useState<Record<string, string>>({});
  // Split modal state for splitting a bank feed line across multiple accounts.
  const [splitTxn, setSplitTxn] = useState<BankTransaction | null>(null);
  const [splitLinesDraft, setSplitLinesDraft] = useState<ManualSplitDraftLine[]>([]);
  const [splitPayeeRef, setSplitPayeeRef] = useState('');
  const [splitMemo, setSplitMemo] = useState('');
  const [splitSubmitting, setSplitSubmitting] = useState(false);
  // A1: "Use class tracking" off hides the Class picker (unless a class is already chosen).
  const classOn = usePreferences().company.classTrackingEnabled;
  const [rowClassId, setRowClassId] = useState<Record<string, string>>({});
  const [askingAll, setAskingAll] = useState(false);
  // p1 fx: exchange rate for adding feed lines of a foreign-currency account (blank = list rate).
  const [fxRate, setFxRate] = useState('');
  const feedCurrency = bankAccounts.find((b) => b.id === selectedBankAccountId)?.currency ?? null;

  // ------------------------------------------------------------------
  // Derived: tab partitioning, search/filter/sort, Shift+Click range selection
  // ------------------------------------------------------------------

  const unreviewedRows = useMemo(() => transactions.filter((t) => !t.matched && !t.excluded), [transactions]);
  const unreviewedIds = useMemo(() => new Set(unreviewedRows.map((t) => t.id)), [unreviewedRows]);
  const highCount = useMemo(
    () => unreviewedRows.filter((t) => !!sugg[t.id]?.accountId && (sugg[t.id]?.confidence ?? 0) >= highConfidence).length,
    [unreviewedRows, sugg, highConfidence],
  );
  const matchedRows = useMemo(() => transactions.filter((t) => t.matched), [transactions]);
  const excludedRows = useMemo(() => transactions.filter((t) => t.excluded && !t.matched), [transactions]);

  const tabBaseRows = tab === 'unreviewed' ? unreviewedRows : tab === 'matched' ? matchedRows : excludedRows;

  const visible = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    let list = tabBaseRows.filter((t) => {
      const amt = parseFloat(t.amount) || 0;
      if (dirFilter === 'in' && amt < 0) return false;
      if (dirFilter === 'out' && amt >= 0) return false;
      if (tab === 'unreviewed' && statusFilter !== 'all') {
        const candidates = rowCandidates[t.id] ?? [];
        const hasHighMatch = candidates.filter((c) => c.confidence === 'high').length === 1;
        const hasSugg = Boolean(sugg[t.id]?.accountId || aiSugg[t.id]?.accountId);
        const hasAcct = Boolean(rowAccountId[t.id]);
        if (statusFilter === 'match_found' && !hasHighMatch) return false;
        if (statusFilter === 'suggested' && (!hasSugg || hasHighMatch)) return false;
        if (statusFilter === 'needs_account' && (hasAcct || hasHighMatch)) return false;
      }
      if (!q) return true;
      return (
        (t.payee ?? '').toLowerCase().includes(q) ||
        (t.description ?? '').toLowerCase().includes(q) ||
        (t.checkNumber ?? '').toLowerCase().includes(q) ||
        (rowMemo[t.id] ?? '').toLowerCase().includes(q) ||
        String(t.amount).includes(q) ||
        formatDate(t.date).toLowerCase().includes(q)
      );
    });
    const mult = sortDir === 'asc' ? 1 : -1;
    list = [...list].sort((a, b) => {
      if (sortBy === 'payee') {
        const pa = (a.payee || a.description || '').toLowerCase();
        const pb = (b.payee || b.description || '').toLowerCase();
        return mult * (pa.localeCompare(pb) || String(a.date).localeCompare(String(b.date)));
      }
      if (sortBy === 'amount') {
        return mult * ((Math.abs(parseFloat(a.amount) || 0) - Math.abs(parseFloat(b.amount) || 0)) || String(a.date).localeCompare(String(b.date)));
      }
      return mult * (String(a.date).localeCompare(String(b.date)) || a.id.localeCompare(b.id));
    });
    return list;
  }, [tabBaseRows, searchText, dirFilter, statusFilter, tab, rowCandidates, sugg, aiSugg, rowAccountId, rowMemo, sortBy, sortDir]);

  const visibleIds = useMemo(() => visible.map((t) => t.id), [visible]);
  const rangeSel = useRangeSelection(visibleIds);
  const selected = rangeSel.selected;
  const setSelected = rangeSel.setSelected;
  const selectedCount = rangeSel.visibleSelectedCount;
  const allSelected = rangeSel.allSelected;

  // Clear selection when switching tabs so selected IDs never leak across tabs.
  useEffect(() => {
    rangeSel.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  // Close More actions dropdown on outside click / Escape.
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) setMoreMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [moreMenuOpen]);

  // ------------------------------------------------------------------
  // Data fetching
  // ------------------------------------------------------------------

  // The account whose lines are (or are about to be) on the screen. Each load below is made of
  // several requests: an answer that arrives after the person switched to another account is for
  // the account they left, and is dropped. It used to land on top of the new account's rows.
  const shownAccount = useRef('');
  shownAccount.current = selectedBankAccountId;
  const leftBehind = (bankAccountId: string) => bankAccountId !== shownAccount.current;

  const fetchBankAccounts = useCallback(async () => {
    setLoadingBankAccounts(true);
    try {
      const data = await api.get<BankAccount[]>('/api/bank-accounts');
      setBankAccounts(data);
      const wanted = new URLSearchParams(window.location.search).get('bankAccountId');
      setSelectedBankAccountId((prev) => prev || data.find((b) => b.id === wanted)?.id || data[0]?.id || '');
    } catch {
      toast('Failed to load bank accounts.', 'danger');
    } finally {
      setLoadingBankAccounts(false);
    }
  }, []);

  const fetchAccounts = useCallback(async () => {
    try {
      const data = await api.get<Account[]>('/api/accounts');
      setAllAccounts(data);
    } catch {
      toast('Failed to load GL accounts.', 'danger');
    }
  }, []);

  const fetchSuggestions = useCallback(async (bankAccountId: string, ai = false) => {
    try {
      const res = await api.get<{ suggestions: LineSuggestion[]; highConfidence: number }>(
        `/api/bank-transactions/suggestions?bankAccountId=${bankAccountId}${ai ? '&ai=1' : ''}`,
      );
      if (leftBehind(bankAccountId)) return;
      const map: Record<string, LineSuggestion> = {};
      // null = the server has nothing for this row (any older pre-fill on an untouched row goes).
      const accts: Record<string, string | null> = {};
      const cls: Record<string, string | null> = {};
      for (const sg of res.suggestions) {
        map[sg.bankTransactionId] = sg;
        if (!sg.accountId) accts[sg.bankTransactionId] = null;
        else if (sg.source === 'rule' || sg.confidence >= 40) accts[sg.bankTransactionId] = sg.accountId;
        cls[sg.bankTransactionId] = sg.classId ?? null;
      }
      setSugg(map);
      setHighConfidence(res.highConfidence);
      // The latest suggestion (rules as they are now) drives every row the user has not touched;
      // an explicit AI re-ask may also update rows the user picked.
      setRowAccountId((prev) => mergePrefills(prev, accts, touchedAccount.current, { overrideTouched: ai }));
      setRowClassId((prev) => mergePrefills(prev, cls, touchedClass.current));
    } catch {
      setSugg({});
    }
  }, []);

  const fetchTransactions = useCallback(async (bankAccountId: string) => {
    if (!bankAccountId) return;
    setLoadingTxns(true);
    try {
      const data = await api.get<BankTransaction[]>(
        `/api/bank-transactions?bankAccountId=${bankAccountId}&filter=all`,
      );
      if (leftBehind(bankAccountId)) return;
      setTransactions(data);

      // No pre-fill from txn.suggestedAccountId: it was written at import time and may come from a
      // rule switched off since. The merged suggestions below re-check the live rules.
      setSelected(new Set());

      // bankrules: merged rule / history / AI suggestion with confidence for every row.
      await fetchSuggestions(bankAccountId);
      if (leftBehind(bankAccountId)) return;

      // Learned-categorizer suggestions (best-effort — the page works without them).
      try {
        const ai = await api.get<AiSuggestionsResponse>(
          `/api/ai/bank-suggestions?bankAccountId=${bankAccountId}`,
        );
        if (leftBehind(bankAccountId)) return;
        const map: Record<string, AiSuggestion> = {};
        const aiAccounts: Record<string, string> = {};
        for (const sg of ai.suggestions) {
          map[sg.bankTransactionId] = sg;
          if (sg.source === 'model' && sg.accountId && sg.confidence >= 0.4) {
            aiAccounts[sg.bankTransactionId] = sg.accountId;
          }
        }
        setAiSugg(map);
        setAiMeta({ threshold: ai.threshold, autoApplyEnabled: ai.autoApplyEnabled });
        setRowAccountId((prev) => ({ ...aiAccounts, ...prev }));
      } catch {
        setAiSugg({});
      }

      // Match candidates for every unreviewed row in ONE request (one request per row used to take
      // minutes after a first import of a year of bank history).
      const unreviewed = data.filter((t) => !t.matched && !t.excluded);
      const all = await api
        .get<{ matches: Record<string, MatchCandidate[]> }>(`/api/bank-transactions/matches?bankAccountId=${bankAccountId}`)
        .then((r) => r.matches)
        .catch(() => ({}) as Record<string, MatchCandidate[]>);
      if (leftBehind(bankAccountId)) return;
      const results = unreviewed.map((t) => [t.id, all[t.id] ?? []] as const);

      const candMap: Record<string, MatchCandidate[]> = {};
      const modeMap: Record<string, RowMode> = {};
      const candSel: Record<string, string> = {};
      for (const [id, candidates] of results) {
        candMap[id] = candidates;
        const high = candidates.filter((c) => c.confidence === 'high');
        if (high.length === 1) {
          // Auto-suggest: exactly one high-confidence match → preselect Match.
          modeMap[id] = 'match';
          candSel[id] = high[0].entryId;
        } else {
          modeMap[id] = 'add';
          if (candidates.length > 0) candSel[id] = candidates[0].entryId;
        }
      }
      setRowCandidates(candMap);
      choseAdd.current = new Set();
      setRowMode(modeMap);
      setRowCandidateId(candSel);
    } catch {
      if (!leftBehind(bankAccountId)) toast('Failed to load transactions.', 'danger');
    } finally {
      // The newer load (for the account now shown) turns its own spinner off.
      if (!leftBehind(bankAccountId)) setLoadingTxns(false);
    }
  }, [fetchSuggestions]);

  const fetchOffers = useCallback(async () => {
    try {
      const res = await api.get<{ offers: RuleOffer[] }>('/api/bank-rules/offers');
      setOffers(res.offers);
    } catch {
      setOffers([]);
    }
  }, []);

  useEffect(() => {
    fetchBankAccounts();
    fetchAccounts();
    fetchOffers();
    api
      .get<ClassRow[]>('/api/classes')
      .then((rows) => setClassList(rows.filter((c) => c.isActive !== false)))
      .catch(() => setClassList([]));
    api
      .get<VendorRow[]>('/api/vendors')
      .then((rows) => setVendorsList(rows.filter((v) => v.isActive !== false)))
      .catch(() => setVendorsList([]));
    api
      .get<OtherNameRow[]>('/api/lists/other-names')
      .then((rows) => setOtherNamesList(rows.filter((o) => o.isActive !== false)))
      .catch(() => setOtherNamesList([]));
  }, [fetchBankAccounts, fetchAccounts, fetchOffers]);

  useEffect(() => {
    if (!selectedBankAccountId) return;
    let cancelled = false;
    (async () => {
      // bankrules: rules set to "Add automatically" run when the account is opened.
      try {
        const auto = await api.post<{ applied: unknown[]; skipped: unknown[] }>('/api/bank-rules/run', {
          bankAccountId: selectedBankAccountId,
        });
        if (!cancelled && auto.applied.length > 0) {
          toast(
            `Your rules added ${auto.applied.length} transaction(s) automatically` +
              (auto.skipped.length ? ` (${auto.skipped.length} could not be added)` : '') +
              '. See Matched / Added.',
            'success',
          );
        }
      } catch {
        // Read-only users or nothing to run — review continues normally.
      }
      if (!cancelled) await fetchTransactions(selectedBankAccountId);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedBankAccountId, fetchTransactions]);

  // ------------------------------------------------------------------
  // Handlers
  // ------------------------------------------------------------------

  /**
   * Run a one-row action, then refresh only that row from the server's answer (the whole feed
   * history, its suggestions and every row's match candidates used to be reloaded after each
   * click). `fn` returns the updated row; null falls back to a full reload.
   */
  async function withBusy(id: string, fn: () => Promise<Partial<BankTransaction> | null>) {
    setBusyId(id);
    try {
      const row = await fn();
      if (row && row.id === id) await applyRowUpdate(row as BankTransaction);
      else await fetchTransactions(selectedBankAccountId);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Action failed.', 'danger');
    } finally {
      setBusyId(null);
    }
  }

  /** One row changed (added, matched, excluded, restored): update it and the candidate lists. */
  async function applyRowUpdate(row: BankTransaction) {
    setTransactions((prev) => prev.map((t) => (t.id === row.id ? { ...t, ...row } : t)));
    setSelected((prev) => {
      if (!prev.has(row.id)) return prev;
      const next = new Set(prev);
      next.delete(row.id);
      return next;
    });
    const reviewed = row.matched || row.excluded;
    const taken = row.matched ? row.matchedEntryId : null;
    let restoredCandidates: MatchCandidate[] | null = null;
    if (!reviewed) {
      // Back in the review queue: its own match candidates (one request for this row only).
      restoredCandidates = await api
        .get<MatchCandidate[]>(`/api/bank-transactions/${row.id}/matches`)
        .catch(() => [] as MatchCandidate[]);
    }
    // A transaction now matched to an entry can't be offered to the other rows any more.
    const prune = (list: MatchCandidate[] | undefined) => (taken ? (list ?? []).filter((c) => c.entryId !== taken) : (list ?? []));
    setRowCandidates((prev) => {
      const next: Record<string, MatchCandidate[]> = {};
      for (const [k, v] of Object.entries(prev)) if (k !== row.id) next[k] = prune(v);
      if (restoredCandidates) next[row.id] = restoredCandidates;
      return next;
    });
    setRowCandidateId((prev) => {
      const next = { ...prev };
      if (taken) {
        for (const [k, v] of Object.entries(next)) if (v === taken) delete next[k];
      }
      delete next[row.id];
      if (restoredCandidates && restoredCandidates.length > 0) next[row.id] = restoredCandidates[0].entryId;
      return next;
    });
    if (restoredCandidates) {
      const high = restoredCandidates.filter((c) => c.confidence === 'high');
      setRowMode((prev) => ({ ...prev, [row.id]: high.length === 1 ? 'match' : 'add' }));
      if (high.length === 1) setRowCandidateId((prev) => ({ ...prev, [row.id]: high[0].entryId }));
    }
  }

  function parsePayeeRef(ref: string | undefined): { vendorId?: string; otherNameId?: string } {
    if (!ref) return {};
    if (ref.startsWith('vendor:')) return { vendorId: ref.slice('vendor:'.length) };
    if (ref.startsWith('other:')) return { otherNameId: ref.slice('other:'.length) };
    return {};
  }

  function resolvePayeeLabel(txn: BankTransaction, payeeRefStr: string | undefined): string {
    if (payeeRefStr?.startsWith('vendor:')) {
      const id = payeeRefStr.slice('vendor:'.length);
      const found = vendorsList.find((v) => v.id === id);
      if (found?.displayName) return found.displayName;
    } else if (payeeRefStr?.startsWith('other:')) {
      const id = payeeRefStr.slice('other:'.length);
      const found = otherNamesList.find((o) => o.id === id);
      if (found?.name) return found.name;
    }
    return (txn.payee || txn.description || '').trim();
  }

  function formatAcctLabel(accountId: string): string {
    const a = allAccounts.find((x) => x.id === accountId);
    if (!a) return '';
    return a.code ? `${a.code} · ${a.name}` : a.name;
  }

  /** Subledger / bank / card / non-posting control accounts cannot be bank-rule targets. */
  function isControlRuleAccount(accountId: string): boolean {
    const a = allAccounts.find((x) => x.id === accountId);
    if (!a) return true;
    if (subledgerAccountReason(a)) return true;
    if (isBankAccount(a) || isCreditCardAccount(a)) return true;
    if (
      a.subtype &&
      ['accounts_receivable', 'accounts_payable', 'checking', 'savings', 'credit_card', 'inventory', 'undeposited_funds', 'non_posting'].includes(
        a.subtype,
      )
    ) {
      return true;
    }
    if (['1050', '1200', '1250', '1300', '2000', '2050', '2100', '2200', '2300'].includes(a.code)) {
      return true;
    }
    return bankAccounts.some((b) => b.accountId === a.id || (b.glAccountCode && b.glAccountCode === a.code));
  }

  const handleAdd = (txn: BankTransaction) => {
    const accountId = rowAccountId[txn.id];
    if (!accountId) {
      toast('Select an account first.', 'danger');
      return;
    }
    const sg = sugg[txn.id];
    const keepsSuggestion = !!sg && sg.accountId === accountId;
    const classId = rowClassId[txn.id] || null;
    const entity = parsePayeeRef(rowPayeeRef[txn.id]);
    const typedMemo = rowMemo[txn.id]?.trim() || null;
    const typedRef = (rowReference[txn.id] ?? txn.checkNumber ?? '').trim() || null;
    withBusy(txn.id, async () => {
      const res = await api.post<{ transaction?: BankTransaction; ruleOffer: RuleOffer | null; learnedRule?: LearnedRule | null }>('/api/bank-transactions/categorize', {
        bankTransactionId: txn.id,
        accountId,
        ...entity,
        ...(classId ? { classId } : {}),
        ...(typedRef ? { reference: typedRef } : {}),
        // bankrules: keep the suggestion's payee / memo / split when the user kept its account.
        ...(!entity.vendorId && !entity.otherNameId && keepsSuggestion && sg.payee ? { payee: sg.payee } : {}),
        ...(typedMemo ? { memo: typedMemo } : keepsSuggestion && sg.memo ? { memo: sg.memo } : {}),
        // The row class is the default for split lines that have no class of their own.
        ...(keepsSuggestion && sg.splits ? { splits: sg.splits } : {}),
        // p1 fx: a foreign-currency account posts at the stated rate (blank = currency list rate).
        ...(feedCurrency && fxRate.trim() ? { exchangeRate: fxRate.trim() } : {}),
      });
      toast('Transaction added to register.', 'success');
      if (res?.learnedRule) {
        toast(learnedRuleMessage(res.learnedRule), 'info');
        // The other lines from this payee in the queue take the new rule's suggestion now.
        void fetchSuggestions(selectedBankAccountId);
      } else if (!res?.ruleOffer && !sg?.ruleId) {
        const acctLabel = formatAcctLabel(accountId);
        const payeeText = resolvePayeeLabel(txn, rowPayeeRef[txn.id]);
        if (payeeText && acctLabel) {
          recordPayeeCoding({
            payee: payeeText,
            accountId,
            accountLabel: acctLabel,
            classId,
            direction: Number(txn.amount) > 0 ? 'in' : 'out',
            isControlAccount: isControlRuleAccount(accountId),
          });
        }
      }
      if (res?.ruleOffer) {
        const offer = res.ruleOffer;
        setOffers((prev) => [offer, ...prev.filter((o) => !(o.pattern === offer.pattern && o.direction === offer.direction))]);
      }
      return res?.transaction ?? null;
    });
  };

  function openSplitModal(txn: BankTransaction) {
    const abs = Math.abs(parseFloat(txn.amount) || 0);
    const firstAcct = rowAccountId[txn.id] ?? '';
    const firstClass = rowClassId[txn.id] ?? '';
    setSplitTxn(txn);
    setSplitPayeeRef(rowPayeeRef[txn.id] ?? '');
    setSplitMemo(rowMemo[txn.id] ?? txn.description ?? '');
    setSplitLinesDraft([
      { accountId: firstAcct, amount: abs > 0 ? abs.toFixed(2) : '', classId: firstClass, memo: '' },
      { accountId: '', amount: '', classId: '', memo: '' },
    ]);
  }

  async function submitSplit() {
    if (!splitTxn) return;
    const targetCents = Math.round(Math.abs(parseFloat(splitTxn.amount) || 0) * 100);
    const cleaned = splitLinesDraft
      .map((l) => ({
        accountId: l.accountId,
        amount: l.amount.trim(),
        cents: Math.round((parseFloat(l.amount) || 0) * 100),
        classId: l.classId || null,
        memo: l.memo.trim() || null,
      }))
      .filter((l) => l.accountId || l.cents > 0);
    if (cleaned.length < 2) {
      toast('Enter at least two split lines.', 'danger');
      return;
    }
    if (cleaned.some((l) => !l.accountId || l.cents <= 0)) {
      toast('Each split line needs an account and an amount greater than zero.', 'danger');
      return;
    }
    const sumCents = cleaned.reduce((s, l) => s + l.cents, 0);
    if (sumCents !== targetCents) {
      toast(
        `Split total (${formatCurrency(sumCents / 100, feedCurrency ?? undefined)}) must equal ${formatCurrency(targetCents / 100, feedCurrency ?? undefined)}.`,
        'danger',
      );
      return;
    }
    const entity = parsePayeeRef(splitPayeeRef);
    const splitRef = (rowReference[splitTxn.id] ?? splitTxn.checkNumber ?? '').trim() || null;
    setSplitSubmitting(true);
    try {
      const res = await api.post<{ transaction?: BankTransaction }>('/api/bank-transactions/categorize', {
        bankTransactionId: splitTxn.id,
        ...entity,
        ...(splitRef ? { reference: splitRef } : {}),
        ...(splitMemo.trim() ? { memo: splitMemo.trim() } : {}),
        splitLines: cleaned.map((l) => ({
          accountId: l.accountId,
          amount: (l.cents / 100).toFixed(2),
          ...(l.classId ? { classId: l.classId } : {}),
          ...(l.memo ? { memo: l.memo } : {}),
        })),
        ...(feedCurrency && fxRate.trim() ? { exchangeRate: fxRate.trim() } : {}),
      });
      toast('Split transaction added to register.', 'success');
      const updatedRow = res?.transaction ?? null;
      setSplitTxn(null);
      if (updatedRow && updatedRow.id === splitTxn.id) await applyRowUpdate(updatedRow);
      else await fetchTransactions(selectedBankAccountId);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to add split transaction.', 'danger');
    } finally {
      setSplitSubmitting(false);
    }
  }

  /**
   * "Create rule" / "Edit rule" on a line. A line a rule already covers opens that rule; any other
   * opens a new rule filled in from the line, ready for its text to be shortened.
   */
  async function openRuleFor(txn: BankTransaction) {
    const sg = sugg[txn.id];
    if (sg?.ruleId) {
      setOpeningRuleFor(txn.id);
      try {
        setRuleDraft(draftFromRule(await api.get<BankRule>(`/api/bank-rules/${sg.ruleId}`)));
      } catch (err) {
        toast(err instanceof ApiError ? err.message : 'Could not open the rule.', 'danger');
      } finally {
        setOpeningRuleFor(null);
      }
      return;
    }
    const text = sg?.pattern || patternOf(txn) || (txn.payee || txn.description || '').trim();
    setRuleDraft({
      ...emptyDraft(),
      name: text,
      conditions: [{ field: 'any', operator: 'contains', value: text }],
      direction: Number(txn.amount) > 0 ? 'in' : 'out',
      setAccountId: rowAccountId[txn.id] ?? '',
      setClassId: rowClassId[txn.id] ?? '',
    });
  }

  const handleMatch = (txn: BankTransaction) => {
    const journalEntryId = rowCandidateId[txn.id];
    if (!journalEntryId) {
      toast('Select a match candidate first.', 'danger');
      return;
    }
    withBusy(txn.id, async () => {
      const res = await api.post<{ transaction?: BankTransaction }>('/api/bank-transactions/match', {
        bankTransactionId: txn.id,
        journalEntryId,
      });
      toast('Matched to existing transaction — nothing new was posted.', 'success');
      return res?.transaction ?? null;
    });
  };

  const handleExclude = (txn: BankTransaction) =>
    withBusy(txn.id, async () => {
      const row = await api.post<BankTransaction>('/api/bank-transactions/exclude', { bankTransactionId: txn.id });
      toast('Transaction excluded from review.', 'success');
      return row ?? null;
    });

  const handleRestore = (txn: BankTransaction) =>
    withBusy(txn.id, async () => {
      const row = await api.post<BankTransaction>('/api/bank-transactions/exclude', {
        bankTransactionId: txn.id,
        restore: true,
      });
      toast('Transaction restored to the review queue.', 'success');
      return row ?? null;
    });

  const handleUnmatch = (txn: BankTransaction) =>
    withBusy(txn.id, async () => {
      await api.post('/api/bank-transactions/unmatch', { bankTransactionId: txn.id });
      toast('Unmatched.', 'success');
      // The entry it was matched to becomes a candidate for the other rows again: reload.
      return null;
    });

  async function handleAskAi(txn: BankTransaction) {
    setAskingId(txn.id);
    try {
      const r = await api.post<AiSuggestion & { reason: string }>('/api/ai/bank-suggestions', {
        action: 'llm',
        bankTransactionId: txn.id,
      });
      if (r.accountId) {
        // The user asked for this row's answer: treat it as their pick.
        touchedAccount.current.add(txn.id);
        setRowAccountId((prev) => ({ ...prev, [txn.id]: r.accountId! }));
      }
      setAiSugg((prev) => ({ ...prev, [txn.id]: { ...r, source: 'llm', autoApplyEligible: false } }));
      toast('AI suggestion selected — review it, then click Add.', 'info');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'AI suggestion failed.', 'danger');
    } finally {
      setAskingId(null);
    }
  }

  async function handleAutoApply() {
    if (!selectedBankAccountId) return;
    setBulkRunning(true);
    try {
      const r = await api.post<{ applied: unknown[]; skipped: unknown[] }>('/api/ai/bank-suggestions', {
        action: 'auto-apply',
        bankAccountId: selectedBankAccountId,
      });
      toast(
        `AI added ${r.applied.length} confident transaction(s) to the register` +
          (r.skipped.length ? ` (${r.skipped.length} skipped)` : '') +
          '. Undo any with Unmatch.',
        'success',
      );
      await fetchTransactions(selectedBankAccountId);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Auto-apply failed.', 'danger');
    } finally {
      setBulkRunning(false);
    }
  }

  // ------------------------------------------------------------------
  // bankrules: bulk accept + learning offers
  // ------------------------------------------------------------------

  async function runBulkAccept(
    body: Record<string, unknown> | null,
    what: string,
    matches: { bankTransactionId: string; journalEntryId: string }[] = [],
    skipped: BulkResult['failed'] = [],
    codingMeta?: Map<
      string,
      { payee: string; accountId: string; accountLabel: string; classId: string | null; direction: 'in' | 'out' }
    >,
  ) {
    setBulkRunning(true);
    setBulkFailures([]);
    // Outside the try: if the add request itself fails, what was already matched, skipped or
    // refused must still be listed (it used to vanish with the error).
    const failed: BulkResult['failed'] = [...skipped];
    let matched = 0;
    try {
      // Lines set to Match are matched to the transaction already in the books: nothing is posted.
      for (const m of matches) {
        try {
          await api.post('/api/bank-transactions/match', m);
          matched += 1;
        } catch (err) {
          failed.push({
            bankTransactionId: m.bankTransactionId,
            reason: err instanceof ApiError ? err.message : 'Could not be matched.',
          });
        }
      }
      const r: Pick<BulkResult, 'accepted' | 'failed'> & Partial<BulkResult> = body
        ? await api.post<BulkResult>('/api/bank-transactions/bulk-accept', {
            ...body,
            ...(feedCurrency && fxRate.trim() ? { exchangeRate: fxRate.trim() } : {}),
          })
        : { accepted: [], failed: [] };
      failed.push(...r.failed);
      toast(
        `${what}: added ${r.accepted.length} transaction(s)` +
          (matched ? `, matched ${matched} to transactions already entered` : '') +
          (failed.length ? `, ${failed.length} could not be done (listed above the table)` : '') +
          '.',
        failed.length && !r.accepted.length && !matched ? 'danger' : 'success',
      );
      setBulkFailures(failed);
      if (r.learnedRules?.length) {
        toast(
          r.learnedRules.length === 1
            ? learnedRuleMessage(r.learnedRules[0])
            : `${r.learnedRules.length} rules saved: future lines from these payees will be pre-filled.`,
          'info',
        );
      }
      if (codingMeta && r.accepted.length > 0 && !r.learnedRules?.length) {
        const offeredKeys = new Set(
          (r.offers ?? []).map((o) => `${normalizeRulePayee(o.pattern).toLowerCase()}::${o.accountId}::${o.direction}`),
        );
        const grouped = new Map<
          string,
          { payee: string; accountId: string; accountLabel: string; classId: string | null; direction: 'in' | 'out'; count: number }
        >();
        for (const acc of r.accepted) {
          const m = codingMeta.get(acc.bankTransactionId);
          if (!m || !m.payee || !m.accountLabel) continue;
          const k = `${m.payee.toLowerCase()}::${m.accountId}`;
          const prev = grouped.get(k);
          if (prev) prev.count += 1;
          else grouped.set(k, { ...m, count: 1 });
        }
        for (const g of grouped.values()) {
          const norm = normalizeRulePayee(g.payee).toLowerCase();
          if (offeredKeys.has(`${norm}::${g.accountId}::${g.direction}`)) continue;
          recordPayeeCoding({
            ...g,
            isControlAccount: isControlRuleAccount(g.accountId),
          });
        }
      }
      if (r.offers) setOffers(r.offers);
      await fetchTransactions(selectedBankAccountId);
    } catch (err) {
      toast(
        (err instanceof ApiError ? err.message : 'Bulk accept failed.') +
          (matched ? ` ${matched} line(s) were matched to transactions already entered before this.` : ''),
        'danger',
      );
      setBulkFailures(failed);
      // Matches made before the failure are in the books: show the list as it now is.
      if (matches.length) await fetchTransactions(selectedBankAccountId);
    } finally {
      setBulkRunning(false);
    }
  }

  /**
   * Each ticked line gets the action its own row shows: a line set to Match is matched to the
   * chosen transaction (nothing new is posted), a line set to Add is added to its account. A line
   * that was never looked at is not added over a likely match: the server refuses it unless the
   * user clicked Add on that line themself.
   */
  function handleAcceptSelected() {
    const ids = [...selected].filter((id) => unreviewedIds.has(id));
    if (ids.length === 0) {
      toast('Tick the transactions to accept first.', 'danger');
      return;
    }
    const matchIds = ids.filter((id) => (rowMode[id] ?? 'add') === 'match');
    const addIds = ids.filter((id) => (rowMode[id] ?? 'add') !== 'match');
    const missing = addIds.filter((id) => !rowAccountId[id]);
    if (missing.length) {
      toast(`${missing.length} selected transaction(s) have no account yet — choose one or untick them.`, 'danger');
      return;
    }
    const matches: { bankTransactionId: string; journalEntryId: string }[] = [];
    const skipped: BulkResult['failed'] = [];
    for (const id of matchIds) {
      const journalEntryId = rowCandidateId[id] ?? rowCandidates[id]?.[0]?.entryId;
      if (journalEntryId) matches.push({ bankTransactionId: id, journalEntryId });
      else {
        skipped.push({
          bankTransactionId: id,
          reason: 'Set to Match, but no matching transaction was found. Switch the line to Add, or exclude it.',
        });
      }
    }
    const codingMeta = new Map<
      string,
      { payee: string; accountId: string; accountLabel: string; classId: string | null; direction: 'in' | 'out' }
    >();
    const items = addIds.map((id) => {
      const txn = transactions.find((t) => t.id === id);
      const sg = sugg[id];
      const accountId = rowAccountId[id];
      const classId = rowClassId[id] || null;
      const keeps = !!sg && sg.accountId === accountId;
      const entity = parsePayeeRef(rowPayeeRef[id]);
      const typedMemo = rowMemo[id]?.trim() || null;
      const typedRef = (rowReference[id] ?? txn?.checkNumber ?? '').trim() || null;
      if (txn && !sg?.ruleId) {
        codingMeta.set(id, {
          payee: resolvePayeeLabel(txn, rowPayeeRef[id]),
          accountId,
          accountLabel: formatAcctLabel(accountId),
          classId,
          direction: Number(txn.amount) > 0 ? 'in' : 'out',
        });
      }
      return {
        bankTransactionId: id,
        accountId,
        classId,
        ...entity,
        payee: !entity.vendorId && !entity.otherNameId && keeps ? sg.payee : null,
        memo: typedMemo ?? (keeps ? sg.memo : null),
        ...(typedRef ? { reference: typedRef } : {}),
        splits: keeps && sg.splits ? sg.splits : null,
        ...(choseAdd.current.has(id) ? { addAnyway: true } : {}),
      };
    });
    runBulkAccept(items.length ? { items } : null, 'Accept selected', matches, skipped, codingMeta);
  }

  function handleAcceptHighConfidence() {
    if (!selectedBankAccountId) return;
    // The server accepts its OWN suggestion for every high-confidence line. A line whose account
    // or class was changed here would be posted to the suggested account, not the one showing:
    // such lines are left out (and said so). Any typed vendor/payee, memo, or reference on the
    // remaining rows is forwarded so bulk accept never drops user input.
    const high = unreviewedRows.filter((t) => !!sugg[t.id]?.accountId && (sugg[t.id]?.confidence ?? 0) >= highConfidence);
    const changedHere = (id: string) => {
      const sg = sugg[id];
      const account = rowAccountId[id];
      return (!!account && account !== sg.accountId) || (id in rowClassId && (rowClassId[id] || null) !== (sg.classId ?? null));
    };
    const hasRowDetails = (t: BankTransaction) => {
      const entity = parsePayeeRef(rowPayeeRef[t.id]);
      const typedMemo = rowMemo[t.id]?.trim() || '';
      const typedRef = (rowReference[t.id] ?? '').trim();
      const origRef = (t.checkNumber ?? '').trim();
      return Boolean(
        entity.vendorId || entity.otherNameId || typedMemo || (t.id in rowReference && typedRef !== origRef),
      );
    };
    const changed = high.filter((t) => changedHere(t.id));
    if (changed.length === 0 && !high.some(hasRowDetails)) {
      runBulkAccept({ bankAccountId: selectedBankAccountId, allHighConfidence: true }, 'Accept all high-confidence');
      return;
    }
    const items = high
      .filter((t) => !changedHere(t.id))
      .map((t) => {
        const entity = parsePayeeRef(rowPayeeRef[t.id]);
        const typedMemo = rowMemo[t.id]?.trim() || null;
        const typedRef = (rowReference[t.id] ?? t.checkNumber ?? '').trim() || null;
        return {
          bankTransactionId: t.id,
          ...entity,
          ...(typedMemo ? { memo: typedMemo } : {}),
          ...(typedRef ? { reference: typedRef } : {}),
        };
      });
    const skipped: BulkResult['failed'] = changed.map((t) => ({
      bankTransactionId: t.id,
      reason: 'You changed the account or class on this line, so it was left out. Use Add on the line, or tick it and use Accept selected.',
    }));
    runBulkAccept(items.length ? { items } : null, 'Accept all high-confidence', [], skipped);
  }

  async function handleAskAiAll() {
    if (!selectedBankAccountId) return;
    setAskingAll(true);
    try {
      await fetchSuggestions(selectedBankAccountId, true);
      toast('Asked the AI model about the least certain lines (only if one is set up in Settings).', 'info');
    } finally {
      setAskingAll(false);
    }
  }

  async function handleOffer(o: RuleOffer, action: 'accept' | 'auto' | 'dismiss') {
    try {
      if (action === 'dismiss') {
        await api.post('/api/bank-rules/offers', { action: 'dismiss', pattern: o.pattern, accountId: o.accountId, direction: o.direction });
      } else {
        await api.post('/api/bank-rules/offers', {
          action: 'accept',
          pattern: o.pattern,
          accountId: o.accountId,
          direction: o.direction,
          mode: action === 'auto' ? 'auto' : 'suggest',
        });
        toast(`Rule created: ${o.pattern} goes to ${o.accountName}.`, 'success');
        if (selectedBankAccountId) await fetchSuggestions(selectedBankAccountId);
      }
      setOffers((prev) => prev.filter((x) => !(x.pattern === o.pattern && x.direction === o.direction && x.accountId === o.accountId)));
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not save that.', 'danger');
    }
  }

  async function handleBulk(action: 'applyRules' | 'categorizeSuggested') {
    if (!selectedBankAccountId) return;
    setBulkRunning(true);
    try {
      const result = await api.post<{ count: number }>('/api/bank-transactions/bulk', {
        bankAccountId: selectedBankAccountId,
        action,
        // The rate typed above the list applies to every line added, as it does for a single Add.
        ...(action === 'categorizeSuggested' && feedCurrency && fxRate.trim() ? { exchangeRate: fxRate.trim() } : {}),
      });
      if (action === 'applyRules') {
        toast(`Rules applied: ${result.count} transaction(s) have a suggestion.`, 'success');
      } else {
        toast(`Auto-added ${result.count} transaction(s) to the register.`, 'success');
      }
      await fetchTransactions(selectedBankAccountId);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Bulk action failed.', 'danger');
    } finally {
      setBulkRunning(false);
    }
  }

  // ------------------------------------------------------------------
  // Bulk selection helpers (sort, bulk-assign fields, bulk exclude/restore/unmatch)
  // ------------------------------------------------------------------

  const toggleSort = (col: 'date' | 'payee' | 'amount') => {
    if (sortBy === col) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortBy(col);
      setSortDir(col === 'payee' ? 'asc' : 'desc');
    }
  };

  /** Apply chosen Account / Payee / Class to every selected To Review row in one click. */
  function handleBulkApplyFields() {
    const ids = visibleIds.filter((id) => selected.has(id));
    if (ids.length === 0) return;
    if (!bulkAccountId && !bulkPayeeRef && !bulkClassId) {
      toast('Choose an account, payee, or class to apply first.', 'info');
      return;
    }
    if (bulkAccountId) {
      setRowAccountId((prev) => {
        const next = { ...prev };
        for (const id of ids) {
          touchedAccount.current.add(id);
          next[id] = bulkAccountId;
        }
        return next;
      });
      setRowMode((prev) => {
        const next = { ...prev };
        for (const id of ids) {
          choseAdd.current.add(id);
          next[id] = 'add';
        }
        return next;
      });
    }
    if (bulkPayeeRef) {
      setRowPayeeRef((prev) => {
        const next = { ...prev };
        for (const id of ids) next[id] = bulkPayeeRef === '__clear__' ? '' : bulkPayeeRef;
        return next;
      });
    }
    if (bulkClassId) {
      setRowClassId((prev) => {
        const next = { ...prev };
        for (const id of ids) {
          touchedClass.current.add(id);
          next[id] = bulkClassId === '__clear__' ? '' : bulkClassId;
        }
        return next;
      });
    }
    toast(`Updated ${ids.length} selected row(s). Click Accept selected to post them.`, 'success');
  }

  /** Bulk Exclude (To Review), Bulk Restore (Excluded), or Bulk Unmatch (Matched). */
  async function handleBulkRowAction(kind: 'exclude' | 'restore' | 'unmatch') {
    const ids = visibleIds.filter((id) => selected.has(id));
    if (ids.length === 0) return;
    setBulkRunning(true);
    let ok = 0;
    let fail = 0;
    try {
      for (const id of ids) {
        try {
          if (kind === 'exclude') {
            await api.post('/api/bank-transactions/exclude', { bankTransactionId: id });
          } else if (kind === 'restore') {
            await api.post('/api/bank-transactions/exclude', { bankTransactionId: id, restore: true });
          } else {
            await api.post('/api/bank-transactions/unmatch', { bankTransactionId: id });
          }
          ok += 1;
        } catch {
          fail += 1;
        }
      }
      const verb = kind === 'exclude' ? 'Excluded' : kind === 'restore' ? 'Restored' : 'Unmatched';
      toast(
        `${verb} ${ok} transaction(s)${fail ? ` (${fail} failed)` : ''}.`,
        fail && !ok ? 'danger' : 'success',
      );
      rangeSel.clear();
      if (selectedBankAccountId) await fetchTransactions(selectedBankAccountId);
    } finally {
      setBulkRunning(false);
    }
  }

  const tabs: { key: ReviewTab; label: string; count: number }[] = [
    { key: 'unreviewed', label: 'To Review', count: unreviewedRows.length },
    { key: 'matched', label: 'Matched / Added', count: matchedRows.length },
    { key: 'excluded', label: 'Excluded', count: excludedRows.length },
  ];

  // ------------------------------------------------------------------
  // Row action cells
  // ------------------------------------------------------------------

  function renderActionCell(txn: BankTransaction) {
    if (tab === 'matched') {
      return (
        <div className="flex items-center gap-2">
          {txn.matchedEntryId && (
            <Link
              href={sourceFormHref(txn.matchedEntryId, `/bank-review?tab=matched&bankAccountId=${selectedBankAccountId}`)}
              className="inline-flex items-center gap-1 rounded-md border border-navy/20 bg-white px-2.5 py-1 text-xs font-semibold text-navy hover:bg-navy/5"
              title="Open the check, charge, deposit, or transfer"
            >
              <ExternalLink className="h-3.5 w-3.5" /> Open
            </Link>
          )}
          <Button
            variant="secondary"
            size="sm"
            loading={busyId === txn.id}
            onClick={() => handleUnmatch(txn)}
          >
            Unmatch
          </Button>
        </div>
      );
    }
    if (tab === 'excluded') {
      return (
        <Button
          variant="secondary"
          size="sm"
          loading={busyId === txn.id}
          onClick={() => handleRestore(txn)}
        >
          Restore
        </Button>
      );
    }

    // Unreviewed: mode chooser + mode panel + exclude.
    const mode = rowMode[txn.id] ?? 'add';
    const candidates = rowCandidates[txn.id] ?? [];
    const busy = busyId === txn.id;
    const selectedCandidate =
      candidates.find((c) => c.entryId === rowCandidateId[txn.id]) ?? candidates[0];

    return (
      <div className="flex flex-col gap-2">
        {/* Mode chooser */}
        <div className="inline-flex rounded-md border border-navy/20 overflow-hidden w-fit text-xs">
          <button
            type="button"
            className={`px-3 py-1 font-semibold ${
              mode === 'add' ? 'bg-navy text-white' : 'bg-white text-navy/70 hover:bg-navy/5'
            }`}
            onClick={() => {
              choseAdd.current.add(txn.id);
              setRowMode((p) => ({ ...p, [txn.id]: 'add' }));
            }}
          >
            Add
          </button>
          <button
            type="button"
            className={`px-3 py-1 font-semibold border-l border-navy/20 ${
              mode === 'match' ? 'bg-navy text-white' : 'bg-white text-navy/70 hover:bg-navy/5'
            }`}
            onClick={() => {
              choseAdd.current.delete(txn.id);
              setRowMode((p) => ({ ...p, [txn.id]: 'match' }));
            }}
          >
            Match{candidates.length > 0 ? ` (${candidates.length})` : ''}
          </button>
        </div>

        {/* bankrules: the merged suggestion and why */}
        {mode === 'add' && renderSuggestionNote(txn)}

        {/* Mode panel */}
        {mode === 'add' ? (
          <div className="space-y-2">
            <div className="flex items-center gap-2 flex-wrap">
              {/* Type to find an account; a name not in the chart opens Add Account (Set Up). */}
              <div className="min-w-[220px]">
                <AccountSelect
                  aria-label={`Account for ${txn.payee || txn.description || 'transaction'}`}
                  placeholder="Select account…"
                  value={rowAccountId[txn.id] ?? ''}
                  onChange={(id) => {
                    touchedAccount.current.add(txn.id);
                    setRowAccountId((prev) => ({ ...prev, [txn.id]: id }));
                  }}
                  choices={accountChoices}
                  accounts={allAccounts}
                  // Money in is usually income; money out an expense.
                  newAccountType={Number(txn.amount) > 0 ? 'income' : 'expense'}
                  onAccountCreated={(a) => setAllAccounts((prev) => [...prev, a as unknown as Account])}
                />
              </div>
              <Button
                size="sm"
                loading={busy}
                disabled={!rowAccountId[txn.id]}
                onClick={() => handleAdd(txn)}
              >
                Add
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => openSplitModal(txn)}
                title="Split this transaction across multiple accounts"
              >
                <Split className="h-3.5 w-3.5" /> Split
              </Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => handleExclude(txn)}>
                Exclude
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                loading={openingRuleFor === txn.id}
                title={
                  sugg[txn.id]?.ruleId
                    ? `Open the rule that fills in this line${sugg[txn.id]?.ruleName ? ` ("${sugg[txn.id]!.ruleName}")` : ''}`
                    : 'Make a rule for lines like this one'
                }
                onClick={() => openRuleFor(txn)}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" /> {sugg[txn.id]?.ruleId ? 'Edit rule' : 'Create rule'}
              </Button>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {(vendorsList.length > 0 || otherNamesList.length > 0) && (
                <Select
                  aria-label={`Vendor or Payee for ${txn.payee || txn.description || 'transaction'}`}
                  className="min-w-[150px] w-auto"
                  value={rowPayeeRef[txn.id] ?? ''}
                  onChange={(e) => setRowPayeeRef((prev) => ({ ...prev, [txn.id]: e.target.value }))}
                >
                  <option value="">Payee (optional)…</option>
                  {vendorsList.length > 0 && (
                    <optgroup label="Vendors">
                      {vendorsList.map((v) => (
                        <option key={v.id} value={`vendor:${v.id}`}>
                          {v.displayName}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {otherNamesList.length > 0 && (
                    <optgroup label="Other Names">
                      {otherNamesList.map((o) => (
                        <option key={o.id} value={`other:${o.id}`}>
                          {o.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </Select>
              )}
              <Input
                aria-label={`Memo for ${txn.payee || txn.description || 'transaction'}`}
                className="w-36"
                placeholder="Memo (optional)"
                value={rowMemo[txn.id] ?? ''}
                onChange={(e) => setRowMemo((prev) => ({ ...prev, [txn.id]: e.target.value }))}
              />
              {(Number(txn.amount) < 0 || Boolean(txn.checkNumber)) && (
                <Input
                  aria-label={`Check or Ref # for ${txn.payee || txn.description || 'transaction'}`}
                  className="w-24 font-mono text-xs"
                  placeholder="Chk / Ref #"
                  value={rowReference[txn.id] ?? txn.checkNumber ?? ''}
                  onChange={(e) => setRowReference((prev) => ({ ...prev, [txn.id]: e.target.value }))}
                />
              )}
              {classList.length > 0 && (classOn || !!rowClassId[txn.id]) && (
                <Select
                  aria-label="Class"
                  className="min-w-[120px] w-auto"
                  value={rowClassId[txn.id] ?? ''}
                  onChange={(e) => {
                    touchedClass.current.add(txn.id);
                    setRowClassId((prev) => ({ ...prev, [txn.id]: e.target.value }));
                  }}
                >
                  <option value="">No class</option>
                  {classList.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              )}
              {renderAiAssist(txn, busy)}
            </div>
          </div>
        ) : candidates.length === 0 ? (
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-navy/50">
              No matching register transactions found (±14 days, same amount).
            </span>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => handleExclude(txn)}>
              Exclude
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2 flex-wrap">
            <Select
              className="min-w-[260px]"
              value={rowCandidateId[txn.id] ?? candidates[0].entryId}
              onChange={(e) =>
                setRowCandidateId((prev) => ({ ...prev, [txn.id]: e.target.value }))
              }
            >
              {candidates.map((c) => (
                <option key={c.entryId} value={c.entryId}>
                  #{c.entryNumber} · {formatDate(c.date)} · {c.description}
                  {c.reference ? ` · Ref ${c.reference}` : ''} · {c.confidence} match
                </option>
              ))}
            </Select>
            {selectedCandidate && <ConfidenceBadge c={selectedCandidate} />}
            <Button size="sm" loading={busy} onClick={() => handleMatch(txn)}>
              Confirm Match
            </Button>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => handleExclude(txn)}>
              Exclude
            </Button>
          </div>
        )}
      </div>
    );
  }

  /** bankrules: "Fuel · 95% sure · Matched rule "Shell"" under the account picker. */
  function renderSuggestionNote(txn: BankTransaction) {
    const sg = sugg[txn.id];
    if (!sg || !sg.accountId) return null;
    const differs = rowAccountId[txn.id] && rowAccountId[txn.id] !== sg.accountId;
    return (
      <div className="text-xs text-navy/60 max-w-[460px]">
        <span className="font-semibold text-navy/80">Suggested: {sg.accountName ?? 'account'}</span>
        {sg.splits ? ' (split)' : ''} · {sg.confidence}% sure · <span title={sg.reason}>{sg.reason}</span>
        {differs && (
          <>
            {' '}
            <button
              type="button"
              className="text-electric underline"
              onClick={() => {
                touchedAccount.current.add(txn.id);
                setRowAccountId((prev) => ({ ...prev, [txn.id]: sg.accountId! }));
              }}
            >
              Use suggestion
            </button>
          </>
        )}
      </div>
    );
  }

  /** "Ask AI" for low-confidence rows, or the AI's one-line reason after it answered. */
  function renderAiAssist(txn: BankTransaction, busy: boolean) {
    const sg = aiSugg[txn.id];
    if (sg?.source === 'rule') return null;
    if (sg?.source === 'llm') {
      return sg.reason ? (
        <span className="text-xs text-navy/50 max-w-[220px] truncate" title={sg.reason}>
          AI: {sg.reason}
        </span>
      ) : null;
    }
    if (sg && sg.confidence >= aiMeta.threshold) return null;
    return (
      <Button
        variant="ghost"
        size="sm"
        loading={askingId === txn.id}
        disabled={busy}
        onClick={() => handleAskAi(txn)}
        title="Ask the AI model to pick an account (you still confirm)"
      >
        <Sparkles className="h-3.5 w-3.5" /> Ask AI
      </Button>
    );
  }

  function renderStatusCell(txn: BankTransaction) {
    if (txn.matched) {
      return (
        <span className="inline-flex items-center gap-1 text-emerald text-sm font-semibold">
          <CheckCircle className="h-4 w-4" />
          Matched
        </span>
      );
    }
    if (txn.excluded) return <Badge tone="neutral">Excluded</Badge>;
    const candidates = rowCandidates[txn.id] ?? [];
    const high = candidates.filter((c) => c.confidence === 'high');
    if (high.length === 1) {
      return (
        <span className="inline-flex items-center gap-1 text-sm font-semibold text-electric">
          <Link2 className="h-4 w-4" />
          Match found
        </span>
      );
    }
    const merged = sugg[txn.id];
    if (merged && merged.accountId && !aiSugg[txn.id]?.reason) {
      const tone = merged.confidence >= highConfidence ? 'success' : merged.confidence >= 60 ? 'info' : 'warning';
      const label =
        merged.source === 'rule' ? 'Rule' : merged.source === 'history' ? 'History' : 'AI';
      return (
        <span title={merged.reason}>
          <Badge tone={tone}>
            {label} {merged.confidence}%
          </Badge>
          <span className="sr-only">: {merged.reason}</span>
        </span>
      );
    }
    const sg = aiSugg[txn.id];
    if (sg && sg.accountId && sg.source !== 'rule' && sg.confidence >= 0.4) {
      const tone =
        sg.confidence >= aiMeta.threshold ? 'success' : sg.confidence >= 0.6 ? 'info' : 'warning';
      return (
        <span
          title={
            sg.source === 'llm'
              ? 'Suggested by the AI model'
              : 'Learned from how you categorized similar transactions'
          }
        >
          <Badge tone={tone}>
            {sg.source === 'llm' ? 'AI pick' : `AI ${Math.round(sg.confidence * 100)}%`}
          </Badge>
        </span>
      );
    }
    return <Badge tone="warning">Review</Badge>;
  }

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Bank Review"
        icon={CreditCard}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/banking"
              className="inline-flex items-center justify-center gap-2 rounded-lg font-semibold bg-white text-navy border border-slate-200 hover:bg-slate-50 px-3 py-1.5 text-sm"
            >
              <Upload className="h-4 w-4" aria-hidden="true" /> Import
            </Link>
            <Link
              href={selectedBankAccountId ? `/reconcile?account=${encodeURIComponent(selectedBankAccountId)}` : '/reconcile'}
              className="inline-flex items-center justify-center gap-2 rounded-lg font-semibold bg-white text-navy border border-slate-200 hover:bg-slate-50 px-3 py-1.5 text-sm"
            >
              <Scale className="h-4 w-4" aria-hidden="true" /> Reconcile
            </Link>
            <Link
              href="/bank-rules"
              className="inline-flex items-center justify-center gap-2 rounded-lg font-semibold bg-white text-navy border border-slate-200 hover:bg-slate-50 px-3 py-1.5 text-sm"
            >
              <SlidersHorizontal className="h-4 w-4" aria-hidden="true" /> Bank rules
            </Link>
          </div>
        }
      />

      {/* bankrules: learning offers ("Always categorize SHELL OIL as Fuel?") */}
      {offers.length > 0 && (
        <Card className="p-4 mb-6" aria-live="polite">
          <h2 className="text-sm font-bold text-navy mb-2 flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-electric" aria-hidden="true" /> Make it automatic?
          </h2>
          <ul className="divide-y divide-slate-100">
            {offers.slice(0, 5).map((o) => (
              <li key={`${o.pattern}|${o.direction}|${o.accountId}`} className="py-2 flex flex-wrap items-center gap-2">
                <span className="flex-1 min-w-[220px] text-sm text-navy">
                  {o.question} <span className="text-xs text-navy/50">(you chose it {o.count} times)</span>
                </span>
                <Button size="sm" onClick={() => handleOffer(o, 'accept')}>
                  Yes, create rule
                </Button>
                <Button size="sm" variant="secondary" onClick={() => handleOffer(o, 'auto')}>
                  Yes, and add automatically
                </Button>
                <Button size="sm" variant="ghost" onClick={() => handleOffer(o, 'dismiss')}>
                  No thanks
                </Button>
              </li>
            ))}
          </ul>
          {offers.length > 5 && (
            <Link href="/bank-rules" className="text-xs text-electric underline">
              {offers.length - 5} more on the Bank rules page
            </Link>
          )}
        </Card>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Bank account selector + bulk actions                                 */}
      {/* ------------------------------------------------------------------ */}
      <Card className="p-6 mb-6">
        <div className="flex flex-wrap items-end gap-4">
          <div className="flex-1 min-w-[240px]">
            <Label htmlFor="bank-account-select">Bank Account</Label>
            {loadingBankAccounts ? (
              <div className="py-2 flex">
                <Spinner className="text-electric" />
              </div>
            ) : (
              <Select
                id="bank-account-select"
                value={selectedBankAccountId}
                onChange={(e) => {
                  setSelectedBankAccountId(e.target.value);
                  setRowAccountId({});
                  touchedAccount.current = new Set();
                  touchedClass.current = new Set();
                  setRowMode({});
                  setRowCandidates({});
                  setRowCandidateId({});
                  setAiSugg({});
                  setSugg({});
                  setRowClassId({});
                  setRowPayeeRef({});
                  setRowMemo({});
                  setRowReference({});
                  setSelected(new Set());
                  setBulkFailures([]);
                }}
              >
                {bankAccounts.length === 0 && (
                  <option value="">No bank accounts — add one in Banking.</option>
                )}
                {bankAccounts.map((ba) => (
                  <option key={ba.id} value={ba.id}>
                    {ba.bankName}
                    {ba.accountNumber
                      ? ba.accountNumber.includes('•') || ba.accountNumber.startsWith('…')
                        ? ` (${ba.accountNumber})`
                        : ` (…${ba.accountNumber})`
                      : ''}{' '}
                    — {ba.glAccountCode} {ba.glAccountName}
                  </option>
                ))}
              </Select>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <Button
              size="sm"
              disabled={bulkRunning || !selectedBankAccountId || highCount === 0}
              onClick={handleAcceptHighConfidence}
              title="Add every line whose suggestion is at least this sure, each through the normal review step"
            >
              <CheckCircle className="h-4 w-4" /> Accept all high-confidence (≥{highConfidence}%) ({highCount})
            </Button>
            <div className="relative" ref={moreMenuRef}>
              <Button
                variant="secondary"
                size="sm"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                disabled={bulkRunning || !selectedBankAccountId}
                onClick={() => setMoreMenuOpen((v) => !v)}
              >
                More <ChevronDown className="h-3.5 w-3.5" />
              </Button>
              {moreMenuOpen && (
                <div
                  role="menu"
                  aria-label="More bulk review actions"
                  className="absolute right-0 mt-1.5 w-60 rounded-xl bg-white shadow-xl border border-slate-200 py-1.5 z-30"
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={askingAll || bulkRunning}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleAskAiAll();
                    }}
                    className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-navy hover:bg-electric/5 hover:text-electric disabled:opacity-50"
                  >
                    <Sparkles className="h-4 w-4 shrink-0" /> Ask AI about unsure lines
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={bulkRunning}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleBulk('applyRules');
                    }}
                    className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-navy hover:bg-electric/5 hover:text-electric disabled:opacity-50"
                  >
                    <SlidersHorizontal className="h-4 w-4 shrink-0" /> Apply Rules
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={bulkRunning}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleBulk('categorizeSuggested');
                    }}
                    className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-navy hover:bg-electric/5 hover:text-electric disabled:opacity-50"
                    title="Post every unreviewed row that already has a rule suggestion"
                  >
                    <CheckCircle className="h-4 w-4 shrink-0" /> Auto-add Suggested
                  </button>
                  {aiMeta.autoApplyEnabled && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={bulkRunning}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleAutoApply();
                      }}
                      className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-navy hover:bg-electric/5 hover:text-electric disabled:opacity-50"
                    >
                      <Sparkles className="h-4 w-4 shrink-0" /> Auto-apply confident (≥{Math.round(aiMeta.threshold * 100)}%)
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Filter tabs + search / direction / status filters */}
        {transactions.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3" data-filter-form="">
            <div className="flex gap-2 flex-wrap">
              {tabs.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setTab(t.key)}
                  className={`px-3 py-1.5 rounded-md text-sm font-semibold border ${
                    tab === t.key
                      ? 'bg-electric text-white border-electric'
                      : 'bg-white text-navy/70 border-navy/20 hover:bg-navy/5'
                  }`}
                >
                  {t.label} ({t.count})
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px]">
                <Search className="h-3.5 w-3.5 text-navy/35 absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
                <Input
                  type="search"
                  aria-label="Search bank transactions"
                  className="pl-8 py-1.5 text-xs"
                  placeholder="Search payee, memo, amount…"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                />
              </div>
              <Select
                aria-label="Filter by direction"
                className="w-auto py-1.5 text-xs"
                value={dirFilter}
                onChange={(e) => setDirFilter(e.target.value as 'all' | 'out' | 'in')}
              >
                <option value="all">In &amp; Out</option>
                <option value="out">Money Out</option>
                <option value="in">Money In</option>
              </Select>
              {tab === 'unreviewed' && (
                <Select
                  aria-label="Filter by review status"
                  className="w-auto py-1.5 text-xs"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as 'all' | 'needs_account' | 'suggested' | 'match_found')}
                >
                  <option value="all">All statuses</option>
                  <option value="needs_account">Needs account</option>
                  <option value="suggested">Suggested</option>
                  <option value="match_found">Match found</option>
                </Select>
              )}
              {(searchText || dirFilter !== 'all' || statusFilter !== 'all') && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setSearchText('');
                    setDirFilter('all');
                    setStatusFilter('all');
                  }}
                >
                  Reset
                </Button>
              )}
            </div>
          </div>
        )}
      </Card>

      {/* ------------------------------------------------------------------ */}
      {/* Transactions table                                                   */}
      {/* ------------------------------------------------------------------ */}
      <Card className="p-6">
        <h2 className="text-lg font-bold text-navy mb-4">
          {tabs.find((t) => t.key === tab)?.label ?? 'Transactions'}
        </h2>

        {loadingTxns ? (
          <div className="py-10 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        ) : !selectedBankAccountId ? (
          <p className="text-sm text-navy/50 py-6 text-center">
            Select a bank account above to review transactions.
          </p>
        ) : visible.length === 0 ? (
          <EmptyState
            icon={Inbox}
            title={
              tab === 'unreviewed'
                ? 'Nothing to review'
                : tab === 'matched'
                  ? 'No matched or added transactions yet'
                  : 'No excluded transactions'
            }
            message={
              tab === 'unreviewed'
                ? 'Import a bank file in the Banking page first.'
                : undefined
            }
            action={
              tab === 'unreviewed' ? (
                <div className="flex flex-col items-center">
                  <Link
                    href="/banking"
                    className="inline-flex items-center justify-center gap-2 rounded-lg font-semibold bg-electric text-white hover:bg-electric/90 shadow-sm px-4 py-2 text-sm"
                  >
                    Import Transactions
                  </Link>
                  {/* Made-up lines to practice on: offered in a practice copy only. */}
                  <SampleBankLines
                    key={selectedBankAccountId}
                    bankAccountId={selectedBankAccountId}
                    feedEmpty={transactions.length === 0}
                    onLoaded={() => fetchTransactions(selectedBankAccountId)}
                  />
                </div>
              ) : undefined
            }
          />
        ) : (
          <>
          {bulkFailures.length > 0 && tab === 'unreviewed' && (
            <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              <div className="font-semibold mb-1">These lines were left as they are — handle them one by one:</div>
              <ul className="list-disc pl-5">
                {bulkFailures.map((f) => {
                  const t = transactions.find((x) => x.id === f.bankTransactionId);
                  return (
                    <li key={f.bankTransactionId}>
                      {t ? `${formatDate(t.date)} ${t.payee || t.description || ''}` : 'Transaction'}: {f.reason}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {feedCurrency && tab === 'unreviewed' && (
            <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-slate-100 text-sm text-navy/70">
              <span>
                This account is in <span className="font-semibold">{feedCurrency}</span>. Amounts below are in {feedCurrency};
                adding a line records its home-currency value at
              </span>
              <Input
                aria-label="Exchange rate"
                className="w-36"
                type="number"
                step="0.00000001"
                min="0.00000001"
                placeholder="today's list rate"
                value={fxRate}
                onChange={(e) => setFxRate(e.target.value)}
              />
              <span className="text-xs text-navy/40">(home units per 1 {feedCurrency}; leave blank to use the Currencies list)</span>
            </div>
          )}
          <div className="mb-2 flex items-center justify-between text-xs text-navy/45">
            <span>
              Showing {visible.length} of {tabBaseRows.length} · Shift+Click checkboxes to select a range
            </span>
          </div>
          <Table>
            <thead>
              <Tr>
                <Th className="w-9">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-electric"
                    aria-label="Select all visible transactions"
                    checked={allSelected}
                    onChange={rangeSel.toggleAll}
                  />
                </Th>
                <Th>
                  <button
                    type="button"
                    onClick={() => toggleSort('date')}
                    className="inline-flex items-center gap-1 hover:text-electric uppercase tracking-wide"
                  >
                    Date
                    {sortBy === 'date' ? (sortDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />) : <ArrowUpDown className="h-3 w-3 opacity-40" />}
                  </button>
                </Th>
                <Th>
                  <button
                    type="button"
                    onClick={() => toggleSort('payee')}
                    className="inline-flex items-center gap-1 hover:text-electric uppercase tracking-wide"
                  >
                    Description / Payee
                    {sortBy === 'payee' ? (sortDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />) : <ArrowUpDown className="h-3 w-3 opacity-40" />}
                  </button>
                </Th>
                <Th numeric>
                  <button
                    type="button"
                    onClick={() => toggleSort('amount')}
                    className="inline-flex items-center gap-1 hover:text-electric uppercase tracking-wide ml-auto"
                  >
                    Amount
                    {sortBy === 'amount' ? (sortDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />) : <ArrowUpDown className="h-3 w-3 opacity-40" />}
                  </button>
                </Th>
                <Th>{tab === 'unreviewed' ? 'Action — Add / Match / Exclude' : 'Action'}</Th>
                <Th className="text-center">Status</Th>
              </Tr>
            </thead>
            <tbody>
              {visible.map((txn, idx) => {
                const amt = parseFloat(txn.amount);
                const amtPositive = amt >= 0;
                const isChecked = selected.has(txn.id);

                return (
                  <Tr key={txn.id} className={`${txn.matched ? 'opacity-75' : ''} ${isChecked ? 'bg-electric/[0.05]' : ''}`}>
                    <Td>
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-electric"
                        aria-label={`Select ${txn.payee || txn.description || 'transaction'} ${formatDate(txn.date)}`}
                        checked={isChecked}
                        onChange={(e) => rangeSel.toggle(idx, txn.id, (e.nativeEvent as MouseEvent).shiftKey)}
                      />
                    </Td>
                    {/* Date */}
                    <Td className="whitespace-nowrap text-sm">{formatDate(txn.date)}</Td>

                    {/* Description */}
                    <Td>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-medium">
                          {txn.payee || txn.description || '—'}
                        </span>
                        {txn.checkNumber && (
                          <Badge tone="neutral">Chk #{txn.checkNumber}</Badge>
                        )}
                      </div>
                      {txn.payee && txn.description && txn.description !== txn.payee && (
                        <div className="text-xs text-navy/50">{txn.description}</div>
                      )}
                    </Td>

                    {/* Amount */}
                    <Td numeric className="whitespace-nowrap">
                      <span
                        className={`text-sm font-semibold ${
                          amtPositive ? 'text-emerald' : 'text-red-500'
                        }`}
                      >
                        {formatCurrency(Math.abs(amt), feedCurrency ?? undefined)}
                        <span className="ml-1 text-xs font-normal text-navy/40">
                          {amtPositive ? 'IN' : 'OUT'}
                        </span>
                      </span>
                    </Td>

                    {/* Action */}
                    <Td>{renderActionCell(txn)}</Td>

                    {/* Status */}
                    <Td className="text-center">{renderStatusCell(txn)}</Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>

          {/* Sticky Bulk Action Bar for selected rows */}
          {selectedCount > 0 && (
            <div
              className="sticky bottom-3 z-30 mt-4 rounded-xl border border-electric/30 bg-white/95 p-3.5 shadow-xl backdrop-blur"
              data-bank-bulk-bar=""
            >
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex items-center gap-2 text-sm font-bold text-navy py-1.5">
                  <CheckCircle className="h-4 w-4 text-electric shrink-0" aria-hidden="true" />
                  <span>{selectedCount} selected</span>
                  <button
                    type="button"
                    onClick={rangeSel.clear}
                    className="text-xs font-normal text-navy/50 hover:text-navy underline"
                  >
                    Clear
                  </button>
                </div>

                {tab === 'unreviewed' ? (
                  <>
                    <div className="min-w-[220px] flex-1 max-w-xs">
                      <Label htmlFor="br-bulk-acct">Set account</Label>
                      <AccountSelect
                        id="br-bulk-acct"
                        aria-label="Bulk set account"
                        placeholder="Choose account for selected…"
                        value={bulkAccountId}
                        onChange={setBulkAccountId}
                        choices={accountChoices}
                        accounts={allAccounts}
                        onAccountCreated={(a) => setAllAccounts((prev) => [...prev, a as unknown as Account])}
                      />
                    </div>
                    {(vendorsList.length > 0 || otherNamesList.length > 0) && (
                      <div className="min-w-[160px]">
                        <Label htmlFor="br-bulk-payee">Set payee</Label>
                        <Select
                          id="br-bulk-payee"
                          value={bulkPayeeRef}
                          onChange={(e) => setBulkPayeeRef(e.target.value)}
                        >
                          <option value="">Keep payee</option>
                          <option value="__clear__">Clear payee</option>
                          {vendorsList.length > 0 && (
                            <optgroup label="Vendors">
                              {vendorsList.map((v) => (
                                <option key={v.id} value={`vendor:${v.id}`}>
                                  {v.displayName}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {otherNamesList.length > 0 && (
                            <optgroup label="Other Names">
                              {otherNamesList.map((o) => (
                                <option key={o.id} value={`other:${o.id}`}>
                                  {o.name}
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </Select>
                      </div>
                    )}
                    {classOn && classList.length > 0 && (
                      <div className="min-w-[140px]">
                        <Label htmlFor="br-bulk-class">Set class</Label>
                        <Select
                          id="br-bulk-class"
                          value={bulkClassId}
                          onChange={(e) => setBulkClassId(e.target.value)}
                        >
                          <option value="">Keep class</option>
                          <option value="__clear__">No class</option>
                          {classList.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!bulkAccountId && !bulkPayeeRef && !bulkClassId}
                      onClick={handleBulkApplyFields}
                    >
                      Apply to {selectedCount}
                    </Button>
                    <div className="flex items-center gap-2 ml-auto">
                      <Button
                        size="sm"
                        disabled={bulkRunning}
                        onClick={handleAcceptSelected}
                      >
                        Accept selected ({selectedCount})
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={bulkRunning}
                        onClick={() => void handleBulkRowAction('exclude')}
                      >
                        Exclude ({selectedCount})
                      </Button>
                    </div>
                  </>
                ) : tab === 'matched' ? (
                  <div className="flex items-center gap-2 ml-auto">
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={bulkRunning}
                      onClick={() => void handleBulkRowAction('unmatch')}
                    >
                      <RotateCcw className="h-3.5 w-3.5" /> Unmatch selected ({selectedCount})
                    </Button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 ml-auto">
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={bulkRunning}
                      onClick={() => void handleBulkRowAction('restore')}
                    >
                      <RotateCcw className="h-3.5 w-3.5" /> Restore selected ({selectedCount})
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}
          </>
        )}
      </Card>

      {splitTxn && (() => {
        const targetCents = Math.round(Math.abs(parseFloat(splitTxn.amount) || 0) * 100);
        const sumCents = splitLinesDraft.reduce((s, l) => s + Math.round((parseFloat(l.amount) || 0) * 100), 0);
        const remainingCents = targetCents - sumCents;
        const balanced = remainingCents === 0 && splitLinesDraft.filter((l) => l.accountId && (parseFloat(l.amount) || 0) > 0).length >= 2;
        return (
          <Modal
            open
            size="lg"
            title={`Split Transaction — ${formatCurrency(targetCents / 100, feedCurrency ?? undefined)}`}
            onClose={() => !splitSubmitting && setSplitTxn(null)}
            footer={
              <div className="flex items-center justify-between w-full gap-3">
                <div className={`text-sm font-semibold ${remainingCents === 0 ? 'text-emerald' : 'text-amber-700'}`}>
                  {remainingCents === 0
                    ? 'Balanced — ready to add'
                    : `Remaining to allocate: ${formatCurrency(remainingCents / 100, feedCurrency ?? undefined)}`}
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="secondary" disabled={splitSubmitting} onClick={() => setSplitTxn(null)}>
                    Cancel
                  </Button>
                  <Button loading={splitSubmitting} disabled={!balanced} onClick={submitSplit}>
                    Add Split Transaction
                  </Button>
                </div>
              </div>
            }
          >
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm text-navy/70">
                  <span className="font-semibold text-navy">{splitTxn.payee || splitTxn.description || 'Bank line'}</span>
                  {' · '}
                  {formatDate(splitTxn.date)}
                  {' · '}
                  {parseFloat(splitTxn.amount) >= 0 ? 'Money IN' : 'Money OUT'}
                </div>
                <SplitTemplatePicker
                  totalAmount={(targetCents / 100).toFixed(2)}
                  accounts={allAccounts}
                  classes={classList}
                  triggerLabel="Split Template"
                  subtitle="Apply a saved percentage or fixed split to this bank transaction."
                  onApply={(computed, tpl) => {
                    if (!computed.length) return;
                    const mapped = computed.map((l) => ({
                      accountId: l.accountId,
                      amount: Math.abs(parseFloat(l.amount) || 0).toFixed(2),
                      classId: l.classId ?? '',
                      memo: l.memo ?? '',
                    }));
                    const nonZero = mapped.filter((l) => (parseFloat(l.amount) || 0) > 0);
                    setSplitLinesDraft(nonZero.length >= 2 ? nonZero : mapped);
                    toast(`Applied split template "${tpl.name}".`, 'info');
                  }}
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {(vendorsList.length > 0 || otherNamesList.length > 0) && (
                  <div>
                    <Label htmlFor="split-payee-select">Vendor / Payee (optional)</Label>
                    <Select
                      id="split-payee-select"
                      value={splitPayeeRef}
                      onChange={(e) => setSplitPayeeRef(e.target.value)}
                    >
                      <option value="">None (use bank payee text)</option>
                      {vendorsList.length > 0 && (
                        <optgroup label="Vendors">
                          {vendorsList.map((v) => (
                            <option key={v.id} value={`vendor:${v.id}`}>
                              {v.displayName}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {otherNamesList.length > 0 && (
                        <optgroup label="Other Names">
                          {otherNamesList.map((o) => (
                            <option key={o.id} value={`other:${o.id}`}>
                              {o.name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </Select>
                  </div>
                )}
                <div>
                  <Label htmlFor="split-memo-input">Memo</Label>
                  <Input
                    id="split-memo-input"
                    value={splitMemo}
                    onChange={(e) => setSplitMemo(e.target.value)}
                    placeholder="Optional memo"
                  />
                </div>
              </div>

              <div className="space-y-2">
                {splitLinesDraft.map((line, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                    <div className={classOn && classList.length > 0 ? 'col-span-4' : 'col-span-5'}>
                      <AccountSelect
                        aria-label={`Split line ${idx + 1} account`}
                        placeholder="Account…"
                        value={line.accountId}
                        onChange={(id) =>
                          setSplitLinesDraft((prev) => prev.map((r, i) => (i === idx ? { ...r, accountId: id } : r)))
                        }
                        choices={accountChoices}
                        accounts={allAccounts}
                        newAccountType={parseFloat(splitTxn.amount) > 0 ? 'income' : 'expense'}
                        onAccountCreated={(a) => setAllAccounts((prev) => [...prev, a as unknown as Account])}
                      />
                    </div>
                    <div className="col-span-2">
                      <AmountInput
                        aria-label={`Split line ${idx + 1} amount`}
                        placeholder="0.00"
                        value={line.amount}
                        onChange={(e) =>
                          setSplitLinesDraft((prev) => prev.map((r, i) => (i === idx ? { ...r, amount: e.target.value } : r)))
                        }
                      />
                    </div>
                    {classOn && classList.length > 0 && (
                      <div className="col-span-2">
                        <Select
                          aria-label={`Split line ${idx + 1} class`}
                          value={line.classId}
                          onChange={(e) =>
                            setSplitLinesDraft((prev) => prev.map((r, i) => (i === idx ? { ...r, classId: e.target.value } : r)))
                          }
                        >
                          <option value="">No class</option>
                          {classList.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}
                    <div className={classOn && classList.length > 0 ? 'col-span-3' : 'col-span-4'}>
                      <Input
                        aria-label={`Split line ${idx + 1} memo`}
                        placeholder="Line memo"
                        value={line.memo}
                        onChange={(e) =>
                          setSplitLinesDraft((prev) => prev.map((r, i) => (i === idx ? { ...r, memo: e.target.value } : r)))
                        }
                      />
                    </div>
                    <div className="col-span-1 flex justify-end">
                      {splitLinesDraft.length > 2 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`Remove split line ${idx + 1}`}
                          onClick={() => setSplitLinesDraft((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          <Trash2 className="h-4 w-4 text-red-500" />
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    setSplitLinesDraft((prev) => [
                      ...prev,
                      {
                        accountId: '',
                        amount: remainingCents > 0 ? (remainingCents / 100).toFixed(2) : '',
                        classId: '',
                        memo: '',
                      },
                    ])
                  }
                >
                  <Plus className="h-3.5 w-3.5" /> Add Split Line
                </Button>
              </div>
            </div>
          </Modal>
        );
      })()}

      {ruleDraft && (
        <BankRuleDialog
          initial={ruleDraft}
          nameFollowsText={!ruleDraft.id}
          hint={
            ruleDraft.id
              ? 'This rule fills in the line. Change what it looks for or where it puts lines, then test it.'
              : 'Shorten the text to the part of the bank line that is always there, such as AMAZON. Then click “Test on recent lines” to see what the rule would catch.'
          }
          accounts={allAccounts.filter((a) => (a as { isActive?: boolean }).isActive !== false)}
          classList={classList.filter((c) => (c as { isActive?: boolean }).isActive !== false)}
          bankAccounts={bankAccounts}
          onSaved={() => {
            setRuleDraft(null);
            // The lines still waiting take the rule's suggestion now.
            if (selectedBankAccountId) void fetchSuggestions(selectedBankAccountId);
          }}
          onClose={() => setRuleDraft(null)}
        />
      )}
    </main>
  );
}
