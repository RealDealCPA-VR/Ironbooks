/**
 * Pure mapping from raw search hits to palette results. Every destination page supports
 * deep-linking (?focus=<id>, via lib/useFocusParam: customers, vendors, items, invoices, bills,
 * payments, employees, journal entries, expenses, accounts and the numbered sales / purchase
 * forms), so the href carries the matched record's id and the page opens/highlights the actual
 * record. Kept separate from route.ts so it can be unit-tested (route files may only export HTTP
 * handlers).
 *
 * Accepts Partial<SearchHits> so callers (and older tests) can pass just the groups they have.
 */
import { formatCurrency } from '@/lib/money';
import type { SearchHits } from './queries';

export interface SearchResultItem {
  type: string;
  label: string;
  href: string;
  id: string;
  /** Optional subtitle (date · payee · amount · memo snippet) to disambiguate hits. */
  description?: string;
  /** For accounts: direct Account Register route (`/registers/<id>`). */
  registerHref?: string;
}

function shortDate(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const iso = d instanceof Date ? d.toISOString() : String(d);
  return iso.length >= 10 ? iso.slice(0, 10) : iso;
}

function subtitle(...parts: Array<string | null | undefined>): string | undefined {
  const clean = parts.map((p) => (p ?? '').trim()).filter(Boolean);
  return clean.length ? clean.join(' · ') : undefined;
}

function clipMemo(memo: string | null | undefined): string | null {
  const m = (memo ?? '').trim().replace(/\s+/g, ' ');
  if (!m) return null;
  return m.length > 60 ? `${m.slice(0, 59)}…` : m;
}

const DOC_KIND_LABEL: Record<NonNullable<SearchHits['docs']>[number]['kind'], string> = {
  estimate: 'Estimate',
  sales_order: 'Sales Order',
  sales_receipt: 'Sales Receipt',
  credit_memo: 'Credit Memo',
  purchase_order: 'Purchase Order',
};
const DOC_KIND_HREF: Record<NonNullable<SearchHits['docs']>[number]['kind'], string> = {
  estimate: '/estimates',
  sales_order: '/sales-orders',
  sales_receipt: '/sales-receipts',
  credit_memo: '/credit-memos',
  purchase_order: '/purchase-orders',
};

export function buildResults(hits: Partial<SearchHits>): SearchResultItem[] {
  const results: SearchResultItem[] = [
    ...(hits.cust ?? []).map((c) => ({
      type: 'Customer',
      label: c.label,
      href: `/customers?focus=${c.id}`,
      id: c.id,
    })),
    ...(hits.vend ?? []).map((v) => ({
      type: 'Vendor',
      label: v.label,
      href: `/vendors?focus=${v.id}`,
      id: v.id,
    })),
    ...(hits.itm ?? []).map((i) => ({
      type: 'Item',
      label: i.label,
      href: `/items?focus=${i.id}`,
      id: i.id,
    })),
    ...(hits.inv ?? []).map((i) => ({
      type: 'Invoice',
      label: `Invoice #${i.ref || i.num}`,
      href: `/invoices?focus=${i.id}`,
      id: i.id,
      description: subtitle(shortDate(i.date), i.party, i.total ? formatCurrency(i.total) : null, clipMemo(i.memo)),
    })),
    ...(hits.bill ?? []).map((b) => ({
      type: 'Bill',
      label: b.num ? `Bill ${b.num}` : 'Bill (no number)',
      href: `/bills?focus=${b.id}`,
      id: b.id,
      description: subtitle(shortDate(b.date), b.party, b.total ? formatCurrency(b.total) : null, clipMemo(b.memo)),
    })),
    ...(hits.pay ?? []).map((p) => ({
      type: 'Payment',
      label: p.reference
        ? `Payment ref ${p.reference} — ${formatCurrency(p.amount)}`
        : `Payment — ${formatCurrency(p.amount)}`,
      href: `/payments?focus=${p.id}`,
      id: p.id,
      description: subtitle(shortDate(p.date), p.party, clipMemo(p.memo)),
    })),
    ...(hits.emp ?? []).map((e) => ({
      type: 'Employee',
      label: e.name,
      href: `/employees?focus=${e.id}`,
      id: e.id,
    })),
    ...(hits.acct ?? []).map((a) => ({
      type: 'Account',
      label: `${a.code} · ${a.name}`,
      href: `/accounts?focus=${a.id}`,
      registerHref: `/registers/${a.id}`,
      id: a.id,
      description: a.type ? `${a.type.charAt(0).toUpperCase()}${a.type.slice(1)}` : undefined,
    })),
    ...(hits.je ?? []).map((j) => ({
      type: 'Journal Entry',
      label: `JE #${j.entryNumber} — ${j.description}`,
      href: `/journal?focus=${j.id}`,
      id: j.id,
      description: subtitle(shortDate(j.date), j.reference ? `Ref ${j.reference}` : null),
    })),
    ...(hits.exp ?? []).map((e) => ({
      type: 'Expense',
      label: e.reference
        ? `Check/Expense #${e.reference}${e.payee ? ` — ${e.payee}` : ''} — ${formatCurrency(e.total)}`
        : e.payee
          ? `Expense — ${e.payee} — ${formatCurrency(e.total)}`
          : `Expense — ${formatCurrency(e.total)}`,
      href: `/expenses?focus=${e.id}`,
      id: e.id,
      description: subtitle(shortDate(e.date), clipMemo(e.memo)),
    })),
    ...(hits.dep ?? []).map((d) => ({
      type: 'Deposit',
      label: `Deposit — ${formatCurrency(d.total)}`,
      href: `/deposits?focus=${d.id}`,
      id: d.id,
      description: subtitle(shortDate(d.date), clipMemo(d.memo)),
    })),
    ...(hits.trf ?? []).map((t) => ({
      type: 'Transfer',
      label: `Transfer — ${formatCurrency(t.amount)}`,
      href: `/transfers?open=${t.id}`,
      id: t.id,
      description: subtitle(shortDate(t.date), clipMemo(t.memo)),
    })),
    ...(hits.bp ?? []).map((b) => ({
      type: 'Bill Payment',
      label: b.reference
        ? `Bill Payment #${b.reference} — ${formatCurrency(b.amount)}`
        : `Bill Payment — ${formatCurrency(b.amount)}`,
      href: `/pay-bills?open=${b.id}`,
      id: b.id,
      description: subtitle(shortDate(b.date), b.party),
    })),
    ...(hits.vc ?? []).map((v) => ({
      type: 'Vendor Credit',
      label: v.ref ? `Vendor Credit #${v.ref} — ${formatCurrency(v.total)}` : `Vendor Credit — ${formatCurrency(v.total)}`,
      href: `/vendor-credits?focus=${v.id}`,
      id: v.id,
      description: subtitle(shortDate(v.date), v.party, clipMemo(v.memo)),
    })),
    ...(hits.docs ?? []).map((d) => ({
      type: DOC_KIND_LABEL[d.kind],
      label: `${DOC_KIND_LABEL[d.kind]} #${d.num}`,
      href: `${DOC_KIND_HREF[d.kind]}?focus=${d.id}`,
      id: d.id,
      description: subtitle(shortDate(d.date), d.total ? formatCurrency(d.total) : null),
    })),
    // Exact-amount hits (duplicates of number/text matches are removed below).
    ...(hits.amtInv ?? []).map((i) => ({
      type: 'Invoice',
      label: `Invoice #${i.ref || i.num} — ${formatCurrency(i.total)}`,
      href: `/invoices?focus=${i.id}`,
      id: i.id,
      description: subtitle(shortDate(i.date), i.party),
    })),
    ...(hits.amtBill ?? []).map((b) => ({
      type: 'Bill',
      label: b.num ? `Bill ${b.num} — ${formatCurrency(b.total)}` : `Bill — ${formatCurrency(b.total)}`,
      href: `/bills?focus=${b.id}`,
      id: b.id,
      description: subtitle(shortDate(b.date), b.party),
    })),
    ...(hits.amtExp ?? []).map((e) => ({
      type: 'Expense',
      label: e.payee
        ? `Expense — ${e.payee} — ${formatCurrency(e.total)}`
        : `Expense — ${formatCurrency(e.total)}`,
      href: `/expenses?focus=${e.id}`,
      id: e.id,
      description: subtitle(shortDate(e.date), e.reference ? `#${e.reference}` : null, clipMemo(e.memo)),
    })),
  ];

  // A record can match by both number/text and amount — keep the first occurrence per type+id.
  const seen = new Set<string>();
  return results.filter((r) => {
    const key = `${r.type}:${r.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
