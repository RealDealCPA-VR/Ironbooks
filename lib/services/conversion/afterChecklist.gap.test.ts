/**
 * Gap audit F03-03 and F16-07: what is left after converting (afterChecklist.ts) now says
 *   - that a check or deposit dated on or before the cut-over day that clears the bank later is
 *     already in the balances (or the history), so it is excluded (or matched), not added again;
 *   - that the 1099 Summary counts only what is paid in Ironbooks, so after a cut-over during the
 *     year the earlier payments to 1099 vendors are in QuickBooks (a step of its own, shown only
 *     when a 1099 vendor came over and the cut-over is not Dec 31);
 *   - that sales tax items come over with name, rate and the agency QuickBooks names (gap
 *     F04-01: the import reads TAXVEND); only an item with none is set by hand.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { conversionRuns, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { conversionSampleFiles, sampleListsIif } from '@/test/fixtures/conversionSample';
import { runConversion, type ConversionFile } from './run';
import { afterConversionChecklist, tickConversionChecklist } from './afterChecklist';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B020-after');
const enc = (s: string) => new TextEncoder().encode(s);
const FILES: ConversionFile[] = conversionSampleFiles().map((f) => ({ name: f.name, bytes: enc(f.text) }));
/** The sample's lists with its vendor marked for 1099s. */
const LISTS_1099 = sampleListsIif().replace('!VEND\tNAME\nVEND\tParts Inc', '!VEND\tNAME\t1099\nVEND\tParts Inc\tY');
const FILES_1099: ConversionFile[] = FILES.map((f) => (f.name === 'Lists.IIF' ? { ...f, bytes: enc(LISTS_1099) } : f));

let db: DB;
let userId: string;
let n = 0;

async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Gap After Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

describe('What is left after converting: uncleared items, 1099 totals and sales tax agencies', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b020-after@test.local', name: 'Conv', passwordHash: 'x' }).returning();
    userId = user.id;
  }, 180_000);

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('the bank step says a check written before the cut-over that clears later is excluded, not added again', async () => {
    const ctx = await newCompany();
    const { runId } = await runConversion(ctx, FILES);
    const bank = (await afterConversionChecklist(ctx))!.steps.find((s) => s.key === 'bank')!;
    expect(bank.detail).toMatch(/Leave out anything dated Mar 31, 2024 or earlier: it is already in the opening balances\./);
    expect(bank.detail).toMatch(/So is a check or deposit dated Mar 31, 2024 or earlier that clears the bank later: when it comes in, exclude it instead of adding it again\./);
    // A full history has that check already: it is matched to it.
    await db.update(conversionRuns).set({ path: 'full-history' }).where(eq(conversionRuns.id, runId!));
    const full = (await afterConversionChecklist(ctx))!.steps.find((s) => s.key === 'bank')!;
    expect(full.detail).toMatch(/already in the history from QuickBooks\. So is a check or deposit .* match it to the one from QuickBooks instead of adding it again\./);
  });

  it('the sales tax step says the items come over with the agency QuickBooks names, and to set any that has none', async () => {
    const ctx = await newCompany();
    await runConversion(ctx, FILES);
    const tax = (await afterConversionChecklist(ctx))!.steps.find((s) => s.key === 'sales-tax')!;
    expect(tax.detail).toMatch(/name, rate and the agency QuickBooks names for it: set the agency of any that has none/);
  });

  it('no 1099 vendor came over: no 1099 step', async () => {
    const ctx = await newCompany();
    await runConversion(ctx, FILES);
    const list = (await afterConversionChecklist(ctx))!;
    expect(list.steps.map((s) => s.key)).not.toContain('1099');
    expect(list.total).toBe(5);
  });

  it('a 1099 vendor and a cut-over during the year: keep QuickBooks\' totals up to the cut-over, a step the person ticks', async () => {
    const ctx = await newCompany();
    const { runId } = await runConversion(ctx, FILES_1099);
    const list = (await afterConversionChecklist(ctx))!;
    expect(list.steps.map((s) => s.key)).toEqual(['sign', 'sales-tax', '1099', 'bank', 'closing-date', 'backup']);
    const step = list.steps.find((s) => s.key === '1099')!;
    expect(step.title).toBe("Keep QuickBooks' 1099 totals for 2024");
    expect(step.detail).toBe(
      "Ironbooks' 1099 Summary counts the bills and checks you pay here, from Apr 1, 2024. What you paid your 1099 vendors from Jan 1 to Mar 31, 2024 is in QuickBooks: save its 1099 Summary for those dates and use it with Ironbooks' for the 2024 1099s.",
    );
    expect([step.href, step.how, step.done]).toEqual(['/reports/1099', 'manual', false]);
    const ticked = await tickConversionChecklist(ctx, runId!, '1099', true);
    expect(ticked.steps.find((s) => s.key === '1099')!.done).toBe(true);

    // A full history's payments came over as journal entries, which the 1099 Summary does not count.
    await db.update(conversionRuns).set({ path: 'full-history' }).where(eq(conversionRuns.id, runId!));
    const full = (await afterConversionChecklist(ctx))!.steps.find((s) => s.key === '1099')!;
    expect(full.detail).toMatch(/from Apr 1, 2024; the history from QuickBooks came over as journal entries, which it does not count\./);

    // A cut-over on Dec 31: the new year is all in Ironbooks, nothing to keep.
    await db.update(conversionRuns).set({ balancesAsOf: '2023-12-31' }).where(eq(conversionRuns.id, runId!));
    expect((await afterConversionChecklist(ctx))!.steps.map((s) => s.key)).not.toContain('1099');
  });
});
