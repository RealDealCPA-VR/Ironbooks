'use client';
/**
 * Non-blocking, 350ms debounced pre-save guardrail hook (Pillar 3).
 *
 * Uses raw `fetch` with a real `AbortController` (aborted on cleanup so stale requests are
 * cancelled over the network) rather than `api.post`, because `api.post` triggers
 * `writeHooks.after` → `resetPageFormChanges()`, which would wipe `LeaveGuard` dirty state
 * while the user is still typing! Chains `.catch(() => null)` directly so read-only / restricted
 * roles fail open silently (`lib/permissions/model.test.ts`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EntryGuardrailsResult, GuardrailWarning } from '@/lib/services/entryGuardrails';
import type { EntryGuardrailKind } from '@/lib/validation/uxGuardrails';

export interface UseEntryGuardrailsInput {
  kind: EntryGuardrailKind;
  date: string;
  amount: string | number;
  payeeName?: string | null;
  vendorId?: string | null;
  customerId?: string | null;
  accountIds?: string[];
  excludeEntryId?: string | null;
  excludeDocId?: string | null;
  isRefund?: boolean;
  /** Set false while a modal is closed or the form is still loading. */
  enabled?: boolean;
}

export interface UseEntryGuardrailsResult {
  warnings: GuardrailWarning[];
  allWarnings: GuardrailWarning[];
  loading: boolean;
  dismiss: (id: string) => void;
  resetDismissed: () => void;
}

const DEBOUNCE_MS = 350;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeAmountInput(raw: string | number): string | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return raw.toFixed(2);
  }
  const cleaned = raw.trim().replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  return cleaned;
}

export function useEntryGuardrails(input: UseEntryGuardrailsInput): UseEntryGuardrailsResult {
  const enabled = input.enabled !== false;
  const [allWarnings, setAllWarnings] = useState<GuardrailWarning[]>([]);
  const [loading, setLoading] = useState(false);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const seqRef = useRef(0);

  const normalizedAccounts = useMemo(() => {
    const uniq = new Set<string>();
    for (const id of input.accountIds ?? []) {
      if (id && UUID_RE.test(id)) uniq.add(id);
    }
    return [...uniq].sort();
  }, [input.accountIds]);

  const accountsKey = normalizedAccounts.join(',');
  const trimmedDate = (input.date ?? '').trim();
  const normalizedAmt = normalizeAmountInput(input.amount);
  const trimmedPayee = (input.payeeName ?? '').trim() || null;
  const validVendorId = input.vendorId && UUID_RE.test(input.vendorId) ? input.vendorId : null;
  const validCustomerId = input.customerId && UUID_RE.test(input.customerId) ? input.customerId : null;
  const validExcludeEntryId =
    input.excludeEntryId && UUID_RE.test(input.excludeEntryId) ? input.excludeEntryId : null;
  const validExcludeDocId =
    input.excludeDocId && UUID_RE.test(input.excludeDocId) ? input.excludeDocId : null;

  useEffect(() => {
    if (!enabled || !ISO_DAY_RE.test(trimmedDate)) {
      seqRef.current += 1;
      setAllWarnings([]);
      setLoading(false);
      return;
    }

    const amtToSend = normalizedAmt ?? '0.00';
    const hasNonZeroAmount = amtToSend !== '0.00' && amtToSend !== '0' && amtToSend !== '-0.00';
    const hasParty = Boolean(validVendorId || validCustomerId || trimmedPayee);
    const hasAccounts = normalizedAccounts.length > 0;

    // Avoid firing on a completely blank form with today's date (zero noise on initial mount).
    const todayLocal = new Date();
    const todayStr = `${todayLocal.getFullYear()}-${String(todayLocal.getMonth() + 1).padStart(2, '0')}-${String(todayLocal.getDate()).padStart(2, '0')}`;
    const dateChanged = trimmedDate !== todayStr;

    if (!hasNonZeroAmount && !hasAccounts && !dateChanged) {
      seqRef.current += 1;
      setAllWarnings([]);
      setLoading(false);
      return;
    }

    // If only date changed to another normal nearby date with no party/accounts/amount, we still check
    // (catches Jan/Feb year-boundary typo right when the user types the date!).
    const payload = {
      kind: input.kind,
      date: trimmedDate,
      amount: amtToSend,
      ...(trimmedPayee ? { payeeName: trimmedPayee } : {}),
      ...(validVendorId ? { vendorId: validVendorId } : {}),
      ...(validCustomerId ? { customerId: validCustomerId } : {}),
      ...(hasAccounts ? { accountIds: normalizedAccounts } : {}),
      ...(validExcludeEntryId ? { excludeEntryId: validExcludeEntryId } : {}),
      ...(validExcludeDocId ? { excludeDocId: validExcludeDocId } : {}),
      ...(input.isRefund ? { isRefund: true } : {}),
    };

    // Suppress unused variable lint if hasParty isn't directly branched on.
    void hasParty;

    let cancelled = false;
    const mySeq = ++seqRef.current;
    const controller = new AbortController();

    const timer = setTimeout(() => {
      setLoading(true);
      void fetch('/api/transactions/guardrails', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
        cache: 'no-store',
      })
        .then((r) => (r.ok ? (r.json() as Promise<EntryGuardrailsResult>) : null))
        .catch(() => null)
        .then((res) => {
          if (cancelled || mySeq !== seqRef.current) return;
          setAllWarnings(Array.isArray(res?.warnings) ? res.warnings : []);
        })
        .finally(() => {
          if (!cancelled && mySeq === seqRef.current) setLoading(false);
        });
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    input.kind,
    trimmedDate,
    normalizedAmt,
    trimmedPayee,
    validVendorId,
    validCustomerId,
    accountsKey,
    validExcludeEntryId,
    validExcludeDocId,
    input.isRefund,
  ]);

  const dismiss = useCallback((id: string) => {
    setDismissedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const resetDismissed = useCallback(() => {
    setDismissedIds(new Set());
  }, []);

  const warnings = useMemo(
    () => allWarnings.filter((w) => !dismissedIds.has(w.id)),
    [allWarnings, dismissedIds],
  );

  return { warnings, allWarnings, loading, dismiss, resetDismissed };
}
