/**
 * Review round 5 — emailing a foreign-currency invoice: the email's {{total}} / {{balance}} are in
 * the invoice's currency (as on the attached PDF). Before the fix they always said dollars, so a
 * EUR 1,000 invoice was emailed as "Total: $1,000.00".
 *
 * Gap audit F34-09 / F55-07: these checks ran on emailInvoice (lib/services/email.ts), a second
 * invoice sender nothing in the app called. They now run on the path the app uses: emailSalesForm
 * and its wording (salesFormEmailText), behind POST /api/invoices/[id]/email and the Send Forms
 * queue. emailInvoice itself is removed (B208), so there is one invoice sender. In a sandbox the
 * live path refuses first, before the mail set-up, as emailInvoice did.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';

const sent: Array<{ text: string; subject: string; to?: unknown }> = [];
vi.mock('nodemailer', () => ({
  default: {
    createTransport: () => ({
      sendMail: async (opts: { text: string; subject: string; to?: unknown }) => {
        sent.push(opts);
        return { messageId: 'test' };
      },
    }),
  },
}));
vi.mock('@/lib/net/guard', async (orig) => ({
  ...(await orig<typeof import('@/lib/net/guard')>()),
  assertOutboundAllowed: async () => undefined,
}));

import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, invoices, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { setBaseCurrency, upsertCurrency } from './currencies';
import { createCustomer } from './customers';
import { createInvoice, voidInvoice } from './invoices';
import * as emailModule from './email';
import { emailCustomerStatement, emailSalesForm, sendQueuedEmails, setSendFlags } from './salesForms';
import { SANDBOX_MARKER, SANDBOX_MARKER_SCHEMA, isSandboxActive, writeSandboxMarker } from './sandboxState';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B039-email');
const SMTP = { SMTP_HOST: '127.0.0.1', SMTP_PORT: '2525', SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_FROM: 'books@example.com' };
const saved: Record<string, string | undefined> = {};

let db: DB;
let ctx: ServiceContext;
let customerId: string;
const acct: Record<string, string> = {};

/** A EUR 1,000 invoice for the Berlin customer. */
const eurInvoice = () =>
  createInvoice(ctx, {
    customerId,
    date: new Date('2026-03-02T00:00:00.000Z'),
    currency: 'EUR',
    exchangeRate: '1.20',
    lines: [{ accountId: acct['4000'], description: 'Consulting', quantity: 1, rate: '1000.00' }],
  } as never);

beforeAll(async () => {
  // The sandbox marker is read from the active data folder: make that this test's own.
  saved.BKA_DATA_DIR = process.env.BKA_DATA_DIR;
  process.env.BKA_DATA_DIR = TEST_DIR;
  for (const [k, v] of Object.entries(SMTP)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'r5-email@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Review5 Email Co', ownerId: u.id });
  ctx = { db, companyId: company.id, userId: u.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
  await setBaseCurrency(ctx, { code: 'USD', name: 'US Dollar' });
  await upsertCurrency(ctx, { code: 'EUR', name: 'Euro', rateToBase: '1.20' });
  customerId = (await createCustomer(ctx, { displayName: 'Berlin GmbH', email: 'ap@berlin.example' } as never)).id;
}, 180_000);

afterAll(async () => {
  fs.rmSync(path.join(TEST_DIR, SANDBOX_MARKER), { force: true });
  isSandboxActive(); // puts the printed-PDF stamp flag back for the real folder
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await closeDb(TEST_DIR).catch(() => undefined);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* best effort (Windows) */
  }
});

describe('review5: invoice email amounts', () => {
  it('a EUR invoice is emailed with euro amounts (the invoice Email button and the Send Forms queue)', async () => {
    const inv = await eurInvoice();
    // POST /api/invoices/[id]/email calls exactly this.
    await emailSalesForm(ctx, 'invoice', inv.id);
    const mail = sent.at(-1)!;
    expect(mail.to).toBe('ap@berlin.example');
    expect(mail.subject).toMatch(/^Invoice .+ from Review5 Email Co$/);
    expect(mail.text).toContain('Total: €1,000.00');
    expect(mail.text).toContain('Balance due: €1,000.00');
    expect(mail.text).not.toContain('$');

    // The Send Forms queue words it the same way.
    await setSendFlags(ctx, 'invoice', inv.id, { toBeEmailed: true });
    const r = await sendQueuedEmails(ctx, [{ kind: 'invoice', id: inv.id }]);
    expect(r).toMatchObject({ sent: [{ kind: 'invoice', id: inv.id, to: 'ap@berlin.example' }], failed: [] });
    expect(sent.at(-1)!.text).toBe(mail.text);
  });

  it('the live path marks the send on the invoice and refuses a voided invoice', async () => {
    const inv = await eurInvoice();
    await emailSalesForm(ctx, 'invoice', inv.id);
    expect(sent.at(-1)!.text).toContain('Total: €1,000.00');
    // The old separate sender (emailInvoice) never marked the send on the invoice.
    const [row] = await db.select({ lastEmailedAt: invoices.lastEmailedAt }).from(invoices).where(eq(invoices.id, inv.id));
    expect(row.lastEmailedAt).toBeInstanceOf(Date);

    const voided = await eurInvoice();
    await voidInvoice(ctx, voided.id);
    const before = sent.length;
    await expect(emailSalesForm(ctx, 'invoice', voided.id)).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/invoice is void/) });
    expect(sent).toHaveLength(before);
  });

  it('there is one invoice sender: email.ts no longer exports the old emailInvoice', () => {
    // emailInvoice was a second sender nothing in the app called, with tests that guarded a path
    // nothing ran. Sending a form goes through emailSalesForm (lib/services/salesForms.ts) only.
    expect('emailInvoice' in emailModule).toBe(false);
    expect(typeof emailModule.sendMail).toBe('function');
  });
});

describe('in a sandbox the live path refuses first', () => {
  it('a form, the Send Forms queue and a statement say email is off in the sandbox, even with no mail server set up', async () => {
    const inv = await eurInvoice();
    await setSendFlags(ctx, 'invoice', inv.id, { toBeEmailed: true });
    writeSandboxMarker(TEST_DIR, {
      schema: SANDBOX_MARKER_SCHEMA,
      kind: 'sandbox',
      realDataDir: path.join(TEST_DIR, 'real'),
      sourceName: 'Review5 Email Co',
      createdAt: new Date().toISOString(),
    });
    // No mail server either: the sandbox is the answer, not "set up email" (which would send the
    // person off to set up a mail server in a practice copy that will never use it).
    for (const k of Object.keys(SMTP)) delete process.env[k];
    const before = sent.length;
    const offInSandbox = { code: 'FORBIDDEN', message: expect.stringMatching(/^Email is turned off in the sandbox/) };
    try {
      await expect(emailSalesForm(ctx, 'invoice', inv.id)).rejects.toMatchObject(offInSandbox);
      // An id that does not exist gets the same answer: nothing is looked up first.
      await expect(emailSalesForm(ctx, 'invoice', '00000000-0000-0000-0000-000000000000', 'a@b.test')).rejects.toMatchObject(offInSandbox);
      await expect(sendQueuedEmails(ctx, [{ kind: 'invoice', id: inv.id }])).rejects.toMatchObject(offInSandbox);
      await expect(emailCustomerStatement(ctx, customerId)).rejects.toMatchObject(offInSandbox);
      // With the mail server back, still nothing goes out.
      Object.assign(process.env, SMTP);
      await expect(emailSalesForm(ctx, 'invoice', inv.id)).rejects.toMatchObject(offInSandbox);
    } finally {
      Object.assign(process.env, SMTP);
      fs.rmSync(path.join(TEST_DIR, SANDBOX_MARKER), { force: true });
      isSandboxActive();
    }
    expect(sent).toHaveLength(before);
    // Still waiting in the queue, never claimed.
    const [row] = await db
      .select({ toBeEmailed: invoices.toBeEmailed, lastEmailedAt: invoices.lastEmailedAt })
      .from(invoices)
      .where(and(eq(invoices.companyId, ctx.companyId), eq(invoices.id, inv.id)));
    expect(row).toEqual({ toBeEmailed: true, lastEmailedAt: null });
  });
});
