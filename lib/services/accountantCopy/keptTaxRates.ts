/**
 * Accountant's Copy (G3-3): the sales tax rate(s) the ACCOUNTANT's file charged on a form.
 *
 * When a client updates a tax rate's percentage after sending an Accountant's Copy out, a new
 * invoice, sales receipt or credit memo (or an edit switching tax items) entered in the copy was
 * taxed at the rate in the copy. Re-applying it through the normal create/update service would
 * re-tax it at the client's current rate and import a different total than the accountant posted
 * and the review showed.
 *
 * The changes file carries `taxRateValue` and `lineTaxRates` on taxed forms; during import,
 * `withAccountantTaxRates` makes them available to `prepareInvoice`, `prepareSalesReceipt`, and
 * `prepareCreditMemo` as kept rates — without exposing a tax-rate override on public inputs.
 *
 * Dependency-light on purpose: imported by invoices.ts, salesReceipts.ts and creditMemos.ts.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface AccountantTaxRates {
  taxRateValue?: string | null;
  lineTaxRates?: Record<string, string> | null;
}

const scope = new AsyncLocalStorage<AccountantTaxRates>();

/** Run `fn` (an Accountant's Copy import step) with the accountant's stored tax rates active. */
export function withAccountantTaxRates<T>(
  rates: AccountantTaxRates | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!rates || (rates.taxRateValue == null && !rates.lineTaxRates)) return fn();
  return scope.run(rates, fn);
}

/** Kept document-level tax rate from an active Accountant's Copy import, or null outside it. */
export function accountantKeptTaxRate(): string | null {
  return scope.getStore()?.taxRateValue ?? null;
}

/** Kept per-line tax rates ({taxRateId: rate}) from an active Accountant's Copy import, or null outside it. */
export function accountantKeptLineTaxRates(): Record<string, string> | null {
  return scope.getStore()?.lineTaxRates ?? null;
}
