/**
 * Gap audit F04-05: Accounts Receivable had no role under Company > System Accounts. It was found
 * by number (1200) and kind only, so a converted chart could not name the account its invoices
 * post to the way it can name its Accounts Payable account.
 *
 * A/R is now a role: the System Accounts page lists it, it can be chosen (with the same guards as
 * the other roles), invoices and payments post to the chosen account, and the account is protected
 * like the other system accounts. An older conversion that left the only A/R account inactive
 * still posts there, never to the other kind of account numbered 1200.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, invoices, journalEntryLines, paymentsReceived, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createAccount, deactivateAccount } from './accounts';
import { createCustomer } from './customers';
import { createInvoice } from './invoices';
import { receivePayment } from './payments';
import { listAccountRoles, resolveSystemAccount, setAccountRole, systemAccountIdByCode } from './accountRoles';
import { setAccountRoleSchema } from '@/lib/validation/accountRoles';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B060-ar-role');
const D = (s: string) => new Date(`${s}T12:00:00Z`);

let db: DB;
let userId: string;

async function newCompany(name: string) {
  const company = await createCompany(db, { name, ownerId: userId });
  const ctx: ServiceContext = { db, companyId: company.id, userId };
  const acct: Record<string, string> = {};
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
  return { ctx, acct };
}
const linesOf = (entryId: string) => db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, entryId));

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b060-ar@test.local', name: 'AR Role', passwordHash: 'x' }).returning();
  userId = user.id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR).catch(() => undefined);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* best effort (Windows) */
  }
});

describe('Accounts Receivable is a role under System Accounts', () => {
  it('is listed, can be chosen, and invoices and payments post to the chosen account', async () => {
    const { ctx, acct } = await newCompany('AR Role Co');
    const trade = (await createAccount(ctx, { code: '11000', name: 'A/R - Trade', qbType: 'accounts_receivable' })).id;
    const exp = (await createAccount(ctx, { code: '64000', name: 'Office Supplies', qbType: 'expense' })).id;

    const before = (await listAccountRoles(ctx)).find((r) => r.role === 'accounts_receivable');
    expect(before).toMatchObject({ label: 'Accounts Receivable', usualNumber: '1200', source: 'number', account: { id: acct['1200'] }, canChange: true });
    expect(before!.candidates.map((c) => c.code)).toEqual(['1200', '11000']);
    // The PATCH route takes the role.
    expect(setAccountRoleSchema.safeParse({ role: 'accounts_receivable', accountId: trade }).success).toBe(true);

    await expect(setAccountRole(ctx, 'accounts_receivable', exp)).rejects.toMatchObject({ code: 'VALIDATION' });
    const row = await setAccountRole(ctx, 'accounts_receivable', trade);
    expect(row).toMatchObject({ source: 'chosen', account: { id: trade } });
    expect(await systemAccountIdByCode(ctx, '1200')).toBe(trade);

    const customerId = (await createCustomer(ctx, { displayName: 'AR Role Customer' })).id;
    const inv = await createInvoice(ctx, {
      customerId,
      date: D('2026-05-04'),
      lines: [{ accountId: acct['4000'], description: 'Work', quantity: 1, rate: '250.00', taxable: false }],
    });
    const [invRow] = await db.select().from(invoices).where(eq(invoices.id, inv.id));
    const invLines = await linesOf(invRow.postedEntryId!);
    expect(invLines.find((l) => l.accountId === trade)?.debit).toBe('250.00');
    expect(invLines.some((l) => l.accountId === acct['1200'])).toBe(false);

    const pay = await receivePayment(ctx, {
      customerId,
      date: D('2026-05-10'),
      method: 'check',
      amount: '100.00',
      depositAccountId: acct['1050'],
      applications: [{ invoiceId: inv.id, amountApplied: '100.00' }],
    });
    const [payRow] = await db.select().from(paymentsReceived).where(eq(paymentsReceived.id, pay.payment.id));
    const payLines = await linesOf(payRow.postedEntryId!);
    expect(payLines.find((l) => l.accountId === trade)?.credit).toBe('100.00');
    expect(payLines.some((l) => l.accountId === acct['1200'])).toBe(false);

    // The chosen account now carries the receivables: going back is refused, and it is protected.
    await expect(setAccountRole(ctx, 'accounts_receivable', null)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(deactivateAccount(ctx, trade)).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('an older conversion that left the only A/R inactive still posts there, not to the other kind of account on 1200', async () => {
    const { ctx, acct } = await newCompany('AR Asleep Co');
    // The client's chart took 1200 for Prepaid Insurance; the starter A/R moved aside and an older
    // import made it inactive (unused). Set as that import left it (it renumbered in place).
    await db.update(accounts).set({ code: '1200-2', isActive: false }).where(eq(accounts.id, acct['1200']));
    const prepaid = (await createAccount(ctx, { code: '1200', name: 'Prepaid Insurance', qbType: 'other_current_asset' })).id;

    const r = await resolveSystemAccount(ctx, 'accounts_receivable');
    expect(r).toMatchObject({ source: 'detected', account: { id: acct['1200'] } });
    expect(await systemAccountIdByCode(ctx, '1200')).toBe(acct['1200']);
    expect(await systemAccountIdByCode(ctx, '1200')).not.toBe(prepaid);
    const row = (await listAccountRoles(ctx)).find((x) => x.role === 'accounts_receivable')!;
    expect(row.notes.join(' ')).toMatch(/"1200-2 Accounts Receivable" is inactive/);
  });

  it('an older conversion that left 1200 inactive beside the file’s own A/R keeps posting to 1200 until another is chosen', async () => {
    const { ctx, acct } = await newCompany('AR Kept Co');
    // The client's chart brought two A/R accounts (so the starter matched neither), and an older
    // import made the unused starter on 1200 inactive. The lookup by number kept posting to 1200:
    // the upgrade must not move new invoices and payments to the file's account on its own.
    await db.update(accounts).set({ isActive: false }).where(eq(accounts.id, acct['1200']));
    const qb = (await createAccount(ctx, { code: '11000', name: 'A/R - QuickBooks', qbType: 'accounts_receivable' })).id;

    expect(await resolveSystemAccount(ctx, 'accounts_receivable')).toMatchObject({ source: 'number', account: { id: acct['1200'] } });
    expect(await systemAccountIdByCode(ctx, '1200')).toBe(acct['1200']);
    const row = (await listAccountRoles(ctx)).find((x) => x.role === 'accounts_receivable')!;
    expect(row.notes.join(' ')).toMatch(/"1200 Accounts Receivable" is inactive, but it has the usual number \(1200\)/);
    expect(row.notes.join(' ')).not.toMatch(/another kind of account/);

    // The bookkeeper can now choose the file's account (1200 has no balance).
    expect(await setAccountRole(ctx, 'accounts_receivable', qb)).toMatchObject({ source: 'chosen', account: { id: qb } });
    expect(await systemAccountIdByCode(ctx, '1200')).toBe(qb);
  });
});
