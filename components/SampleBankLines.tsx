'use client';
/**
 * "Load sample transactions" in the empty To Review list of Review bank transactions
 * (app/bank-review/page.tsx).
 *
 * POST /api/demo-feed (lib/services/demoFeed.ts) puts eight made-up statement lines into the feed
 * of one bank account, so the review (suggestions, rules, matching, adding) can be tried without a
 * statement file. Made-up lines have no place in real books: one an "Add automatically" rule
 * matches would even be posted the next time the account is opened. So the button shows only
 * while the open company file is a practice copy (a sandbox or a training file, the same flag as
 * the orange bar, lib/sandboxClient.ts). In the real books a new user, whose feed is still empty,
 * is told where to try it instead.
 */
import * as React from 'react';
import { FlaskConical } from 'lucide-react';
import { Button, toast, toastError } from '@/components/ui';
import { api } from '@/lib/client';
import { fetchSandboxBanner } from '@/lib/sandboxClient';

/** The answer of POST /api/demo-feed. */
export interface SampleFeedResult {
  imported: number;
  total: number;
  skipped: number;
}

/** What the screen says after a load: the lines are loaded only once per account. */
export function sampleFeedMessage(r: SampleFeedResult): string {
  if (r.imported === 0) return "The sample transactions are already in this account's feed: they are loaded only once.";
  const lines = `${r.imported} sample transaction${r.imported === 1 ? '' : 's'}`;
  return r.skipped > 0 ? `Loaded ${lines} to practice on (${r.skipped} were already there).` : `Loaded ${lines} to practice on.`;
}

export function SampleBankLines({
  bankAccountId,
  feedEmpty,
  onLoaded,
}: {
  bankAccountId: string;
  /** The account has no feed lines at all (none to review, matched or excluded). */
  feedEmpty: boolean;
  /** Reload the lines after a load. */
  onLoaded: () => void | Promise<void>;
}) {
  // null until the server has said whether this is a practice copy.
  const [practice, setPractice] = React.useState<boolean | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    let alive = true;
    fetchSandboxBanner().then((s) => {
      if (alive) setPractice(Boolean(s?.active));
    });
    return () => {
      alive = false;
    };
  }, []);

  if (practice === null) return null;
  if (!practice) {
    if (!feedEmpty) return null;
    return (
      <p className="mt-3 max-w-sm text-xs text-navy/50" data-sample-bank-lines="hint">
        To practice on made-up lines first, open a practice copy (Setup › Try it on a copy) and load sample transactions
        there. Your real books stay as they are.
      </p>
    );
  }

  async function load() {
    setBusy(true);
    try {
      const r = await api.post<SampleFeedResult>('/api/demo-feed', { bankAccountId });
      toast(sampleFeedMessage(r), r.imported > 0 ? 'success' : 'info');
      await onLoaded();
    } catch (err) {
      toastError(err, 'Could not load the sample transactions.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 flex flex-col items-center gap-1" data-sample-bank-lines="button">
      <Button type="button" variant="secondary" size="sm" loading={busy} onClick={load}>
        {!busy && <FlaskConical className="h-4 w-4" aria-hidden="true" />}
        Load sample transactions
      </Button>
      <p className="max-w-sm text-xs text-navy/50">
        Eight made-up bank lines to practice on. This is a practice copy, so your real books are not touched.
      </p>
    </div>
  );
}
