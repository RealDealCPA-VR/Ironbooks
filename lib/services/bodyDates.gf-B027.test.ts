/**
 * Gap audit F32-01: dates sent in the body of four write routes are read strictly. A day that
 * does not exist ("2026-02-30") is refused (a bare `new Date` rolled it over to March 2), and so
 * is a number (it was read as milliseconds since 1970). Real days still go through, and a date
 * left out still means "none" or "today" as before.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { calls, record } = vi.hoisted(() => {
  const calls: Array<{ what: string; args: unknown[] }> = [];
  const record = (what: string, answer: unknown) =>
    vi.fn(async (...args: unknown[]) => {
      calls.push({ what, args });
      return answer;
    });
  return { calls, record };
});

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ({ companyId: 'c', userId: 'u', db: {} })) }));
vi.mock('@/lib/services/estimates', () => ({
  getEstimate: vi.fn(),
  updateEstimateStatus: vi.fn(),
  convertToInvoice: vi.fn(),
  createProgressInvoice: record('progress', { id: 'inv-1' }),
  updateEstimate: vi.fn(),
  voidEstimate: vi.fn(),
  deleteEstimate: vi.fn(),
  PROGRESS_OVERBILL_WARNING: 'PROGRESS_OVERBILL',
}));
vi.mock('@/lib/services/estimateExpiry', () => ({ expireOverdueEstimates: record('expire', 0) }));
vi.mock('@/lib/services/salesDates', () => ({ companyToday: vi.fn(async () => new Date('2026-06-15T00:00:00.000Z')) }));
vi.mock('@/lib/services/expenseReports', () => ({ createReport: record('report', { id: 'er-1' }), listReports: vi.fn(async () => []) }));
vi.mock('@/lib/services/incomeTracker', () => ({ addCollectionNote: record('note', { id: 'n-1' }), listCollectionNotes: vi.fn(async () => []) }));

import { POST as estimatePOST } from '@/app/api/estimates/[id]/route';
import { POST as expirePOST } from '@/app/api/estimates/expire/route';
import { POST as expenseReportPOST } from '@/app/api/expense-reports/route';
import { POST as notePOST } from '@/app/api/collections/notes/route';

const post = (url: string, body: unknown) =>
  new Request(`http://localhost${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) as never;
const estimateId = { params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }) };
const BAD = ['2026-02-30', '2026-13-01', 'next friday', 20260331] as const;
const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);

beforeEach(() => {
  calls.length = 0;
});

describe('progress invoice from an estimate: invoice date', () => {
  it.each(BAD)('refuses %s', async (date) => {
    const res = await estimatePOST(post('/api/estimates/e', { action: 'progress', percent: 50, date }), estimateId);
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('a real day is the invoice date; no date leaves it to the service (today)', async () => {
    expect((await estimatePOST(post('/api/estimates/e', { action: 'progress', percent: 50, date: '2026-02-28' }), estimateId)).status).toBe(201);
    expect((await estimatePOST(post('/api/estimates/e', { action: 'progress', percent: 50 }), estimateId)).status).toBe(201);
    expect(calls.map((c) => day((c.args[2] as { date: Date | null }).date))).toEqual(['2026-02-28', null]);
  });
});

describe('expire overdue estimates: asOf', () => {
  it.each(BAD)('refuses %s', async (asOf) => {
    const res = await expirePOST(post('/api/estimates/expire', { asOf }));
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('a real day is used as given; none means the company today', async () => {
    expect((await expirePOST(post('/api/estimates/expire', { asOf: '2026-03-31' }))).status).toBe(200);
    expect((await expirePOST(post('/api/estimates/expire', {}))).status).toBe(200);
    expect(calls.map((c) => day(c.args[1]))).toEqual(['2026-03-31', '2026-06-15']);
  });
});

describe('new expense report: line dates', () => {
  const report = (date: unknown) => ({
    employeeId: '22222222-2222-4222-8222-222222222222',
    lines: [{ accountId: '33333333-3333-4333-8333-333333333333', amount: '42.50', date }],
  });

  it.each(BAD)('refuses a line dated %s', async (date) => {
    const res = await expenseReportPOST(post('/api/expense-reports', report(date)));
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('a real day is kept on the line; a line with no date has none', async () => {
    expect((await expenseReportPOST(post('/api/expense-reports', report('2026-02-28')))).status).toBe(201);
    expect((await expenseReportPOST(post('/api/expense-reports', report(null)))).status).toBe(201);
    expect(calls.map((c) => day((c.args[1] as { lines: Array<{ date: Date | null }> }).lines[0].date))).toEqual(['2026-02-28', null]);
  });
});

describe('collection note: follow-up date', () => {
  it.each(BAD)('refuses %s', async (followUpDate) => {
    const res = await notePOST(post('/api/collections/notes', { customerId: 'cust-1', note: 'Called', followUpDate }));
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('a real day is the follow-up; blank or left out is none', async () => {
    for (const followUpDate of ['2026-02-28', '', undefined, null]) {
      const res = await notePOST(post('/api/collections/notes', { customerId: 'cust-1', note: 'Called', followUpDate }));
      expect(res.status, String(followUpDate)).toBe(201);
    }
    expect(calls.map((c) => day((c.args[1] as { followUpDate: Date | null }).followUpDate))).toEqual(['2026-02-28', null, null, null]);
  });
});
