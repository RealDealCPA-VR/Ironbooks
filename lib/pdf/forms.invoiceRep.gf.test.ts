/**
 * Gap audit F49-04: a printed invoice carries its sales rep and its job in the template's Rep and
 * Project fields. Invoices keep both, but the print path (buildInvoicePdf) never passed them to the
 * renderer, so a template with Rep or Project switched on printed nothing there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drawnText, sameRow } from '@/test/helpers/pdfDrawnText';
import { createFormTemplate } from '@/lib/services/formTemplates';
import { createCustomer } from '@/lib/services/customers';
import { createInvoice } from '@/lib/services/invoices';
import { createJob } from '@/lib/services/jobs';
import { createSalesRep } from '@/lib/services/salesReps';
import { makeTestCompany, type TestCompany } from '@/lib/services/testkit.prefs';
import { buildInvoicePdf } from './forms';
import { defaultDesign } from './design';

/** The value printed after a header field's label ("Rep: " → "Dana Seller"), or null. */
function headerValue(t: Awaited<ReturnType<typeof drawnText>>, label: string): string | null {
  const l = t.find((i) => i.text === `${label}: `);
  if (!l) return null;
  return sameRow(t, l).find((i) => i.x > l.x)?.text ?? null;
}

let t: TestCompany;

describe('printed invoice Rep and Project', () => {
  beforeAll(async () => {
    t = await makeTestCompany('gf-B213-invrep');
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("prints the invoice's sales rep and job by name where the template shows them", async () => {
    const customer = await createCustomer(t.ctx, { displayName: 'Jane Customer' });
    const job = await createJob(t.ctx, { customerId: customer.id, name: 'Kitchen remodel' });
    const rep = await createSalesRep(t.ctx, { name: 'Dana Seller', commissionRate: '0.05' });
    const design = defaultDesign('invoice');
    design.fields.rep.show = true;
    design.fields.project.show = true;
    const template = await createFormTemplate(t.ctx, { formType: 'invoice', name: 'With rep', design });

    const inv = await createInvoice(t.ctx, {
      customerId: customer.id,
      jobId: job.id,
      salesRepId: rep.id,
      date: new Date('2026-06-01T00:00:00Z'),
      lines: [{ description: 'Cabinets', quantity: '1', rate: '700.00' }],
    });
    const shown = await drawnText((await buildInvoicePdf(t.ctx, inv.id, template.id)).bytes);
    expect(headerValue(shown, 'Rep')).toBe('Dana Seller');
    expect(headerValue(shown, 'Project')).toBe('Kitchen remodel');

    // The standard layout leaves both off, as before.
    const standard = await drawnText((await buildInvoicePdf(t.ctx, inv.id)).bytes);
    expect(headerValue(standard, 'Rep')).toBeNull();
    expect(headerValue(standard, 'Project')).toBeNull();

    // An invoice with no rep and no job prints neither line, even with the fields switched on.
    const bare = await createInvoice(t.ctx, {
      customerId: customer.id,
      date: new Date('2026-06-02T00:00:00Z'),
      lines: [{ description: 'Visit', quantity: '1', rate: '50.00' }],
    });
    const none = await drawnText((await buildInvoicePdf(t.ctx, bare.id, template.id)).bytes);
    expect(headerValue(none, 'Rep')).toBeNull();
    expect(headerValue(none, 'Project')).toBeNull();
  });
});
