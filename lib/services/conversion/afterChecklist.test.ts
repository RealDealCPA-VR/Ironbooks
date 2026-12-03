/**
 * What is left after a "Start fresh" conversion (afterChecklist.ts): nothing before a conversion;
 * after one, the steps that apply; the report card's signature and the closing date tick
 * themselves; the person ticks the rest, per conversion, and another company cannot.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { companies, users } from '@/lib/db/schema';
import { ServiceError, type ServiceContext } from '../_base';
import { createCompany, setClosingDate } from '../company';
import { conversionSampleFiles, sampleListsIif } from '@/test/fixtures/conversionSample';
import { runConversion, type ConversionFile } from './run';
import { signOffConversionRun } from './reportCard';
import { afterConversionChecklist, tickConversionChecklist } from './afterChecklist';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-conversion-after');
const enc = (s: string) => new TextEncoder().encode(s);
const FILES: ConversionFile[] = conversionSampleFiles().map((f) => ({ name: f.name, bytes: enc(f.text) }));

let db: DB;
let userId: string;
let n = 0;

async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `After Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

describe('What is left after converting', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'conv-after@test.local', name: 'Conv', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('is nothing for a company that was never converted, and a rehearsal leaves it so', async () => {
    const ctx = await newCompany();
    expect(await afterConversionChecklist(ctx)).toBeNull();
    await runConversion(ctx, FILES, { rehearse: true });
    expect(await afterConversionChecklist(ctx)).toBeNull();
  });

  it('lists the steps that apply, with the days from the conversion and the screen for each', async () => {
    const ctx = await newCompany();
    const { runId } = await runConversion(ctx, FILES);
    const list = (await afterConversionChecklist(ctx))!;
    expect(list.runId).toBe(runId);
    expect([list.balancesAsOf, list.startsOn]).toEqual(['2024-03-31', '2024-04-01']);
    // No employees and no inventory items came over: payroll and inventory are left out.
    expect(list.steps.map((s) => [s.key, s.how, s.done])).toEqual([
      ['sign', 'auto', false],
      ['sales-tax', 'manual', false],
      ['bank', 'manual', false],
      ['closing-date', 'auto', false],
      ['backup', 'auto', false],
    ]);
    expect([list.done, list.total]).toEqual([0, 5]);
    const by = Object.fromEntries(list.steps.map((s) => [s.key, s]));
    expect(by.sign.href).toBe(`/reports/conversion-report-card?id=${runId}`);
    expect(by.bank.title).toBe('Bring in bank activity from Apr 1, 2024');
    expect(by.bank.detail).toMatch(/Leave out anything dated Mar 31, 2024 or earlier/);
    expect(by['closing-date'].title).toBe('Set the closing date to Mar 31, 2024');
  });

  it('payroll and inventory are asked for when employees and inventory items came over', async () => {
    const ctx = await newCompany();
    const lists = [
      sampleListsIif().trimEnd(),
      '!EMP\tNAME',
      'EMP\tLee, Pat',
      'EMP\tReyes, Dana',
      '!INVITEM\tNAME\tINVITEMTYPE\tACCNT\tASSETACCNT\tCOGSACCNT',
      'INVITEM\tWidget\tINVENTORY\tSales:Product Sales\tInventory Asset\tCost of Goods Sold',
      '',
    ].join('\n');
    await runConversion(ctx, FILES.map((f) => (f.name === 'Lists.IIF' ? { ...f, bytes: enc(lists) } : f)));
    const list = (await afterConversionChecklist(ctx))!;
    expect(list.steps.map((s) => s.key)).toEqual(['sign', 'sales-tax', 'payroll', 'inventory', 'bank', 'closing-date', 'backup']);
    expect(list.steps.find((s) => s.key === 'payroll')!.detail).toMatch(/^Your 2 employees came over\./);
  });

  it('the signature and the closing date tick themselves; the person ticks the rest', async () => {
    const ctx = await newCompany();
    const { runId } = await runConversion(ctx, FILES);
    const done = async () => (await afterConversionChecklist(ctx, runId!))!.steps.filter((s) => s.done).map((s) => s.key);

    await signOffConversionRun(ctx, runId!, 'Dana Reyes');
    expect(await done()).toEqual(['sign']);

    // A closing date before the converted day does not cover it; that day or later does.
    await setClosingDate(ctx, { closingDate: '2024-02-29' });
    expect(await done()).toEqual(['sign']);
    await setClosingDate(ctx, { closingDate: '2024-03-31' });
    expect(await done()).toEqual(['sign', 'closing-date']);

    const ticked = await tickConversionChecklist(ctx, runId!, 'sales-tax', true);
    expect(ticked.steps.filter((s) => s.done).map((s) => s.key)).toEqual(['sign', 'sales-tax', 'closing-date']);
    expect([ticked.done, ticked.total]).toEqual([3, 5]);
    await tickConversionChecklist(ctx, runId!, 'bank', true);
    expect(await done()).toEqual(['sign', 'sales-tax', 'bank', 'closing-date']);
    // Unticking one leaves the other, and the closing date the company already had.
    await tickConversionChecklist(ctx, runId!, 'sales-tax', false);
    expect(await done()).toEqual(['sign', 'bank', 'closing-date']);
    const [row] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
    expect(row.settings?.closingDate).toBe('2024-03-31');

    // A step Ironbooks ticks itself cannot be ticked by hand, nor one that does not exist.
    for (const key of ['sign', 'closing-date', 'backup', 'nonsense']) {
      const err = await tickConversionChecklist(ctx, runId!, key, true).catch((e: unknown) => e);
      expect([key, (err as ServiceError).code]).toEqual([key, 'VALIDATION']);
    }
  });

  it("another company cannot read or tick this company's list", async () => {
    const ctx = await newCompany();
    const { runId } = await runConversion(ctx, FILES);
    const other = await newCompany();
    expect(await afterConversionChecklist(other)).toBeNull();
    await expect(afterConversionChecklist(other, runId!)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(tickConversionChecklist(other, runId!, 'bank', true)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await afterConversionChecklist(ctx, runId!))!.done).toBe(0);
  });
});
