/**
 * Gap audit F55-05: on a second computer (or a restored copy) the mail server is set up in the
 * company file, but its password was typed on the other computer and cannot be opened here. Every
 * email action used to say "Email is not set up yet... add the mail server" (their isConfigured
 * guard came first), and the status the screens read said only `configured: false`. Now the
 * guards and GET /api/email/status say to type the password once on this computer, and nothing is
 * sent. With no mail server at all they still say email is not set up.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';

// The status route runs as the company's owner (the test's own context).
const h = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('@/lib/context', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getServerContext: async () => h.ctx }));

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B043-email');
process.env.BKA_DATA_DIR = TEST_DIR;
const SMTP_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of SMTP_KEYS) {
  savedEnv[k] = process.env[k];
  delete process.env[k];
}

import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, fileSecrets, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createInvoice } from './invoices';
import { createVendor } from './vendors';
import { createPurchaseOrder } from './purchaseOrders';
import {
  EMAIL_NOT_SET_UP_MESSAGE,
  PASSWORD_NOT_HERE_MESSAGE,
  emailSetupState,
  getEmailStatus,
  mailTransport,
  saveEmailSetup,
} from './emailSettings';
import { isConfigured } from './email';
import { emailCustomerStatement, emailSalesForm, sendQueuedEmails, setSendFlags } from './salesForms';
import { emailPurchaseOrder } from './purchaseOrderEmail';
import { emailReportFile } from './reportExport';
import { getAttention, sendPaymentReminder } from './attention';
import { GET as emailStatusRoute } from '@/app/api/email/status/route';

const sent: unknown[] = [];
const realCreate = mailTransport.create;

let db: DB;
let ctx: ServiceContext;
let companyId: string;
let customerId: string;
let invoiceId: string;
let poId: string;
const acct: Record<string, string> = {};

const SETTINGS_FIX = { kind: 'navigate', href: '/settings?tab=sendForms' };

const reportEmail = {
  format: 'pdf' as const,
  filename: 'Aging',
  title: 'A/R Aging',
  columns: [{ header: 'Customer' }, { header: 'Balance', numeric: true }],
  rows: [['Globex LLC', 100]],
  to: 'cfo@globex.test',
};

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@acme.test', name: 'Olivia Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Acme Mail Co', ownerId: u.id });
  companyId = company.id;
  ctx = { db, companyId, userId: u.id };
  h.ctx = ctx;
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, companyId))) acct[a.code] = a.id;
  mailTransport.create = (() => ({
    sendMail: async (message: unknown) => {
      sent.push(message);
      return { messageId: 'test' };
    },
  })) as never;
  const c = await createCustomer(ctx, { displayName: 'Globex LLC', email: 'ap@globex.test' } as never);
  customerId = c.id;
  const inv = await createInvoice(ctx, {
    customerId,
    date: new Date('2026-01-02T00:00:00.000Z'),
    dueDate: new Date('2026-01-10T00:00:00.000Z'),
    lines: [{ accountId: acct['4000'], description: 'Work', quantity: 1, rate: '300.00' }],
  } as never);
  invoiceId = inv.id;
  await setSendFlags(ctx, 'invoice', invoiceId, { toBeEmailed: true });
  const v = await createVendor(ctx, { displayName: 'Initech Supply', email: 'orders@initech.test' } as never);
  const po = await createPurchaseOrder(ctx, {
    vendorId: v.id,
    date: new Date('2026-03-05T00:00:00.000Z'),
    lines: [{ accountId: acct['5000'], quantity: '2', rate: '40.00' }],
  } as never);
  poId = po.id;
}, 180_000);

beforeEach(() => {
  sent.length = 0;
});

afterAll(async () => {
  mailTransport.create = realCreate;
  for (const k of SMTP_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await closeDb(TEST_DIR).catch(() => undefined);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* Windows */
  }
});

/** Every email action, each expected to refuse with `message` and send nothing. */
async function everyActionRefuses(message: string) {
  const refused = { code: 'VALIDATION', message, fixes: [expect.objectContaining(SETTINGS_FIX)] };
  await expect(emailSalesForm(ctx, 'invoice', invoiceId)).rejects.toMatchObject(refused);
  await expect(emailCustomerStatement(ctx, customerId)).rejects.toMatchObject(refused);
  await expect(sendQueuedEmails(ctx, [{ kind: 'invoice', id: invoiceId }])).rejects.toMatchObject(refused);
  await expect(emailPurchaseOrder(ctx, poId)).rejects.toMatchObject(refused);
  await expect(emailReportFile(ctx, reportEmail)).rejects.toMatchObject(refused);
  await expect(sendPaymentReminder(ctx, invoiceId)).rejects.toMatchObject({
    code: 'VALIDATION',
    message: expect.stringContaining(message),
    fixes: [expect.objectContaining(SETTINGS_FIX)],
  });
  expect(sent).toEqual([]);
}

describe('F55-05: email set up on another computer', () => {
  it('with no mail server at all, every email action and the status still say email is not set up', async () => {
    expect(await emailSetupState(ctx)).toBe('not_set_up');
    expect(await getEmailStatus(ctx)).toMatchObject({ configured: false, passwordNotHere: false, message: EMAIL_NOT_SET_UP_MESSAGE });
    expect(await getAttention(ctx)).toMatchObject({ emailConfigured: false, emailPasswordNotHere: false });
    await everyActionRefuses(EMAIL_NOT_SET_UP_MESSAGE);
  });

  it('with the password typed on another computer, every email action says to type it once here', async () => {
    await saveEmailSetup(ctx, {
      host: '127.0.0.1',
      port: 2525,
      security: 'starttls',
      username: 'billing@acme.test',
      password: 'S3cret-mail-pass!',
      fromName: 'Acme Billing',
      fromEmail: 'billing@acme.test',
    });
    expect(await emailSetupState(ctx)).toBe('ready');
    // What a second computer sees: the saved password cannot be opened with this computer's secret.
    await db.delete(fileSecrets);
    expect(await isConfigured(ctx)).toBe(false);
    expect(await emailSetupState(ctx)).toBe('password_not_here');
    await everyActionRefuses(PASSWORD_NOT_HERE_MESSAGE);
    const status = await getEmailStatus(ctx);
    expect(status).toMatchObject({ configured: false, source: 'file', passwordNotHere: true, message: PASSWORD_NOT_HERE_MESSAGE });
    expect(JSON.stringify(status)).not.toContain('S3cret');
    // The Needs attention reminder panel is told the same.
    expect(await getAttention(ctx)).toMatchObject({ emailConfigured: false, emailPasswordNotHere: true });
  });

  it('GET /api/email/status gives the screens the password message', async () => {
    const res = await emailStatusRoute();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ configured: false, passwordNotHere: true, message: PASSWORD_NOT_HERE_MESSAGE });
  });
});
