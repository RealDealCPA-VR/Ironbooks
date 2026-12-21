/**
 * Gap audit F52-10 (follow-up B222): Covington and Florence (Kentucky) stop their city tax once the
 * year's wages pass the Social Security wage limit. calculateLocalWithholding could apply the limit
 * since B079, but paychecks never passed the year's wages, so every check was taxed in full. Now
 * payroll.ts passes ytdWagesPaid (the wages this company paid the employee this year before the
 * check) and the limit holds on real paychecks.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createEmployee, previewPaycheck, runPaycheck, updateEmployee } from './payroll';
import { ensureDefaultPayrollItems } from './payrollItems';
import { ssWageBaseFor } from './payrollTax';
import { localJurisdiction } from './localPayrollTax';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B222-kycap');
let db: DB;
let ctx: ServiceContext;
const d = (s: string) => new Date(`${s}T00:00:00Z`);

async function newEmp(first: string, jurisdiction: string) {
  const e = await createEmployee(ctx, { firstName: first, lastName: 'Cap', payType: 'salary', payRate: '52000' });
  await updateEmployee(ctx, e.id, {
    address: { line1: '1 Main', city: 'Town', state: 'KY', zip: '41011' },
    w4: { formYear: 2020, filingStatus: 'single', localTaxes: [{ jurisdiction, resident: true }] },
  });
  return e.id;
}
const localLines = (lines: Array<{ taxTracking?: string | null; name: string; amount: string }>) =>
  lines.filter((l) => l.taxTracking === 'local_tax').map((l) => [l.name, l.amount]);

describe('Kentucky city tax stops at the Social Security wage limit on paychecks', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'gf-b222-kycap@test.local', name: 'Owner', passwordHash: 'x' }).returning();
    const c = await createCompany(db, { name: 'B222 KY Cap Co', ownerId: u.id });
    ctx = { db, companyId: c.id, userId: u.id };
    await ensureDefaultPayrollItems(ctx);
  }, 180_000);

  afterAll(async () => {
    await closeDb(TEST_DIR).catch(() => undefined);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true });
    } catch {
      /* best effort (Windows) */
    }
  });

  it('Covington: a check that crosses the limit is taxed only on the part under it, and later checks not at all', async () => {
    expect(ssWageBaseFor(2026)).toBe(184500);
    const id = await newEmp('Cora', 'KY-COVINGTON');

    // Under the limit: the whole check is taxed (2.45% of gross).
    const first = await runPaycheck(ctx, { employeeId: id, payDate: d('2026-03-06'), grossPay: '184000.00', periodsPerYear: 26 });
    expect(localLines(first.lines)).toEqual([['Local Tax (Covington)', '4508.00']]);

    // $500 of room is left: only that is taxed (2.45% of 500 = 12.25, not 49.00 on 2,000).
    const crossing = await previewPaycheck(ctx, { employeeId: id, payDate: d('2026-03-20'), grossPay: '2000.00', periodsPerYear: 26 });
    expect(localLines(crossing.lines)).toEqual([['Local Tax (Covington)', '12.25']]);
    expect(crossing.notes.join(' ')).toContain(
      "Covington local tax stops once the year's wages pass the Social Security wage limit ($184,500.00 for 2026): only $500.00 of this check's wages is taxed.",
    );
    await runPaycheck(ctx, { employeeId: id, payDate: d('2026-03-20'), grossPay: '2000.00', periodsPerYear: 26 });

    // Past the limit: no Covington line, and the check says why.
    const after = await previewPaycheck(ctx, { employeeId: id, payDate: d('2026-04-03'), grossPay: '2000.00', periodsPerYear: 26 });
    expect(localLines(after.lines)).toEqual([]);
    expect(after.notes.join(' ')).toMatch(/Covington local tax stops .* nothing on this check is taxed/);
  });

  it('Florence: an earlier-dated check counts, a later one does not', async () => {
    const id = await newEmp('Flo', 'KY-FLORENCE');
    await runPaycheck(ctx, { employeeId: id, payDate: d('2026-06-05'), grossPay: '184400.00', periodsPerYear: 26 });
    // A check dated before the big one sees none of its wages: taxed in full (2% of 1,000).
    const earlier = await previewPaycheck(ctx, { employeeId: id, payDate: d('2026-05-01'), grossPay: '1000.00', periodsPerYear: 26 });
    expect(localLines(earlier.lines)).toEqual([['Local Tax (Florence)', '20.00']]);
    // A check dated after it has $100 of room left (2% of 100 = 2.00).
    const later = await previewPaycheck(ctx, { employeeId: id, payDate: d('2026-06-19'), grossPay: '1000.00', periodsPerYear: 26 });
    expect(localLines(later.lines)).toEqual([['Local Tax (Florence)', '2.00']]);
  });

  it('a place without the limit (Louisville Metro) is still taxed in full past it', async () => {
    expect(localJurisdiction('KY-LOUISVILLE-METRO')?.wageLimit).toBeUndefined();
    const id = await newEmp('Lou', 'KY-LOUISVILLE-METRO');
    await runPaycheck(ctx, { employeeId: id, payDate: d('2026-03-06'), grossPay: '190000.00', periodsPerYear: 26 });
    const pv = await previewPaycheck(ctx, { employeeId: id, payDate: d('2026-03-20'), grossPay: '2000.00', periodsPerYear: 26 });
    expect(localLines(pv.lines)).toHaveLength(1);
    expect(pv.notes.join(' ')).not.toMatch(/Social Security wage limit/);
  });

  it('the employee form note says the app stops the tax', () => {
    for (const id of ['KY-COVINGTON', 'KY-FLORENCE']) {
      const note = localJurisdiction(id)?.note ?? '';
      expect(note, id).toMatch(/The app stops it for you/);
      expect(note, id).not.toMatch(/does not stop it/);
    }
  });
});
