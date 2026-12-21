/**
 * Gap audit F30-02: sales_receipt_lines.job_id was read by job profitability (jobs.ts, the Job
 * Profitability reports) but nothing ever wrote it, so a sale rung up on a sales receipt never
 * counted toward a job. A sales receipt line now takes a Customer:Job (the API's lines[].jobId; the
 * form's Customer:Job field), checked against the receipt's customer, and job profitability
 * counts it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, salesReceiptLines, users } from '@/lib/db/schema';
import { createSalesReceiptSchema } from '@/lib/validation/salesReceipts';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createJob, jobProfitability } from './jobs';
import { createSalesReceipt, getSalesReceipt, updateSalesReceipt, voidSalesReceipt } from './salesReceipts';
import { jobProfitabilitySummary } from './reportsJobsTime';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B008-receiptjobs');
let db: DB;
let userId: string;
let ctx: ServiceContext;
let customerId: string;
let jobId: string;
let otherJobId: string;
let sales: string;
const day = new Date('2026-05-10T00:00:00Z');

const linesOf = async (receiptId: string) =>
  db.select().from(salesReceiptLines).where(eq(salesReceiptLines.salesReceiptId, receiptId)).orderBy(salesReceiptLines.lineOrder);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b008-jobs@test.local', name: 'GF B008', passwordHash: 'x' }).returning();
  userId = user.id;
  const co = await createCompany(db, { name: 'Receipt Jobs Co', ownerId: userId, seedCoa: true });
  ctx = { db, companyId: co.id, userId };
  customerId = (await createCustomer(ctx, { displayName: 'Harbor Homes' } as never)).id;
  jobId = (await createJob(ctx, { customerId, name: 'Dock rebuild' })).id;
  const other = (await createCustomer(ctx, { displayName: 'Lakeside Co' } as never)).id;
  otherJobId = (await createJob(ctx, { customerId: other, name: 'Boathouse' })).id;
  sales = (await db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.companyId, co.id), eq(accounts.code, '4000'))))[0].id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

describe('a sales receipt line tagged to a job', () => {
  it('the API body keeps a line job (it used to be dropped by the schema)', () => {
    const parsed = createSalesReceiptSchema.parse({
      date: '2026-05-10',
      lines: [{ quantity: '1', rate: '10.00', jobId }],
    });
    expect(parsed.lines[0].jobId).toBe(jobId);
  });

  it('is saved on the line, and job profitability counts it as the job revenue', async () => {
    const r = await createSalesReceipt(ctx, {
      customerId,
      date: day,
      lines: [
        { accountId: sales, description: 'Dock boards', quantity: '1', rate: '400.00', taxable: false, jobId },
        { accountId: sales, description: 'Counter sale', quantity: '1', rate: '25.00', taxable: false },
      ],
    });
    const lines = await linesOf(r.id);
    expect(lines.map((l) => l.jobId)).toEqual([jobId, null]);
    expect((await getSalesReceipt(ctx, r.id)).lines[0].jobId).toBe(jobId);

    const prof = await jobProfitability(ctx, jobId);
    expect(prof.revenue).toBe('400.00');
    expect(prof.lines.map((l) => l.description)).toEqual(['Dock boards']);

    // The Job Profitability Summary report shows it on the job's row.
    const report = await jobProfitabilitySummary(ctx, {});
    const row = report.rows.find((x) => String(x.cells.label ?? '').includes('Dock rebuild'));
    expect(row, JSON.stringify(report.rows.map((x) => x.cells.label))).toBeTruthy();
    expect(Object.values(row!.cells)).toContain('400.00');

    // An edit that sends the job keeps it; one that moves the line to no job takes it off.
    await updateSalesReceipt(ctx, r.id, {
      customerId,
      date: day,
      lines: [{ accountId: sales, description: 'Dock boards', quantity: '1', rate: '450.00', taxable: false, jobId }],
    });
    expect((await linesOf(r.id)).map((l) => l.jobId)).toEqual([jobId]);
    expect((await jobProfitability(ctx, jobId)).revenue).toBe('450.00');
    await updateSalesReceipt(ctx, r.id, {
      customerId,
      date: day,
      lines: [{ accountId: sales, description: 'Dock boards', quantity: '1', rate: '450.00', taxable: false, jobId: null }],
    });
    expect((await jobProfitability(ctx, jobId)).revenue).toBe('0.00');
  });

  it('a voided receipt no longer counts toward the job', async () => {
    const r = await createSalesReceipt(ctx, {
      customerId,
      date: day,
      lines: [{ accountId: sales, description: 'Piling caps', quantity: '2', rate: '30.00', taxable: false, jobId }],
    });
    expect((await jobProfitability(ctx, jobId)).revenue).toBe('60.00');
    await voidSalesReceipt(ctx, r.id);
    expect((await jobProfitability(ctx, jobId)).revenue).toBe('0.00');
  });

  it("another customer's job is refused, naming both, and nothing is saved", async () => {
    await expect(
      createSalesReceipt(ctx, {
        customerId,
        date: day,
        lines: [{ accountId: sales, description: 'Wrong job', quantity: '1', rate: '10.00', taxable: false, jobId: otherJobId }],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/"Boathouse" belongs to .*Lakeside Co.*, not to .*Harbor Homes/) });
    expect((await jobProfitability(ctx, otherJobId)).revenue).toBe('0.00');
  });

  it("a job of another company is not found", async () => {
    const co2 = await createCompany(db, { name: 'Other Books', ownerId: userId, seedCoa: true });
    const ctx2: ServiceContext = { db, companyId: co2.id, userId };
    await expect(
      createSalesReceipt(ctx2, { date: day, lines: [{ description: 'Sale', quantity: '1', rate: '10.00', taxable: false, jobId }] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
