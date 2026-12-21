/**
 * Gap audit F19-11 (ARCHITECTURE.md section 13, Known limits): Previous / Next on the Receive
 * Payment form walked only the page of 50 payments the list had loaded, and only what its filters
 * let through. adjacentPayments (GET /api/payments/[id]/adjacent) gives the neighbours over every
 * payment of the company, in date order and then the order they were entered in.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { ServiceError, type ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { adjacentPayments, receivePayment, searchPayments, voidPayment } from './payments';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B050-payment-nav');

let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
const D = (s: string) => new Date(`${s}T12:00:00Z`);
const refOf = new Map<string, string>();

async function pay(c: ServiceContext, customerId: string, day: string, ref: string) {
  const { payment } = await receivePayment(c, { customerId, date: D(day), method: 'check', reference: ref, amount: '10.00', applications: [] });
  refOf.set(payment.id, ref);
  return payment;
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b050-nav@test.local', name: 'GF B050', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Payment Nav Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  const second = await createCompany(db, { name: 'Other Nav Co', ownerId: user.id });
  other = { db, companyId: second.id, userId: user.id };

  const acme = (await createCustomer(ctx, { displayName: 'Acme Nav' })).id;
  const zed = (await createCustomer(other, { displayName: 'Zed Other' })).id;
  // 55 payments: more than one page of the list (50). Entered out of date order.
  const days: string[] = [];
  for (let i = 0; i < 52; i++) days.push(new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  for (const i of [...days.keys()].sort((a, b) => ((a * 17) % 52) - ((b * 17) % 52))) await pay(ctx, acme, days[i], `D-${days[i]}`);
  // Three on one day, entered in this order.
  for (const ref of ['SAME-1', 'SAME-2', 'SAME-3']) await pay(ctx, acme, '2026-01-20', ref);
  // The other company's payments sit between ours by date: never a neighbour.
  await pay(other, zed, '2026-01-20', 'OTHER-1');
  await pay(other, zed, '2026-01-10', 'OTHER-2');
}, 240_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle. */
  }
});

describe('Receive Payments: Previous / Next over every payment', () => {
  it('walks all 55 payments, across the list pages, in the list order read the other way round', async () => {
    const listed = (await searchPayments(ctx, { limit: 500 })).payments.map((p) => p.id);
    expect(listed).toHaveLength(55);
    const page2 = (await searchPayments(ctx, { limit: 50, offset: 50 })).payments;
    expect(page2).toHaveLength(5);

    // From the newest, Previous all the way down.
    const down: string[] = [listed[0]];
    for (;;) {
      const { previous } = await adjacentPayments(ctx, down[down.length - 1]);
      if (!previous) break;
      down.push(previous.id);
    }
    expect(down).toEqual(listed);

    // From the oldest (on the list's second page), Next all the way up.
    const oldest = listed[listed.length - 1];
    expect(page2.map((p) => p.id)).toContain(oldest);
    const up: string[] = [oldest];
    for (;;) {
      const { next } = await adjacentPayments(ctx, up[up.length - 1]);
      if (!next) break;
      up.push(next.id);
    }
    expect(up).toEqual([...listed].reverse());

    // The last payment of page 1 has its Previous on page 2.
    const lastOfPage1 = listed[49];
    expect((await adjacentPayments(ctx, lastOfPage1)).previous?.id).toBe(listed[50]);
    expect(await adjacentPayments(ctx, oldest)).toMatchObject({ previous: null });
    expect(await adjacentPayments(ctx, listed[0])).toMatchObject({ next: null });
  });

  it('keeps the entry order of payments on the same day, and includes a voided payment', async () => {
    const byRef = new Map([...refOf].map(([id, ref]) => [ref, id]));
    const mid = await adjacentPayments(ctx, byRef.get('SAME-2')!);
    expect(refOf.get(mid.previous!.id)).toBe('SAME-1');
    expect(refOf.get(mid.next!.id)).toBe('SAME-3');
    expect(mid.previous!.date.toISOString().slice(0, 10)).toBe('2026-01-20');

    await voidPayment(ctx, byRef.get('SAME-3')!);
    expect(refOf.get((await adjacentPayments(ctx, byRef.get('SAME-2')!)).next!.id)).toBe('SAME-3');
  });

  it("never steps into another company's payments, and refuses another company's payment", async () => {
    const theirs = [...refOf].filter(([, ref]) => ref.startsWith('OTHER-')).map(([id]) => id);
    const mine = (await searchPayments(ctx, { limit: 500 })).payments.map((p) => p.id);
    for (const id of mine) {
      const { previous, next } = await adjacentPayments(ctx, id);
      expect(theirs).not.toContain(previous?.id);
      expect(theirs).not.toContain(next?.id);
    }
    await expect(adjacentPayments(ctx, theirs[0])).rejects.toBeInstanceOf(ServiceError);
    await expect(adjacentPayments(ctx, theirs[0])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Seen from the other company, its two payments are each other's neighbours.
    const fromOther = await adjacentPayments(other, theirs[0]);
    expect(fromOther.previous?.id).toBe(theirs[1]);
    expect(fromOther.next).toBeNull();
  });
});
