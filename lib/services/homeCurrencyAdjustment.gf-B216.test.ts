/**
 * Gap audit F04-05 (follow-up): Accounts Receivable is a role under Company > System Accounts, and
 * invoices post to the role's account. Home Currency Adjustment still revalued open foreign A/R on
 * 1200 (else the first A/R account by number), so on a file whose A/R role is another account the
 * adjustment landed in 1200 while the invoices sat in the chosen account: the receivables were
 * split over two accounts. It now revalues on the role's account, as it already did for A/P.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, invoices, journalEntryLines, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createAccount } from './accounts';
import { createCustomer } from './customers';
import { createInvoice } from './invoices';
import { setBaseCurrency, upsertCurrency } from './currencies';
import { setAccountRole } from './accountRoles';
import { createHomeCurrencyAdjustment, previewHomeCurrencyAdjustment } from './homeCurrencyAdjustment';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B216-hca-ar-role');
const D = (s: string) => new Date(`${s}T12:00:00Z`);

let db: DB;
let userId: string;

async function newCompany(name: string) {
  const company = await createCompany(db, { name, ownerId: userId });
  const ctx: ServiceContext = { db, companyId: company.id, userId };
  const acct: Record<string, string> = {};
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
  await setBaseCurrency(ctx, { code: 'USD', name: 'US Dollar' });
  await upsertCurrency(ctx, { code: 'EUR', name: 'Euro', rateToBase: '1.20' });
  return { ctx, acct };
}
const linesOf = (entryId: string) => db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, entryId));

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b216-hca@test.local', name: 'HCA AR Role', passwordHash: 'x' }).returning();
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

describe('Home Currency Adjustment revalues A/R on the Accounts Receivable role', () => {
  it('a chosen A/R account: the adjustment and its reversal post where the invoices are, never to 1200', async () => {
    const { ctx, acct } = await newCompany('HCA AR Role Co');
    const trade = (await createAccount(ctx, { code: '11000', name: 'A/R - Trade', qbType: 'accounts_receivable' })).id;
    await setAccountRole(ctx, 'accounts_receivable', trade);

    const customerId = (await createCustomer(ctx, { displayName: 'Lyon Client' } as never)).id;
    const inv = await createInvoice(ctx, {
      customerId,
      date: D('2026-03-01'),
      currency: 'EUR',
      exchangeRate: '1.20',
      lines: [{ accountId: acct['4000'], description: 'Work', quantity: 1, rate: '1000.00', taxable: false }],
    } as never);
    const [invRow] = await db.select().from(invoices).where(eq(invoices.id, inv.id));
    expect((await linesOf(invRow.postedEntryId!)).find((l) => l.accountId === trade)?.debit).toBe('1200.00');

    const preview = await previewHomeCurrencyAdjustment(ctx, { date: D('2026-03-31'), rates: { EUR: '1.25' } });
    const cust = preview.lines.find((l) => l.kind === 'customer');
    expect(cust).toMatchObject({ accountId: trade, accountName: '11000 A/R - Trade', adjustment: '50.00', gainLoss: '50.00' });

    const hca = await createHomeCurrencyAdjustment(ctx, { date: D('2026-03-31'), rates: { EUR: '1.25' } });
    const entry = await linesOf(hca.entryId!);
    expect(entry.find((l) => l.accountId === trade)).toMatchObject({ debit: '50.00', entityType: 'customer', entityId: customerId });
    expect(entry.some((l) => l.accountId === acct['1200'])).toBe(false);
    const reversal = await linesOf(hca.reversalEntryId!);
    expect(reversal.find((l) => l.accountId === trade)?.credit).toBe('50.00');
    expect(reversal.some((l) => l.accountId === acct['1200'])).toBe(false);

    // 1200 never took part: its balance is still nothing, and the chosen account holds the invoice.
    const [starter] = await db.select().from(accounts).where(eq(accounts.id, acct['1200']));
    expect(starter.balance).toBe('0.00');
    const [chosen] = await db.select().from(accounts).where(eq(accounts.id, trade));
    expect(chosen.balance).toBe('1200.00');
  });

  it('with nothing chosen, Ironbooks’ own chart still revalues on 1200', async () => {
    const { ctx, acct } = await newCompany('HCA AR Usual Co');
    // A second A/R account that sorts first by number must not take the adjustment.
    await createAccount(ctx, { code: '1150', name: 'A/R - Retail', qbType: 'accounts_receivable' });
    const customerId = (await createCustomer(ctx, { displayName: 'Nice Client' } as never)).id;
    await createInvoice(ctx, {
      customerId,
      date: D('2026-03-01'),
      currency: 'EUR',
      exchangeRate: '1.20',
      lines: [{ accountId: acct['4000'], description: 'Work', quantity: 1, rate: '1000.00', taxable: false }],
    } as never);
    const preview = await previewHomeCurrencyAdjustment(ctx, { date: D('2026-03-31'), rates: { EUR: '1.25' } });
    expect(preview.lines.find((l) => l.kind === 'customer')).toMatchObject({ accountId: acct['1200'], adjustment: '50.00' });
  });
});
