/**
 * Gap audit F49-04 (recording part): an estimate had no Rep or Project and a credit memo had no
 * P.O. Number, so the template fields for them had nothing to print and the invoice made from an
 * estimate lost both. Migrations 0104 (estimates.sales_rep_id / job_id) and 0105
 * (credit_memos.po_number) add the columns, and now:
 *
 *  - an estimate saves its sales rep and job, an edit that leaves them out keeps them, null clears
 *    them, an unknown rep or another customer's job is refused;
 *  - converting the estimate, and progress invoicing from it, put the rep and job on the invoice;
 *  - Undo of an estimate edit that changed only the rep or job puts them back;
 *  - a credit memo saves its P.O. number (kept when an edit leaves it out, cleared by null) and
 *    Undo of a credit memo edit puts it back;
 *  - an invoice line saves its service date (QB "Serviced", 0107), and Undo of an invoice edit
 *    puts the dates back.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createCustomer } from './customers';
import { createJob } from './jobs';
import { createSalesRep } from './salesReps';
import { createInvoice, getInvoice, updateInvoice } from './invoices';
import { convertToInvoice, createEstimate, createProgressInvoice, getEstimate, updateEstimate } from './estimates';
import { createCreditMemo, getCreditMemo, updateCreditMemo } from './creditMemos';
import { commitUndo, performUndo, prepareUndo } from './undo';
import { batchVoidTransactions, listDeletedTransactions, restoreDeletedTransactions } from './accountant/batchVoid';
import { createEstimateSchema } from '@/lib/validation/estimates';
import { createCreditMemoSchema } from '@/lib/validation/creditMemos';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B302-rep-job');
let db: DB;
let ctx: ServiceContext;
let acme: string;
let other: string;
let rep: string;
let rep2: string;
let acmeJob: string;
let otherJob: string;

const LINE = { description: 'Framing', quantity: 2, rate: 100 };

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b302-rep@test.local', name: 'Dana', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'B302 Rep Co', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
  const defs: Array<[string, string, string, string]> = [
    ['1000', 'Checking', 'asset', 'checking'],
    ['1200', 'Accounts Receivable', 'asset', 'accounts_receivable'],
    ['2200', 'Sales Tax Payable', 'liability', 'accounts_payable'],
    ['3000', 'Owner Equity', 'equity', 'owners_equity'],
    ['4000', 'Sales Income', 'revenue', 'sales'],
  ];
  for (const [code, name, type, subtype] of defs) await createAccount(ctx, { code, name, type: type as never, subtype });
  acme = (await createCustomer(ctx, { displayName: 'Acme Builders' })).id;
  other = (await createCustomer(ctx, { displayName: 'Other Homes' })).id;
  rep = (await createSalesRep(ctx, { name: 'Rita Rep', commissionRate: '0.05' })).id;
  rep2 = (await createSalesRep(ctx, { name: 'Sid Rep', commissionRate: '0.03' })).id;
  acmeJob = (await createJob(ctx, { customerId: acme, name: 'Kitchen remodel' })).id;
  otherJob = (await createJob(ctx, { customerId: other, name: 'Deck' })).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

describe('estimate Rep and Project (0104)', () => {
  it('the API body takes salesRepId and jobId', () => {
    const body = { customerId: acme, date: '2026-05-01', lines: [LINE], salesRepId: rep, jobId: acmeJob };
    const parsed = createEstimateSchema.parse(body);
    expect(parsed).toMatchObject({ salesRepId: rep, jobId: acmeJob });
  });

  it('saves the rep and job; an edit that leaves them out keeps them, and null clears them', async () => {
    const est = await createEstimate(ctx, { customerId: acme, date: new Date('2026-05-01'), lines: [LINE], salesRepId: rep, jobId: acmeJob });
    expect(est).toMatchObject({ salesRepId: rep, jobId: acmeJob });
    expect(await getEstimate(ctx, est.id)).toMatchObject({ salesRepId: rep, jobId: acmeJob });

    await updateEstimate(ctx, est.id, { customerId: acme, date: new Date('2026-05-02'), lines: [LINE] });
    expect(await getEstimate(ctx, est.id)).toMatchObject({ salesRepId: rep, jobId: acmeJob });

    await updateEstimate(ctx, est.id, { customerId: acme, date: new Date('2026-05-02'), lines: [LINE], salesRepId: null, jobId: null });
    expect(await getEstimate(ctx, est.id)).toMatchObject({ salesRepId: null, jobId: null });
  });

  it("refuses an unknown rep and another customer's job, saving nothing", async () => {
    await expect(
      createEstimate(ctx, { customerId: acme, date: new Date('2026-05-01'), lines: [LINE], salesRepId: '00000000-0000-4000-8000-000000000001' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      createEstimate(ctx, { customerId: acme, date: new Date('2026-05-01'), lines: [LINE], jobId: otherJob }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    const est = await createEstimate(ctx, { customerId: acme, date: new Date('2026-05-01'), lines: [LINE], jobId: acmeJob });
    // Moving the estimate to another customer while keeping Acme's job is refused too.
    await expect(updateEstimate(ctx, est.id, { customerId: other, date: new Date('2026-05-01'), lines: [LINE] })).rejects.toMatchObject({
      code: 'VALIDATION',
    });
    expect(await getEstimate(ctx, est.id)).toMatchObject({ customerId: acme, jobId: acmeJob });
  });

  it('converting the estimate puts the rep and job on the invoice', async () => {
    const est = await createEstimate(ctx, { customerId: acme, date: new Date('2026-05-03'), lines: [LINE], salesRepId: rep, jobId: acmeJob });
    const inv = await convertToInvoice(ctx, est.id);
    const full = await getInvoice(ctx, (inv as { id: string }).id);
    expect(full).toMatchObject({ salesRepId: rep, jobId: acmeJob });
  });

  it('a progress invoice from the estimate carries the rep and job', async () => {
    const est = await createEstimate(ctx, { customerId: acme, date: new Date('2026-05-04'), lines: [LINE], salesRepId: rep2, jobId: acmeJob });
    const { invoice } = await createProgressInvoice(ctx, est.id, { percent: 50, date: new Date('2026-05-05') });
    const full = await getInvoice(ctx, invoice.id);
    expect(full).toMatchObject({ salesRepId: rep2, jobId: acmeJob, total: '100.00' });
  });

  it('Undo of an edit that changed only the rep and job puts them back', async () => {
    const est = await createEstimate(ctx, { customerId: acme, date: new Date('2026-05-06'), lines: [LINE], salesRepId: rep, jobId: acmeJob });
    const { token } = await prepareUndo(ctx, { resource: 'estimates', kind: 'update', id: est.id });
    await updateEstimate(ctx, est.id, {
      customerId: acme,
      date: new Date('2026-05-06'),
      lines: [LINE],
      salesRepId: rep2,
      jobId: null,
    });
    expect(await getEstimate(ctx, est.id)).toMatchObject({ salesRepId: rep2, jobId: null });
    const undo = await commitUndo(ctx, { resource: 'estimates', kind: 'update', token });
    await performUndo(ctx, undo.token);
    expect(await getEstimate(ctx, est.id)).toMatchObject({ salesRepId: rep, jobId: acmeJob });
  });

  it('an estimate removed with Batch Delete comes back with its rep and job when restored', async () => {
    const est = await createEstimate(ctx, {
      customerId: acme,
      date: new Date('2026-05-10'),
      refNumber: 'E-B302-DEL',
      lines: [LINE],
      salesRepId: rep2,
      jobId: acmeJob,
    });
    const del = await batchVoidTransactions(ctx, [`estimate:${est.id}`], { action: 'delete' });
    expect(del.results[0]).toMatchObject({ ok: true, action: 'delete' });
    const row = (await listDeletedTransactions(ctx)).find((r) => r.label === 'Estimate E-B302-DEL')!;
    const { results } = await restoreDeletedTransactions(ctx, [row.id]);
    expect(results[0]).toMatchObject({ ok: true });
    expect(await getEstimate(ctx, results[0].newId!)).toMatchObject({ salesRepId: rep2, jobId: acmeJob });
  });
});

describe('credit memo P.O. Number (0105)', () => {
  it('the API body takes poNumber (at most 100 characters)', () => {
    const body = { customerId: acme, date: '2026-05-01', lines: [LINE], poNumber: 'PO-77' };
    expect(createCreditMemoSchema.parse(body)).toMatchObject({ poNumber: 'PO-77' });
    expect(createCreditMemoSchema.safeParse({ ...body, poNumber: 'x'.repeat(101) }).success).toBe(false);
  });

  it('saves the P.O. number trimmed; an edit that leaves it out keeps it, and null clears it', async () => {
    const memo = await createCreditMemo(ctx, { customerId: acme, date: new Date('2026-05-07'), lines: [LINE], poNumber: '  PO-4410 ' });
    expect(memo).toMatchObject({ poNumber: 'PO-4410' });
    expect(await getCreditMemo(ctx, memo.id)).toMatchObject({ poNumber: 'PO-4410' });

    await updateCreditMemo(ctx, memo.id, { customerId: acme, date: new Date('2026-05-08'), lines: [LINE] });
    expect(await getCreditMemo(ctx, memo.id)).toMatchObject({ poNumber: 'PO-4410' });

    await updateCreditMemo(ctx, memo.id, { customerId: acme, date: new Date('2026-05-08'), lines: [LINE], poNumber: null });
    expect(await getCreditMemo(ctx, memo.id)).toMatchObject({ poNumber: null });

    // Blank is none.
    const blank = await createCreditMemo(ctx, { customerId: acme, date: new Date('2026-05-07'), lines: [LINE], poNumber: '   ' });
    expect(blank.poNumber).toBeNull();
  });

  it('Undo of a credit memo edit puts the P.O. number back', async () => {
    const memo = await createCreditMemo(ctx, { customerId: acme, date: new Date('2026-05-09'), lines: [LINE], poNumber: 'PO-1' });
    const { token } = await prepareUndo(ctx, { resource: 'credit-memos', kind: 'update', id: memo.id });
    await updateCreditMemo(ctx, memo.id, { customerId: acme, date: new Date('2026-05-09'), lines: [LINE], poNumber: 'PO-2' });
    expect(await getCreditMemo(ctx, memo.id)).toMatchObject({ poNumber: 'PO-2' });
    const undo = await commitUndo(ctx, { resource: 'credit-memos', kind: 'update', token });
    await performUndo(ctx, undo.token);
    expect(await getCreditMemo(ctx, memo.id)).toMatchObject({ poNumber: 'PO-1' });
  });
});

describe('invoice line service date (0107)', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const shown = (d: unknown) => (d ? new Date(d as string | Date).toISOString().slice(0, 10) : null);

  it('the API line takes serviceDate as YYYY-MM-DD', async () => {
    const { invoiceLineSchema } = await import('@/lib/validation/invoices');
    const parsed = invoiceLineSchema.parse({ description: 'Framing', quantity: '1', rate: '100', serviceDate: '2026-05-28' });
    expect(shown(parsed.serviceDate)).toBe('2026-05-28');
    expect(invoiceLineSchema.safeParse({ quantity: '1', rate: '1', serviceDate: 'soon' }).success).toBe(false);
  });

  it('saves each line its own service date, and an edit replaces them', async () => {
    const inv = await createInvoice(ctx, {
      customerId: acme,
      date: day('2026-06-01'),
      lines: [
        { description: 'Framing', quantity: 1, rate: 100, serviceDate: day('2026-05-28') },
        { description: 'Cleanup', quantity: 1, rate: 50 },
      ],
    });
    let full = await getInvoice(ctx, inv.id);
    expect(full.lines.map((l) => shown(l.serviceDate))).toEqual(['2026-05-28', null]);

    await updateInvoice(ctx, inv.id, {
      customerId: acme,
      date: day('2026-06-01'),
      lines: [
        { description: 'Framing', quantity: 1, rate: 100, serviceDate: day('2026-05-29') },
        { description: 'Cleanup', quantity: 1, rate: 50, serviceDate: day('2026-05-30') },
      ],
    });
    full = await getInvoice(ctx, inv.id);
    expect(full.lines.map((l) => shown(l.serviceDate))).toEqual(['2026-05-29', '2026-05-30']);
  });

  it('Undo of an invoice edit puts the service dates back', async () => {
    const inv = await createInvoice(ctx, {
      customerId: acme,
      date: day('2026-06-02'),
      lines: [{ description: 'Framing', quantity: 1, rate: 100, serviceDate: day('2026-05-20') }],
    });
    const { token } = await prepareUndo(ctx, { resource: 'invoices', kind: 'update', id: inv.id });
    await updateInvoice(ctx, inv.id, {
      customerId: acme,
      date: day('2026-06-02'),
      lines: [{ description: 'Framing', quantity: 1, rate: 100, serviceDate: day('2026-05-21') }],
    });
    const undo = await commitUndo(ctx, { resource: 'invoices', kind: 'update', token });
    await performUndo(ctx, undo.token);
    const back = await getInvoice(ctx, inv.id);
    expect(back.lines.map((l) => shown(l.serviceDate))).toEqual(['2026-05-20']);
  });
});
