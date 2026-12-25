/**
 * "Turn This Fix Into a Rule" loop — client-side coding tracker & rule deduplication (Pillar 3).
 *
 * Tracks manual categorizations and GL reclassifications in `sessionStorage` keyed by
 * normalized payee + target non-control account. Once a user codes or reclassifies >= 2
 * transactions for the same payee to the same account (either in one batch of >= 2 or across
 * 2+ single actions), dispatches `'ironbooks:rule-suggestion'` on `window` unless already
 * dismissed in this session.
 *
 * Safe in SSR and test environments (graceful in-memory fallback when `sessionStorage` is absent).
 */
import { normalizeDescription, patternNamesNoPayee, ruleMatches, type RuleLike } from '@/lib/bankRules/core';

export const RULE_SUGGESTION_EVENT = 'ironbooks:rule-suggestion';
export const RULE_SUGGESTION_THRESHOLD = 2;

const COUNTS_STORAGE_KEY = 'ironbooks:rule-suggestion:counts';
const DISMISSED_STORAGE_KEY = 'ironbooks:rule-suggestion:dismissed';
const MAX_TRACKED_KEYS = 200;

export interface RecordPayeeCodingInput {
  payee: string | null | undefined;
  accountId: string;
  accountLabel: string;
  classId?: string | null;
  /** Number of transactions coded in this action (default 1; pass >=2 for a batch). */
  count?: number;
  direction?: 'in' | 'out' | 'any';
  /** Guard against ever suggesting a bank rule targeting a control account. */
  isControlAccount?: boolean;
}

export interface RuleSuggestionPayload {
  payee: string;
  normalizedPayee: string;
  accountId: string;
  accountLabel: string;
  classId?: string | null;
  count: number;
  direction: 'in' | 'out' | 'any';
}

export interface ExistingBankRuleLike extends RuleLike {
  setAccountId?: string | null;
}

// In-memory fallback when sessionStorage is unavailable (SSR / Node unit tests / restricted storage).
let memCounts: Record<string, number> = {};
let memDismissed: Record<string, true> = {};

function getStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage;
    if (typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch {
    /* privacy mode or sandboxed iframe */
  }
  return null;
}

function readCounts(): Record<string, number> {
  const store = getStorage();
  if (!store) return { ...memCounts };
  try {
    const raw = store.getItem(COUNTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, number>)
      : {};
  } catch {
    return {};
  }
}

function writeCounts(counts: Record<string, number>): void {
  const entries = Object.entries(counts);
  const trimmed =
    entries.length > MAX_TRACKED_KEYS
      ? Object.fromEntries(entries.slice(entries.length - MAX_TRACKED_KEYS))
      : counts;
  const store = getStorage();
  if (!store) {
    memCounts = trimmed;
    return;
  }
  try {
    store.setItem(COUNTS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    memCounts = trimmed;
  }
}

function readDismissed(): Record<string, true> {
  const store = getStorage();
  if (!store) return { ...memDismissed };
  try {
    const raw = store.getItem(DISMISSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, true>)
      : {};
  } catch {
    return {};
  }
}

function writeDismissed(dismissed: Record<string, true>): void {
  const store = getStorage();
  if (!store) {
    memDismissed = { ...dismissed };
    return;
  }
  try {
    store.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(dismissed));
  } catch {
    memDismissed = { ...dismissed };
  }
}

/** Normalize a payee name into a stable rule-matching key, or empty string if generic/unusable. */
export function normalizeRulePayee(raw: string | null | undefined): string {
  const trimmed = String(raw ?? '').trim();
  if (trimmed.length < 2) return '';
  const norm = normalizeDescription(trimmed);
  if (norm && norm.length >= 2 && !patternNamesNoPayee(norm)) return norm;
  const clean = trimmed
    .toUpperCase()
    .replace(/[^A-Z0-9&' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length < 2 || patternNamesNoPayee(clean)) return '';
  return clean;
}

export function ruleSuggestionKey(normalizedPayee: string, accountId: string): string {
  return `${normalizedPayee.trim().toLowerCase()}::${accountId}`;
}

export function isRuleSuggestionDismissed(normalizedPayee: string, accountId: string): boolean {
  const key = ruleSuggestionKey(normalizedPayee, accountId);
  return Boolean(readDismissed()[key]);
}

export function dismissRuleSuggestion(normalizedPayee: string, accountId: string): void {
  const key = ruleSuggestionKey(normalizedPayee, accountId);
  const dismissed = readDismissed();
  dismissed[key] = true;
  writeDismissed(dismissed);
}

/** Reset counts and dismissals (intended for tests). */
export function clearRuleSuggestionState(): void {
  memCounts = {};
  memDismissed = {};
  const store = getStorage();
  if (store) {
    try {
      store.removeItem(COUNTS_STORAGE_KEY);
      store.removeItem(DISMISSED_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Record one or more manual categorizations / reclassifications for `payee -> accountId`.
 * Emits `'ironbooks:rule-suggestion'` and returns the suggestion payload when the cumulative
 * count reaches `RULE_SUGGESTION_THRESHOLD` (2) and the combo has not been dismissed.
 */
export function recordPayeeCoding(input: RecordPayeeCodingInput): RuleSuggestionPayload | null {
  if (input.isControlAccount) return null;
  if (!input.accountId || !input.accountLabel?.trim()) return null;
  const rawPayee = String(input.payee ?? '').trim();
  const normalizedPayee = normalizeRulePayee(rawPayee);
  if (!normalizedPayee) return null;

  const increment = Math.max(1, Math.trunc(input.count ?? 1));
  const key = ruleSuggestionKey(normalizedPayee, input.accountId);
  const counts = readCounts();
  const nextCount = (Number(counts[key]) || 0) + increment;
  counts[key] = nextCount;
  writeCounts(counts);

  if (nextCount < RULE_SUGGESTION_THRESHOLD) return null;
  if (isRuleSuggestionDismissed(normalizedPayee, input.accountId)) return null;

  const payload: RuleSuggestionPayload = {
    payee: rawPayee,
    normalizedPayee,
    accountId: input.accountId,
    accountLabel: input.accountLabel.trim(),
    classId: input.classId ?? null,
    count: nextCount,
    direction: input.direction ?? 'any',
  };

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent<RuleSuggestionPayload>(RULE_SUGGESTION_EVENT, { detail: payload }));
    } catch {
      /* ignore non-DOM environments */
    }
  }

  return payload;
}

/**
 * True when an active bank rule already covers this payee and routes it to the same account.
 */
export function hasEquivalentBankRule(
  rules: readonly ExistingBankRuleLike[],
  suggestion: Pick<RuleSuggestionPayload, 'payee' | 'normalizedPayee' | 'accountId' | 'direction'>,
): boolean {
  const sampleAmount = suggestion.direction === 'in' ? '100.00' : '-100.00';
  const syntheticTxn = {
    payee: suggestion.payee,
    description: suggestion.payee,
    bankPayee: suggestion.normalizedPayee,
    amount: sampleAmount,
  };
  const targetNorm = suggestion.normalizedPayee.toLowerCase();

  for (const r of rules) {
    if (r.enabled === false || r.isActive === false) continue;
    if (r.setAccountId !== suggestion.accountId) continue;
    // Direct normalized value match OR full rule matcher evaluation against a synthetic line.
    const mv = (r.matchValue ?? '').trim().toLowerCase();
    if (mv && (mv === targetNorm || targetNorm.includes(mv) || mv.includes(targetNorm))) {
      const ruleDir = r.direction ?? 'any';
      if (
        ruleDir === 'any' ||
        suggestion.direction === 'any' ||
        ruleDir === suggestion.direction
      ) {
        return true;
      }
    }
    if (ruleMatches(r, syntheticTxn)) return true;
  }
  return false;
}
