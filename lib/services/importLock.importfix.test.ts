/**
 * The import lock (importLock.ts), 1.8.13 import fixes, Phase 6: the Conversion Assistant takes it
 * once for the whole conversion, so the holder may take it again.
 *
 *   - two imports of one company still run one after the other; other companies do not wait;
 *   - the holder's own nested imports run at once (waiting would be waiting for itself), while
 *     anyone else still waits for the holder to finish;
 *   - a failure, outside or nested, always gives the lock back;
 *   - work the holder started and did not wait for does not keep the turn once it is over;
 *   - an import already running when a conversion starts does not hang the two (it did: the
 *     conversion opened its transaction, then waited for the lock at its first step, while the
 *     import, holding the lock, waited for the database).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { customers, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { withImportLock } from './importLock';
import { importIIF } from './qbImport';
import { runConversion, type ConversionFile } from './conversion/run';
import { conversionSampleFiles } from '@/test/fixtures/conversionSample';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-importlock');
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Only the company matters to the lock. */
const company = (id: string) => ({ companyId: id }) as ServiceContext;
/** What a promise came to within `ms`, or 'still waiting'. */
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, sleep(ms).then(() => 'still waiting' as const)]);

describe('the import lock', () => {
  it('two imports of one company run one after the other; another company does not wait', async () => {
    const log: string[] = [];
    const job = (ctx: ServiceContext, name: string, ms: number) =>
      withImportLock(ctx, async () => {
        log.push(`${name} starts`);
        await sleep(ms);
        log.push(`${name} ends`);
        return name;
      });
    const a = company('lock-a');
    const done = await Promise.all([job(a, 'first', 60), job(a, 'second', 10), job(company('lock-b'), 'other company', 10)]);
    expect(done).toEqual(['first', 'second', 'other company']);
    // The second waits for the first although it is the shorter one.
    expect(log.indexOf('second starts')).toBeGreaterThan(log.indexOf('first ends'));
    // The other company ran while the first was still going.
    expect(log.indexOf('other company ends')).toBeLessThan(log.indexOf('first ends'));
  });

  it("the holder's own nested import runs at once instead of waiting for itself", async () => {
    const a = company('lock-nested');
    const outer = withImportLock(a, async () => {
      await sleep(5);
      // As the conversion does: an import that takes the lock itself, two levels down.
      const inner = await withImportLock(a, async () => withImportLock(a, async () => 'inner done'));
      return `outer done, ${inner}`;
    });
    // 1.8.12: the nested call waits for the turn it is inside of, for ever.
    expect(await within(outer, 2000)).toBe('outer done, inner done');
  });

  it('while the holder is inside nested imports, another import of that company still waits for the whole of it', async () => {
    const a = company('lock-outsider');
    const log: string[] = [];
    const holder = withImportLock(a, async () => {
      log.push('holder starts');
      await withImportLock(a, async () => {
        await sleep(30);
        log.push('step 1 ends');
      });
      // Between two steps: nobody else gets in here.
      await sleep(30);
      await withImportLock(a, async () => {
        await sleep(30);
        log.push('step 2 ends');
      });
      log.push('holder ends');
    });
    await sleep(10);
    const outsider = withImportLock(a, async () => {
      log.push('outsider runs');
    });
    expect(await within(Promise.all([holder, outsider]), 5000)).not.toBe('still waiting');
    expect(log).toEqual(['holder starts', 'step 1 ends', 'step 2 ends', 'holder ends', 'outsider runs']);
  });

  it('a failure gives the lock back, whether it is the import itself or one nested in it', async () => {
    const a = company('lock-failure');
    await expect(
      withImportLock(a, async () => {
        throw new Error('the import failed');
      }),
    ).rejects.toThrow('the import failed');
    const nested = withImportLock(a, async () => {
      await withImportLock(a, async () => {
        throw new Error('a step failed');
      });
    });
    expect(await within(nested.catch((e: unknown) => (e as Error).message), 2000)).toBe('a step failed');
    // The next import gets its turn.
    expect(await within(withImportLock(a, async () => 'ran'), 2000)).toBe('ran');
  });

  it('work the holder started and did not wait for does not keep the turn once it is over', async () => {
    const a = company('lock-stray');
    const log: string[] = [];
    let stray!: Promise<void>;
    await withImportLock(a, async () => {
      // Not awaited: it asks for the lock after this turn has ended.
      stray = (async () => {
        await sleep(40);
        await withImportLock(a, async () => {
          log.push('stray runs');
        });
      })();
    });
    const next = withImportLock(a, async () => {
      log.push('next starts');
      await sleep(120);
      log.push('next ends');
    });
    await Promise.all([next, stray]);
    // It queued behind the import that holds the lock now, like anyone else.
    expect(log).toEqual(['next starts', 'next ends', 'stray runs']);
  });
});

describe('a conversion and another import of the same company', () => {
  let db: DB;
  let userId: string;
  const enc = (s: string) => new TextEncoder().encode(s);
  const FILES: ConversionFile[] = conversionSampleFiles().map((f) => ({ name: f.name, bytes: enc(f.text) }));

  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'importfix-lock@test.local', name: 'Lock', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    // (When the test below has timed out, the database is still held and closing can wait too.)
    await within(closeDb(TEST_DIR), 5000);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle; the next run wipes the folder first. */
    }
  });

  it('an import that is running when the conversion starts does not hang the two', async () => {
    const co = await createCompany(db, { name: 'Lock Conversion Co', ownerId: userId });
    const ctx: ServiceContext = { db, companyId: co.id, userId };
    // A customer list, enough rows to still be running when the conversion reaches its first step.
    const list = ['!CUST\tNAME', ...Array.from({ length: 60 }, (_, i) => `CUST\tLock Customer ${i + 1}`), ''].join('\n');

    const other = importIIF(ctx, list);
    const conversion = runConversion(ctx, FILES);
    const both = await within(Promise.all([other, conversion]), 90_000);
    if (both === 'still waiting') throw new Error('The import and the conversion are both still waiting after 90 seconds.');
    const [imported, converted] = both;
    expect(imported.customers).toBe(60);
    expect(converted.card.matches).toBe(true);
    // Both are in the books: the list's customers and the conversion's own.
    const names = (await db.select({ name: customers.displayName }).from(customers).where(and(eq(customers.companyId, ctx.companyId)))).map((c) => c.name);
    expect(names).toHaveLength(61);
    expect(names).toContain('Acme Corp');
  }, 120_000);
});
