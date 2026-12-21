/**
 * Gap audit F54-02, the part that stands on its own: the bank feed's AI auto-apply
 * (POST /api/ai/bank-suggestions, "ai.bank-suggestions.run") posts a journal entry for every line
 * the learned model is sure of, yet is classed "outside" with no dry run and no amount. The
 * two-person rule (D8) counted an unknown amount as over the limit only for the book-writing
 * classes and for an operation with an amountField, so one person (or a standing permission) could
 * let it post any amount. It is now marked `mayPost`, and its unknown amount needs two people.
 */
import { describe, expect, it } from 'vitest';
import { builtinRole, unionRoles } from '@/lib/permissions/model';
import { allOperations } from '../registry';
import type { AgentGrant, Operation, RequestFacts } from '../types';
import { decide, needsTwoPerson, resolvePolicy } from '../../policy';

const op = (id: string): Operation => {
  const o = allOperations().find((x) => x.id === id);
  if (!o) throw new Error(`No operation ${id}`);
  return o;
};

const facts = (over: Partial<RequestFacts> = {}): RequestFacts => ({
  confirm: [],
  reveal: false,
  amount: null,
  count: null,
  entityIds: [],
  accountIds: [],
  date: null,
  closedPeriod: false,
  ...over,
});

const NOW = '2026-12-20T12:00:00.000Z';
const grantFor = (operation: string): AgentGrant => ({
  id: 'g1',
  agentId: 'a1',
  operation,
  constraints: {},
  givenBy: 'u1',
  expiresAt: '2026-12-20T12:10:00.000Z',
  revokedAt: null,
  uses: 0,
});

describe('AI auto-apply and the two-person amount', () => {
  const autoApply = op('ai.bank-suggestions.run');

  it('is marked as an operation that may post, with no amount to read and no preview', () => {
    expect(autoApply).toMatchObject({ class: 'outside', dryRun: 'none', amountField: null, mayPost: true });
    expect(autoApply.why).toMatch(/needs two people whenever the agent has a two-person amount/);
  });

  it('its unknown amount counts as over the two-person amount; with none set, nothing changes', () => {
    expect(needsTwoPerson({ twoPersonOver: '500.00' }, facts(), autoApply)).toBe(true);
    expect(needsTwoPerson({ twoPersonOver: null }, facts(), autoApply)).toBe(false);
    // Once its amount is known (the record of a run), it is judged by it.
    expect(needsTwoPerson({ twoPersonOver: '500.00' }, facts({ amount: '120.00' }), autoApply)).toBe(false);
    expect(needsTwoPerson({ twoPersonOver: '500.00' }, facts({ amount: '920.00' }), autoApply)).toBe(true);
  });

  it('a standing permission no longer runs it without a second person', () => {
    const policy = resolvePolicy('full_with_asks', [], { twoPersonOver: '500.00' });
    const d = decide({
      access: unionRoles([builtinRole('admin')!]),
      policy,
      operation: autoApply,
      facts: facts(),
      grants: [grantFor(autoApply.id)],
      now: NOW,
    });
    expect(d.outcome).toBe('ask');
    expect(d.outcome === 'ask' && d.needs.twoPerson).toBe(true);
  });

  it('other outside work that never posts is unchanged: the AI assistant does not need two people for its unknown amount', () => {
    const assistant = allOperations().find((o) => o.method === 'POST' && o.route === '/api/ai/assistant')!;
    expect(assistant.class).toBe('outside');
    expect(assistant.mayPost).toBeUndefined();
    expect(needsTwoPerson({ twoPersonOver: '500.00' }, facts(), assistant)).toBe(false);
    // The registry adds the mark only where it is set.
    expect(allOperations().filter((o) => o.mayPost === true).map((o) => o.id)).toEqual(['ai.bank-suggestions.run']);
  });
});
