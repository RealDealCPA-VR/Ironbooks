'use client';
/**
 * <RuleSuggestionToast /> — non-intrusive floating prompt for "Turn This Fix Into a Rule" (Pillar 3).
 *
 * Mounted once in AppShell (wired by Wave 2 integrator-doer). Listens for
 * `'ironbooks:rule-suggestion'` events dispatched by `recordPayeeCoding()`, verifies via
 * `GET /api/bank-rules` (soft `.catch(() => null)`) that no equivalent rule already exists, and
 * offers 1-click **Create Bank Rule** (`POST /api/bank-rules`) or **Dismiss**.
 */
import { useEffect, useRef, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { Button, toast, toastError } from '@/components/ui';
import { api } from '@/lib/client';
import {
  RULE_SUGGESTION_EVENT,
  dismissRuleSuggestion,
  hasEquivalentBankRule,
  isRuleSuggestionDismissed,
  ruleSuggestionKey,
  type ExistingBankRuleLike,
  type RuleSuggestionPayload,
} from '@/lib/ruleSuggestion';

export function RuleSuggestionToast() {
  const [current, setCurrent] = useState<RuleSuggestionPayload | null>(null);
  const [creating, setCreating] = useState(false);
  const activeKeyRef = useRef<string | null>(null);

  useEffect(() => {
    activeKeyRef.current = current ? ruleSuggestionKey(current.normalizedPayee, current.accountId) : null;
  }, [current]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let disposed = false;

    const onSuggestion = (event: Event) => {
      const detail = (event as CustomEvent<RuleSuggestionPayload>).detail;
      if (!detail || !detail.normalizedPayee || !detail.accountId) return;
      if (isRuleSuggestionDismissed(detail.normalizedPayee, detail.accountId)) return;

      const key = ruleSuggestionKey(detail.normalizedPayee, detail.accountId);
      if (activeKeyRef.current === key) return;

      // Soft lookup: roles without Banking access get null and never see an un-actionable prompt.
      void api
        .get<{ rules?: ExistingBankRuleLike[] }>('/api/bank-rules')
        .catch(() => null)
        .then((res) => {
          if (disposed || !res) return;
          if (isRuleSuggestionDismissed(detail.normalizedPayee, detail.accountId)) return;
          const existing = Array.isArray(res.rules) ? res.rules : [];
          if (hasEquivalentBankRule(existing, detail)) return;
          setCurrent(detail);
        });
    };

    window.addEventListener(RULE_SUGGESTION_EVENT, onSuggestion as EventListener);
    return () => {
      disposed = true;
      window.removeEventListener(RULE_SUGGESTION_EVENT, onSuggestion as EventListener);
    };
  }, []);

  if (!current) return null;

  async function handleCreateRule() {
    if (!current) return;
    setCreating(true);
    try {
      await api.post('/api/bank-rules', {
        name: current.payee.slice(0, 255),
        matchField: 'any',
        matchOperator: 'contains',
        matchValue: (current.normalizedPayee || current.payee).slice(0, 255),
        direction: current.direction ?? 'any',
        setAccountId: current.accountId,
        ...(current.classId ? { setClassId: current.classId } : {}),
        setPayee: current.payee.slice(0, 255),
        mode: 'suggest',
        enabled: true,
      });
      dismissRuleSuggestion(current.normalizedPayee, current.accountId);
      toast(`Bank rule created: ${current.payee} → ${current.accountLabel}.`, 'success');
      setCurrent(null);
    } catch (err) {
      toastError(err, 'Could not create bank rule.');
    } finally {
      setCreating(false);
    }
  }

  function handleDismiss() {
    if (!current) return;
    dismissRuleSuggestion(current.normalizedPayee, current.accountId);
    setCurrent(null);
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-rule-suggestion-toast=""
      className="fixed bottom-5 right-5 z-40 max-w-md rounded-xl border border-electric/30 bg-white p-4 shadow-2xl print-hidden"
    >
      <div className="flex items-start gap-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-electric/10 text-electric">
          <Sparkles className="h-4 w-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-navy leading-snug">
            Always code <span className="font-bold">{current.payee}</span> →{' '}
            <span className="font-bold text-electric">{current.accountLabel}</span>?
          </p>
          <p className="mt-1 text-xs text-navy/60">
            You coded {current.count} transactions this way. Create a bank rule to pre-fill future matches automatically.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button size="sm" loading={creating} onClick={() => void handleCreateRule()}>
              Create Bank Rule
            </Button>
            <Button size="sm" variant="ghost" disabled={creating} onClick={handleDismiss}>
              Dismiss
            </Button>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss rule suggestion"
          disabled={creating}
          onClick={handleDismiss}
          className="rounded p-1 text-navy/40 hover:bg-slate-100 hover:text-navy"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export default RuleSuggestionToast;
