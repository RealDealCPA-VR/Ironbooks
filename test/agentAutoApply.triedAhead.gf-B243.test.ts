/**
 * Gap audit F54-02 (batch B243), end to end through the agent's door: the bank feed's AI auto-apply
 * (POST /api/ai/bank-suggestions, "ai.bank-suggestions.run", action "auto-apply") posts one journal
 * entry per line the learned categorizer is sure of. The operation is dryRun 'none' as a whole,
 * because a try of its "llm" action would already send a line to the AI, so the door never tried an
 * auto-apply ahead: its dry run said "not tried", the approval card had no entries, and the policy
 * judged it with an unknown amount and count (two people whenever a two-person amount was set, and
 * no records limit without a list). The table AI_BANK_SUGGESTIONS_BY_ACTION now names a dry-run kind
 * per action (classes/documents.ts), read per request (lib/agent/facts.ts dryRunForInput) by the
 * route bridge and the door:
 *  - describe_operation says which actions are tried ahead;
 *  - a dry run of auto-apply really runs it, rolled back: the entries, and nothing kept;
 *  - "llm" is still never tried;
 *  - the policy decides again on what the try posted: more lines than the records limit is refused,
 *    an amount under the two-person amount runs without a person, one above it asks two people
 *    with the entries on the card, and the approved run posts them.
 *
 * A real PGlite company, the agent's own request context, the real door (handleVerb), approval
 * service, route bridge and route handler. Nothing is replaced but next/headers.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const root = `${process.cwd()}/.bookkeeper-data/test-gf-B243-auto-apply`;
  process.env.BKA_DATA_DIR = `${root}/data`;
  process.env.BKA_AUTH_SECRET = 'gf-b243-auto-apply-secret';
  process.env.IRONBOOKS_AGENT_ENDPOINT_DIR = `${root}/endpoints`;
  process.env.BKA_AGENT_FILES_DIR = `${root}/agent-files`;
  delete process.env.BKA_DEVICE_VAULT;
  delete process.env.BKA_LAUNCH_PASS;
  delete process.env.BKA_COMPANY_STATE;
  delete process.env.BKA_AGENT_SHELL;
  delete process.env.BKA_AGENT_SHELL_KEY;
});

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }),
  headers: async () => new Headers(),
}));

import path from 'node:path';
import Decimal from 'decimal.js';
import { and, eq, inArray } from 'drizzle-orm';
import { accounts, aiAutoApplied, bankAccounts, bankTransactions } from '@/lib/db/schema';
import { categorize } from '@/lib/services/bankCategorize';
import { retrainModel } from '@/lib/services/aiCategorizer';
import { updateSettings } from '@/lib/services/aiSettings';
import { saveAgentPolicy } from '@/lib/services/agentPolicies';
import { approveAgentRequest, requestForPerson } from '@/lib/services/agentRequests';
import {
  addPerson,
  closeScenario,
  freshLimits,
  makeAgent,
  openScenario,
  requestKey,
  type Person,
  type Scenario,
  type ScenarioAgent,
} from './helpers/agentScenarioB';

type Out = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const DATA_DIR = path.resolve(process.env.BKA_DATA_DIR!);
const OP = 'ai.bank-suggestions.run';
/** The door's words for a dry run it did not try (lib/agent/operate.ts NOT_TRIED). */
const NOT_TRIED = /cannot be tried without really doing it/;

let s: Scenario;
let second: Person;
let agent: ScenarioAgent;
let bankAccountId: string;
let fuelId: string;
let seq = 0;

async function line(date: string, amount: string): Promise<string> {
  seq += 1;
  const [row] = await s.db
    .insert(bankTransactions)
    .values({ companyId: s.companyId, bankAccountId, date: new Date(`${date}T12:00:00Z`), description: 'SHELL OIL 57444', amount, fitId: `gf-b243-${seq}` })
    .returning();
  return row.id;
}

async function waiting(ids: string[]): Promise<string[]> {
  const rows = await s.db
    .select({ id: bankTransactions.id })
    .from(bankTransactions)
    .where(and(inArray(bankTransactions.id, ids), eq(bankTransactions.matched, false)));
  return rows.map((r) => r.id).sort();
}

async function autoPosted(ids: string[]): Promise<string[]> {
  const rows = await s.db.select({ id: aiAutoApplied.bankTransactionId }).from(aiAutoApplied).where(inArray(aiAutoApplied.bankTransactionId, ids));
  return rows.map((r) => r.id).sort();
}

const autoApply = (extra: Record<string, unknown> = {}) => ({ operation: OP, body: { action: 'auto-apply', bankAccountId, ...extra } });

beforeAll(async () => {
  s = await openScenario(DATA_DIR, 'B243 Auto-apply Co');
  second = await addPerson(s, 'Bo Second', 'admin');
  const ctx = s.admin.ctx;
  const all = await s.db.select().from(accounts).where(eq(accounts.companyId, s.companyId));
  const checkingId = all.find((a) => a.subtype === 'checking')!.id;
  fuelId = all.find((a) => a.type === 'expense' && /fuel|auto|car|travel/i.test(a.name))?.id ?? all.find((a) => a.type === 'expense')!.id;
  bankAccountId = (await s.db.insert(bankAccounts).values({ companyId: s.companyId, accountId: checkingId, bankName: 'Bank', accountNumber: '9' }).returning())[0].id;
  // History: SHELL OIL categorized as fuel 30 times by a person, so the model is sure of it.
  for (let i = 0; i < 30; i++) {
    const id = await line(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, `-${(30 + i).toFixed(2)}`);
    await categorize(ctx, { bankTransactionId: id, accountId: fuelId });
  }
  await retrainModel(ctx);
  await updateSettings(ctx, { autoApplyEnabled: true });

  agent = await makeAgent(s, { name: 'Feed Agent', roleKeys: ['full_access'], preset: 'full_with_asks' });
  freshLimits();
}, 240_000);

afterAll(async () => {
  await closeScenario(s);
});

describe('the bank feed AI auto-apply is tried ahead by the door (F54-02)', { timeout: 120_000 }, () => {
  let a: string;
  let b: string;

  it('describe_operation says which actions are tried ahead, and that the rest are not', async () => {
    const d = (await agent.verb('describe_operation', { operation: OP })) as Out;
    expect(d.dryRun).toBe('none');
    const notes = (d.notes as string[]).join('\n');
    expect(notes).toContain('With body field "action" "auto-apply" or "auto-apply-preview", it can be tried');
    expect(notes).toContain('Any other request of it cannot be tried ahead of time');
  });

  it('a dry run of auto-apply really runs it and keeps nothing: the entries it would post are shown', async () => {
    a = await line('2026-03-05', '-41.37');
    b = await line('2026-03-07', '-43.19');
    const dry = (await agent.run({ ...autoApply(), dryRun: true })) as Out;
    expect(dry.outcome, JSON.stringify(dry)).toBe('dry_run');
    expect(dry.note).not.toMatch(NOT_TRIED);
    expect(dry.note).toMatch(/^Nothing was kept\./);
    expect(dry.preview?.routePreview ?? null).toBeNull();
    // One entry per sure line, each a fuel expense.
    expect(dry.ledger?.entries).toHaveLength(2);
    expect([...(dry.result.bankTransactionIds as string[])].sort()).toEqual([a, b].sort());
    expect((dry.result.applied as Out[]).every((x) => x.accountId === fuelId)).toBe(true);
    // Rolled back: both lines still wait for review, and nothing is logged as auto-applied.
    expect(await waiting([a, b])).toEqual([a, b].sort());
    expect(await autoPosted([a, b])).toEqual([]);
  });

  it('asking the AI about one line is still never tried (a try would already send it)', async () => {
    const dry = (await agent.run({ operation: OP, body: { action: 'llm', bankTransactionId: a }, dryRun: true })) as Out;
    expect(dry.outcome).toBe('dry_run');
    expect(dry.note).toMatch(NOT_TRIED);
    expect(dry.ledger).toBeUndefined();
  });

  it('more lines than the records limit, known only from the try, is refused and nothing is posted', async () => {
    await saveAgentPolicy(s.admin.ctx, agent.id, { bulkCap: 1, twoPersonOver: null });
    const r = (await agent.run({ ...autoApply(), requestId: requestKey('over-cap'), reason: 'Post the sure fuel lines.' })) as Out;
    expect(r.outcome, JSON.stringify(r)).toBe('refused');
    expect(r.note).toMatch(/This would change 2 records, more than this agent may change in one request \(1\)/);
    expect(await waiting([a, b])).toEqual([a, b].sort());
    expect(await autoPosted([a, b])).toEqual([]);
  });

  it('within the records limit and under the two-person amount, it runs on its real figures without asking', async () => {
    await saveAgentPolicy(s.admin.ctx, agent.id, { bulkCap: 200, twoPersonOver: '1000.00' });
    const r = (await agent.run({ ...autoApply(), requestId: requestKey('under-limits'), reason: 'Post the sure fuel lines.' })) as Out;
    expect(r.outcome, JSON.stringify(r)).toBe('posted');
    expect([...(r.result.bankTransactionIds as string[])].sort()).toEqual([a, b].sort());
    expect(await waiting([a, b])).toEqual([]);
    expect(await autoPosted([a, b])).toEqual([a, b].sort());
  });

  it('above the two-person amount it asks two people, with the entries on the card, and the approved run posts them', async () => {
    await saveAgentPolicy(s.admin.ctx, agent.id, { bulkCap: 200, twoPersonOver: '50.00' });
    const c = await line('2026-03-09', '-61.00');
    const d = await line('2026-03-11', '-62.00');
    const asked = (await agent.run({ ...autoApply(), requestId: requestKey('two-person'), reason: 'Post the sure fuel lines.' })) as Out;
    expect(asked.outcome, JSON.stringify(asked)).toBe('asked');
    expect(asked.needs?.twoPerson).toBe(true);

    const card = (await requestForPerson(s.admin.ctx, asked.requestId, { atHost: true })) as Out;
    // The card shows what the try posted: the two entries and their total, not "not tried".
    expect(card.preview?.routePreview ?? null).toBeNull();
    expect(card.preview?.ledger?.entries).toHaveLength(2);
    expect(new Decimal(card.amount).abs().toFixed(2)).toBe('123.00');
    expect(await waiting([c, d])).toEqual([c, d].sort());

    const first = await approveAgentRequest(s.admin.ctx, asked.requestId, {}, { atHost: true });
    expect(first.status).toBe('needs_second_approver');
    expect(await autoPosted([c, d])).toEqual([]);
    const done = await approveAgentRequest(second.ctx, asked.requestId, {}, { atHost: true });
    expect(done.status, JSON.stringify(done.request.error)).toBe('executed');
    expect(await waiting([c, d])).toEqual([]);
    expect(await autoPosted([c, d])).toEqual([c, d].sort());
  });
});
