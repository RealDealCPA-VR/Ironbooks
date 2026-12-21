/**
 * Gap audit F54-05 (plan 11.2): the preview of an agent's email names the recipients that are not
 * an address on file, so the approval card can warn about an outside address the agent typed.
 *
 * The helpers on their own, then on a PGlite company (every list that holds an email address, and
 * the company's own), then end to end: a real dry run of POST /api/invoices/[id]/email through the
 * bridge, once to the customer's own address and once to one the agent typed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => {
  const root = `${process.cwd()}/.bookkeeper-data/test-gf-B009-recipients`;
  process.env.BKA_DATA_DIR = `${root}/data`;
  process.env.BKA_AUTH_SECRET = 'gf-b009-recipients-secret';
  process.env.IRONBOOKS_AGENT_ENDPOINT_DIR = `${root}/endpoints`;
  process.env.BKA_AGENT_FILES_DIR = `${root}/agent-files`;
  delete process.env.BKA_DEVICE_VAULT;
  delete process.env.BKA_LAUNCH_PASS;
  delete process.env.BKA_COMPANY_STATE;
  return { root, cookies: new Map<string, string>(), headers: new Map<string, string>() };
});
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (env.cookies.has(n) ? { name: n, value: env.cookies.get(n)! } : undefined) }),
  headers: async () => new Headers([...env.headers.entries()]),
}));

import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { readOnlyDb } from '@/lib/db/readOnly';
import { companies, employees, invoices, otherNames, vendors } from '@/lib/db/schema';
import { fullAccess, type EffectiveAccess } from '@/lib/permissions/model';
import { seedRichCompany, type RichCompany } from '@/lib/services/companyFile.fixture';
import { agentAccess, createAgent } from '@/lib/services/agents';
import { saveEmailSetup } from '@/lib/services/emailSettings';
import type { ServiceContext } from '@/lib/services/_base';
import { operationForRoute } from './operations/registry';
import type { EffectPreview } from './operations/types';
import type { BridgeActor } from './contract';
import { runOperation } from './bridge';
import { addressOf, addressesIn, addressesOnFile, markRecipientsNotOnFile } from './recipientsOnFile';

const ROOT = path.resolve(env.root);
const TEST_DIR = path.resolve(process.env.BKA_DATA_DIR!);

let db: DB;
let rich: RichCompany;
let agentId: string;
let access: EffectiveAccess;
let agentBase: ServiceContext;

const email = (detail: Record<string, unknown>): EffectPreview => ({ kind: 'email', summary: 'Email', detail });

beforeAll(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  rich = await seedRichCompany(db, TEST_DIR, 'Recipients Co');
  const admin: ServiceContext = { ...rich.ctx, role: 'owner', access: fullAccess() };
  const made = await createAgent(admin, { name: 'Mail Agent', roleKeys: ['full_access'], preset: 'trusted_bookkeeper' });
  agentId = made.agent.id;
  access = await agentAccess(db, { companyId: rich.ctx.companyId, roleKeys: ['full_access'] });
  agentBase = {
    db: readOnlyDb(db),
    companyId: rich.ctx.companyId,
    userId: null,
    role: 'viewer',
    closingDateOverride: false,
    access,
    agent: { id: agentId, name: 'Mail Agent', mode: 'post', onBehalfOf: rich.ctx.userId },
    readOnly: true,
  };
  // An address in every list that holds one; the vendor's field holds two, as people type them.
  await db.update(vendors).set({ email: 'Orders@Paper.test; ar@paper.test' }).where(eq(vendors.id, rich.vendorId));
  await db.insert(employees).values({ companyId: rich.ctx.companyId, firstName: 'Dana', lastName: 'Lee', email: 'dana@staff.test' });
  await db.insert(otherNames).values({ companyId: rich.ctx.companyId, name: 'Owner Partner', email: 'partner@owner.test' });
  const [co] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, rich.ctx.companyId));
  await db.update(companies).set({ settings: { ...(co.settings ?? {}), email: 'books@recipients.test' } }).where(eq(companies.id, rich.ctx.companyId));
  await saveEmailSetup(admin, {
    host: '127.0.0.1',
    port: 2525,
    security: 'starttls',
    username: 'billing@recipients.test',
    password: 'S3cret-mail-pass!',
    fromName: 'Recipients Billing',
    fromEmail: 'billing@recipients.test',
  } as never);
}, 240_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('reading addresses', () => {
  it('a mailbox gives its address, lower case; text with no address gives none', () => {
    expect(addressOf('"Acme, Inc." <AP@Acme.test>')).toBe('ap@acme.test');
    expect(addressOf(' ap@acme.test ')).toBe('ap@acme.test');
    expect(addressOf('Acme')).toBeNull();
  });

  it('an email field may hold several addresses, separated as people type them', () => {
    expect(addressesIn('a@x.test; B@x.test, <c@x.test>  d@x.test')).toEqual(['a@x.test', 'b@x.test', 'c@x.test', 'd@x.test']);
    expect(addressesIn('')).toEqual([]);
    expect(addressesIn(null)).toEqual([]);
  });
});

describe('the addresses on file', () => {
  it('are those of customers, vendors, employees, other names and the company itself', async () => {
    const onFile = await addressesOnFile(rich.ctx);
    for (const a of ['ap@acme.test', 'orders@paper.test', 'ar@paper.test', 'dana@staff.test', 'partner@owner.test', 'books@recipients.test']) {
      expect(onFile.has(a), a).toBe(true);
    }
    expect(onFile.has('pay-here@outsider.test')).toBe(false);
  });

  it('each email of a preview names its recipients that are not on file; nothing else is changed', async () => {
    const file: EffectPreview = { kind: 'file', summary: 'Save March.pdf', detail: { path: 'C:\\Out\\March.pdf' } };
    const declared = email({ declared: true });
    const out = await markRecipientsNotOnFile(rich.ctx, [
      email({ to: ['Acme <AP@acme.test>'], cc: ['pay-here@outsider.test'], bcc: ['ORDERS@paper.test', 'pay-here@outsider.test'] }),
      email({ to: ['dana@staff.test'], cc: ['books@recipients.test'] }),
      file,
      declared,
    ]);
    expect(out[0].detail).toMatchObject({ to: ['Acme <AP@acme.test>'], notOnFile: ['pay-here@outsider.test'] });
    expect(out[1].detail.notOnFile).toEqual([]);
    expect(out[2]).toBe(file);
    // Recipients not known ahead of time: nothing to compare, so nothing is claimed.
    expect(out[3]).toBe(declared);
  });
});

describe("an agent's invoice email, tried through the bridge", () => {
  const actor = (): BridgeActor => ({
    agent: { id: agentId, name: 'Mail Agent', preset: 'trusted_bookkeeper', onBehalfOf: rich.ctx.userId },
    access,
    role: 'accountant',
    userId: null,
    approval: { approvedBy: null, requestId: null, grantId: null },
    reveal: false,
    secrets: {},
    folders: [],
    atHost: true,
  });

  it("to the customer's own address: none is marked; to one the agent typed: that one is", async () => {
    const operation = operationForRoute('POST', '/api/invoices/[id]/email')!;
    expect(operation).toBeTruthy();
    const [inv] = await db
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.companyId, rich.ctx.companyId), eq(invoices.customerId, rich.customerId)));

    const own = await runOperation(agentBase, operation, { params: { id: inv.id }, body: {} }, 'dry_run', actor());
    expect(own.outcome, JSON.stringify(own.error)).toBe('ok');
    const ownMail = own.preview!.effects.find((e) => e.kind === 'email')!;
    expect(ownMail.detail.to).toEqual(['ap@acme.test']);
    expect(ownMail.detail.notOnFile).toEqual([]);

    const typed = await runOperation(agentBase, operation, { params: { id: inv.id }, body: { to: 'pay-here@outsider.test' } }, 'dry_run', actor());
    expect(typed.outcome, JSON.stringify(typed.error)).toBe('ok');
    const typedMail = typed.preview!.effects.find((e) => e.kind === 'email')!;
    expect(typedMail.detail.notOnFile).toEqual(['pay-here@outsider.test']);
  }, 120_000);
});
