/**
 * Gap audit F13-03 / F11-07: a sales tax agency that nothing uses can be deleted, one you no
 * longer pay can be made inactive (column 0103), and its extra sales tax liability account (before:
 * set only by POST /api/tax-agencies, never changeable) can be set, changed and cleared. Deleting is
 * refused while anything still names the agency; inactive is refused while an active sales tax item
 * is paid to it; an account the sales tax ledger would ignore is refused instead of being stored
 * and doing nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { auditLogs, companies, taxAgencies, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { setComponents } from './combinedTax';
import { createTaxAgency, createTaxRate, deleteTaxAgency, listTaxAgencies, updateTaxAgency, updateTaxRate } from './salesTax';
import { createSalesTaxAdjustment } from './accountant/salesTaxTools';
import { salesTaxLiabilityAccounts } from './accountant/salesTaxLedger';
import { paySalesTaxScreen } from './liabilityPayments';
import { paySalesTaxForAgency } from '@/test/helpers/salesTaxPayments';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B209-agencies');
let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
const acct: Record<string, string> = {};
let otherAccount: string;

async function company(name: string): Promise<ServiceContext> {
  const [user] = await db.insert(users).values({ email: `${name}@gf-b209.test`, name, passwordHash: 'x' }).returning();
  const [co] = await db.insert(companies).values({ name, ownerId: user.id }).returning();
  return { db, companyId: co.id, userId: user.id };
}

async function agencyRow(id: string) {
  const [row] = await db.select().from(taxAgencies).where(eq(taxAgencies.id, id));
  return row;
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  ctx = await company('main');
  other = await company('other');
  const defs: Array<[string, string, string, string]> = [
    ['1000', 'Checking', 'asset', 'checking'],
    ['2000', 'Accounts Payable', 'liability', 'accounts_payable'],
    ['2200', 'Sales Tax Payable', 'liability', 'other_current_liability'],
    ['2210', 'State Sales Tax Payable', 'liability', 'other_current_liability'],
    ['6100', 'Penalties', 'expense', 'operating_expenses'],
  ];
  for (const [code, name, type, subtype] of defs) {
    acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
  }
  otherAccount = (await createAccount(other, { code: '2210', name: 'Their Tax', type: 'liability' as never, subtype: 'other_current_liability' })).id;
}, 120_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('delete a sales tax agency', () => {
  it('deletes an agency nothing uses and records what it was', async () => {
    const a = await createTaxAgency(ctx, { name: 'Added By Mistake' });
    expect(await deleteTaxAgency(ctx, a.id)).toEqual({ deleted: true, id: a.id, name: 'Added By Mistake' });
    expect((await listTaxAgencies(ctx)).some((x) => x.id === a.id)).toBe(false);
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, a.id), eq(auditLogs.action, 'delete')));
    expect(audit).toMatchObject({ entityType: 'tax_agency', oldValues: { name: 'Added By Mistake' } });
  });

  it('refuses one a sales tax item or a combined-rate part names, and says to point them elsewhere', async () => {
    const used = await createTaxAgency(ctx, { name: 'County Treasurer' });
    const spare = await createTaxAgency(ctx, { name: 'County Treasurer (new)' });
    const item = await createTaxRate(ctx, { name: 'County Tax', rate: '0.01', agencyId: used.id });
    await expect(deleteTaxAgency(ctx, used.id)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/1 sales tax item still use it\. Point them at another agency first/),
    });
    expect(await agencyRow(used.id)).toBeTruthy();

    const combined = await createTaxRate(ctx, { name: 'Combined 7%', rate: '0.07' });
    await setComponents(ctx, combined.id, [
      { name: 'State 6%', agencyId: spare.id, rate: '0.06' },
      { name: 'County 1%', agencyId: used.id, rate: '0.01' },
    ]);
    await expect(deleteTaxAgency(ctx, used.id)).rejects.toThrow(/1 sales tax item, 1 part of a combined rate still use it/);

    // Pointed elsewhere, it goes.
    await updateTaxRate(ctx, item.id, { agencyId: spare.id });
    await setComponents(ctx, combined.id, [{ name: 'State 7%', agencyId: spare.id, rate: '0.07' }]);
    expect((await deleteTaxAgency(ctx, used.id)).deleted).toBe(true);
    expect(await agencyRow(used.id)).toBeUndefined();
  });

  it('refuses one with an adjustment or a payment: that is sales tax history', async () => {
    const a = await createTaxAgency(ctx, { name: 'City Clerk' });
    await createSalesTaxAdjustment(ctx, {
      date: new Date('2026-03-31T12:00:00.000Z'),
      agencyId: a.id,
      amount: '25.00',
      direction: 'increase',
      adjustmentAccountId: acct['6100'],
      reason: 'penalty',
    });
    await expect(deleteTaxAgency(ctx, a.id)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/1 sales tax payment or adjustment entry still use it\. An agency with payments or adjustments stays/),
    });
    await paySalesTaxForAgency(ctx, {
      agencyId: a.id,
      amount: '25.00',
      date: new Date('2026-04-15T12:00:00.000Z'),
      paymentAccountId: acct['1000'],
      checkNumber: '1001',
    });
    await expect(deleteTaxAgency(ctx, a.id)).rejects.toThrow(
      /1 Sales Tax Payment check, 2 sales tax payment or adjustment entries still use it/,
    );
    expect(await agencyRow(a.id)).toBeTruthy();
  });

  it("refuses another company's agency", async () => {
    const a = await createTaxAgency(ctx, { name: 'Not Theirs' });
    await expect(deleteTaxAgency(other, a.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await agencyRow(a.id)).toBeTruthy();
  });
});

describe("an agency's extra sales tax liability account", () => {
  it('sets, keeps on a rename, and clears the account; the sales tax ledger follows it', async () => {
    const a = await createTaxAgency(ctx, { name: 'State Dept of Revenue' });
    const inScope = async () => (await salesTaxLiabilityAccounts(ctx)).map((x) => x.id);
    expect(await inScope()).not.toContain(acct['2210']);

    const set = await updateTaxAgency(ctx, a.id, { liabilityAccountId: acct['2210'] });
    expect(set).toMatchObject({ name: 'State Dept of Revenue', liabilityAccountId: acct['2210'] });
    expect(await inScope()).toContain(acct['2210']);
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, a.id), eq(auditLogs.action, 'update')));
    expect(audit).toMatchObject({ oldValues: { liabilityAccountId: null }, newValues: { liabilityAccountId: acct['2210'] } });

    // A rename alone leaves the account as it is.
    expect(await updateTaxAgency(ctx, a.id, { name: 'State Revenue Dept' })).toMatchObject({
      name: 'State Revenue Dept',
      liabilityAccountId: acct['2210'],
    });

    const cleared = await updateTaxAgency(ctx, a.id, { liabilityAccountId: null });
    expect(cleared.liabilityAccountId).toBeNull();
    expect(await inScope()).not.toContain(acct['2210']);
  });

  it('refuses an account the ledger would ignore, keeping the one it had', async () => {
    const a = await createTaxAgency(ctx, { name: 'Parish Tax Office' });
    await updateTaxAgency(ctx, a.id, { liabilityAccountId: acct['2210'] });
    await expect(updateTaxAgency(ctx, a.id, { liabilityAccountId: acct['2000'] })).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/2000 Accounts Payable cannot hold sales tax/),
    });
    await expect(updateTaxAgency(ctx, a.id, { name: 'Parish Office', liabilityAccountId: acct['6100'] })).rejects.toThrow(
      /cannot hold sales tax/,
    );
    // Nothing of a refused change is kept, the name included.
    expect(await agencyRow(a.id)).toMatchObject({ name: 'Parish Tax Office', liabilityAccountId: acct['2210'] });
  });

  it("refuses another company's account, and a change with nothing in it", async () => {
    const a = await createTaxAgency(ctx, { name: 'Borough Office' });
    await expect(updateTaxAgency(ctx, a.id, { liabilityAccountId: otherAccount })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(updateTaxAgency(ctx, a.id, {})).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateTaxAgency(other, a.id, { liabilityAccountId: null })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await agencyRow(a.id)).liabilityAccountId).toBeNull();
  });
});

describe('make a sales tax agency inactive', () => {
  it('is refused while an active sales tax item, or a component of one, is paid to it', async () => {
    const a = await createTaxAgency(ctx, { name: 'Township Office' });
    const other1 = await createTaxAgency(ctx, { name: 'Township Office (new)' });
    const item = await createTaxRate(ctx, { name: 'Township Tax', rate: '0.005', agencyId: a.id });
    await expect(updateTaxAgency(ctx, a.id, { isActive: false })).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/while active sales tax items are paid to it \("Township Tax"\)/),
    });
    await updateTaxRate(ctx, item.id, { isActive: false });
    const combined = await createTaxRate(ctx, { name: 'Township Combined', rate: '0.01' });
    await setComponents(ctx, combined.id, [
      { name: 'Township', agencyId: a.id, rate: '0.005' },
      { name: 'County', agencyId: other1.id, rate: '0.005' },
    ]);
    await expect(updateTaxAgency(ctx, a.id, { isActive: false })).rejects.toThrow(/"Township Combined"/);
    await updateTaxRate(ctx, combined.id, { isActive: false });

    // Only inactive items are left: it goes inactive, and the change is recorded.
    expect((await updateTaxAgency(ctx, a.id, { isActive: false })).isActive).toBe(false);
    const audits = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, a.id), eq(auditLogs.action, 'update')));
    expect(audits.map((x) => x.newValues)).toContainEqual({ isActive: false });

    // An inactive agency is not offered for new work: no new item, no moved item, no item made
    // active again, no new component. A component already paid to it may stay while the rest of
    // the rate is edited.
    await expect(createTaxRate(ctx, { name: 'New Township Tax', rate: '0.005', agencyId: a.id })).rejects.toThrow(
      /"Township Office" is inactive/,
    );
    const free = await createTaxRate(ctx, { name: 'Unassigned Tax', rate: '0.005' });
    await expect(updateTaxRate(ctx, free.id, { agencyId: a.id })).rejects.toThrow(/is inactive/);
    await expect(updateTaxRate(ctx, item.id, { isActive: true })).rejects.toThrow(/is inactive/);
    await expect(updateTaxRate(ctx, combined.id, { isActive: true })).rejects.toThrow(
      /component of this item is paid to the inactive tax agency "Township Office"/,
    );
    await expect(
      setComponents(ctx, free.id, [{ name: 'Township', agencyId: a.id, rate: '0.005' }]),
    ).rejects.toThrow(/"Township Office" is inactive/);
    await setComponents(ctx, combined.id, [
      { name: 'Township', agencyId: a.id, rate: '0.004' },
      { name: 'County', agencyId: other1.id, rate: '0.005' },
    ]);
    // The item keeps its agency when only its name changes.
    expect((await updateTaxRate(ctx, item.id, { name: 'Township Tax (old)' })).agencyId).toBe(a.id);

    // Active again, it can be used again; the list still returns it either way.
    expect((await listTaxAgencies(ctx)).find((x) => x.id === a.id)?.isActive).toBe(false);
    expect((await updateTaxAgency(ctx, a.id, { isActive: true })).isActive).toBe(true);
    expect((await updateTaxRate(ctx, item.id, { isActive: true })).isActive).toBe(true);
  });

  it('Pay Sales Tax leaves out an inactive agency only while nothing is owed to it', async () => {
    const quiet = await createTaxAgency(ctx, { name: 'Retired Agency' });
    const owed = await createTaxAgency(ctx, { name: 'Retired But Owed' });
    await createSalesTaxAdjustment(ctx, {
      date: new Date('2026-01-15T12:00:00.000Z'),
      agencyId: owed.id,
      amount: '12.00',
      direction: 'increase',
      adjustmentAccountId: acct['6100'],
      reason: 'interest',
    });
    const listed = async () => (await paySalesTaxScreen(ctx, { dueThrough: '2026-06-30' })).rows.map((r) => r.agencyId);
    expect(await listed()).toEqual(expect.arrayContaining([quiet.id, owed.id]));
    await updateTaxAgency(ctx, quiet.id, { isActive: false });
    await updateTaxAgency(ctx, owed.id, { isActive: false });
    const after = await listed();
    expect(after).not.toContain(quiet.id);
    expect(after).toContain(owed.id);
  });
});
