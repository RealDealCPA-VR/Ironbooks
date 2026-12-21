/**
 * Gap audit B047 (F53-05): Fix Incorrectly Recorded Sales Tax could link a line to an agency, but a
 * linked line left the issues list and nothing listed it again, so one linked to the wrong agency
 * or as the wrong kind could not be unlinked from the app. GET now also answers `linked` (the lines
 * already linked, with agency and kind), and the screen offers Unlink on each.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { createTaxAgency } from '../salesTax';
import { createManualEntry } from '../journal';
import { voidJournalEntry } from '../posting';
import { salesTaxLiabilityReport } from './salesTaxLedger';
import { linkSalesTaxLine, listLinkedSalesTaxLines } from './salesTaxTools';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B047-stfix');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
let state: string;
let county: string;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { GET, POST } from '@/app/api/accountant/sales-tax/fix/route';

const d = (s: string) => new Date(`${s}T12:00:00.000Z`);

interface Answer {
  issues: Array<{ lineId: string; entryId: string; issue: string; amount: string }>;
  linked: Array<{ lineId: string; entryId: string; agencyId: string | null; agencyName: string; kind: string; amount: string; accountName: string }>;
}

async function get(): Promise<Answer> {
  const res = await GET();
  expect(res.status).toBe(200);
  return (await res.json()) as Answer;
}

const post = (body: unknown) =>
  POST(
    new NextRequest('http://localhost/api/accountant/sales-tax/fix', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

/**
 * Sales tax written straight to Sales Tax Payable by journal entry (no agency on it): a payment
 * (debit 2200), or with `collected` tax taken in without a sales form (credit 2200).
 */
async function paidByJournal(day: string, amount: string, description: string, collected = false) {
  const je = await createManualEntry(ctx, {
    date: d(day),
    description,
    lines: collected
      ? [
          { accountId: acct['1000'], debit: amount },
          { accountId: acct['2200'], credit: amount },
        ]
      : [
          { accountId: acct['2200'], debit: amount },
          { accountId: acct['1000'], credit: amount },
        ],
  });
  const issue = (await get()).issues.find((i) => i.entryId === je.id);
  expect(issue, 'the journal entry is found as an issue').toBeDefined();
  return { entryId: je.id, lineId: issue!.lineId };
}

const agencyPaid = async (agencyId: string) =>
  (await salesTaxLiabilityReport(ctx)).agencies.find((a) => a.agencyId === agencyId)?.paid ?? '0.00';

describe('Fix Incorrectly Recorded Sales Tax: linked lines can be listed and unlinked (B047, F53-05)', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b047@stfix.test', name: 'Tax Fixer', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'B047 Sales Tax Fix Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
    state = (await createTaxAgency(ctx, { name: 'State Dept of Revenue' })).id;
    county = (await createTaxAgency(ctx, { name: 'County Tax Office' })).id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle; the next run wipes it */
    }
  });

  it('a line linked to the wrong agency is listed as linked, unlinked through the route, and linked again', async () => {
    const { entryId, lineId } = await paidByJournal('2026-03-01', '25.00', 'Paid county sales tax');
    expect((await get()).linked).toEqual([]);

    // Linked by mistake to the state, as a payment: it leaves the issues and shows as linked.
    const linkRes = await post({ action: 'link', lineId, agencyId: state, kind: 'payment' });
    expect(linkRes.status).toBe(200);
    let answer = await get();
    expect(answer.issues.some((i) => i.lineId === lineId)).toBe(false);
    expect(answer.linked).toHaveLength(1);
    expect(answer.linked[0]).toMatchObject({
      lineId,
      entryId,
      agencyId: state,
      agencyName: 'State Dept of Revenue',
      kind: 'payment',
      amount: '25.00',
    });
    expect(answer.linked[0].accountName).toMatch(/^2200 · /);
    expect(await agencyPaid(state)).toBe('25.00');

    // Unlink: the line is back among the issues and counts for no agency.
    const unlinkRes = await post({ action: 'unlink', lineId });
    expect(unlinkRes.status).toBe(200);
    expect(await unlinkRes.json()).toEqual({ ok: true });
    answer = await get();
    expect(answer.linked).toEqual([]);
    expect(answer.issues.find((i) => i.lineId === lineId)).toMatchObject({ issue: 'liability_unattributed', amount: '25.00' });
    expect(await agencyPaid(state)).toBe('0.00');

    // Linked again to the right agency.
    expect((await post({ action: 'link', lineId, agencyId: county, kind: 'payment' })).status).toBe(200);
    answer = await get();
    expect(answer.linked.map((l) => [l.lineId, l.agencyName])).toEqual([[lineId, 'County Tax Office']]);
    expect(await agencyPaid(county)).toBe('25.00');
  });

  it('unlinking a line that is not linked answers 404, and a malformed body 400', async () => {
    const { lineId } = await paidByJournal('2026-03-05', '3.00', 'Unlinked journal payment');
    const res = await post({ action: 'unlink', lineId });
    expect(res.status).toBe(404);
    expect((await post({ action: 'unlink' })).status).toBe(400);
    expect((await post({ action: 'unlink', lineId: 'not-a-line' })).status).toBe(400);
  });

  it('lists links oldest first, with the kind and sign, and leaves out lines on voided entries', async () => {
    const collected = await paidByJournal('2026-02-01', '4.00', 'Tax taken in at the counter', true);
    await linkSalesTaxLine(ctx, { lineId: collected.lineId, agencyId: state, kind: 'collected' });
    const voided = await paidByJournal('2026-01-15', '7.00', 'Paid state tax, later voided');
    await linkSalesTaxLine(ctx, { lineId: voided.lineId, agencyId: state, kind: 'adjustment' });

    let list = await listLinkedSalesTaxLines(ctx);
    // Jan 15, Feb 1, then the March line linked in the first test.
    expect(list.map((l) => [l.lineId, l.kind, l.amount])).toEqual([
      [voided.lineId, 'adjustment', '7.00'],
      [collected.lineId, 'collected', '-4.00'],
      [expect.any(String), 'payment', '25.00'],
    ]);

    await voidJournalEntry(ctx, voided.entryId);
    list = await listLinkedSalesTaxLines(ctx);
    expect(list.map((l) => l.lineId)).not.toContain(voided.lineId);
    expect(list).toHaveLength(2);
  });
});
