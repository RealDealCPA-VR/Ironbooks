/**
 * Gap audit F49-10: a budget or forecast can be renamed or deleted, and a sales tax agency can be
 * renamed. Before, both could only be added (a budget's only edit was one amount at a time).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { auditLogs, budgetLines, companies, taxRates, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createBudget, deleteBudget, getBudget, listBudgets, renameBudget, setBudgetLine } from './budgets';
import { createTaxAgency, listTaxAgencies, updateTaxAgency } from './salesTax';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B027-budgets');
let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
let rent: string;

async function company(name: string): Promise<ServiceContext> {
  const [user] = await db.insert(users).values({ email: `${name}@gf-b027-b.test`, name, passwordHash: 'x' }).returning();
  const [co] = await db.insert(companies).values({ name, ownerId: user.id }).returning();
  return { db, companyId: co.id, userId: user.id };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  ctx = await company('main');
  other = await company('other');
  rent = (await createAccount(ctx, { code: '6000', name: 'Rent', type: 'expense' as never, subtype: 'operating_expenses' })).id;
}, 120_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('budgets: rename and delete', () => {
  it('renames a budget and keeps its amounts, year and type', async () => {
    const b = await createBudget(ctx, { name: 'FY26 Opertaing', fiscalYear: 2026 });
    await setBudgetLine(ctx, { budgetId: b.id, accountId: rent, month: 1, amount: '1500.00' });
    const renamed = await renameBudget(ctx, b.id, '  FY26 Operating ');
    expect(renamed).toMatchObject({ id: b.id, name: 'FY26 Operating', fiscalYear: 2026, kind: 'profit_loss' });
    expect((await getBudget(ctx, b.id)).lines.map((l) => l.amount)).toEqual(['1500.00']);
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, b.id), eq(auditLogs.action, 'update')));
    expect(audit).toMatchObject({ entityType: 'budget', oldValues: { name: 'FY26 Opertaing' }, newValues: { name: 'FY26 Operating' } });
  });

  it('refuses a blank name and another company\'s budget', async () => {
    const b = await createBudget(ctx, { name: 'Keep me', fiscalYear: 2026 });
    await expect(renameBudget(ctx, b.id, '  ')).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(renameBudget(other, b.id, 'Taken')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(deleteBudget(other, b.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await listBudgets(ctx)).find((x) => x.id === b.id)?.name).toBe('Keep me');
  });

  it('deletes a forecast with every amount in it and records what it was', async () => {
    const f = await createBudget(ctx, { name: 'Old forecast', fiscalYear: 2025, isForecast: true });
    await setBudgetLine(ctx, { budgetId: f.id, accountId: rent, month: 1, amount: '100.00' });
    await setBudgetLine(ctx, { budgetId: f.id, accountId: rent, month: 2, amount: '200.00' });
    expect(await deleteBudget(ctx, f.id)).toEqual({ deleted: true, id: f.id, lines: 2 });
    expect((await listBudgets(ctx)).some((x) => x.id === f.id)).toBe(false);
    expect(await db.select().from(budgetLines).where(eq(budgetLines.budgetId, f.id))).toEqual([]);
    await expect(getBudget(ctx, f.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, f.id), eq(auditLogs.action, 'delete')));
    expect(audit).toMatchObject({ entityType: 'forecast', oldValues: { name: 'Old forecast', fiscalYear: 2025, isForecast: true, lines: 2 } });
  });
});

describe('sales tax agencies: rename', () => {
  it('renames an agency; its sales tax items stay with it', async () => {
    const a = await createTaxAgency(ctx, { name: 'State Dept of Revenu' });
    const [item] = await db.insert(taxRates).values({ companyId: ctx.companyId, name: 'State Tax', rate: '0.062500', agencyId: a.id }).returning();
    const renamed = await updateTaxAgency(ctx, a.id, { name: 'State Dept of Revenue' });
    expect(renamed).toMatchObject({ id: a.id, name: 'State Dept of Revenue' });
    expect((await listTaxAgencies(ctx)).find((x) => x.id === a.id)?.name).toBe('State Dept of Revenue');
    const [still] = await db.select().from(taxRates).where(eq(taxRates.id, item.id));
    expect(still.agencyId).toBe(a.id);
  });

  it('refuses a name another agency has (any case), a blank name and another company\'s agency', async () => {
    await createTaxAgency(ctx, { name: 'County Treasurer' });
    const b = await createTaxAgency(ctx, { name: 'City Clerk' });
    await expect(updateTaxAgency(ctx, b.id, { name: 'county treasurer' })).rejects.toThrow(/already exists/);
    await expect(updateTaxAgency(ctx, b.id, { name: ' ' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateTaxAgency(other, b.id, { name: 'Mine' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Its own name in another case is not a clash.
    expect((await updateTaxAgency(ctx, b.id, { name: 'CITY CLERK' })).name).toBe('CITY CLERK');
  });
});
