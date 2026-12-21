/**
 * Gap fix B242 (F52-03): a Colorado paycheck passes the employee's federal W-4 filing status to the
 * state engine. Colorado's DR 1098 subtracts an amount by that status when DR 0004 Line 2 is blank
 * ($5,500 single, $11,000 married for 2026; $8,500 head of household from 2027). The paycheck used
 * to leave the status out, so nothing was subtracted and every such employee was over-withheld.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createEmployee, previewPaycheck, updateEmployee } from './payroll';
import { ensureDefaultPayrollItems } from './payrollItems';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B242-co-w4');
let db: DB;
let ctx: ServiceContext;
const d = (s: string) => new Date(`${s}T00:00:00Z`);

async function coloradan(first: string, w4: Record<string, unknown>) {
  const e = await createEmployee(ctx, { firstName: first, lastName: 'Worker', payType: 'salary', payRate: '52000' });
  await updateEmployee(ctx, e.id, { address: { line1: '1 Main', city: 'Denver', state: 'CO', zip: '80202' }, w4: { formYear: 2020, ...w4 } });
  return e.id;
}

async function coloradoLine(employeeId: string, payDate: string, extra: { filingStatus?: 'single' | 'married' | 'head_of_household' } = {}) {
  const pv = await previewPaycheck(ctx, { employeeId, payDate: d(payDate), grossPay: '2000.00', periodsPerYear: 26, ...extra });
  return { amount: pv.lines.find((l) => l.taxTracking === 'state_withholding')?.amount, notes: pv.notes.join(' ') };
}

describe('Colorado paychecks use the federal W-4 filing status when DR 0004 Line 2 is blank', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'gf-b242@test.local', name: 'Owner', passwordHash: 'x' }).returning();
    const c = await createCompany(db, { name: 'Colorado Co', ownerId: u.id });
    ctx = { db, companyId: c.id, userId: u.id };
    await ensureDefaultPayrollItems(ctx);
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('2026: $11,000 for a married W-4, $5,500 for a single one (was nothing: $88.00)', async () => {
    const mia = await coloradan('Mia', { filingStatus: 'married' });
    // ($52,000 - $11,000) x 4.4% / 26
    const married = await coloradoLine(mia, '2026-03-06');
    expect(married.amount).toBe('69.38');
    expect(married.notes).toMatch(/\$11,000\.00 for their federal W-4 filing status was subtracted/);

    const sam = await coloradan('Sam', { filingStatus: 'single' });
    // ($52,000 - $5,500) x 4.4% / 26
    expect((await coloradoLine(sam, '2026-03-06')).amount).toBe('78.69');
  });

  it('2027: the filing status override of the check is the one used ($8,500 head of household)', async () => {
    const mia = await coloradan('Hana', { filingStatus: 'married' });
    // $52,000 - $8,500 = $43,500: $925 + ($43,500 - $25,000) x 4.2% = $1,702 a year.
    const hoh = await coloradoLine(mia, '2027-01-08', { filingStatus: 'head_of_household' });
    expect(hoh.amount).toBe('65.46');
    expect(hoh.notes).toMatch(/\$8,500\.00 for their federal W-4 filing status was subtracted/);
    expect(hoh.notes).not.toMatch(/withholding tables for 2027 are not in this version/);
  });

  it('an entered DR 0004 Line 2 (and the 2027 Line 3 credit) wins over the W-4 amount', async () => {
    const lee = await coloradan('Lee', { filingStatus: 'married', stateW4: { annualAllowance: '14500', taxCreditAllowance: '260' } });
    // $1,450 - $260 = $1,190 a year.
    const line = await coloradoLine(lee, '2027-01-08');
    expect(line.amount).toBe('45.77');
    expect(line.notes).not.toMatch(/DR 0004/);
  });
});
