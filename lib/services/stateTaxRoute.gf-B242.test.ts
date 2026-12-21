/**
 * Gap fix B242 (F52-03): the Payroll Tax calculator (POST /api/payroll/state-tax) passes its filing
 * status on as the federal W-4 filing status, so its Colorado figure subtracts the DR 1098 amount
 * for that status when no DR 0004 allowance is entered, as a paycheck does. It used to subtract
 * nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ({ companyId: 'c', userId: 'u' })) }));
import { POST } from '@/app/api/payroll/state-tax/route';

async function stateTax(body: Record<string, unknown>) {
  const res = await POST(
    new NextRequest('http://localhost/api/payroll/state-tax', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { stateTax: string; annualStateTax: string; notes: string[] };
}

const colorado = { grossPerPeriod: '2000', periodsPerYear: 26, state: 'CO' };

describe('POST /api/payroll/state-tax: Colorado and the federal filing status', () => {
  it('2026 subtracts $11,000 for married and $5,500 for single or married filing separately', async () => {
    // ($52,000 - $11,000) x 4.4% / 26
    expect((await stateTax({ ...colorado, year: 2026, filingStatus: 'married' })).stateTax).toBe('69.38');
    // ($52,000 - $5,500) x 4.4% / 26
    expect((await stateTax({ ...colorado, year: 2026, filingStatus: 'single' })).stateTax).toBe('78.69');
    expect((await stateTax({ ...colorado, year: 2026, filingStatus: 'married_separate' })).stateTax).toBe('78.69');
  });

  it('2027 subtracts $8,500 for head of household, and says so', async () => {
    const r = await stateTax({ ...colorado, year: 2027, filingStatus: 'head_of_household' });
    expect(r.stateTax).toBe('65.46');
    expect(r.notes.join(' ')).toMatch(/\$8,500\.00 for their federal W-4 filing status was subtracted/);
  });

  it('with no filing status sent, nothing is subtracted and the note says so', async () => {
    const r = await stateTax({ ...colorado, year: 2026 });
    expect(r.stateTax).toBe('88.00');
    expect(r.notes.join(' ')).toMatch(/No Colorado DR 0004 allowance is entered/);
  });

  it('another state is unchanged by the federal status', async () => {
    const pa = await stateTax({ grossPerPeriod: '2000', periodsPerYear: 26, state: 'PA', year: 2025, filingStatus: 'married' });
    expect(pa.stateTax).toBe('61.40');
  });
});
