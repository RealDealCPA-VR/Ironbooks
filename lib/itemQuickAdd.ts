/**
 * Pure rules of the "Item not found" quick add (components/ItemQuickAddModal.tsx): which income
 * account a new item most likely belongs in, and reading the price the user typed.
 */
export type QuickItemType = 'service' | 'non_inventory' | 'other_charge';

export interface QuickAddAccount {
  id: string;
  subtype?: string | null;
}

/**
 * The income account a new item of this kind most likely belongs in: Service Income for a
 * service, Sales Income for the rest, else the first income account ('' = the company has none).
 */
export function suggestedIncomeAccount(incomeAccounts: QuickAddAccount[], type: QuickItemType): string {
  const want = type === 'service' ? 'service_revenue' : 'sales';
  return (
    incomeAccounts.find((a) => a.subtype === want) ??
    incomeAccounts.find((a) => a.subtype === 'sales') ??
    incomeAccounts[0]
  )?.id ?? '';
}

/**
 * A typed price as the decimal text the API takes: "$1,250.5" → "1250.5", blank → '' (no price).
 * null = not a price (letters, a negative amount, two decimal points).
 */
export function parseQuickPrice(text: string): string | null {
  const t = text.replace(/[$,\s]/g, '');
  if (t === '') return '';
  return /^\d+(\.\d{1,5})?$/.test(t) ? t : null;
}
