/**
 * Gap audit 2026-12-20, batch B049 (F28-07): no screen could take a General Journal credit off
 * again. A Pay Bills save that applies only credits makes no bill payment, so the application had no
 * payment to edit or void, and the journal entry could then never be voided or edited ("Remove those
 * in Receive Payments or Pay Bills first", which could not be done).
 *
 * The journal entry detail view now lists an entry's applications through
 * GET /api/payments/journal-items?journalEntryId= (A/R) and /api/bill-payments/journal-items?journalEntryId=
 * (A/P) and removes one that no payment holds with the POST 'unapply'. These tests drive those two
 * routes the way the view does.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, bills, invoices, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createVendor } from './vendors';
import { createBill } from './bills';
import { createInvoice } from './invoices';
import { createManualEntry, voidEntry } from './journal';
import { payBills, payBillsWithCredits } from './billPayments';
import { applyJournalCredit, type EntryApplicationRow } from './journalApplications';
import { docRef } from './docNumbers';

let routeCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => routeCtx) }));
import { GET as arGET, POST as arPOST } from '@/app/api/payments/journal-items/route';
import { GET as apGET, POST as apPOST } from '@/app/api/bill-payments/journal-items/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B049-entry-applications');

let db: DB;
let ctx: ServiceContext;
const code: Record<string, string> = {};
let customerId: string;
let vendorId: string;
const D = (s: string) => new Date(`${s}T12:00:00Z`);

function req(url: string, body?: unknown) {
  const u = new URL(`http://localhost${url}`);
  return Object.assign(
    new Request(
      u,
      body === undefined
        ? { method: 'GET' }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    ),
    { nextUrl: u },
  ) as never;
}

async function listed(side: 'ar' | 'ap', journalEntryId: string): Promise<EntryApplicationRow[]> {
  const res = await (side === 'ar' ? arGET : apGET)(req(`/api/${side === 'ar' ? 'payments' : 'bill-payments'}/journal-items?journalEntryId=${journalEntryId}`));
  expect(res.status).toBe(200);
  return ((await res.json()) as { applications: EntryApplicationRow[] }).applications;
}

async function lineOf(entryId: string, accountCode: string) {
  const [l] = await db
    .select()
    .from(journalEntryLines)
    .where(and(eq(journalEntryLines.journalEntryId, entryId), eq(journalEntryLines.accountId, code[accountCode])));
  return l;
}

async function entryNumberOf(entryId: string) {
  const [e] = await db.select({ n: journalEntries.entryNumber }).from(journalEntries).where(eq(journalEntries.id, entryId));
  return e.n;
}

/** A journal entry that is a vendor credit: Dr A/P (naming the vendor), Cr an expense. */
async function apVendorCredit(date: string, amount: string) {
  const je = await createManualEntry(ctx, {
    date: D(date),
    description: 'JE vendor credit',
    lines: [
      { accountId: code['2000'], debit: amount, entityType: 'vendor', entityId: vendorId },
      { accountId: code['6000'], credit: amount },
    ],
  });
  return { entryId: je.id, lineId: (await lineOf(je.id, '2000')).id };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'owner@b049-apps.test', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B049 Applications', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  routeCtx = ctx;
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) code[a.code] = a.id;
  customerId = (await createCustomer(ctx, { displayName: 'Entry Customer' })).id;
  vendorId = (await createVendor(ctx, { displayName: 'Entry Vendor' })).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('a General Journal vendor credit applied in Pay Bills with no cash', () => {
  it('is listed on the entry, can be unapplied there, and then the entry can be voided', async () => {
    const bill = await createBill(ctx, { vendorId, date: D('2026-04-01'), billNumber: 'CR-1', lines: [{ accountId: code['6000'], amount: '100.00' }] });
    const vc = await apVendorCredit('2026-04-02', '40.00');
    const saved = await payBillsWithCredits(ctx, {
      vendorId,
      date: D('2026-04-03'),
      method: 'check',
      paymentAccountId: code['1000'],
      applications: [],
      journalCredits: [{ journalLineId: vc.lineId, billId: bill.id, amount: '40.00' }],
    });
    expect(saved.payment).toBeNull(); // credits only: no bill payment holds the application
    await expect(voidEntry(ctx, vc.entryId)).rejects.toMatchObject({ code: 'CONFLICT' });

    const apps = await listed('ap', vc.entryId);
    expect(apps).toEqual([
      { id: expect.any(String), kind: 'bill_credit', amount: '40.00', date: '2026-04-03', label: 'Bill CR-1', withPayment: false },
    ]);
    // The customers' side of the same entry has nothing (and could not remove an A/P application).
    expect(await listed('ar', vc.entryId)).toEqual([]);
    const wrongSide = await arPOST(req('/api/payments/journal-items', { action: 'unapply', applicationId: apps[0].id }));
    expect(wrongSide.status).toBe(404);

    const res = await apPOST(req('/api/bill-payments/journal-items', { action: 'unapply', applicationId: apps[0].id }));
    expect(res.status).toBe(200);
    expect(await listed('ap', vc.entryId)).toEqual([]);
    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    expect(b.balanceDue).toBe('100.00');
    await expect(voidEntry(ctx, vc.entryId)).resolves.toBeTruthy();
  });
});

describe('a General Journal vendor credit saved with a bill payment', () => {
  it('is listed as part of the payment, so the view offers no Unapply for it', async () => {
    const bill = await createBill(ctx, { vendorId, date: D('2026-05-01'), billNumber: 'CR-2', lines: [{ accountId: code['6000'], amount: '100.00' }] });
    const vc = await apVendorCredit('2026-05-01', '30.00');
    await payBills(ctx, {
      vendorId,
      date: D('2026-05-02'),
      method: 'check',
      reference: '5101',
      paymentAccountId: code['1000'],
      applications: [{ billId: bill.id, amountApplied: '70.00' }],
      journalCredits: [{ journalLineId: vc.lineId, billId: bill.id, amount: '30.00' }],
    });
    const apps = await listed('ap', vc.entryId);
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({ kind: 'bill_credit', amount: '30.00', label: 'Bill CR-2', withPayment: true });
  });
});

describe('a General Journal credit applied to a General Journal charge', () => {
  it('shows once on each entry, naming the other, and one unapply removes both halves', async () => {
    const credit = await apVendorCredit('2026-06-01', '25.00');
    const charge = await createManualEntry(ctx, {
      date: D('2026-06-01'),
      description: 'JE amount owed',
      lines: [
        { accountId: code['6000'], debit: '60.00' },
        { accountId: code['2000'], credit: '60.00', entityType: 'vendor', entityId: vendorId },
      ],
    });
    const chargeLine = await lineOf(charge.id, '2000');
    await applyJournalCredit(ctx, { journalLineId: credit.lineId, chargeLineId: chargeLine.id, amount: '25.00', date: D('2026-06-02') }, { side: 'ap' });

    const onCredit = await listed('ap', credit.entryId);
    const onCharge = await listed('ap', charge.id);
    expect(onCredit).toEqual([expect.objectContaining({ kind: 'journal_offset', amount: '25.00', label: `General Journal #${await entryNumberOf(charge.id)}`, withPayment: false })]);
    expect(onCharge).toEqual([expect.objectContaining({ kind: 'journal_offset', amount: '25.00', label: `General Journal #${await entryNumberOf(credit.entryId)}`, withPayment: false })]);

    const res = await apPOST(req('/api/bill-payments/journal-items', { action: 'unapply', applicationId: onCharge[0].id }));
    expect(res.status).toBe(200);
    expect(await listed('ap', credit.entryId)).toEqual([]);
    expect(await listed('ap', charge.id)).toEqual([]);
  });
});

describe('a General Journal customer credit applied to an invoice', () => {
  it('is listed on the A/R side with the invoice number and unapplied through the customers route', async () => {
    const inv = await createInvoice(ctx, {
      customerId,
      date: D('2026-07-01'),
      lines: [{ description: 'Work', quantity: 1, rate: '200.00' }],
    });
    const je = await createManualEntry(ctx, {
      date: D('2026-07-02'),
      description: 'JE customer credit',
      lines: [
        { accountId: code['4000'], debit: '50.00' },
        { accountId: code['1200'], credit: '50.00', entityType: 'customer', entityId: customerId },
      ],
    });
    const creditLine = await lineOf(je.id, '1200');
    await applyJournalCredit(ctx, { journalLineId: creditLine.id, invoiceId: inv.id, amount: '50.00', date: D('2026-07-03') }, { side: 'ar' });
    const [row] = await db.select().from(invoices).where(eq(invoices.id, inv.id));

    const apps = await listed('ar', je.id);
    expect(apps).toEqual([
      { id: expect.any(String), kind: 'invoice_credit', amount: '50.00', date: '2026-07-03', label: `Invoice #${docRef(row.refNumber, row.invoiceNumber)}`, withPayment: false },
    ]);
    expect(await listed('ap', je.id)).toEqual([]);

    const res = await arPOST(req('/api/payments/journal-items', { action: 'unapply', applicationId: apps[0].id }));
    expect(res.status).toBe(200);
    expect(await listed('ar', je.id)).toEqual([]);
    const [after] = await db.select().from(invoices).where(eq(invoices.id, inv.id));
    expect(after.balanceDue).toBe('200.00');
  });
});

describe('the journalEntryId query', () => {
  it('must be an id; an entry that is not in this company lists nothing', async () => {
    expect((await apGET(req('/api/bill-payments/journal-items?journalEntryId=not-an-id'))).status).toBe(400);
    expect((await arGET(req('/api/payments/journal-items?journalEntryId=12'))).status).toBe(400);
    expect(await listed('ap', '00000000-0000-4000-8000-000000000000')).toEqual([]);
    // Without it the routes still answer the open items of a vendor / customer, as Pay Bills and
    // Receive Payments ask.
    const open = await apGET(req(`/api/bill-payments/journal-items?vendorId=${vendorId}`));
    expect(open.status).toBe(200);
    expect(Object.keys((await open.json()) as object).sort()).toEqual(['charges', 'credits']);
  });
});
