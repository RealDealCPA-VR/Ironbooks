'use client';
/**
 * "What's left after converting": the steps a "Start fresh" conversion leaves to the person
 * (lib/services/conversion/afterChecklist.ts), each with the screen where it is done. Shown under
 * the result after Convert, and at the top of Migrate from QuickBooks for a company that was
 * converted (the latest conversion), so it is still there the next day.
 *
 * Steps Ironbooks can see are done tick themselves (report card signed, closing date set, backup
 * made); the others have a box to tick. Shows nothing while there is no conversion.
 *
 * GET /api/conversion?checklist=1[&id=]; POST { action: 'checklist', id, key, done }.
 */
import * as React from 'react';
import Link from 'next/link';
import { CheckCircle2 } from 'lucide-react';
import { Card } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import type { AfterConversionChecklist } from '@/lib/services/conversion/afterChecklist';

const message = (err: unknown) => (err instanceof ApiError || err instanceof Error ? err.message : String(err));

export const CONVERSION_CHECKLIST_CHANGED_EVENT = 'ironbooks:conversion-checklist-changed';

/**
 * Tell every list on the page to read itself again: call when a conversion finishes or a step is
 * ticked. The list at the top of Migrate from QuickBooks is for the latest conversion, read when
 * the page opened: after Convert it still showed the conversion before (or nothing), while the new
 * list sat under the result.
 */
export function notifyConversionChecklistChanged(/** The list that already has the new state, if one does. */ from?: object): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(CONVERSION_CHECKLIST_CHANGED_EVENT, { detail: from }));
}

export function AfterConversion({ runId, card = false }: { runId?: string | null; /** Draw it as a card of its own (the top of the page). */ card?: boolean }) {
  const [list, setList] = React.useState<AfterConversionChecklist | null>(null);
  const [saving, setSaving] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  /** This list, as the sender of a change it already shows. */
  const self = React.useRef({});

  React.useEffect(() => {
    let live = true;
    /** Number of the latest request: an answer to an earlier one is out of date. */
    let asked = 0;
    const read = () => {
      const mine = ++asked;
      api
        .get<{ checklist: AfterConversionChecklist | null }>(`/api/conversion?checklist=1${runId ? `&id=${encodeURIComponent(runId)}` : ''}`)
        .then((r) => {
          if (live && mine === asked) setList(r?.checklist ?? null);
        })
        .catch(() => {
          // Not being able to read the list must not get in the way of the screen it sits on.
        });
    };
    read();
    const changed = (e: Event) => {
      if ((e as CustomEvent).detail !== self.current) read();
    };
    window.addEventListener(CONVERSION_CHECKLIST_CHANGED_EVENT, changed);
    return () => {
      live = false;
      window.removeEventListener(CONVERSION_CHECKLIST_CHANGED_EVENT, changed);
    };
  }, [runId]);

  async function tick(key: string, done: boolean) {
    if (!list) return;
    setSaving(key);
    setError(null);
    try {
      const r = await api.post<{ checklist: AfterConversionChecklist }>('/api/conversion', { action: 'checklist', id: list.runId, key, done });
      setList(r.checklist);
      // The same list can be on the page twice (at the top, and under a conversion's result).
      notifyConversionChecklistChanged(self.current);
    } catch (err) {
      setError(message(err));
    } finally {
      setSaving(null);
    }
  }

  if (!list) return null;
  const allDone = list.done === list.total;

  const body = (
    <section data-testid="after-conversion" aria-label="What's left after converting" className="space-y-3">
      <div>
        <h3 className="font-semibold text-navy">
          What&apos;s left after converting{' '}
          <span className="font-normal text-navy/50">
            ({list.done} of {list.total} done)
          </span>
        </h3>
        <p className="text-sm text-navy/60">
          {allDone
            ? 'Everything is done. Enter new work from the day after your QuickBooks balances.'
            : 'The conversion brought your lists, balances and open invoices and bills. These are still yours to do, in any order.'}
        </p>
      </div>
      <ul className="space-y-2">
        {list.steps.map((s) => (
          <li key={s.key} className="flex gap-3 rounded-lg border border-slate-100 p-3 text-sm" data-done={s.done ? '' : undefined}>
            {s.how === 'auto' ? (
              s.done ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-label="done" />
              ) : (
                <span className="mt-0.5 h-4 w-4 shrink-0 rounded-full border border-navy/30" aria-label="not done yet" role="img" />
              )
            ) : (
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-label={`Done: ${s.title}`}
                checked={s.done}
                disabled={saving === s.key}
                onChange={(e) => void tick(s.key, e.target.checked)}
              />
            )}
            <span>
              <b className={s.done ? 'text-navy/60 line-through' : 'text-navy'}>{s.title}</b>
              <br />
              <span className="text-navy/60">{s.detail}</span>{' '}
              <Link href={s.href} className="font-medium text-electric underline">
                {s.linkLabel}
              </Link>
              {s.how === 'auto' && !s.done && <span className="text-navy/40"> · Ironbooks ticks this when it is done.</span>}
            </span>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
    </section>
  );
  return card ? <Card className="p-6">{body}</Card> : body;
}
