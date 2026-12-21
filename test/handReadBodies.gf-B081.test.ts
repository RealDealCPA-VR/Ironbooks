/**
 * Gap audit batch B081: schemas in lib/validation that no route used, removed (F32-03, F32-04,
 * F32-06). Each was a second, unused copy of a body a route checks another way, and they
 * disagreed with what the route takes:
 *  - todoSchema / todoUpdateSchema (lists.ts): the To Do list is described by createTodoSchema /
 *    updateTodoSchema in prefs.ts, which follow parseTodoBody (lib/services/todos.bodySchema.gf-B081.test.ts);
 *  - updateTransferBodySchema (purchases.ts): PATCH /api/transfers/:id checks the create body,
 *    createTransferSchema in transfers.ts, as an edit replaces the whole transfer;
 *  - openingStockSchema and BULK_LISTS (lists.ts): a new item's opening stock is part of
 *    createItemSchema (items.ts), and Add/Edit Multiple names its lists in lib/lists/bulk.ts (BulkList).
 * This keeps them from coming back as dead copies, and checks the live schema of each is the one
 * the route uses.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as lists from '@/lib/validation/lists';
import * as purchases from '@/lib/validation/purchases';
import * as items from '@/lib/validation/items';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('unused schemas are gone from lib/validation', () => {
  it('lists.ts and purchases.ts no longer export the unused copies', () => {
    for (const name of ['todoSchema', 'todoUpdateSchema', 'TODO_TYPES', 'TODO_PRIORITIES', 'TODO_STATUSES', 'TODO_ENTITY_TYPES', 'openingStockSchema', 'BULK_LISTS']) {
      expect(Object.keys(lists), name).not.toContain(name);
    }
    expect(Object.keys(purchases)).not.toContain('updateTransferBodySchema');
  });

  it('the bodies they copied are checked by the schemas the routes use', () => {
    expect(read('app/api/transfers/[id]/route.ts')).toMatch(/createTransferSchema\.safeParse\(body\)/);
    const shape = Object.keys(unwrapShape(items.createItemSchema));
    for (const k of ['openingQuantity', 'openingValue', 'openingUnitCost', 'openingAsOf']) expect(shape, k).toContain(k);
    expect(read('app/api/items/route.ts')).toMatch(/createItemSchema/);
  });
});

/** The fields of an object schema, through refinements. */
function unwrapShape(schema: unknown): Record<string, unknown> {
  let s = schema as { shape?: Record<string, unknown>; _def?: { schema?: unknown; innerType?: unknown } };
  for (let i = 0; i < 10 && !s.shape; i++) s = (s._def?.schema ?? s._def?.innerType) as typeof s;
  return s.shape ?? {};
}
