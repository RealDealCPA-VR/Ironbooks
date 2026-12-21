/**
 * Printed forms use the company's own currency (or the document's), never a blanket "$":
 * purchase orders, vendor credits and customer statements used to print dollars in every file.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const printed: Array<{ formType: string; currency?: string }> = [];
vi.mock('./template', async (orig) => {
  const real = await orig<typeof import('./template')>();
  return {
    ...real,
    renderFormPdf: (async (...args: Parameters<typeof real.renderFormPdf>) => {
      printed.push({ formType: args[0].formType, currency: args[0].currency });
      return real.renderFormPdf(...args);
    }) as typeof real.renderFormPdf,
  };
});

import { makeTestCompany, type TestCompany } from '@/lib/services/testkit.prefs';
import { setBaseCurrency } from '@/lib/services/currencies';
import { createVendor } from '@/lib/services/vendors';
import { createCustomer } from '@/lib/services/customers';
import { createPurchaseOrder } from '@/lib/services/purchaseOrders';
import { createVendorCredit } from '@/lib/services/vendorCredits';
import { customerStatement } from '@/lib/services/statements';
import { buildPurchaseOrderPdf, buildStatementPdf } from './forms';
import { buildVendorCreditPdf } from './vendorCredit';

let t: TestCompany;
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const last = () => printed[printed.length - 1];

beforeAll(async () => {
  t = await makeTestCompany('pdf-home-currency');
  await setBaseCurrency(t.ctx, { code: 'EUR', name: 'Euro' });
}, 120_000);

afterAll(async () => {
  await t.cleanup();
});

describe('forms print in the company currency', () => {
  it('purchase order', async () => {
    const vendor = await createVendor(t.ctx, { displayName: 'Atelier Nord' });
    const po = await createPurchaseOrder(t.ctx, {
      vendorId: vendor.id,
      date: d('2026-04-01'),
      lines: [{ accountId: t.acct['6300'], description: 'Tile', quantity: '2', rate: '50' }],
    });
    await buildPurchaseOrderPdf(t.ctx, po.id);
    expect(last()).toEqual({ formType: 'purchase_order', currency: 'EUR' });
  });

  it('vendor credit', async () => {
    const vendor = await createVendor(t.ctx, { displayName: 'Atelier Sud' });
    const credit = await createVendorCredit(t.ctx, {
      vendorId: vendor.id,
      date: d('2026-04-02'),
      lines: [{ accountId: t.acct['6300'], amount: '40.00', description: 'Returned tile' }],
    });
    await buildVendorCreditPdf(t.ctx, credit.id);
    expect(last().currency).toBe('EUR');
  });

  it('customer statement', async () => {
    const customer = await createCustomer(t.ctx, { displayName: 'Maison Claire' });
    await buildStatementPdf(t.ctx, await customerStatement(t.ctx, customer.id));
    expect(last()).toEqual({ formType: 'statement', currency: 'EUR' });
  });
});
