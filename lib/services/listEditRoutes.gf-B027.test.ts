/**
 * Gap audit F48-04 / F49-10, the routes: PUT /api/classes/:id and /api/locations/:id edit (rename,
 * move, make active again) while their PATCH still only makes the entry inactive; the class and
 * location lists show inactive entries when asked; PUT / DELETE /api/budgets/:id rename and
 * delete a budget; PATCH /api/tax-agencies/:id renames an agency.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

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
vi.mock('@/lib/services/dimensions', () => ({
  listClasses: record('listClasses', []),
  createClass: vi.fn(),
  updateClass: record('updateClass', { id: 'cl' }),
  deactivateClass: record('deactivateClass', { id: 'cl', isActive: false }),
  listLocations: record('listLocations', []),
  createLocation: vi.fn(),
  updateLocation: record('updateLocation', { id: 'lo' }),
  deactivateLocation: record('deactivateLocation', { id: 'lo', isActive: false }),
}));
vi.mock('@/lib/services/budgets', () => ({
  getBudget: vi.fn(),
  setBudgetLine: vi.fn(),
  renameBudget: record('renameBudget', { id: 'b' }),
  deleteBudget: record('deleteBudget', { deleted: true, id: 'b', lines: 0 }),
}));
vi.mock('@/lib/services/salesTax', () => ({ updateTaxAgency: record('updateTaxAgency', { id: 'ag' }) }));

import { GET as classesGET } from '@/app/api/classes/route';
import { PUT as classPUT, PATCH as classPATCH } from '@/app/api/classes/[id]/route';
import { GET as locationsGET } from '@/app/api/locations/route';
import { PUT as locationPUT, PATCH as locationPATCH } from '@/app/api/locations/[id]/route';
import { PUT as budgetPUT, DELETE as budgetDELETE } from '@/app/api/budgets/[id]/route';
import { PATCH as agencyPATCH } from '@/app/api/tax-agencies/[id]/route';

const ID = '11111111-1111-4111-8111-111111111111';
const PARENT = '22222222-2222-4222-8222-222222222222';
const params = { params: Promise.resolve({ id: ID }) };
const req = (method: string, url: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeEach(() => {
  calls.length = 0;
});

describe('classes and locations', () => {
  it('PUT edits a class with the fields sent', async () => {
    const res = await classPUT(req('PUT', `/api/classes/${ID}`, { name: 'Marketing', parentId: PARENT }), params);
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ what: 'updateClass', args: [expect.anything(), ID, { name: 'Marketing', parentId: PARENT }] }]);
  });

  it('PUT makes a class or location active again, and null moves a class to the top level', async () => {
    expect((await classPUT(req('PUT', `/api/classes/${ID}`, { isActive: true, parentId: null }), params)).status).toBe(200);
    expect((await locationPUT(req('PUT', `/api/locations/${ID}`, { isActive: true }), params)).status).toBe(200);
    expect(calls.map((c) => [c.what, c.args[2]])).toEqual([
      ['updateClass', { isActive: true, parentId: null }],
      ['updateLocation', { isActive: true }],
    ]);
  });

  it('PUT refuses isActive false (making inactive stays the PATCH), an empty body and a blank name', async () => {
    for (const body of [{ isActive: false }, {}, { name: '  ' }, { parentId: 'not-an-id' }]) {
      expect((await classPUT(req('PUT', `/api/classes/${ID}`, body), params)).status, JSON.stringify(body)).toBe(400);
    }
    for (const body of [{ isActive: false }, {}, { name: '' }]) {
      expect((await locationPUT(req('PUT', `/api/locations/${ID}`, body), params)).status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('PATCH still only makes the entry inactive', async () => {
    await classPATCH(req('PATCH', `/api/classes/${ID}`, { name: 'ignored' }), params);
    await locationPATCH(req('PATCH', `/api/locations/${ID}`), params);
    expect(calls.map((c) => c.what)).toEqual(['deactivateClass', 'deactivateLocation']);
  });

  it('the lists show inactive entries only when asked', async () => {
    await classesGET(req('GET', '/api/classes'));
    await classesGET(req('GET', '/api/classes?includeInactive=true'));
    await locationsGET(req('GET', '/api/locations?includeInactive=true'));
    await locationsGET(req('GET', '/api/locations'));
    expect(calls.map((c) => [c.what, (c.args[1] as { includeInactive: boolean }).includeInactive])).toEqual([
      ['listClasses', false],
      ['listClasses', true],
      ['listLocations', true],
      ['listLocations', false],
    ]);
  });
});

describe('budgets and tax agencies', () => {
  it('PUT renames a budget; DELETE deletes it', async () => {
    expect((await budgetPUT(req('PUT', `/api/budgets/${ID}`, { name: 'FY27 Plan' }), params)).status).toBe(200);
    expect((await budgetDELETE(req('DELETE', `/api/budgets/${ID}`), params)).status).toBe(200);
    expect(calls.map((c) => [c.what, c.args.slice(1)])).toEqual([
      ['renameBudget', [ID, 'FY27 Plan']],
      ['deleteBudget', [ID]],
    ]);
  });

  it('PUT refuses a budget with no name', async () => {
    for (const body of [{}, { name: ' ' }, { name: 5 }]) {
      expect((await budgetPUT(req('PUT', `/api/budgets/${ID}`, body), params)).status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('PATCH renames a tax agency and refuses a blank name', async () => {
    expect((await agencyPATCH(req('PATCH', `/api/tax-agencies/${ID}`, { name: 'State DOR' }), params)).status).toBe(200);
    expect((await agencyPATCH(req('PATCH', `/api/tax-agencies/${ID}`, { name: '' }), params)).status).toBe(400);
    expect(calls).toEqual([{ what: 'updateTaxAgency', args: [expect.anything(), ID, { name: 'State DOR' }] }]);
  });
});
