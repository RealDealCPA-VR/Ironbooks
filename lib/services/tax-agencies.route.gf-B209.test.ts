/**
 * Gap audit F13-03 / F11-07, the route: DELETE /api/tax-agencies/:id deletes an agency nothing
 * uses (the service refuses one in use with a 409 that says what uses it), and PATCH now also sets
 * or clears the agency's extra sales tax liability account and makes it inactive or active again.
 * Both are mapped for permissions.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { ServiceError } from '@/lib/services/errors';
import { apiActivityFor, apiRuleFor } from '@/lib/permissions/routes';

const { calls, refuseDelete } = vi.hoisted(() => ({
  calls: [] as Array<{ what: string; args: unknown[] }>,
  refuseDelete: { on: false },
}));

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ({ companyId: 'c', userId: 'u', db: {} })) }));
vi.mock('@/lib/services/salesTax', () => ({
  updateTaxAgency: vi.fn(async (...args: unknown[]) => {
    calls.push({ what: 'updateTaxAgency', args });
    return { id: 'ag' };
  }),
  deleteTaxAgency: vi.fn(async (...args: unknown[]) => {
    calls.push({ what: 'deleteTaxAgency', args });
    if (refuseDelete.on) {
      throw new ServiceError('CONFLICT', '"County" can\'t be deleted: 1 sales tax item still use it.', { uses: ['1 sales tax item'] });
    }
    return { deleted: true, id: 'ag', name: 'County' };
  }),
}));

import { DELETE as agencyDELETE, PATCH as agencyPATCH } from '@/app/api/tax-agencies/[id]/route';

const ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const params = { params: Promise.resolve({ id: ID }) };
const req = (method: string, body?: unknown) =>
  new NextRequest(`http://localhost/api/tax-agencies/${ID}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeEach(() => {
  calls.length = 0;
  refuseDelete.on = false;
});

describe('DELETE /api/tax-agencies/:id', () => {
  it('deletes the agency', async () => {
    const res = await agencyDELETE(req('DELETE'), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, id: 'ag', name: 'County' });
    expect(calls).toEqual([{ what: 'deleteTaxAgency', args: [expect.anything(), ID] }]);
  });

  it('answers 409 with what still uses it', async () => {
    refuseDelete.on = true;
    const res = await agencyDELETE(req('DELETE'), params);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/1 sales tax item still use it/);
  });

  it('is mapped: sales tax, Sales Tax Items & Agencies, modify (that activity has no Delete)', () => {
    const path = `/api/tax-agencies/${ID}`;
    expect(apiRuleFor(path, 'DELETE')).toEqual({ area: 'sales_tax', action: 'modify' });
    expect(apiActivityFor(path, 'DELETE')).toBe('sales_tax.codes');
    expect(apiRuleFor(path, 'PATCH')).toEqual({ area: 'sales_tax', action: 'modify' });
  });
});

describe('PATCH /api/tax-agencies/:id', () => {
  it('sets or clears the extra liability account, alone or with a new name, and makes it inactive or active', async () => {
    for (const body of [
      { liabilityAccountId: ACCOUNT },
      { liabilityAccountId: null },
      { name: 'State DOR', liabilityAccountId: ACCOUNT },
      { isActive: false },
      { isActive: true },
    ]) {
      expect((await agencyPATCH(req('PATCH', body), params)).status, JSON.stringify(body)).toBe(200);
    }
    expect(calls.map((c) => c.args.slice(1))).toEqual([
      [ID, { liabilityAccountId: ACCOUNT }],
      [ID, { liabilityAccountId: null }],
      [ID, { name: 'State DOR', liabilityAccountId: ACCOUNT }],
      [ID, { isActive: false }],
      [ID, { isActive: true }],
    ]);
  });

  it('refuses an empty change, a blank name, an account that is not an id and an isActive that is not true or false', async () => {
    for (const body of [{}, { name: '  ' }, { liabilityAccountId: 'not-an-id' }, { liabilityAccountId: 5 }, { isActive: 'no' }]) {
      expect((await agencyPATCH(req('PATCH', body), params)).status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toEqual([]);
  });
});
