/**
 * Gap audit F54-02 (batch B225): the bank feed's AI auto-apply (POST /api/ai/bank-suggestions,
 * "ai.bank-suggestions.run") was one 'outside' operation with its "llm" action, so its posting had
 * no preview and no records limit. The operation is now judged by body.action
 * (AI_BANK_SUGGESTIONS_BY_ACTION): "llm" outside, "auto-apply" bulk (its optional bankTransactionIds
 * list is the countField, so the records limit holds), "auto-apply-preview" prepare. The two-person
 * rule still holds for auto-apply, and standing permission stays at the operation's own class.
 */
import { describe, expect, it } from 'vitest';
import { factsOf } from '@/lib/agent/facts';
import { approvalNeeds, classRank, decide, effectiveClass, grantCovers, grantNeedsAdmin, resolvePolicy } from '@/lib/agent/policy';
import { clampForAgent } from '@/lib/permissions/agentAccess';
import { fullAccess } from '@/lib/permissions/model';
import { bankSuggestionActionSchema } from '@/lib/validation/ai';
import { operationById, operationForRoute } from '../registry';
import type { OperationInput } from '@/lib/agent/contract';
import type { AgentGrant, Operation, RiskClass } from '../types';
import { AI_BANK_SUGGESTIONS_BY_ACTION, DOCUMENTS_CLASSES } from './documents';

const NOW = '2026-12-20T12:00:00.000Z';
const BANK = '00000000-0000-4000-8000-00000000b001';
const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);

const op = (): Operation => {
  const found = operationById('ai.bank-suggestions.run');
  if (!found) throw new Error('no operation ai.bank-suggestions.run');
  return found;
};

const judge = (body: Record<string, unknown>, policy = resolvePolicy('full_with_asks', []), grants: AgentGrant[] = []) => {
  const input: OperationInput = { body };
  const facts = factsOf(op(), input, { closingDate: null });
  return { facts, decision: decide({ access: clampForAgent(fullAccess()), policy, operation: op(), facts, grants, now: NOW }) };
};

const grant = (): AgentGrant => ({
  id: 'g1',
  agentId: 'a1',
  operation: 'ai.bank-suggestions.run',
  constraints: {},
  givenBy: 'u1',
  expiresAt: '2026-12-20T12:20:00.000Z',
  revokedAt: null,
  uses: 0,
});

describe('ai.bank-suggestions.run is judged by its action', () => {
  it('carries the table, keeps its own class the strictest of it, and counts the named lines', () => {
    const o = op();
    expect(o).toMatchObject({ class: 'outside', dryRun: 'none', countField: 'bankTransactionIds', mayPost: true });
    expect(DOCUMENTS_CLASSES['POST /api/ai/bank-suggestions']!.classByInput).toBe(AI_BANK_SUGGESTIONS_BY_ACTION);
    expect(o.classByInput).toEqual(AI_BANK_SUGGESTIONS_BY_ACTION);
    expect(Object.isFrozen(o.classByInput) && Object.isFrozen(o.classByInput!.classes)).toBe(true);
    const all: RiskClass[] = [...Object.values(AI_BANK_SUGGESTIONS_BY_ACTION.classes), AI_BANK_SUGGESTIONS_BY_ACTION.otherwise];
    expect(all.reduce((a, b) => (classRank(b) > classRank(a) ? b : a))).toBe(o.class);
    expect(operationForRoute('POST', '/api/ai/bank-suggestions')?.id).toBe('ai.bank-suggestions.run');
  });

  it("names every action the route's schema takes, with the class of the work it does", () => {
    const actions = bankSuggestionActionSchema.options.map((x) => x.shape.action.value).sort();
    expect(Object.keys(AI_BANK_SUGGESTIONS_BY_ACTION.classes).sort()).toEqual(actions);
    expect(AI_BANK_SUGGESTIONS_BY_ACTION.classes).toEqual({ llm: 'outside', 'auto-apply': 'bulk', 'auto-apply-preview': 'prepare' });
    // The schema keeps the list it counts (a union that dropped it could claim 1 and post every line).
    const parsed = bankSuggestionActionSchema.parse({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(3) });
    expect(parsed).toMatchObject({ bankTransactionIds: ids(3) });
    expect(bankSuggestionActionSchema.safeParse({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: [] }).success).toBe(false);
    expect(bankSuggestionActionSchema.safeParse({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(1001) }).success).toBe(false);
  });

  it('auto-apply is bulk: it runs under the records limit when it names its lines, asks when it does not, and is refused above it', () => {
    const named = judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(3) });
    expect(named.facts).toMatchObject({ inputClass: 'bulk', count: 3 });
    expect(named.decision).toMatchObject({ outcome: 'run', effectiveClass: 'bulk' });

    const every = judge({ action: 'auto-apply', bankAccountId: BANK });
    expect(every.facts.count).toBeNull();
    expect(every.decision).toMatchObject({ outcome: 'ask', effectiveClass: 'bulk' });

    const tooMany = judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(201) });
    expect(tooMany.decision).toMatchObject({ outcome: 'refuse', code: 'bulk_cap' });

    // The Admin's setting for "Change many at once" decides, not the one for sending outside.
    const noBulk = resolvePolicy('full_with_asks', [{ class: 'bulk', area: null, setting: 'never' }]);
    expect(judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(3) }, noBulk).decision).toMatchObject({
      outcome: 'refuse',
      code: 'never',
    });
    const noOutside = resolvePolicy('full_with_asks', [{ class: 'outside', area: null, setting: 'never' }]);
    expect(judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(3) }, noOutside).decision.outcome).toBe('run');
    // "Ask for every change" asks for bulk work.
    expect(judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(3) }, resolvePolicy('ask_every_change', [])).decision).toMatchObject({
      outcome: 'ask',
      effectiveClass: 'bulk',
    });
  });

  it('auto-apply still needs two people over a two-person amount: its amount is unknown before it runs', () => {
    const policy = resolvePolicy('full_with_asks', [], { twoPersonOver: '500.00' });
    const { decision } = judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(3) }, policy, [grant()]);
    expect(decision).toMatchObject({ outcome: 'ask', effectiveClass: 'bulk' });
    expect(decision.outcome === 'ask' && decision.needs.twoPerson).toBe(true);
  });

  it('the preview is prepare work and runs; llm and any other action stay outside and ask', () => {
    expect(judge({ action: 'auto-apply-preview', bankAccountId: BANK }, resolvePolicy('ask_every_change', [])).decision).toMatchObject({
      outcome: 'run',
      effectiveClass: 'prepare',
    });
    for (const action of ['llm', 'something else', undefined, 1, ['auto-apply']]) {
      const { facts, decision } = judge({ action, bankTransactionId: ids(1)[0] });
      expect(facts.inputClass, String(action)).toBe('outside');
      expect(decision, String(action)).toMatchObject({ outcome: 'ask', effectiveClass: 'outside' });
    }
  });

  it("standing permission stays the operation's own: Admin only, the short window, and bulk auto-apply still enforces a record-count cap", () => {
    const { facts: omitted } = judge({ action: 'auto-apply', bankAccountId: BANK });
    expect(effectiveClass(op(), omitted)).toBe('bulk');
    const needs = approvalNeeds(op(), 'bulk', omitted, { twoPersonOver: null });
    expect(needs.grantable).toBe('short');
    expect(needs.grantAdminOnly).toBe(true);
    expect(grantNeedsAdmin(op(), omitted)).toBe(true);

    // Omitting bankTransactionIds (count: null) must NOT bypass the record-count cap under a short
    // grant, with or without maxCount.
    const cappedGrant: AgentGrant = { ...grant(), constraints: { maxCount: 5 } };
    expect(grantCovers(grant(), op(), omitted, NOW)).toBe(false);
    expect(grantCovers(cappedGrant, op(), omitted, NOW)).toBe(false);
    expect(judge({ action: 'auto-apply', bankAccountId: BANK }, resolvePolicy('ask_every_change', []), [grant()]).decision).toMatchObject({
      outcome: 'ask',
      effectiveClass: 'bulk',
    });
    expect(judge({ action: 'auto-apply', bankAccountId: BANK }, resolvePolicy('ask_every_change', []), [cappedGrant]).decision).toMatchObject({
      outcome: 'ask',
      effectiveClass: 'bulk',
    });

    // Named lines within maxCount and bulkCap run under a capped short grant, never an uncapped one.
    const { facts: three } = judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(3) });
    expect(grantCovers(grant(), op(), three, NOW)).toBe(false);
    expect(grantCovers(cappedGrant, op(), three, NOW)).toBe(true);
    expect(judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(3) }, resolvePolicy('ask_every_change', []), [cappedGrant]).decision).toMatchObject({
      outcome: 'run',
      grantId: 'g1',
    });
    // Above maxCount asks; above policy.bulkCap is refused.
    expect(judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(6) }, resolvePolicy('ask_every_change', []), [cappedGrant]).decision).toMatchObject({
      outcome: 'ask',
      effectiveClass: 'bulk',
    });
    expect(
      judge({ action: 'auto-apply', bankAccountId: BANK, bankTransactionIds: ids(4) }, resolvePolicy('ask_every_change', [], { bulkCap: 3 }), [cappedGrant]).decision,
    ).toMatchObject({ outcome: 'refuse', code: 'bulk_cap' });

    // Non-bulk action 'llm' is still covered by a short grant without maxCount.
    const { facts: llmFacts } = judge({ action: 'llm', bankTransactionId: ids(1)[0] });
    expect(grantCovers(grant(), op(), llmFacts, NOW)).toBe(true);
    // A day-long one covers nothing, so none is offered.
    expect(grantCovers({ ...cappedGrant, expiresAt: '2026-12-20T23:00:00.000Z' }, op(), three, NOW)).toBe(false);
    expect(grantCovers({ ...grant(), expiresAt: '2026-12-20T23:00:00.000Z' }, op(), llmFacts, NOW)).toBe(false);
  });
});
