/**
 * The report card's headline checks, one row each (pure: the screen and the PDF both use it):
 * Trial Balance totals, A/R and A/P against QuickBooks and against the documents behind them, and
 * each bank and credit card account.
 */
import { Money } from '@/lib/money';
import type { ReportCard, ReportCardSubledger } from './reportCard';

export interface ReportCardCheck {
  label: string;
  /** Amounts as stored on the card; null when there is no figure on that side. */
  quickbooks: string | null;
  ironbooks: string | null;
  /** Shown in place of a missing QuickBooks figure. */
  quickbooksNote?: string;
  ok: boolean;
}

function subledgerChecks(s: ReportCardSubledger): ReportCardCheck[] {
  const docs = s.side === 'ar' ? 'open invoices' : 'unpaid bills';
  const rows: ReportCardCheck[] = [
    {
      label: `${s.title}: QuickBooks Trial Balance against the Ironbooks account`,
      quickbooks: s.quickbooksTrialBalance,
      ironbooks: s.ironbooksAccount,
      ok: Money.eq(s.quickbooksTrialBalance, s.ironbooksAccount),
    },
    {
      label: `${s.title}: QuickBooks ${s.reportName} report against the ${docs} in Ironbooks`,
      quickbooks: s.quickbooksReport,
      quickbooksNote: 'not converted',
      ironbooks: s.ironbooksDocuments,
      // With no report converted, the documents must still add up to the account.
      ok: Money.eq(s.quickbooksReport ?? s.ironbooksAccount, s.ironbooksDocuments),
    },
  ];
  // QuickBooks disagreeing with itself gets a row of its own, so the two rows above stay readable.
  if (s.quickbooksReport !== null && !Money.eq(s.quickbooksReport, s.quickbooksTrialBalance)) {
    rows.push({
      label: `${s.title}: in QuickBooks itself, the ${s.reportName} report does not equal the Trial Balance`,
      quickbooks: null,
      ironbooks: null,
      ok: false,
    });
  }
  return rows;
}

export function reportCardChecks(card: ReportCard): ReportCardCheck[] {
  const tb = card.trialBalance;
  return [
    { label: 'Trial Balance: total debits', quickbooks: tb.quickbooksDebits, ironbooks: tb.ironbooksDebits, ok: Money.eq(tb.quickbooksDebits, tb.ironbooksDebits) },
    { label: 'Trial Balance: total credits', quickbooks: tb.quickbooksCredits, ironbooks: tb.ironbooksCredits, ok: Money.eq(tb.quickbooksCredits, tb.ironbooksCredits) },
    {
      label: `Trial Balance: ${tb.lines.length} ${tb.lines.length === 1 ? 'line' : 'lines'} compared, ${tb.differences} different`,
      quickbooks: null,
      ironbooks: null,
      ok: tb.differences === 0,
    },
    ...subledgerChecks(card.receivables),
    ...subledgerChecks(card.payables),
    ...card.banks.map((b) => ({ label: b.account, quickbooks: b.quickbooks, ironbooks: b.ironbooks, ok: Money.isZero(b.difference) })),
  ];
}

/** How many accounts of the card have entries dated after its date (a card saved before that list existed: none). */
export const reportCardLaterCount = (card: Pick<ReportCard, 'later'>): number => card.later?.length ?? 0;

/**
 * The card's verdict in one line, as the screen shows it. The PDF says the same in rows of its
 * own (reportCard.ts): a cell there prints one short line.
 *
 * "To the penny" is said only when nothing is left out of the comparison. A card whose accounts
 * have entries dated after its date still matches on that date, and says what it did not compare:
 * a balance entered a second time with a later date ties on the card and is wrong today.
 */
export function reportCardVerdict(card: ReportCard, opts: { rehearsal?: boolean } = {}): string {
  const n = card.differences.length;
  if (!card.matches) return `${n} ${n === 1 ? 'difference' : 'differences'} between Ironbooks and QuickBooks as of ${card.asOf}.`;
  const match = opts.rehearsal ? 'would match' : 'matches';
  const later = reportCardLaterCount(card);
  if (!later) return `Ironbooks ${match} QuickBooks to the penny as of ${card.asOf}.`;
  return `Ironbooks ${match} QuickBooks as of ${card.asOf}. ${later === 1 ? 'One account has' : `${later} accounts have`} later entries that are not compared.`;
}

/** "12 accounts, 3 customers, …" */
export function reportCardCountsLine(card: ReportCard): string {
  const c = card.counts;
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return [
    n(c.accounts, 'account', 'accounts'),
    n(c.customers, 'customer', 'customers'),
    n(c.vendors, 'vendor', 'vendors'),
    n(c.items, 'item', 'items'),
    n(c.employees, 'employee', 'employees'),
    n(c.openInvoices, 'open invoice', 'open invoices'),
    n(c.openBills, 'unpaid bill', 'unpaid bills'),
  ].join(', ');
}
