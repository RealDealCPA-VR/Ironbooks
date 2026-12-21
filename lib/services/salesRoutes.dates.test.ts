/**
 * Dates sent to the finance charge and statement email routes are read strictly: a day that does
 * not exist is refused (it used to roll over to the next month), and a statement period that
 * cannot be read is an error, not "the whole history".
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const calls: Array<{ what: string; args: unknown[] }> = [];
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ({ companyId: 'c', userId: 'u', db: {} })) }));
vi.mock('@/lib/services/financeCharges', () => ({
  assessFinanceCharges: vi.fn(async (...args: unknown[]) => {
    calls.push({ what: 'assess', args });
    return { assessed: [] };
  }),
}));
vi.mock('@/lib/services/salesForms', () => ({
  emailCustomerStatement: vi.fn(async (...args: unknown[]) => {
    calls.push({ what: 'statement', args });
    return { sent: true };
  }),
}));

import { POST as financePOST } from '@/app/api/finance-charges/route';
import { POST as statementPOST } from '@/app/api/sales-forms/statement-email/route';

const post = (url: string, body: unknown) =>
  new Request(`http://localhost${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) as never;

beforeEach(() => {
  calls.length = 0;
});

describe('finance charges: asOf', () => {
  it.each(['2026-02-30', '2026-13-01', 'next friday', 20260331])('refuses %s', async (asOf) => {
    const res = await financePOST(post('/api/finance-charges', { asOf }));
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('a real day is assessed as of that day', async () => {
    const res = await financePOST(post('/api/finance-charges', { asOf: '2026-03-31' }));
    expect(res.status).toBe(200);
    expect((calls[0].args[1] as { asOf: Date }).asOf.toISOString()).toBe('2026-03-31T00:00:00.000Z');
  });
});

describe('statement email: period', () => {
  it('a period date that is not a real date is an error, never the whole history', async () => {
    for (const body of [{ from: '2026-02-30', to: '2026-03-31' }, { from: '2026-03-01', to: 'end of month' }, { from: 5 }]) {
      const res = await statementPOST(post('/api/sales-forms/statement-email', { customerId: 'cust-1', ...body }));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('real dates are passed on; a period left out stays left out', async () => {
    await statementPOST(post('/api/sales-forms/statement-email', { customerId: 'cust-1', from: '2026-03-01', to: '2026-03-31' }));
    await statementPOST(post('/api/sales-forms/statement-email', { customerId: 'cust-1' }));
    const [withPeriod, without] = calls.map((c) => c.args[2] as { from?: Date; to?: Date });
    expect([withPeriod.from?.toISOString().slice(0, 10), withPeriod.to?.toISOString().slice(0, 10)]).toEqual(['2026-03-01', '2026-03-31']);
    expect([without.from, without.to]).toEqual([undefined, undefined]);
  });
});
