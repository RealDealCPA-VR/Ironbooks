/**
 * Import fix plan, package E, phase 6: the IIF "other lists" (qbIifLists.ts).
 *
 *  - a four- or five-line address lost every line between the second and the city line;
 *  - the to-do export wrote a to-do's details in place of its title whenever the details began
 *    with the title, so it came back with the details as its title;
 *  - a to-do whose date is not a day of the calendar was refused whole;
 *  - a price level whose percentage could not be read was imported as 0%.
 *
 * The imports go through importIIF, so the same file runs against the released code (1.8.12).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { priceLevels, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { importIIF } from './qbImport';
import { exportOtherListSections } from './qbIifLists';
import { listEntries } from './lists/simpleLists';
import { createTodo, listTodos } from './todos';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-qbiiflists');
let db: DB;
let userId: string;

async function newCo(name: string): Promise<ServiceContext> {
  const co = await createCompany(db, { name, ownerId: userId });
  return { db, companyId: co.id, userId };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'importfix-lists@test.local', name: 'Fix E Lists', passwordHash: 'x' }).returning();
  userId = user.id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

const row = (...cells: string[]) => cells.join('\t');
const file = (...rows: string[]) => rows.join('\r\n');

describe('phase 6: other-name addresses', () => {
  it('a four- or five-line address keeps every line', async () => {
    const ctx = await newCo('P6 Address Co');
    await importIIF(
      ctx,
      file(
        row('!OTHERNAME', 'NAME', 'BADDR1', 'BADDR2', 'BADDR3', 'BADDR4', 'BADDR5'),
        row('OTHERNAME', 'Fix Five', 'Fix Five Ltd', 'Attn: Accounts', '12 Main St', 'Suite 4', 'Springfield, IL 62701'),
        row('OTHERNAME', 'Fix Four', 'Fix Four Ltd', '12 Main St', 'Suite 4', 'Springfield, IL 62701', ''),
        row('OTHERNAME', 'Fix Three', 'Fix Three Ltd', '12 Main St', 'Springfield, IL 62701', '', ''),
        row('OTHERNAME', 'Fix Two', 'Fix Two Ltd', 'Springfield, IL 62701', '', '', ''),
        row('OTHERNAME', 'Fix One', 'Springfield, IL 62701', '', '', '', ''),
        row('OTHERNAME', 'Fix Abroad', 'Fix Abroad Ltd', '1 High Street', 'Leeds', 'LS1 4AP', ''),
      ),
    );
    const names = await listEntries(ctx, 'other-names', { includeInactive: true });
    const addressOf = (name: string) => names.find((n) => n.name === name)?.address;
    const city = { city: 'Springfield', state: 'IL', zip: '62701' };
    expect(addressOf('Fix Five')).toEqual({ line1: 'Fix Five Ltd', line2: 'Attn: Accounts, 12 Main St, Suite 4', ...city });
    expect(addressOf('Fix Four')).toEqual({ line1: 'Fix Four Ltd', line2: '12 Main St, Suite 4', ...city });
    // Shorter addresses read exactly as before.
    expect(addressOf('Fix Three')).toEqual({ line1: 'Fix Three Ltd', line2: '12 Main St', ...city });
    expect(addressOf('Fix Two')).toEqual({ line1: 'Fix Two Ltd', line2: '', ...city });
    expect(addressOf('Fix One')).toEqual({ line1: '', line2: '', ...city });
    expect(addressOf('Fix Abroad')).toEqual({ line1: 'Fix Abroad Ltd', line2: '1 High Street, Leeds, LS1 4AP' });
  });
});

describe('phase 6: to-do notes', () => {
  const todoRowsOf = async (ctx: ServiceContext) =>
    (await exportOtherListSections(ctx)).find((s) => s.name === 'TODO')!.rows.map((r) => String(r.NOTE));

  it('the export writes a to-do under its title, though its details begin with the same words', async () => {
    const ctx = await newCo('P6 Todo Export Co');
    await createTodo(ctx, { title: 'Call the bank', notes: 'Call the bank about the wire fee and ask for Dana.', kind: 'task' });
    expect(await todoRowsOf(ctx)).toEqual(['Call the bank']);
  });

  it('a long note still goes out whole and comes back as the same to-do', async () => {
    const ctx = await newCo('P6 Todo Long Co');
    const long = `Renew the licence ${'and file the form '.repeat(20)}before the deadline.`;
    expect(long.length).toBeGreaterThan(255);
    await importIIF(ctx, file(row('!TODO', 'NOTE', 'DATE', 'DONE'), row('TODO', long, '3/5/2024', 'N')));
    expect(await todoRowsOf(ctx)).toEqual([long]);
    const [todo] = await listTodos(ctx, { includeDone: true });
    expect(todo.title).toBe(`${long.slice(0, 252)}...`);
    expect(todo.dueDate).toBe('2024-03-05');
  });

  it('a to-do whose date is not a day of the calendar is kept, without the date, and that is said', async () => {
    const ctx = await newCo('P6 Todo Date Co');
    const f = file(
      row('!TODO', 'NOTE', 'DATE', 'DONE'),
      row('TODO', 'Fix renew the licence', '2/30/2024', 'N'),
      row('TODO', 'Fix order cheques', '3/5/2024', 'N'),
      row('TODO', 'Fix call the landlord', '', 'Y'),
    );
    const r = await importIIF(ctx, f);
    const todos = await listTodos(ctx, { includeDone: true });
    const dueOf = (title: string) => todos.find((t) => t.title === title)?.dueDate;
    expect(todos.map((t) => t.title).sort()).toEqual(['Fix call the landlord', 'Fix order cheques', 'Fix renew the licence']);
    expect(dueOf('Fix renew the licence') ?? null).toBeNull();
    expect(dueOf('Fix order cheques')).toBe('2024-03-05');
    expect(r.issues.filter((i) => i.entity === 'list')).toEqual([
      {
        entity: 'list',
        name: 'Fix renew the licence',
        reason: 'note',
        message: 'Imported without a date: "2/30/2024" in the file is not a date Ironbooks can read.',
      },
    ]);
    // The same file again adds nothing and says nothing.
    const again = await importIIF(ctx, f);
    expect(await listTodos(ctx, { includeDone: true })).toHaveLength(3);
    expect(again.issues.filter((i) => i.entity === 'list')).toEqual([]);
  });
});

describe('phase 6: price levels', () => {
  it('a percentage that is not a number is an issue, not a 0% price level', async () => {
    const ctx = await newCo('P6 Price Level Co');
    const r = await importIIF(
      ctx,
      file(
        row('!PRICELEVEL', 'NAME', 'PERCENT'),
        row('PRICELEVEL', 'Fix Wholesale', 'ten'),
        row('PRICELEVEL', 'Fix Trade', '-10%'),
        row('PRICELEVEL', 'Fix Blank', ''),
      ),
    );
    const levels = await db.select().from(priceLevels).where(eq(priceLevels.companyId, ctx.companyId));
    const percentOf = (name: string) => {
      const level = levels.find((l) => l.name === name);
      return level ? Number(level.percent) : undefined;
    };
    expect(percentOf('Fix Wholesale')).toBeUndefined();
    expect(percentOf('Fix Trade')).toBe(-10);
    expect(percentOf('Fix Blank')).toBe(0); // a blank percentage is 0%, as before
    expect(r.issues.filter((i) => i.entity === 'list')).toEqual([
      {
        entity: 'list',
        name: 'Fix Wholesale',
        reason: 'validation',
        message: 'Price level not imported: its percentage "ten" is not a number.',
      },
    ]);
  });
});
