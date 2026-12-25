'use client';
/**
 * Bank Feeds / Import — where bank transactions come into Ironbooks.
 *
 * Ironbooks never connects to your bank or a third-party feed service: transactions come in from
 * the statement files you get from your bank (a PDF or scan of the statement, Excel, CSV, OFX /
 * QFX / QBO), from a spreadsheet
 * pasted into Batch Enter, or typed straight into an account register. Imported lines wait in
 * Review bank transactions, where suggested accounts (rules, your history, the learned model and
 * optional local AI) are confirmed before anything posts.
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { BookOpen, FileUp, ListChecks, Rss, Table2 } from 'lucide-react';
import { Badge, Card, PageHeader } from '@/components/ui';
import { Help } from '@/components/Help';
import { api } from '@/lib/client';

const PATHS = [
  {
    href: '/banking',
    icon: FileUp,
    title: 'Import a statement file',
    body: 'Import the statement your bank gives you: a PDF or a scan of it (read and tied out to its balances on this computer), Excel, CSV, OFX, QFX or QBO. Lines already imported are skipped.',
    cta: 'Import a file',
  },
  {
    href: '/bank-review',
    icon: ListChecks,
    title: 'Review bank transactions',
    body: 'Confirm the suggested account for each imported line, match it to something you already entered, or exclude it. Nothing posts until you confirm.',
    cta: 'Review transactions',
  },
  {
    href: '/accountant/batch-enter',
    icon: Table2,
    title: 'Batch enter from a spreadsheet',
    body: 'Copy rows from Excel or Google Sheets and paste them in. Columns are matched by their headers.',
    cta: 'Open Batch Enter',
  },
  {
    href: '/registers',
    icon: BookOpen,
    title: 'Type into a register',
    body: 'Open any account’s register and enter transactions on the blank row at the bottom, like a checkbook.',
    cta: 'Open registers',
  },
];

export default function BankFeedsPage() {
  const [unreviewedCount, setUnreviewedCount] = useState(0);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const accounts = await api.get<Array<{ id: string }>>('/api/bank-accounts');
        if (!live || !Array.isArray(accounts) || accounts.length === 0) return;
        const counts = await Promise.all(
          accounts.map(async (ba) => {
            try {
              const rows = await api.get<unknown[]>(
                `/api/bank-transactions?bankAccountId=${encodeURIComponent(ba.id)}&filter=unreviewed`,
              );
              return Array.isArray(rows) ? rows.length : 0;
            } catch {
              return 0;
            }
          }),
        );
        if (live) setUnreviewedCount(counts.reduce((sum, n) => sum + n, 0));
      } catch {
        // Best-effort: omit badge if accounts/counts fail to load.
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Bank Feeds / Import" icon={Rss} />
      <p className="text-sm text-navy/60 mb-6 max-w-3xl">
        Ironbooks does not connect to your bank or to any feed service. Your bank data comes in only from files you choose,
        and it stays on this computer. At month end, reconcile <Help term="reconcile" side="bottom" /> each account against
        its statement.
      </p>
      <div className="grid gap-4 md:grid-cols-2">
        {PATHS.map((p) => {
          const Icon = p.icon;
          return (
            <Card key={p.href} className="p-6 flex flex-col">
              <div className="flex flex-wrap items-center gap-2 mb-2">
                <Icon className="h-5 w-5 text-electric" />
                <h2 className="text-lg font-bold text-navy">{p.title}</h2>
                {p.href === '/bank-review' && unreviewedCount > 0 && (
                  <Badge tone="warning" className="ml-auto">
                    {unreviewedCount} {unreviewedCount === 1 ? 'transaction' : 'transactions'} waiting for review
                  </Badge>
                )}
              </div>
              <p className="text-sm text-navy/70 flex-1">{p.body}</p>
              <div className="mt-4">
                <Link
                  href={p.href}
                  className="inline-flex items-center justify-center gap-2 rounded-lg font-semibold bg-electric text-white hover:bg-electric/90 shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-electric/50 focus-visible:ring-offset-1 px-4 py-2 text-sm"
                >
                  {p.cta}
                </Link>
              </div>
            </Card>
          );
        })}
      </div>
    </main>
  );
}
