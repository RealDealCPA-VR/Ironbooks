/**
 * Gap audit F40-03 / F07-02: FIFO costing carried through Build Assemblies and physical counts.
 *
 * An item with a cost layer is FIFO. Builds, unbuilds and counts used to refuse such items
 * ("use the FIFO receive/consume endpoints"), so once an item had a layer it could never be
 * built, used as a component or counted. Now:
 *  - a build takes a FIFO component's units from its oldest layers, at their cost;
 *  - a FIFO assembly receives the build as a new layer worth what the components cost, and an
 *    unbuild takes its oldest layers back apart;
 *  - an unbuild gives a FIFO component its share back as a new layer;
 *  - a count takes a FIFO shortage from the oldest layers and adds an overage as a new layer at
 *    the item's current FIFO unit cost.
 * Every case checks that the layers, the quantity on hand and the inventory accounts still agree.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies, accounts, items, inventoryLayers, journalEntries, journalEntryLines } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { trialBalance } from './reports';
import { receiveStock } from './fifo';
import { adjustInventory, inventoryValuation } from './inventory';
import { setBom, buildAssembly, unbuildAssembly } from './assemblies';
import { physicalCount } from './inventoryOps';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B019-fifo-builds');
let db: DB;
let userId: string;

async function newCompany(name: string): Promise<{ ctx: ServiceContext; acct: Record<string, string> }> {
  const [company] = await db.insert(companies).values({ name, ownerId: userId }).returning();
  const ctx: ServiceContext = { db, companyId: company.id, userId };
  const defs: Array<[string, string, string, string]> = [
    ['1000', 'Checking', 'asset', 'checking'],
    ['1300', 'Inventory Asset', 'asset', 'inventory'],
    ['1310', 'Raw Materials', 'asset', 'inventory'],
    ['3000', "Owner's Equity", 'equity', 'owners_equity'],
    ['5000', 'Cost of Goods Sold', 'expense', 'cost_of_goods_sold'],
  ];
  const acct: Record<string, string> = {};
  for (const [code, acctName, type, subtype] of defs) {
    const row = await createAccount(ctx, { code, name: acctName, type: type as never, subtype });
    acct[code] = row.id;
  }
  return { ctx, acct };
}

async function newItem(ctx: ServiceContext, name: string, overrides: Partial<typeof items.$inferInsert> = {}): Promise<string> {
  const [row] = await db
    .insert(items)
    .values({ companyId: ctx.companyId, name, type: 'inventory', quantityOnHand: '0', averageCost: '0', ...overrides })
    .returning();
  return row.id;
}

async function item(id: string) {
  const [row] = await db.select().from(items).where(eq(items.id, id));
  return row;
}

async function balance(accountId: string): Promise<string> {
  const [row] = await db.select().from(accounts).where(eq(accounts.id, accountId));
  return Number(row.balance ?? '0').toFixed(2);
}

/** Open layers of an item, oldest first: [quantity, unit cost, source]. */
async function layers(ctx: ServiceContext, itemId: string): Promise<Array<[string, string, string | null]>> {
  const rows = await db
    .select()
    .from(inventoryLayers)
    .where(and(eq(inventoryLayers.companyId, ctx.companyId), eq(inventoryLayers.itemId, itemId)))
    .orderBy(asc(inventoryLayers.date), asc(inventoryLayers.createdAt), asc(inventoryLayers.id));
  return rows.filter((l) => Number(l.quantityRemaining) > 0).map((l) => [l.quantityRemaining, l.unitCost, l.sourceRef]);
}

/** The layers' quantity equals quantity on hand, and the books' inventory equals the valuation. */
async function expectTied(ctx: ServiceContext, acct: Record<string, string>, fifoItemIds: string[]) {
  for (const id of fifoItemIds) {
    const qty = (await layers(ctx, id)).reduce((s, l) => s + Number(l[0]), 0);
    expect(qty.toFixed(4), `layers of ${(await item(id)).name}`).toBe((await item(id)).quantityOnHand);
  }
  const valuation = await inventoryValuation(ctx);
  const gl = (Number(await balance(acct['1300'])) + Number(await balance(acct['1310']))).toFixed(2);
  expect(valuation.grandTotal).toBe(gl);
  expect((await trialBalance(ctx)).balanced).toBe(true);
}

beforeAll(async () => {
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'owner@gf-b019.local', name: 'B019 Owner', passwordHash: 'x' }).returning();
  userId = user.id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('Build Assemblies with FIFO items', () => {
  let ctx: ServiceContext;
  let acct: Record<string, string>;
  let fifoComp: string; // FIFO component on Raw Materials (1310)
  let avgComp: string; // average-cost component on Raw Materials
  let kit: string; // average-cost assembly on Inventory Asset (1300)
  let fifoKit: string; // FIFO assembly on Inventory Asset

  beforeAll(async () => {
    ({ ctx, acct } = await newCompany('FIFO Build Co'));
    fifoComp = await newItem(ctx, 'FIFO Bolt', { assetAccountId: acct['1310'] });
    avgComp = await newItem(ctx, 'Avg Nut', { assetAccountId: acct['1310'] });
    kit = await newItem(ctx, 'Bolt Kit');
    fifoKit = await newItem(ctx, 'FIFO Bolt Kit');

    await receiveStock(ctx, { itemId: fifoComp, quantity: '3', unitCost: '2.00', date: new Date('2025-01-02') });
    await receiveStock(ctx, { itemId: fifoComp, quantity: '5', unitCost: '4.00', date: new Date('2025-01-03') });
    await adjustInventory(ctx, { itemId: avgComp, quantityChange: '20', unitCost: '1.50', date: new Date('2025-01-04') });
    // The FIFO kit already holds one older unit at $9, so it is FIFO-tracked before any build.
    await receiveStock(ctx, { itemId: fifoKit, quantity: '1', unitCost: '9.00', date: new Date('2025-01-05') });

    await setBom(ctx, kit, [
      { componentItemId: fifoComp, quantity: '1' },
      { componentItemId: avgComp, quantity: '2' },
    ]);
    await setBom(ctx, fifoKit, [{ componentItemId: avgComp, quantity: '4' }]);
  });

  it('takes a FIFO component from its oldest layers and moves exactly that cost', async () => {
    const raw = Number(await balance(acct['1310']));
    const built = await buildAssembly(ctx, { assemblyItemId: kit, quantity: '4', date: new Date('2025-02-01') });

    // FIFO bolts: 3 @ $2 + 1 @ $4 = $10; nuts: 8 @ $1.50 = $12.
    expect(built.totalCost).toBe('22.00');
    expect(built.newAssemblyAvgCost).toBe('5.5000');
    expect(await layers(ctx, fifoComp)).toEqual([['4.0000', '4.0000', null]]);
    expect((await item(fifoComp)).quantityOnHand).toBe('4.0000');
    expect((await item(kit)).quantityOnHand).toBe('4.0000');
    // The components' $22 left Raw Materials for the kit's account.
    expect(Number(await balance(acct['1310']))).toBeCloseTo(raw - 22, 2);
    await expectTied(ctx, acct, [fifoComp]);
  });

  it('gives a FIFO assembly the build as a new layer behind its older stock', async () => {
    const built = await buildAssembly(ctx, { assemblyItemId: fifoKit, quantity: '2', date: new Date('2025-02-02') });

    // 8 nuts @ $1.50 = $12 for two kits: one layer of 2 @ $6, after the older unit at $9.
    expect(built.totalCost).toBe('12.00');
    const kitLayers = await layers(ctx, fifoKit);
    expect(kitLayers.map((l) => [l[0], l[1]])).toEqual([
      ['1.0000', '9.0000'],
      ['2.0000', '6.0000'],
    ]);
    expect(kitLayers[1][2]).toBe(`assembly_build:${built.buildId}`);
    expect((await item(fifoKit)).quantityOnHand).toBe('3.0000');
    // (9 + 12) / 3: the kit's FIFO unit cost now.
    expect(built.newAssemblyAvgCost).toBe('7.0000');
    await expectTied(ctx, acct, [fifoComp, fifoKit]);
  });

  it('unbuilds a FIFO assembly from its oldest layer', async () => {
    const nutsBefore = Number((await item(avgComp)).quantityOnHand);
    await unbuildAssembly(ctx, { assemblyItemId: fifoKit, quantity: '1', date: new Date('2025-02-03') });

    // The oldest kit ($9) is taken apart, so $9 goes back to the 4 nuts.
    expect((await layers(ctx, fifoKit)).map((l) => [l[0], l[1]])).toEqual([['2.0000', '6.0000']]);
    expect(Number((await item(avgComp)).quantityOnHand)).toBe(nutsBefore + 4);
    const moved = await db
      .select({ debit: journalEntryLines.debit })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntryLines.accountId, acct['1310'])));
    expect(moved.some((m) => m.debit === '9.00')).toBe(true);
    await expectTied(ctx, acct, [fifoComp, fifoKit]);
  });

  it('gives a FIFO component its share back as a new layer on an unbuild', async () => {
    await unbuildAssembly(ctx, { assemblyItemId: kit, quantity: '1', date: new Date('2025-02-04') });

    // One kit ($5.50) back into 1 bolt and 2 nuts, split by their current cost: the bolt's FIFO
    // unit cost is $4 (its one open layer), the nuts' average is $1.875 since the unbuild above
    // ((4 x 1.50 + 9) / 8), so two nuts are $3.75 and the bolt gets 5.50 x 4 / 7.75 = $2.84.
    const boltLayers = await layers(ctx, fifoComp);
    expect(boltLayers).toHaveLength(2);
    expect(boltLayers[1][0]).toBe('1.0000');
    expect(boltLayers[1][1]).toBe('2.8400');
    expect(boltLayers[1][2]).toMatch(/^assembly_unbuild:/);
    expect((await item(fifoComp)).quantityOnHand).toBe('5.0000');
    expect((await item(kit)).quantityOnHand).toBe('3.0000');
    await expectTied(ctx, acct, [fifoComp, fifoKit]);
  });

  it('still refuses a build when the FIFO layers hold too few units', async () => {
    await expect(buildAssembly(ctx, { assemblyItemId: kit, quantity: '9', date: new Date('2025-02-05') })).rejects.toMatchObject({
      code: 'VALIDATION',
    });
    expect((await item(fifoComp)).quantityOnHand).toBe('5.0000');
  });
});

describe('Physical counts of FIFO items', () => {
  let ctx: ServiceContext;
  let acct: Record<string, string>;
  let widget: string;

  beforeAll(async () => {
    ({ ctx, acct } = await newCompany('FIFO Count Co'));
    widget = await newItem(ctx, 'FIFO Widget');
    await receiveStock(ctx, { itemId: widget, quantity: '3', unitCost: '2.00', date: new Date('2025-03-01') });
    await receiveStock(ctx, { itemId: widget, quantity: '5', unitCost: '4.00', date: new Date('2025-03-02') });
  });

  it('takes a shortage out of the oldest layer at its cost', async () => {
    const result = await physicalCount(ctx, { itemId: widget, countedQty: '6', date: new Date('2025-03-10') });

    expect(result.delta).toBe('-2.0000');
    expect(result.glAmount).toBe('4.00'); // 2 of the $2 units
    expect(result.journalEntryId).toBeTruthy();
    expect(await layers(ctx, widget)).toEqual([
      ['1.0000', '2.0000', null],
      ['5.0000', '4.0000', null],
    ]);
    expect((await item(widget)).quantityOnHand).toBe('6.0000');
    await expectTied(ctx, acct, [widget]);
  });

  it('adds an overage as a new layer at the current FIFO unit cost', async () => {
    const result = await physicalCount(ctx, { itemId: widget, countedQty: '8', date: new Date('2025-03-11') });

    // Remaining layers: 1 @ $2 + 5 @ $4 = $22 for 6, so $3.6667 a unit; 2 found = $7.33.
    expect(result.delta).toBe('2.0000');
    expect(result.glAmount).toBe('7.33');
    const now = await layers(ctx, widget);
    expect(now).toHaveLength(3);
    expect(now[2][0]).toBe('2.0000');
    expect((await item(widget)).quantityOnHand).toBe('8.0000');
    await expectTied(ctx, acct, [widget]);
  });

  it('posts nothing when the count agrees', async () => {
    const result = await physicalCount(ctx, { itemId: widget, countedQty: '8', date: new Date('2025-03-12') });
    expect(result).toMatchObject({ delta: '0.0000', glAmount: '0.00', journalEntryId: null });
  });
});
