/**
 * Gap audit F11-06 / F14-04 / F26-08 / F34-08 / F37-12 (batch B221): a paycheck could reach the
 * Print Checks queue only by "Add paychecks" on Print Checks. Pay Runs and Run Payroll now offer
 * "Print later" (QB "To be printed"): runPaycheck sets paychecks.toPrint, so the check waits in
 * the queue (listPrintQueue) and is not offered again under "Add paychecks"
 * (listUnprintedPaychecks). A $0 net check has nothing to print and is not queued.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { auditLogs, companies, paychecks, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createEmployee, createPayRun, editPaycheck, runPaycheck } from './payroll';
import { listPrintQueue, listUnprintedPaychecks, markPrinted } from './printQueue';
import { createPayRunSchema, editPaycheckSchema, runPaycheckSchema } from '@/lib/validation/payroll';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B221-print-later');
let db: DB;
let ctx: ServiceContext;
let hana: { id: string };
let sal: { id: string };
let omar: { id: string };

const queuedIds = async () => (await listPrintQueue(ctx)).filter((q) => q.source === 'paycheck').map((q) => q.id);
const unprintedIds = async () => (await listUnprintedPaychecks(ctx)).map((p) => p.id);
const toPrintOf = async (id: string) => (await db.select().from(paychecks).where(eq(paychecks.id, id)))[0].toPrint;

describe('Print later on a paycheck and a pay run', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b221-print@test.local', name: 'GF B221', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'Print Later Co', ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    const defs: Array<[string, string, string, string]> = [
      ['1000', 'Checking', 'asset', 'checking'],
      ['2300', 'Payroll Liabilities', 'liability', 'long_term_liability'],
      ['6500', 'Payroll Expense', 'expense', 'payroll'],
      ['6510', 'Payroll Tax Expense', 'expense', 'payroll'],
    ];
    for (const [code, name, type, subtype] of defs) await createAccount(ctx, { code, name, type: type as never, subtype });
    hana = await createEmployee(ctx, { firstName: 'Hana', lastName: 'Hourly', payType: 'hourly', payRate: '20.00' });
    sal = await createEmployee(ctx, { firstName: 'Sal', lastName: 'Salaried', payType: 'salary', payRate: '52000.00' });
    omar = await createEmployee(ctx, { firstName: 'Omar', lastName: 'Other', payType: 'hourly', payRate: '30.00' });
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle. */
    }
  });

  it('a paycheck run with Print later waits in the queue, not under Add paychecks, and prints from there', async () => {
    const pc = await runPaycheck(ctx, {
      employeeId: hana.id,
      payDate: new Date('2026-05-01'),
      earnings: [{ kind: 'regular', hours: '40', rate: '20.00' }],
      toPrint: true,
    });
    expect(pc.toPrint).toBe(true);
    expect(pc.postedEntryId).toBeTruthy();
    expect(await queuedIds()).toContain(pc.id);
    expect(await unprintedIds()).not.toContain(pc.id);

    // The create audit says it went to the queue.
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'paycheck'), eq(auditLogs.entityId, pc.id), eq(auditLogs.action, 'create')));
    expect((audit.newValues as Record<string, unknown>).toPrint).toBe(true);

    // An edit keeps it in the queue (only Print Checks takes it out).
    await editPaycheck(ctx, pc.id, { payDate: new Date('2026-05-01'), earnings: [{ kind: 'regular', hours: '38', rate: '20.00' }] });
    expect(await toPrintOf(pc.id)).toBe(true);

    // Print Checks numbers it and takes it out of the queue.
    await markPrinted(ctx, { source: 'paycheck', id: pc.id, checkNumber: '5001' });
    const [printed] = await db.select().from(paychecks).where(eq(paychecks.id, pc.id));
    expect(printed.toPrint).toBe(false);
    expect(printed.checkNumber).toBe('5001');
    expect(await queuedIds()).not.toContain(pc.id);
  });

  it('without Print later the paycheck is offered under Add paychecks, as before', async () => {
    const pc = await runPaycheck(ctx, {
      employeeId: omar.id,
      payDate: new Date('2026-05-02'),
      earnings: [{ kind: 'regular', hours: '10', rate: '30.00' }],
    });
    expect(pc.toPrint).toBe(false);
    expect(await queuedIds()).not.toContain(pc.id);
    expect(await unprintedIds()).toContain(pc.id);
  });

  it('a $0 net paycheck is not queued even with Print later', async () => {
    const pc = await runPaycheck(ctx, {
      employeeId: omar.id,
      payDate: new Date('2026-05-03'),
      grossPay: '100.00',
      taxes: [],
      employerTaxes: [],
      deductions: [{ kind: 'deduction', name: 'Advance repayment', amount: '100.00' }],
      toPrint: true,
    });
    expect(pc.netPay).toBe('0.00');
    expect(pc.toPrint).toBe(false);
    expect(await queuedIds()).not.toContain(pc.id);
  });

  it('a pay run with Print later queues every check that posted; a refused employee is not', async () => {
    const run = await createPayRun(ctx, {
      payDate: new Date('2026-05-15'),
      toPrint: true,
      employees: [
        { employeeId: hana.id, hours: '40' },
        { employeeId: sal.id },
        // No hours, no amount, no pulled time: refused, so nothing to queue.
        { employeeId: omar.id },
      ],
    });
    const ok = run.results.filter((r) => r.ok);
    expect(ok.map((r) => r.employeeId).sort()).toEqual([hana.id, sal.id].sort());
    expect(ok.every((r) => r.toPrint === true)).toBe(true);
    const refused = run.results.find((r) => r.employeeId === omar.id)!;
    expect(refused.ok).toBe(false);
    expect(refused.toPrint).toBeUndefined();

    const queued = await queuedIds();
    for (const r of ok) expect(queued).toContain(r.paycheckId);
    const unprinted = await unprintedIds();
    for (const r of ok) expect(unprinted).not.toContain(r.paycheckId);
  });

  it('a pay run without Print later leaves its checks for Add paychecks', async () => {
    const run = await createPayRun(ctx, {
      payDate: new Date('2026-05-29'),
      employees: [{ employeeId: sal.id }],
    });
    const [r] = run.results;
    expect(r.ok).toBe(true);
    expect(r.toPrint).toBeUndefined();
    expect(await toPrintOf(r.paycheckId!)).toBe(false);
    expect(await unprintedIds()).toContain(r.paycheckId);
  });

  it('the API takes toPrint on a new paycheck and a pay run, and drops it from an edit', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const one = runPaycheckSchema.safeParse({ employeeId: id, payDate: '2026-05-01', grossPay: '100.00', toPrint: true });
    expect(one.success && one.data.toPrint).toBe(true);
    expect(runPaycheckSchema.safeParse({ employeeId: id, payDate: '2026-05-01', grossPay: '100.00', toPrint: 'yes' }).success).toBe(false);
    const batch = createPayRunSchema.safeParse({ payDate: '2026-05-01', toPrint: true, employees: [{ employeeId: id }] });
    expect(batch.success && batch.data.toPrint).toBe(true);
    const edit = editPaycheckSchema.safeParse({ payDate: '2026-05-01', grossPay: '100.00', toPrint: true });
    expect(edit.success).toBe(true);
    expect(edit.success && 'toPrint' in edit.data).toBe(false);
  });
});
