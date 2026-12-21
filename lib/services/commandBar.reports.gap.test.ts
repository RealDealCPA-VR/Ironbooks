/**
 * Gap audit F29-02: the server command bar's "go to …" (lib/services/commandBar.ts
 * executeNavigate) searched only the menu pages, so "go to trial balance" opened the Conversion
 * Report Card (whose keywords name the trial balance) and "open statements" opened Reconcile
 * ("bank statement"). The reports are now searched by name as well, with the Report Center's own
 * rules for who may open them; menu pages named by what was typed still win.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { normalizeGrant, type EffectiveAccess, type PermissionGrant } from '@/lib/permissions/model';
import type { ServiceContext } from './_base';
import { createCompany, updateCompany } from './company';
import { executeIntent } from './commandBar';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B020-cmdnav');
const WHEN = new Date('2026-11-20T12:00:00Z');

let db: DB;
let ctx: ServiceContext;

function accessWith(grant: PermissionGrant): EffectiveAccess {
  return {
    roleKeys: ['custom'],
    permissions: normalizeGrant(grant),
    flags: { sensitivePayroll: false, fullAccountNumbers: false, closedPeriod: false },
    isAdmin: false,
  };
}

const go = (target: string, as: ServiceContext = ctx) => executeIntent(as, { kind: 'navigate', target }, {}, WHEN);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b020-cmdnav@test.local', name: 'Nav', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Nav Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('"go to" a report by its name', () => {
  it('"go to trial balance" opens the Trial Balance, not the Conversion Report Card', async () => {
    expect(await go('trial balance')).toMatchObject({ type: 'navigate', href: '/reports/trial-balance', title: 'Trial Balance' });
    // The report card is still found by its own name.
    expect(await go('conversion report card')).toMatchObject({ type: 'navigate', href: '/reports/conversion-report-card' });
  });

  it('"open statements" opens Customer Statements, not Reconcile', async () => {
    expect(await go('statements')).toMatchObject({ type: 'navigate', href: '/reports/statements', title: 'Customer Statements' });
    expect(await go('customer statements')).toMatchObject({ type: 'navigate', href: '/reports/statements' });
    // The bank statement words still lead to Reconcile.
    expect(await go('bank statement')).toMatchObject({ type: 'navigate', href: '/reconcile' });
    expect(await go('statement')).toMatchObject({ type: 'navigate', href: '/reconcile' });
  });

  it('a report the menu does not list is found by its whole name', async () => {
    expect(await go('general ledger')).toMatchObject({ type: 'navigate', href: '/reports/general-ledger' });
    expect(await go('missing checks')).toMatchObject({ type: 'navigate', href: '/reports/missing-checks' });
  });

  it('menu pages named by the words typed, or answering to them as a keyword, are found as before', async () => {
    const href = async (q: string) => ((await go(q)) as { href?: string }).href?.split('?')[0];
    expect(await href('invoices')).toBe('/invoices');
    expect(await href('chart of accounts')).toBe('/accounts');
    expect(await href('p&l')).toBe('/reports/profit-loss');
    expect(await href('reports')).toBe('/reports');
    expect(await href('overview')).toBe('/dashboard');
    expect(await href('write checks')).toBe('/expenses');
    expect(await href('balance sheet')).toBe('/reports/balance-sheet');
    expect(await go('purple elephants')).toMatchObject({ type: 'unknown' });
  });

  it('leaves out a report the person may not open, as the Report Center does', async () => {
    // Customers only: no report rights at all.
    const clerk = { ...ctx, access: accessWith({ customers: ['view', 'create'] }) };
    const tb = await go('trial balance', clerk);
    expect(tb).not.toMatchObject({ href: '/reports/trial-balance' });
    // Create Statements also opens with the Customers area's Statements activity (gap audit
    // F31-07), which this clerk holds; a role with neither it nor the receivables reports is not
    // sent there.
    expect(await go('statements', clerk)).toMatchObject({ type: 'navigate', href: '/reports/statements' });
    const buyer = { ...ctx, access: accessWith({ vendors: ['view', 'create'] }) };
    expect(await go('statements', buyer)).not.toMatchObject({ href: '/reports/statements' });
  });

  it('leaves out a report of a feature switched off in Preferences', async () => {
    expect(await go('payroll liability balances')).toMatchObject({ type: 'navigate', href: '/reports/std/payroll-liability-balances' });
    await updateCompany(ctx, { settings: { payrollEnabled: false } });
    expect(await go('payroll liability balances')).not.toMatchObject({ href: '/reports/std/payroll-liability-balances' });
    await updateCompany(ctx, { settings: { payrollEnabled: true } });
  });
});
