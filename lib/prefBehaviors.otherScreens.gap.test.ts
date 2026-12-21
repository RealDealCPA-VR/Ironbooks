/**
 * Gap audit F35-02 (batch B059): "Warn if transactions are N days in the past / future" and
 * "Beep when recording a transaction" skipped Pay Sales Tax, Pay Payroll Liabilities, inventory
 * adjustments and counts, inventory transfers and assembly builds, because their APIs were not in
 * lib/prefBehaviors.ts TRANSACTION_APIS. Each body below is the one the screen sends
 * (app/sales-tax, app/pay-liabilities, app/inventory-sites, app/inventory-ops,
 * app/inventory-transfers, app/assemblies). Every case failed before the fix.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_COMPANY_PREFERENCES, DEFAULT_MY_PREFERENCES } from './preferences';
import { promptsBeforeSave, recordsTransaction, transactionTarget } from './prefBehaviors';

const company = DEFAULT_COMPANY_PREFERENCES; // warn past 90 days / future 30 days
const my = DEFAULT_MY_PREFERENCES;
const today = '2026-06-15';
const ID = '0b6c3f0e-3f7b-4b7e-9d1e-2b8a4f6c9d10';

/** [screen, path, body with the date left out] */
const SCREENS: Array<[string, string, Record<string, unknown>]> = [
  ['Pay Sales Tax', '/api/sales-tax/pay', { paymentAccountId: ID, payments: [{ agencyId: ID, amount: '10.00' }], toPrint: false }],
  ['Pay Liabilities', '/api/pay-liabilities', { type: 'payroll', amount: '120.00', paymentAccountId: ID, toPrint: false }],
  ['Pay Liabilities by item', '/api/pay-liabilities/by-item', { paymentAccountId: ID, items: [{ name: 'Federal Withholding', amount: '50.00' }] }],
  ['Adjust Quantity on Hand', '/api/inventory-sites/adjust', { itemId: ID, quantityChange: '-2', unitCost: null, memo: null }],
  ['Adjust inventory (older route)', '/api/inventory', { action: 'adjust', itemId: ID, quantityChange: '-2' }],
  ['Inventory value adjustment', '/api/inventory/value-adjust', { itemId: ID, newUnitCost: '4.00' }],
  ['Physical count', '/api/inventory/physical-count', { itemId: ID, countedQty: '7' }],
  ['Physical count sheet', '/api/inventory/batch-count', { counts: [{ itemId: ID, countedQty: '7' }] }],
  ['Transfer Inventory', '/api/inventory-transfers', { fromSiteId: ID, toSiteId: ID, memo: null, lines: [{ itemId: ID, quantity: '1' }] }],
  ['Build Assemblies', '/api/assemblies/build', { assemblyItemId: ID, quantity: '1', action: 'build' }],
  ['Pending build', '/api/assemblies/pending', { assemblyItemId: ID, quantity: '1' }],
];

describe('date warnings and the beep cover liability payments and inventory transactions', () => {
  it.each(SCREENS)('%s: a date far in the past or future asks first', (_screen, path, body) => {
    // Pay Sales Tax and Pay Liabilities send the check date at noon UTC.
    const past = promptsBeforeSave({ method: 'POST', path, body: { ...body, date: '2025-01-02T12:00:00.000Z' } }, company, my, today);
    expect(past.map((p) => p.kind)).toEqual(['date']);
    expect(past[0].message).toMatch(/more than 90 days in the past/);
    const future = promptsBeforeSave({ method: 'POST', path, body: { ...body, date: '2026-12-31' } }, company, my, today);
    expect(future.map((p) => p.kind)).toEqual(['date']);
    expect(future[0].message).toMatch(/more than 30 days in the future/);
    // Dated today: nothing to ask. Warnings off: nothing to ask.
    expect(promptsBeforeSave({ method: 'POST', path, body: { ...body, date: today } }, company, my, today)).toEqual([]);
    const off = { ...company, warnPastDatesEnabled: false, warnFutureDatesEnabled: false };
    expect(promptsBeforeSave({ method: 'POST', path, body: { ...body, date: '2020-01-01' } }, off, my, today)).toEqual([]);
  });

  it.each(SCREENS)('%s: a successful save counts as a recorded transaction (beep, reports refresh)', (_screen, path) => {
    expect(transactionTarget(path)).toEqual({ base: path, record: false });
    expect(recordsTransaction({ method: 'POST', path })).toBe(true);
  });

  it('voids, finalizing a pending build, the bill of materials and the site list are not new transactions', () => {
    const quiet: Array<{ method: string; path: string; body: unknown }> = [
      { method: 'POST', path: `/api/inventory-transfers/${ID}`, body: { action: 'void' } },
      { method: 'POST', path: `/api/sales-tax/payments/${ID}`, body: { action: 'void' } },
      { method: 'POST', path: `/api/pay-liabilities/checks/${ID}`, body: { action: 'void' } },
      { method: 'POST', path: `/api/assemblies/pending/${ID}`, body: { action: 'finalize' } },
      { method: 'PATCH', path: '/api/assemblies', body: { assemblyItemId: ID, components: [] } },
      { method: 'POST', path: '/api/inventory-sites', body: { name: 'Back room' } },
      { method: 'PATCH', path: `/api/inventory-sites/${ID}`, body: { name: 'Back room', date: '2020-01-01' } },
      { method: 'PUT', path: '/api/inventory-sites/reorder-points', body: { itemId: ID } },
      { method: 'POST', path: '/api/inventory/reorder/create-po', body: { dryRun: true } },
    ];
    for (const info of quiet) {
      expect(promptsBeforeSave(info, company, my, '2030-01-01'), `${info.method} ${info.path}`).toEqual([]);
      expect(recordsTransaction(info), `${info.method} ${info.path}`).toBe(false);
    }
    // The older /api/inventory route does not swallow its sub-routes as records, nor
    // /api/pay-liabilities its by-item route.
    expect(transactionTarget('/api/inventory/value-adjust')).toEqual({ base: '/api/inventory/value-adjust', record: false });
    expect(transactionTarget('/api/pay-liabilities/by-item')).toEqual({ base: '/api/pay-liabilities/by-item', record: false });
    expect(transactionTarget('/api/inventory-transfers')).toEqual({ base: '/api/inventory-transfers', record: false });
  });
});
