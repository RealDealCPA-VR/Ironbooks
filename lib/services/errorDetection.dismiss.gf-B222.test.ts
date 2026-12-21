/**
 * Gap audit F30-06 (follow-up B222): a possible error dismissed as not a problem
 * (llmCorrector.ts dismissDetection) must not come back as a new finding on the next Run Checks.
 * Before, detectErrors skipped only unresolved findings, so the same false finding was raised
 * again every scan. A finding resolved by an applied fix is not affected: if the problem is still
 * there, it is found again.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, errorCorrections, errorDetections, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createManualEntry } from './journal';
import { detectErrors, type DetectionRow } from './errorDetection';
import { analyzeError, applyCorrection, dismissDetection } from './llmCorrector';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B222-errscan');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
const D = (s: string) => new Date(`${s}T12:00:00Z`);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b222-errscan@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B222 Scan Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR).catch(() => undefined);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* best effort (Windows) */
  }
});

const entry = (date: string, description: string, amount: string) =>
  createManualEntry(ctx, {
    date: D(date),
    description,
    lines: [
      { accountId: acct['6300'], debit: amount },
      { accountId: acct['1000'], credit: amount },
    ],
  });

/**
 * A posted entry with a blank description. The General Journal refuses one, so it is written
 * directly, as an import or an old file could have it (the same way errorDetection.review5 does).
 */
let nextNumber = 99_201;
const blankEntry = (date: string, amount: string) =>
  db.transaction(async (tx) => {
    const [e] = await tx
      .insert(journalEntries)
      .values({ companyId: ctx.companyId, entryNumber: nextNumber++, date: D(date), description: '  ', status: 'posted', createdBy: ctx.userId! })
      .returning();
    await tx.insert(journalEntryLines).values([
      { journalEntryId: e.id, accountId: acct['6300'], debit: amount, credit: null },
      { journalEntryId: e.id, accountId: acct['1000'], debit: null, credit: amount },
    ]);
    return e;
  });

const findingsOn = async (entryId: string, errorType: DetectionRow['errorType']) =>
  db
    .select()
    .from(errorDetections)
    .where(and(eq(errorDetections.companyId, ctx.companyId), eq(errorDetections.journalEntryId, entryId), eq(errorDetections.errorType, errorType)));

describe('a dismissed finding stays dismissed', () => {
  it('Run Checks does not raise a finding again once it was dismissed as not a problem', async () => {
    const a = await entry('2026-06-01', 'Two separate orders', '120.00');
    const b = await entry('2026-06-01', 'Two separate orders', '120.00');

    const first = (await detectErrors(ctx)).filter((d) => d.errorType === 'duplicate');
    expect(first.map((d) => d.journalEntryId).sort()).toEqual([a.id, b.id].sort());

    // Both copies are dismissed: they are two real orders that only look alike.
    for (const d of first) await dismissDetection(ctx, d.id, { reason: 'Two real orders' });

    const again = await detectErrors(ctx);
    expect(again.filter((d) => d.journalEntryId === a.id || d.journalEntryId === b.id)).toEqual([]);
    expect(await findingsOn(a.id, 'duplicate')).toHaveLength(1);
    expect(await findingsOn(b.id, 'duplicate')).toHaveLength(1);

    // A third copy is new: it is found, and so is nothing else on the two dismissed entries.
    const c = await entry('2026-06-01', 'Two separate orders', '120.00');
    const third = (await detectErrors(ctx)).filter((d) => d.errorType === 'duplicate');
    expect(third.map((d) => d.journalEntryId)).toEqual([c.id]);
  });

  it('a dismissal covers only its own kind of finding and its own entry', async () => {
    const blank = await blankEntry('2026-07-01', '15.00');
    const twin = await blankEntry('2026-07-01', '15.00');
    const found = await detectErrors(ctx);
    const missing = found.find((d) => d.journalEntryId === blank.id && d.errorType === 'missing_field');
    expect(missing).toBeDefined();
    expect(found.some((d) => d.journalEntryId === blank.id && d.errorType === 'duplicate')).toBe(true);

    await dismissDetection(ctx, missing!.id);
    await detectErrors(ctx);
    // The blank description stays dismissed; the duplicate finding on the same entry is separate,
    // and the twin's own blank description is still a finding.
    expect(await findingsOn(blank.id, 'missing_field')).toHaveLength(1);
    expect(await findingsOn(blank.id, 'duplicate')).toHaveLength(1);
    expect(await findingsOn(twin.id, 'missing_field')).toHaveLength(1);
    const [twinOpen] = await findingsOn(twin.id, 'missing_field');
    expect(twinOpen.resolvedAt).toBeNull();
  });

  it('a finding resolved by a fix (not dismissed) is found again when the problem is still there', async () => {
    const blank = await blankEntry('2026-08-01', '22.00');
    const [missing] = (await detectErrors(ctx)).filter((d) => d.journalEntryId === blank.id && d.errorType === 'missing_field');
    expect(missing).toBeDefined();
    // "Mark as fixed" (the rules-based suggestion has no correcting entry for a blank memo).
    const s = await analyzeError(ctx, missing.id);
    await applyCorrection(ctx, s.id, { approved: Boolean((s.correctionData as { entry?: unknown } | null)?.entry) });
    const [resolved] = await db.select().from(errorDetections).where(eq(errorDetections.id, missing.id));
    expect(resolved.resolvedAt).not.toBeNull();

    // The memo is still blank, so the next scan raises it again.
    const again = (await detectErrors(ctx)).filter((d) => d.journalEntryId === blank.id && d.errorType === 'missing_field');
    expect(again).toHaveLength(1);
  });

  it("a model's suggestion that names its action 'dismiss', once applied, is a fix, not a dismissal", async () => {
    const blank = await blankEntry('2026-09-01', '31.00');
    const [missing] = (await detectErrors(ctx)).filter((d) => d.journalEntryId === blank.id && d.errorType === 'missing_field');
    expect(missing).toBeDefined();
    // What analyzeError stores when the model answers with action 'dismiss' (the action is free
    // text), after the person applied it with "Mark as fixed".
    await db.insert(errorCorrections).values({
      errorDetectionId: missing.id,
      suggestedBy: 'llm',
      correctionType: 'dismiss',
      correctionData: { action: 'dismiss', changes: { steps: [] }, reasoning: 'Looks fine.' },
      status: 'applied',
      appliedAt: new Date(),
    });
    await db.update(errorDetections).set({ resolvedAt: new Date() }).where(eq(errorDetections.id, missing.id));

    // The memo is still blank, so the next scan raises it again.
    const again = (await detectErrors(ctx)).filter((d) => d.journalEntryId === blank.id && d.errorType === 'missing_field');
    expect(again).toHaveLength(1);
  });
});
