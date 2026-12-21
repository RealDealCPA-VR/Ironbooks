/**
 * Agent full access, Phase 2 exit (plan §9 Phase 2, "all reports and reads"), end to end IN
 * PROCESS: a real PGlite company, the real door (lib/agent/operate.ts handleVerb with the context
 * lib/agentContext.ts builds from the agent's token), bridge, policy and the app's own route
 * handlers for the reads. Nothing of the app is mocked (test/helpers/agentScenario.ts).
 *
 * The plan's exit: "an agent can answer 'what changed in March, who did it, and why does the P&L
 * differ from last month' without any Ask". Gap audit F54-12 found no test held it (the other
 * phases each have one). Here an agent with the default preset ("Ask for every change", plan D2)
 * answers all three from reads only:
 *  - why-changed for March's net income since a moment: each entry made since then that moved it,
 *    with what it did to the number and who made it;
 *  - the audit trail since that moment: the same entries and who entered each;
 *  - the comparative P&L (March against February): the difference from last month, and how much
 *    of it the changes since that moment explain, to the cent.
 * Each answer is 'read'; no request is put to a person, and nothing is waiting for anyone.
 *
 * Order: the tests of this file build on each other (the reads before and after the entries).
 * Run the file whole.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createManualEntry } from '@/lib/services/journal';
import { resetAgentRateLimits } from '@/lib/agent/operate';
import { Money } from '@/lib/money';
import type { AgentOperationAnswer } from '@/lib/agent/contract';
import { scenarioEnv, setupScenario, type Scenario, type ScenarioAgent } from './helpers/agentScenario';

scenarioEnv('test-gf-B095-phase2-exit');

let s: Scenario;
let agent: ScenarioAgent;
/** Every answer the agent got in this file: each must be a read. */
const answers: AgentOperationAnswer[] = [];
/** The moment "what changed since" is asked from: after February's entry, before March's. */
let since: Date;
/** March's entries: who entered each and what it did. */
const march: Array<{ id: string; who: string; description: string; amount: string }> = [];
/** The comparative P&L as the agent read it before March's entries. */
let before: PlComparative;

interface PlComparative {
  expenses: Array<{ code: string; current: string; prior: string }>;
  totals: { currentNetIncome: string; priorNetIncome: string; varianceNetIncome: string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One read through the door, kept for the "no Ask" check. */
async function read(operation: string, query: Record<string, string>): Promise<AgentOperationAnswer> {
  const a = await agent.run({ operation, query });
  answers.push(a);
  expect(a.outcome, `${operation}: ${a.note ?? ''}`).toBe('read');
  return a;
}

const MARCH_VS_FEBRUARY = { from: '2026-03-01', to: '2026-03-31', priorFrom: '2026-02-01', priorTo: '2026-02-28' };

async function entry(person: Scenario['admin'], date: string, description: string, account: string, amount: string): Promise<string> {
  const made = await createManualEntry(await person.ctx(), {
    date: new Date(`${date}T12:00:00Z`),
    description,
    lines: [
      { accountId: s.rich.acct[account], debit: amount },
      { accountId: s.rich.acct['1010'], credit: amount },
    ],
  });
  return (made as { id: string }).id;
}

beforeAll(async () => {
  s = await setupScenario('test-gf-B095-phase2-exit');
  agent = await s.makeAgent('Phase Two Reader', 'ask_every_change');
  // Last month: an entry made before the moment asked from.
  await entry(s.admin, '2026-02-10', 'Copier paper', '6300', '100.00');
  await sleep(25);
  since = new Date();
  await sleep(25);
}, 240_000);

afterAll(async () => {
  await s?.close();
});

beforeEach(() => {
  resetAgentRateLimits();
});

describe('Phase 2 exit: "what changed in March, who did it, and why does the P&L differ from last month", without any Ask', () => {
  it('with "Ask for every change", the three reads run on their own', async () => {
    for (const id of ['why-changed', 'audit-trail', 'reports.pl-comparative']) {
      const d = await agent.verb('describe_operation', { operation: id });
      expect(d.treatment, id).toBe('run');
    }
    before = (await read('reports.pl-comparative', MARCH_VS_FEBRUARY)).result as PlComparative;
  });

  it('two people enter March work after the moment asked from', async () => {
    march.push({ id: await entry(s.admin, '2026-03-10', 'Printer toner', '6300', '250.00'), who: 'Ada Admin', description: 'Printer toner', amount: '250.00' });
    march.push({ id: await entry(s.second, '2026-03-18', 'Courier to the bank', '6400', '40.00'), who: 'Ben Second', description: 'Courier to the bank', amount: '40.00' });
  });

  it("what changed in March and who did it: why-changed lists each entry, its effect on net income and who made it", async () => {
    const a = await read('why-changed', { since: since.toISOString(), preset: 'net_income', from: '2026-03-01', to: '2026-03-31' });
    const r = a.result as { changes: Array<{ kind: string; label: string; date: string; entryId: string; delta: string; who: string | null }>; totalDelta: string };
    const byEntry = new Map(r.changes.map((c) => [c.entryId, c]));
    expect(r.changes).toHaveLength(2);
    for (const m of march) {
      const c = byEntry.get(m.id);
      expect(c, m.description).toBeTruthy();
      expect(c).toMatchObject({ kind: 'created', who: m.who });
      expect(c!.label).toContain(m.description);
      expect(c!.date.startsWith('2026-03-')).toBe(true);
      // An expense lowers net income by its amount.
      expect(Money.of(c!.delta).abs().toFixed(2)).toBe(m.amount);
    }
    expect(Money.of(r.totalDelta).toFixed(2)).toBe('-290.00');
  });

  it('who did it, from the audit trail since that moment', async () => {
    const a = await read('audit-trail', { entityType: 'journal_entry', from: since.toISOString(), limit: '200' });
    const rows = (a.result as { rows: Array<{ entityId: string; action: string; actorName: string | null; agentId: string | null }> }).rows;
    for (const m of march) {
      const mine = rows.filter((row) => row.entityId === m.id);
      expect(mine.length, m.description).toBeGreaterThan(0);
      expect(mine.every((row) => row.actorName === m.who && row.agentId === null)).toBe(true);
    }
    // February's entry was made before the moment asked from.
    expect(rows.some((row) => !march.some((m) => m.id === row.entityId))).toBe(false);
  });

  it('why the P&L differs from last month: the comparison, and the part the changes since then explain', async () => {
    const after = (await read('reports.pl-comparative', MARCH_VS_FEBRUARY)).result as PlComparative;
    const line = (pl: PlComparative, code: string) => pl.expenses.find((e) => e.code === code);
    // March against February, account by account.
    expect(Money.of(line(after, '6300')!.current).minus(Money.of(line(before, '6300')?.current ?? '0')).toFixed(2)).toBe('250.00');
    expect(Money.of(line(after, '6400')!.current).minus(Money.of(line(before, '6400')?.current ?? '0')).toFixed(2)).toBe('40.00');
    expect(Money.of(line(after, '6300')!.prior).toFixed(2)).toBe(Money.of(line(before, '6300')!.prior).toFixed(2));
    // February did not move; March's net income moved by exactly what why-changed listed.
    expect(after.totals.priorNetIncome).toBe(before.totals.priorNetIncome);
    const moved = Money.of(after.totals.currentNetIncome).minus(Money.of(before.totals.currentNetIncome));
    expect(moved.toFixed(2)).toBe('-290.00');
    expect(Money.of(after.totals.varianceNetIncome).minus(Money.of(before.totals.varianceNetIncome)).toFixed(2)).toBe('-290.00');
  });

  it('nothing was asked: every answer was a read, and no request waits for anyone', async () => {
    expect(answers.length).toBeGreaterThanOrEqual(4);
    for (const a of answers) {
      expect(a.outcome).toBe('read');
      expect(a.requestId).toBeUndefined();
    }
    expect(await s.admin.requests({ agentId: agent.id, status: 'all' })).toEqual([]);
    expect((await agent.verb('list_my_requests', { limit: 200 })).requests).toEqual([]);
  });
});
