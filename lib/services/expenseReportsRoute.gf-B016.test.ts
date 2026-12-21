/**
 * Gap audit F37-02: POST /api/expense-reports/:id { action: 'reimburse' } passes the bank account
 * and the date chosen in the Reimburse window to the service. A day that does not exist, or a
 * number, is refused before anything is posted; a date left out means today (the service decides).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { calls } = vi.hoisted(() => ({ calls: [] as unknown[][] }));

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ({ companyId: 'c', userId: 'u', db: {} })) }));
vi.mock('@/lib/services/expenseReports', () => ({
  getReport: vi.fn(),
  submitReport: vi.fn(),
  approveAndReimburse: vi.fn(async (...args: unknown[]) => {
    calls.push(args);
    return { id: 'er-1', status: 'reimbursed' };
  }),
}));

import { POST } from '@/app/api/expense-reports/[id]/route';

const BANK = '22222222-2222-4222-8222-222222222222';
const post = (body: unknown) =>
  POST(
    new Request('http://localhost/api/expense-reports/er-1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) as never,
    { params: Promise.resolve({ id: 'er-1' }) },
  );
const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);

beforeEach(() => {
  calls.length = 0;
});

describe('reimburse: bank account and date from the body', () => {
  it.each(['2026-02-30', '2026-13-01', 'next friday', 20260331])('refuses the date %s', async (date) => {
    const res = await post({ action: 'reimburse', bankAccountId: BANK, date });
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('passes the account and the day on; no date leaves it to the service', async () => {
    expect((await post({ action: 'reimburse', bankAccountId: BANK, date: '2026-03-15' })).status).toBe(200);
    expect((await post({ action: 'reimburse' })).status).toBe(200);
    expect(calls.map((c) => {
      const o = c[2] as { bankAccountId: string | null; date: Date | null };
      return [o.bankAccountId, day(o.date)];
    })).toEqual([
      [BANK, '2026-03-15'],
      [null, null],
    ]);
  });
});
