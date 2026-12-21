/**
 * Gap audit F54-01: the "pay it anyway" flag of a payroll liability payment (allowOverpayment) is a
 * confirmation flag for agents too. The routes refuse a payment larger than the liability account
 * shows owed (409, details.overpayment) unless it is sent; an agent must be told that refusal is a
 * warning it can confirm, a flag it puts in the body must count as confirmed (one class higher), and
 * the approval card must show the warning it said yes to.
 *
 * The real registry operations, the real route handlers through the bridge, on a PGlite company.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => {
  const root = `${process.cwd()}/.bookkeeper-data/test-gf-B009-overpay`;
  process.env.BKA_DATA_DIR = `${root}/data`;
  process.env.BKA_AUTH_SECRET = 'gf-b009-overpay-secret';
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

import { getDb, closeDb, type DB } from '@/lib/db';
import { readOnlyDb } from '@/lib/db/readOnly';
import { fullAccess, type EffectiveAccess } from '@/lib/permissions/model';
import { seedRichCompany, type RichCompany } from '@/lib/services/companyFile.fixture';
import { agentAccess, createAgent } from '@/lib/services/agents';
import { payrollLiabilitiesDue } from '@/lib/services/liabilityPayments';
import type { ServiceContext } from '@/lib/services/_base';
import { confirmFlagText } from '@/app/agent-requests/words';
import { allOperations } from './operations/registry';
import type { Operation } from './operations/types';
import type { BridgeActor, OperationInput } from './contract';
import { runOperation } from './bridge';
import { guardInput } from './guards';
import { factsOf } from './facts';
import { effectiveClass } from './policy';

const ROOT = path.resolve(env.root);
const TEST_DIR = path.resolve(process.env.BKA_DATA_DIR!);

let db: DB;
let rich: RichCompany;
let agentId: string;
let access: EffectiveAccess;
let agentBase: ServiceContext;

function op(id: string): Operation {
  const o = allOperations().find((x) => x.id === id);
  if (!o) throw new Error(`No operation ${id}`);
  return o;
}

const actor = (): BridgeActor => ({
  agent: { id: agentId, name: 'Overpay Agent', preset: 'trusted_bookkeeper', onBehalfOf: rich.ctx.userId },
  access,
  role: 'accountant',
  userId: null,
  approval: { approvedBy: null, requestId: null, grantId: null },
  reveal: false,
  secrets: {},
  folders: [],
  atHost: true,
});

const run = (operation: Operation, input: OperationInput) => runOperation(agentBase, operation, input, 'dry_run', actor());

const lumpSum = () => ({ type: 'payroll', amount: '75.00', date: '2026-04-15', paymentAccountId: rich.acct['1000'] });
const byItem = () => ({
  date: '2026-04-15',
  paymentAccountId: rich.acct['1000'],
  items: [{ name: 'Federal Withholding', amount: '40.00' }],
});

beforeAll(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  rich = await seedRichCompany(db, TEST_DIR, 'Overpay Agent Co');
  const admin: ServiceContext = { ...rich.ctx, role: 'owner', access: fullAccess() };
  const made = await createAgent(admin, { name: 'Overpay Agent', roleKeys: ['full_access'], preset: 'trusted_bookkeeper' });
  agentId = made.agent.id;
  access = await agentAccess(db, { companyId: rich.ctx.companyId, roleKeys: ['full_access'] });
  agentBase = {
    db: readOnlyDb(db),
    companyId: rich.ctx.companyId,
    userId: null,
    role: 'viewer',
    closingDateOverride: false,
    access,
    agent: { id: agentId, name: 'Overpay Agent', mode: 'post', onBehalfOf: rich.ctx.userId },
    readOnly: true,
  };
}, 240_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('allowOverpayment is a confirmation flag of both liability payments', () => {
  it.each([
    ['pay-liabilities.pay', lumpSum],
    ['pay-liabilities.by-item.pay', byItem],
  ] as const)('%s lists it, and a flag in the body counts as confirmed and raises the class', (id, body) => {
    const o = op(id);
    expect(o.confirmFlags).toContain('allowOverpayment');
    const guarded = guardInput(o, { body: { ...body(), allowOverpayment: true } });
    expect(guarded.refused).toBeNull();
    // Kept in the body (the route reads it there) and counted as sent in confirm.
    expect(guarded.input.body).toMatchObject({ allowOverpayment: true });
    expect(guarded.input.confirm).toEqual(['allowOverpayment']);
    const facts = factsOf(o, guarded.input, { closingDate: null });
    expect(facts.confirm).toEqual(['allowOverpayment']);
    expect(o.class).toBe('enter');
    expect(effectiveClass(o, facts)).toBe('change');
    // Without it the request stays an ordinary entry.
    expect(effectiveClass(o, factsOf(o, guardInput(o, { body: body() }).input, { closingDate: null }))).toBe('enter');
  });

  it('the approval card says in words what it says yes to', () => {
    expect(confirmFlagText('allowOverpayment')).toMatch(/pays more than/i);
  });
});

describe('the refusal reaches the agent as a warning it can confirm', () => {
  it.each([
    ['pay-liabilities.pay', lumpSum],
    ['pay-liabilities.by-item.pay', byItem],
  ] as const)('%s: needs_confirmation without the flag; with it the preview carries the warning; nothing is kept', async (id, body) => {
    const before = await payrollLiabilitiesDue(rich.ctx);
    // Nothing is owed on Payroll Liabilities in this company, so any payment is an overpayment.
    const asked = await run(op(id), { body: body() });
    expect(asked.outcome, JSON.stringify(asked.error)).toBe('needs_confirmation');
    expect(asked.warnings).toEqual([{ flag: 'allowOverpayment', message: expect.stringMatching(/shows nothing owed/) }]);

    const confirmed = await run(op(id), { body: body(), confirm: ['allowOverpayment'] });
    expect(confirmed.outcome, JSON.stringify(confirmed.error)).toBe('ok');
    expect(confirmed.preview!.warnings).toEqual([{ flag: 'allowOverpayment', message: expect.stringMatching(/shows nothing owed/) }]);

    // The flag written into the body by the agent is the same yes.
    const inBody = await run(op(id), { body: { ...body(), allowOverpayment: true } });
    expect(inBody.outcome, JSON.stringify(inBody.error)).toBe('ok');
    expect(inBody.preview!.warnings.map((w) => w.flag)).toEqual(['allowOverpayment']);
    expect(inBody.facts.confirm).toEqual(['allowOverpayment']);

    expect(await payrollLiabilitiesDue(rich.ctx)).toBe(before);
  }, 60_000);
});
