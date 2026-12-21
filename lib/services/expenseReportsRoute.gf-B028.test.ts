/**
 * Gap audit F18-03 / F37-03: /api/expense-reports/:id changes (PATCH), rejects (POST action
 * 'reject'), deletes or voids (DELETE) a report. DELETE voids a reimbursed report (its entry is
 * reversed, the report stays on file) and deletes one that was never reimbursed. The permission
 * map asks for Modify to change and Delete to delete or void.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { calls, status } = vi.hoisted(() => ({ calls: [] as Array<[string, ...unknown[]]>, status: { value: 'draft' } }));

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ({ companyId: 'c', userId: 'u', db: {} })) }));
vi.mock('@/lib/services/expenseReports', () => ({
  getReport: vi.fn(async (_ctx: unknown, id: string) => ({ id, status: status.value, lines: [] })),
  submitReport: vi.fn(),
  approveAndReimburse: vi.fn(),
  rejectReport: vi.fn(async (_ctx: unknown, id: string) => {
    calls.push(['reject', id]);
    return { id, status: 'rejected' };
  }),
  updateReport: vi.fn(async (_ctx: unknown, id: string, input: unknown) => {
    calls.push(['update', id, input]);
    return { id, status: 'draft' };
  }),
  deleteReport: vi.fn(async (_ctx: unknown, id: string) => {
    calls.push(['delete', id]);
    return { id, deleted: true };
  }),
  voidReport: vi.fn(async (_ctx: unknown, id: string) => {
    calls.push(['void', id]);
    return { id, status: 'void' };
  }),
}));

import { POST, PATCH, DELETE } from '@/app/api/expense-reports/[id]/route';
import { API_ROUTE_PERMISSIONS } from '@/lib/permissions/routes';

const ACCT = '33333333-3333-4333-8333-333333333333';
const EMP = '44444444-4444-4444-8444-444444444444';
const params = { params: Promise.resolve({ id: 'er-1' }) };
const req = (method: string, body?: unknown) =>
  new Request('http://localhost/api/expense-reports/er-1', {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }) as never;

beforeEach(() => {
  calls.length = 0;
  status.value = 'draft';
});

describe('expense report: change, reject, delete or void', () => {
  it('PATCH passes the fields given on, the line dates as days', async () => {
    const res = await PATCH(
      req('PATCH', { employeeId: EMP, title: 'April', lines: [{ accountId: ACCT, amount: '7.50', date: '2026-04-02', description: 'Taxi' }] }),
      params,
    );
    expect(res.status).toBe(200);
    const [, id, input] = calls[0] as [string, string, { employeeId: string; title: string; lines: Array<{ date: Date }> }];
    expect(id).toBe('er-1');
    expect(input.employeeId).toBe(EMP);
    expect(input.title).toBe('April');
    expect(input.lines[0].date.toISOString().slice(0, 10)).toBe('2026-04-02');
    // Only the title: nothing else is sent to the service (the rest is kept).
    await PATCH(req('PATCH', { title: null }), params);
    expect(calls[1][2]).toEqual({ title: null });
  });

  it.each([
    [{ lines: 'all of them' }],
    [{ lines: [5] }],
    [{ lines: [{ accountId: ACCT, amount: '1', date: '2026-02-30' }] }],
    [{ employeeId: 7 }],
    [{ title: 12 }],
  ])('PATCH refuses %j before the service', async (body) => {
    expect((await PATCH(req('PATCH', body), params)).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("POST { action: 'reject' } rejects; the error for an unknown action names it", async () => {
    expect((await POST(req('POST', { action: 'reject' }), params)).status).toBe(200);
    expect(calls).toEqual([['reject', 'er-1']]);
    const bad = await POST(req('POST', { action: 'approve' }), params);
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/submit, reject, reimburse/);
  });

  it('DELETE deletes a report that was never reimbursed and voids a reimbursed one', async () => {
    for (const s of ['draft', 'submitted', 'rejected']) {
      status.value = s;
      const res = await DELETE(req('DELETE'), params);
      expect(await res.json()).toEqual({ action: 'delete', id: 'er-1', deleted: true });
    }
    status.value = 'reimbursed';
    const res = await DELETE(req('DELETE'), params);
    expect(await res.json()).toEqual({ action: 'void', report: { id: 'er-1', status: 'void' } });
    expect(calls.map((c) => c[0])).toEqual(['delete', 'delete', 'delete', 'void']);
  });

  it('the permission map asks for Modify to change and Delete to delete or void', () => {
    const rules = API_ROUTE_PERMISSIONS['/api/expense-reports/[id]'];
    expect(rules.PATCH).toEqual({ area: 'vendors', action: 'modify' });
    expect(rules.DELETE).toEqual({ area: 'vendors', action: 'delete' });
    expect(rules.POST).toEqual({ area: 'vendors', action: 'modify' });
  });
});
