/**
 * Gap fix B061 (F19-03): custom field values on a posted invoice, set through POST
 * /api/custom-fields/values (an agent's custom-fields.values, a direct API call), skipped the
 * closing date and the Accountant's Copy dividing date that the invoice form's own save enforces.
 * setEntityCustomFields now checks them for a posted invoice that would change: the closing-date
 * password lets the change through (and it is listed as a closing date exception); the dividing
 * date refuses it whatever the password. Drafts (not posted) and name lists are not dated.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accountantCopies, auditLogs, companies, customers, invoices, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createInvoice } from './invoices';
import { setCustomFieldDefinitions, setEntityCustomFields } from './customFields';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B061-cfinvoice');
let db: DB;
let ctx: ServiceContext;
let customerId: string;
let closedInvoice: { id: string; postedEntryId: string | null };
let openInvoiceId: string;
let draftInvoiceId: string;

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const fieldsOf = async (id: string) =>
  (await db.select({ cf: invoices.customFields }).from(invoices).where(eq(invoices.id, id)))[0].cf ?? {};
const setClosingDate = (closingDate: string | null) =>
  db
    .update(companies)
    .set({
      settings: closingDate
        ? sql`coalesce(${companies.settings}, '{}'::jsonb) || jsonb_build_object('closingDate', ${closingDate}::text)`
        : sql`coalesce(${companies.settings}, '{}'::jsonb) - 'closingDate'`,
    })
    .where(eq(companies.id, ctx.companyId));

describe("custom field values on a posted invoice follow the closing date and the dividing date (F19-03)", () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b061-cf@test.local', name: 'CF Owner', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'CF Invoice Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    await setCustomFieldDefinitions(ctx, { invoice: [{ name: 'PO Ref' }], customer: [{ name: 'Region' }] });
    customerId = (await createCustomer(ctx, { displayName: 'Closed Period Customer' })).id;
    const line = [{ description: 'Work', quantity: '1', rate: '100.00' }];
    const inv1 = await createInvoice(ctx, { customerId, date: day('2026-01-15'), dueDate: day('2026-02-14'), lines: line });
    closedInvoice = { id: inv1.id, postedEntryId: inv1.postedEntryId ?? null };
    openInvoiceId = (await createInvoice(ctx, { customerId, date: day('2026-03-10'), dueDate: day('2026-04-09'), lines: line })).id;
    draftInvoiceId = (await createInvoice(ctx, { customerId, date: day('2026-01-20'), dueDate: day('2026-02-19'), lines: line, status: 'draft' })).id;
    expect(closedInvoice.postedEntryId).toBeTruthy();
    await setClosingDate('2026-01-31');
  }, 180_000);

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('a posted invoice dated on or before the closing date needs the closing-date password', async () => {
    await expect(setEntityCustomFields(ctx, 'invoice', closedInvoice.id, { 'PO Ref': 'A-1' })).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    expect(await fieldsOf(closedInvoice.id)).toEqual({});

    // With the password the change is made and listed on the Closing Date Exception report.
    const saved = await setEntityCustomFields({ ...ctx, closingDateOverride: true }, 'invoice', closedInvoice.id, { 'PO Ref': 'A-1' });
    expect(saved).toEqual({ 'PO Ref': 'A-1' });
    const exceptions = await db
      .select({ v: auditLogs.newValues })
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'closing_date_exception'), eq(auditLogs.entityId, closedInvoice.postedEntryId!)));
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0].v).toMatchObject({ operation: 'edit', closingDate: '2026-01-31', transactionDate: '2026-01-15' });

    // Clearing the value is a change too.
    await expect(setEntityCustomFields(ctx, 'invoice', closedInvoice.id, { 'PO Ref': '' })).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    expect(await fieldsOf(closedInvoice.id)).toEqual({ 'PO Ref': 'A-1' });
    // Saving the value it already has changes nothing, so it asks for nothing.
    await expect(setEntityCustomFields(ctx, 'invoice', closedInvoice.id, { 'PO Ref': 'A-1' })).resolves.toEqual({ 'PO Ref': 'A-1' });
  });

  it('an invoice after the closing date, a draft and a customer are not held back', async () => {
    await expect(setEntityCustomFields(ctx, 'invoice', openInvoiceId, { 'PO Ref': 'B-2' })).resolves.toEqual({ 'PO Ref': 'B-2' });
    // A draft is not posted: it may be saved into any period, as on the invoice form.
    await expect(setEntityCustomFields(ctx, 'invoice', draftInvoiceId, { 'PO Ref': 'D-4' })).resolves.toEqual({ 'PO Ref': 'D-4' });
    await expect(setEntityCustomFields(ctx, 'customer', customerId, { Region: 'West' })).resolves.toEqual({ Region: 'West' });
    const [c] = await db.select({ cf: customers.customFields }).from(customers).where(eq(customers.id, customerId));
    expect(c.cf).toEqual({ Region: 'West' });
  });

  it("an Accountant's Copy refuses an invoice dated on or before the dividing date, even with the password", async () => {
    await setClosingDate(null);
    await db.insert(accountantCopies).values({ companyId: ctx.companyId, side: 'client', status: 'outstanding', dividingDate: '2026-02-28', fileToken: 'gf-b061-token' });
    try {
      for (const c of [ctx, { ...ctx, closingDateOverride: true }]) {
        await expect(setEntityCustomFields(c, 'invoice', closedInvoice.id, { 'PO Ref': 'C-3' })).rejects.toMatchObject({
          code: 'CONFLICT',
          details: { accountantCopy: true, side: 'client', dividingDate: '2026-02-28' },
        });
      }
      expect(await fieldsOf(closedInvoice.id)).toEqual({ 'PO Ref': 'A-1' });
      // After the dividing date the client keeps working as usual.
      await expect(setEntityCustomFields(ctx, 'invoice', openInvoiceId, { 'PO Ref': 'B-3' })).resolves.toEqual({ 'PO Ref': 'B-3' });
    } finally {
      await db.delete(accountantCopies).where(eq(accountantCopies.companyId, ctx.companyId));
    }
  });
});
