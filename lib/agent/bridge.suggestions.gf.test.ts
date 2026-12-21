/**
 * Gap audit F17-02 / F19-04: the bank feed's suggestions route does two kinds of work by its query
 * (classes/banking.ts BANKING_CLASS_BY_INPUT). Without ai=1 the suggestions are made on this
 * computer, a read; with it the unsure lines go to the company's AI model (outside). The policy
 * judges a request by that class (policy.ts requestBaseClass), and the route bridge now chooses its
 * read-only path by the same class: the local form runs as a read, in every mode, and saves nothing
 * (not even the learned model's refresh); the AI form is never run as a read.
 *
 * The real registry operation and route handler through the bridge, on a PGlite company.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => {
  const root = `${process.cwd()}/.bookkeeper-data/test-gf-B219-suggestions`;
  process.env.BKA_DATA_DIR = `${root}/data`;
  process.env.BKA_AUTH_SECRET = 'gf-b219-suggestions-secret';
  process.env.IRONBOOKS_AGENT_ENDPOINT_DIR = `${root}/endpoints`;
  process.env.BKA_AGENT_FILES_DIR = `${root}/agent-files`;
  delete process.env.BKA_DEVICE_VAULT;
  delete process.env.BKA_LAUNCH_PASS;
  delete process.env.BKA_COMPANY_STATE;
  delete process.env.BKA_COMPANY_FILE;
  return { root, cookies: new Map<string, string>(), headers: new Map<string, string>() };
});
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (env.cookies.has(n) ? { name: n, value: env.cookies.get(n)! } : undefined) }),
  headers: async () => new Headers([...env.headers.entries()]),
}));

import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { readOnlyDb } from '@/lib/db/readOnly';
import { aiCategorizerModels, bankAccounts, bankTransactions } from '@/lib/db/schema';
import { fullAccess, type EffectiveAccess } from '@/lib/permissions/model';
import { seedRichCompany, type RichCompany } from '@/lib/services/companyFile.fixture';
import { agentAccess, createAgent } from '@/lib/services/agents';
import { suggestForAccount } from '@/lib/services/bankSuggest';
import type { ServiceContext } from '@/lib/services/_base';
import { allOperations } from './operations/registry';
import type { Operation } from './operations/types';
import type { BridgeActor, OperationInput } from './contract';
import { runOperation } from './bridge';

const ROOT = path.resolve(env.root);
const TEST_DIR = path.resolve(process.env.BKA_DATA_DIR!);

type Out = Record<string, any>;
let db: DB;
let rich: RichCompany;
let admin: ServiceContext;
let agentId: string;
let access: EffectiveAccess;
let agentBase: ServiceContext;
let bankAccountId: string;
let lineIds: string[];

function op(id: string): Operation {
  const o = allOperations().find((x) => x.id === id);
  if (!o) throw new Error(`No operation ${id}`);
  return o;
}

const actor = (over: Partial<BridgeActor> = {}): BridgeActor => ({
  agent: { id: agentId, name: 'Feed Agent', preset: 'ask_every_change', onBehalfOf: rich.ctx.userId },
  access,
  role: 'accountant',
  userId: null,
  approval: { approvedBy: null, requestId: null, grantId: null },
  reveal: false,
  secrets: {},
  folders: [],
  atHost: true,
  ...over,
});

const suggestions = () => op('bank-transactions.suggestions');
const run = (input: OperationInput, mode: 'read' | 'dry_run' | 'commit', over: Partial<BridgeActor> = {}) =>
  runOperation(agentBase, suggestions(), input, mode, actor(over));
const savedModels = async () => (await db.select().from(aiCategorizerModels).where(eq(aiCategorizerModels.companyId, rich.ctx.companyId))).length;

beforeAll(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  rich = await seedRichCompany(db, TEST_DIR, 'Feed Suggestions Co');
  admin = { ...rich.ctx, role: 'owner', access: fullAccess() };
  const made = await createAgent(admin, { name: 'Feed Agent', roleKeys: ['full_access'], preset: 'ask_every_change' });
  agentId = made.agent.id;
  access = await agentAccess(db, { companyId: rich.ctx.companyId, roleKeys: ['full_access'] });
  agentBase = {
    db: readOnlyDb(db),
    companyId: rich.ctx.companyId,
    userId: null,
    role: 'viewer',
    closingDateOverride: false,
    access,
    agent: { id: agentId, name: 'Feed Agent', mode: 'propose', onBehalfOf: rich.ctx.userId },
    readOnly: true,
  };
  bankAccountId = (
    await db.insert(bankAccounts).values({ companyId: rich.ctx.companyId, accountId: rich.acct['1000'], bankName: 'Feed Bank', accountNumber: '4242' }).returning()
  )[0].id;
  lineIds = [];
  for (const [description, amount] of [
    ['SHELL OIL 57444 HOUSTON TX', '-40.00'],
    ['OFFICE DEPOT 0091', '-12.50'],
  ] as const) {
    const [row] = await db
      .insert(bankTransactions)
      .values({ companyId: rich.ctx.companyId, bankAccountId, date: new Date('2026-03-10T12:00:00Z'), description, amount })
      .returning();
    lineIds.push(row.id);
  }
}, 240_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('bank feed suggestions: the local form runs as the read it is judged', () => {
  it('a read without ai=1 runs on the read-only path and answers a suggestion for every waiting line', async () => {
    const r = await run({ query: { bankAccountId } }, 'read');
    expect(r.error, JSON.stringify(r.error)).toBeNull();
    expect(r.outcome).toBe('ok');
    expect(r.httpStatus).toBe(200);
    expect(r.preview).toBeNull();
    expect(r.facts.inputClass).toBe('read');
    const got = (r.result as Out).suggestions as Out[];
    expect(got.map((s) => s.bankTransactionId).sort()).toEqual([...lineIds].sort());
    // Read-only: the learned model a person's view refreshes and saves was not saved for the agent.
    expect(await savedModels()).toBe(0);
  });

  it('any other value of ai is the same read, as the route reads it (the first value only)', async () => {
    for (const ai of ['0', 'true', ['0', '1']]) {
      const r = await run({ query: { bankAccountId, ai } }, 'read');
      expect(r.outcome, JSON.stringify(ai)).toBe('ok');
      expect(((r.result as Out).suggestions as Out[]).length, JSON.stringify(ai)).toBe(lineIds.length);
    }
    expect(await savedModels()).toBe(0);
  });

  it('asked for as a dry run or as an approved commit it still only reads: nothing is kept or sent', async () => {
    for (const mode of ['dry_run', 'commit'] as const) {
      const over: Partial<BridgeActor> =
        mode === 'commit' ? { userId: rich.ctx.userId!, approval: { approvedBy: rich.ctx.userId!, requestId: null, grantId: null } } : {};
      const r = await run({ query: { bankAccountId } }, mode, over);
      expect(r.error, `${mode} ${JSON.stringify(r.error)}`).toBeNull();
      expect(r.outcome, mode).toBe('ok');
      expect(((r.result as Out).suggestions as Out[]).length, mode).toBe(lineIds.length);
      // The read path's preview: it ran, saved nothing and sent nothing.
      expect(r.preview, mode).toMatchObject({ ledger: null, records: [], effects: [], routePreview: null });
    }
    expect(await savedModels()).toBe(0);
  });

  it('with ai=1 it is never a read: refused as one, and a dry run only describes it (it would send lines out)', async () => {
    const read = await run({ query: { bankAccountId, ai: '1' } }, 'read');
    expect(read.outcome).toBe('error');
    expect(read.error?.code).toBe('NOT_A_READ');
    const listed = await run({ query: { bankAccountId, ai: ['1', '0'] } }, 'read');
    expect(listed.error?.code).toBe('NOT_A_READ');
    const dry = await run({ query: { bankAccountId, ai: '1' } }, 'dry_run');
    expect(dry.outcome).toBe('ok');
    expect(dry.result).toBeNull();
    expect(dry.preview?.routePreview).toMatchObject({ ran: false });
    expect(dry.preview?.effects.map((e) => e.kind)).toEqual(['network']);
  });

  it('a person opening the bank feed still refreshes and saves the learned model (the route itself is unchanged)', async () => {
    expect(await savedModels()).toBe(0);
    await suggestForAccount(admin, bankAccountId);
    expect(await savedModels()).toBe(1);
  });
});
