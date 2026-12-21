/**
 * Gap audit 2026-12-20, batch B228 (carry-over of B072, F43-09): POST /api/qb-import runs the
 * POST /api/import/qb handler, so it takes items, accounts and .xlsx as well as IIF and customer
 * and vendor CSV, and the registry reads no body of its own off its file. Its 'why' is what tells
 * an agent the body: it must name the newer address and its fields, not the old two CSV lists.
 */
import { describe, expect, it } from 'vitest';
import { operationById } from '../registry';

const op = (id: string) => {
  const found = operationById(id);
  if (!found) throw new Error(`no operation ${id}`);
  return found;
};

describe('qb-import: the older address of the QuickBooks import', () => {
  it('says it runs POST /api/import/qb with the same body, and names that body', () => {
    const why = op('qb-import').why;
    expect(why).not.toMatch(/IIF or customer and vendor CSV/);
    expect(why).toMatch(/POST \/api\/import\/qb/);
    expect(why).toMatch(/import\.qb/);
    expect(op('import.qb').route).toBe('/api/import/qb');
    for (const field of ['format', 'kind', 'mapping', 'content', 'data', 'preview', 'openItems', 'postOpeningBalances', 'openingBalanceDate', 'replaceStarterChart']) {
      expect(why, field).toContain(field);
    }
    for (const value of ["'iif'", "'csv'", "'xlsx'", "'customers'", "'vendors'", "'items'", "'accounts'"]) expect(why, value).toContain(value);
  });

  it('is classed as the newer address is: a file utility', () => {
    expect(op('qb-import').class).toBe(op('import.qb').class);
    expect(op('qb-import').method).toBe('POST');
  });
});
