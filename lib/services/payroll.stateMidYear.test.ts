/**
 * Gap audit batch B201: a paycheck passes its own pay date and pay period start to the state
 * withholding engine, so a check from before a state's mid-year change (Georgia, Ohio, Utah,
 * Virginia) uses the figures in force then, with no "check the amount" note. Before the fix every
 * paycheck got the later figures and a note.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createEmployee, createPayRun, editPaycheck, getPaycheck, previewPaycheck, runPaycheck, updateEmployee } from './payroll';
import { ensureDefaultPayrollItems } from './payrollItems';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B201-midyear');
let db: DB;
let ctx: ServiceContext;
const d = (s: string) => new Date(`${s}T00:00:00Z`);
const midYear = (notes: string[]) => notes.some((n) => /changed its \d{4} withholding figures/.test(n));
const stateLine = (lines: Array<{ name: string; amount: string }>, state: string) =>
  lines.find((l) => l.name === `State Withholding (${state})`)?.amount;

async function newEmp(first: string, state: string, payRate = '52000') {
  const e = await createEmployee(ctx, { firstName: first, lastName: 'Midyear', payType: 'salary', payRate });
  await updateEmployee(ctx, e.id, {
    address: { line1: '1 Main', city: 'Town', state, zip: '00000' },
    w4: { formYear: 2020, filingStatus: 'single', stateW4: { filingStatus: 'single' } },
  });
  return e.id;
}

describe('paychecks pick the state figures in force on their own dates', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'midyear@test.local', name: 'Owner', passwordHash: 'x' }).returning();
    const c = await createCompany(db, { name: 'Midyear Co', ownerId: u.id });
    ctx = { db, companyId: c.id, userId: u.id };
    await ensureDefaultPayrollItems(ctx);
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('Georgia: a check paid before May 11, 2026 is withheld at 5.19%, one paid after at 4.99%', async () => {
    const gia = await newEmp('Gia', 'GA');
    const april = await runPaycheck(ctx, { employeeId: gia, payDate: d('2026-04-24'), grossPay: '2000.00', periodsPerYear: 26 });
    expect(stateLine(april.lines, 'GA')).toBe('79.85');
    expect(midYear(april.notes)).toBe(false);
    const may = await runPaycheck(ctx, { employeeId: gia, payDate: d('2026-05-22'), grossPay: '2000.00', periodsPerYear: 26 });
    expect(stateLine(may.lines, 'GA')).toBe('71.01');
    expect(midYear(may.notes)).toBe(false);

    // Moving the May check back to April re-picks the earlier figures.
    const edited = await editPaycheck(ctx, may.id, { payDate: d('2026-04-24'), grossPay: '2000.00', periodsPerYear: 26 });
    expect(stateLine(edited.lines, 'GA')).toBe('79.85');
  });

  it('Utah: the pay period start decides, also when the check is paid after June 1', async () => {
    const uma = await newEmp('Uma', 'UT');
    // Rev. 4/25 biweekly single on $1,000: 45.00 − (17 − 650 × 1.3%) = 36.45.
    const before = await previewPaycheck(ctx, {
      employeeId: uma, payDate: d('2026-06-05'), periodStart: d('2026-05-20'), grossPay: '1000.00', periodsPerYear: 26,
    });
    expect(stateLine(before.lines, 'UT')).toBe('36.45');
    expect(midYear(before.notes)).toBe(false);
    // Rev. 4/26: 44.50 − (19 − 640 × 1.3%) = 33.82.
    const after = await previewPaycheck(ctx, {
      employeeId: uma, payDate: d('2026-06-19'), periodStart: d('2026-06-03'), grossPay: '1000.00', periodsPerYear: 26,
    });
    expect(stateLine(after.lines, 'UT')).toBe('33.82');
    expect(midYear(after.notes)).toBe(false);
  });

  it('Utah: a pay run passes its period start to every check', async () => {
    const ute = await newEmp('Ute', 'UT', '26000');
    const run = await createPayRun(ctx, {
      payDate: d('2026-06-05'), periodStart: d('2026-05-20'), periodEnd: d('2026-06-02'), periodsPerYear: 26, employees: [{ employeeId: ute }],
    });
    expect(run.results[0].ok).toBe(true);
    expect(midYear(run.results[0].notes ?? [])).toBe(false);
    const pc = await getPaycheck(ctx, run.results[0].paycheckId!);
    expect(stateLine(pc.lines, 'UT')).toBe('36.45');
  });

  it('Ohio and Virginia: 2025 checks paid before the change use the earlier figures', async () => {
    const oli = await newEmp('Oli', 'OH');
    const ohMay = await previewPaycheck(ctx, { employeeId: oli, payDate: d('2025-05-16'), grossPay: '2000.00', periodsPerYear: 26 });
    expect(stateLine(ohMay.lines, 'OH')).toBe('27.45');
    expect(midYear(ohMay.notes)).toBe(false);
    // The earlier Ohio figures are not confirmed against the state's guide, and the check says so.
    expect(ohMay.notes.some((n) => /Ohio 2025 withholding figures in this version are not yet confirmed/.test(n))).toBe(true);
    const ohNov = await previewPaycheck(ctx, { employeeId: oli, payDate: d('2025-11-14'), grossPay: '2000.00', periodsPerYear: 26 });
    expect(stateLine(ohNov.lines, 'OH')).toBe('47.63');

    const val = await newEmp('Val', 'VA');
    await updateEmployee(ctx, val, { w4: { formYear: 2020, filingStatus: 'single', stateW4: { allowances: 5 } } });
    // $2,476 semimonthly, 5 exemptions: $8,500 standard deduction before July 2, 2025, $8,750 after.
    const vaJune = await previewPaycheck(ctx, { employeeId: val, payDate: d('2025-06-13'), grossPay: '2476.00', periodsPerYear: 24 });
    expect(stateLine(vaJune.lines, 'VA')).toBe('100.14');
    expect(midYear(vaJune.notes)).toBe(false);
    const vaAug = await previewPaycheck(ctx, { employeeId: val, payDate: d('2025-08-15'), grossPay: '2476.00', periodsPerYear: 24 });
    expect(Number(stateLine(vaAug.lines, 'VA'))).toBeLessThan(100.14);
  });
});
