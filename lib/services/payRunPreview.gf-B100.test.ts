/**
 * Gap audit F39-12 (batch B100): Pay Runs had no tax preview. The screen now asks the
 * single-paycheck calculation (POST /api/payroll?preview=true, previewPaycheck) for each selected
 * employee, with the earning line built by lib/payRunPreview.ts the way createPayRun builds it.
 * This test sends the bodies through the routes' own schemas and checks that each preview is the
 * check the run then posts (same gross, same net), that a preview saves nothing, and that a row
 * the run refuses gets the run's reason instead of a body.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createEmployee, createPayRun, listPaychecks, previewPaycheck } from './payroll';
import { createPayRunSchema, runPaycheckSchema } from '@/lib/validation/payroll';
import { payRunPreviewBody, type PayRunPreviewRow } from '@/lib/payRunPreview';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B100-payrun-preview');
let db: DB;
let ctx: ServiceContext;

type Emp = { id: string; firstName: string; lastName: string; payType: 'hourly' | 'salary' | 'commission'; payRate: string };
let hank: Emp;
let olga: Emp;
let sally: Emp;
let cole: Emp;

const row = (patch: Partial<PayRunPreviewRow> = {}): PayRunPreviewRow => ({
  hours: '',
  amount: '',
  pulledHours: null,
  timeEntryIds: [],
  payrollItemId: '',
  ...patch,
});

const RUN = { payDate: '2026-04-10', periodStart: '2026-03-28', periodEnd: '2026-04-10', periodsPerYear: 26 };

async function previewOf(emp: Emp, r: PayRunPreviewRow, deductions: Array<{ kind: 'deduction'; name: string; amount: string }> = []) {
  const built = payRunPreviewBody(emp.id, emp, r, deductions, RUN);
  if (!('body' in built)) throw new Error(`no body: ${built.problem}`);
  // Through the route's schema, as POST /api/payroll?preview=true does.
  const parsed = runPaycheckSchema.parse(JSON.parse(JSON.stringify(built.body)));
  return previewPaycheck(ctx, { ...parsed, deductions: parsed.deductions ?? [] });
}

describe('Pay Runs preview: the calculation shows the check the run posts', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b100-preview@test.local', name: 'GF B100', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'Preview Payroll Co', ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    const defs: Array<[string, string, string, string]> = [
      ['1000', 'Checking', 'asset', 'checking'],
      ['2300', 'Payroll Liabilities', 'liability', 'long_term_liability'],
      ['6500', 'Payroll Expense', 'expense', 'payroll'],
      ['6510', 'Payroll Tax Expense', 'expense', 'payroll'],
    ];
    for (const [code, name, type, subtype] of defs) await createAccount(ctx, { code, name, type: type as never, subtype });
    const make = async (firstName: string, lastName: string, payType: Emp['payType'], payRate: string): Promise<Emp> => {
      const e = await createEmployee(ctx, { firstName, lastName, payType, payRate });
      return { id: e.id, firstName, lastName, payType, payRate };
    };
    hank = await make('Hank', 'Hourly', 'hourly', '23.75');
    olga = await make('Olga', 'Override', 'hourly', '30.00');
    sally = await make('Sally', 'Salaried', 'salary', '61234.00');
    cole = await make('Cole', 'Commission', 'commission', '0');
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle. */
    }
  });

  it('builds the earning line the run builds: hours at the pay rate, an amount typed over the pay, the salary per period', () => {
    const hourly = payRunPreviewBody(hank.id, hank, row({ hours: '37.5' }), [], RUN);
    expect(hourly).toEqual({
      body: {
        employeeId: hank.id,
        payDate: '2026-04-10',
        periodStart: '2026-03-28',
        periodEnd: '2026-04-10',
        periodsPerYear: 26,
        earnings: [{ kind: 'regular', hours: '37.50', rate: '23.75' }],
        deductions: [],
      },
    });
    // Pulled time: its hours, whatever the hours box shows.
    const pulled = payRunPreviewBody(hank.id, hank, row({ hours: '80', pulledHours: '12.25', timeEntryIds: ['t1'] }), [], RUN);
    expect('body' in pulled && pulled.body.earnings).toEqual([{ kind: 'regular', hours: '12.25', rate: '23.75' }]);
    // An amount typed over the pay wins, with the wage item picked on the row.
    const typed = payRunPreviewBody(olga.id, olga, row({ hours: '80', amount: '1234.50', payrollItemId: 'item-1' }), [], RUN);
    expect('body' in typed && typed.body.earnings).toEqual([{ kind: 'regular', amount: '1234.50', payrollItemId: 'item-1' }]);
    // 61,234 / 26 = 2,355.1538... -> 2,355.15, as the run rounds it.
    const salary = payRunPreviewBody(sally.id, sally, row(), [], { ...RUN, periodStart: '', periodEnd: '' });
    expect(salary).toEqual({
      body: { employeeId: sally.id, payDate: '2026-04-10', periodsPerYear: 26, earnings: [{ kind: 'regular', amount: '2355.15' }], deductions: [] },
    });
  });

  it('a row the run would refuse gets the reason, not a body', () => {
    expect(payRunPreviewBody(cole.id, cole, row(), [], RUN)).toEqual({ problem: 'Commission employees need an explicit amount.' });
    expect(payRunPreviewBody(hank.id, hank, row({ hours: '' }), [], RUN)).toEqual({
      problem: 'Enter the hours worked (or an amount), or leave this employee out of the pay run.',
    });
    // A commission check with its amount is previewed like any other.
    expect('body' in payRunPreviewBody(cole.id, cole, row({ amount: '900.00' }), [], RUN)).toBe(true);
  });

  it('each preview equals the check the pay run then posts, and the previews saved nothing', async () => {
    const uniform = [{ kind: 'deduction' as const, name: 'Uniform', amount: '25.00' }];
    const rows: Array<{ emp: Emp; r: PayRunPreviewRow; deductions: typeof uniform | [] }> = [
      { emp: hank, r: row({ hours: '37.5' }), deductions: uniform },
      { emp: olga, r: row({ hours: '80', amount: '1234.50' }), deductions: [] },
      { emp: sally, r: row(), deductions: [] },
      { emp: cole, r: row({ amount: '900.00' }), deductions: [] },
    ];
    const previews = new Map<string, Awaited<ReturnType<typeof previewOf>>>();
    for (const { emp, r, deductions } of rows) previews.set(emp.id, await previewOf(emp, r, deductions));
    expect(previews.get(hank.id)!.grossPay).toBe('890.63'); // 37.5 x 23.75 = 890.625
    expect(previews.get(hank.id)!.totalDeductions).toBe('25.00');
    expect(previews.get(sally.id)!.grossPay).toBe('2355.15');
    for (const p of previews.values()) expect(Number(p.totalTaxes)).toBeGreaterThan(0);
    expect(await listPaychecks(ctx)).toHaveLength(0);

    // The run, sent as the Pay Runs screen sends it (handleRun), through the route's schema.
    const body = createPayRunSchema.parse({
      payDate: RUN.payDate,
      periodStart: RUN.periodStart,
      periodEnd: RUN.periodEnd,
      periodsPerYear: RUN.periodsPerYear,
      employees: rows.map(({ emp, r, deductions }) => ({
        employeeId: emp.id,
        hours: r.timeEntryIds.length === 0 && r.hours ? r.hours : undefined,
        amount: r.amount || undefined,
        deductions,
      })),
    });
    const run = await createPayRun(ctx, {
      ...body,
      employees: body.employees.map((e) => ({ ...e, deductions: e.deductions ?? [], timeEntryIds: e.timeEntryIds ?? [] })),
    });
    expect(run.results.every((r) => r.ok)).toBe(true);
    for (const r of run.results) {
      const p = previews.get(r.employeeId)!;
      expect({ who: r.employeeName, gross: r.grossPay, net: r.netPay }).toEqual({ who: r.employeeName, gross: p.grossPay, net: p.netPay });
    }
  });
});
