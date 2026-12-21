/**
 * Gap audit F54-02 (batch B225): the bank feed's AI auto-apply had no preview and no records limit.
 *  - previewAutoApplyBankSuggestions lists what auto-apply would post, each line tried through the
 *    same categorize call and rolled back: nothing is saved, and a line the real run would refuse
 *    is listed as skipped with the same reason;
 *  - bankTransactionIds limits auto-apply (and its preview) to the lines named, and a named line it
 *    leaves says why;
 *  - auto-apply reads only the auto-apply switch and threshold, never the AI servers (loadSettings
 *    looks every *.ts.net server address up in DNS).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, aiAutoApplied, auditLogs, bankAccounts, bankTransactions, journalEntries, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany, setClosingDate } from './company';
import { categorize } from './bankCategorize';
import { updateSettings } from './aiSettings';
import {
  autoApplyBankSuggestions,
  previewAutoApplyBankSuggestions,
  retrainModel,
  suggestBankCategories,
} from './aiCategorizer';

const calls = vi.hoisted(() => ({ loadSettings: 0 }));
vi.mock('./aiSettings', async (orig) => {
  const real = await orig<typeof import('./aiSettings')>();
  return {
    ...real,
    loadSettings: async (...args: Parameters<typeof real.loadSettings>) => {
      calls.loadSettings += 1;
      return real.loadSettings(...args);
    },
  };
});

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B225-auto-apply');
let db: DB;
let ctx: ServiceContext;
let bankId: string;
let fuelId: string;
let historyLineId: string;
let seq = 0;

async function line(date: string, amount: string, description = 'SHELL OIL 57444') {
  seq += 1;
  const [row] = await db
    .insert(bankTransactions)
    .values({ companyId: ctx.companyId, bankAccountId: bankId, date: new Date(`${date}T12:00:00Z`), description, amount, fitId: `gf-b225-${seq}` })
    .returning();
  return row.id;
}

/** What a preview must leave as it was. */
async function footprint() {
  const [entries, posted, audits, waiting] = await Promise.all([
    db.select({ id: journalEntries.id }).from(journalEntries).where(eq(journalEntries.companyId, ctx.companyId)),
    db.select({ id: aiAutoApplied.id }).from(aiAutoApplied).where(eq(aiAutoApplied.companyId, ctx.companyId)),
    db.select({ id: auditLogs.id }).from(auditLogs).where(eq(auditLogs.companyId, ctx.companyId)),
    db
      .select({ id: bankTransactions.id })
      .from(bankTransactions)
      .where(and(eq(bankTransactions.bankAccountId, bankId), eq(bankTransactions.matched, false))),
  ]);
  return { entries: entries.length, posted: posted.length, audits: audits.length, waiting: waiting.length };
}

async function isWaiting(id: string) {
  const [row] = await db.select({ matched: bankTransactions.matched }).from(bankTransactions).where(eq(bankTransactions.id, id));
  return row.matched === false;
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [owner] = await db.insert(users).values({ email: 'gf-b225-auto@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B225 Auto-apply Co', ownerId: owner.id });
  ctx = { db, companyId: company.id, userId: owner.id, role: 'owner' };
  const all = await db.select().from(accounts).where(eq(accounts.companyId, company.id));
  const checkingId = all.find((a) => a.subtype === 'checking')!.id;
  fuelId = all.find((a) => a.type === 'expense' && /fuel|auto|car|travel/i.test(a.name))?.id ?? all.find((a) => a.type === 'expense')!.id;
  bankId = (await db.insert(bankAccounts).values({ companyId: company.id, accountId: checkingId, bankName: 'Bank', accountNumber: '9' }).returning())[0].id;
  // History: the person categorized SHELL OIL as fuel 30 times, so the model is sure of it.
  for (let i = 0; i < 30; i++) {
    const id = await line(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, `-${(30 + i).toFixed(2)}`);
    await categorize(ctx, { bankTransactionId: id, accountId: fuelId });
    historyLineId = id;
  }
  await retrainModel(ctx);
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold PGlite files briefly; the next run wipes the dir first. */
  }
});

describe('auto-apply preview', () => {
  it('lists what auto-apply would post and saves nothing; the real run then posts exactly that', async () => {
    const a = await line('2026-03-05', '-41.37');
    const b = await line('2026-03-07', '-43.19');
    const before = await footprint();
    const preview = await previewAutoApplyBankSuggestions(ctx, bankId);
    expect(preview.preview).toBe(true);
    expect(preview.wouldApply.map((w) => w.bankTransactionId).sort()).toEqual([a, b].sort());
    const wa = preview.wouldApply.find((w) => w.bankTransactionId === a)!;
    expect(wa).toMatchObject({ accountId: fuelId, amount: '-41.37', description: 'SHELL OIL 57444' });
    expect(wa.confidence).toBeGreaterThan(0.9);
    // Nothing posted, logged or audited; both lines still wait for review.
    expect(await footprint()).toEqual(before);
    expect((await isWaiting(a)) && (await isWaiting(b))).toBe(true);

    const real = await autoApplyBankSuggestions(ctx, bankId);
    expect(real.applied.map((x) => x.bankTransactionId).sort()).toEqual(preview.wouldApply.map((w) => w.bankTransactionId).sort());
    expect(real.applied.every((x) => x.accountId === fuelId)).toBe(true);
  });

  it('a line the real run would refuse is skipped in the preview with the same reason', async () => {
    const old = await line('2026-01-29', '-47.61');
    await setClosingDate(ctx, { closingDate: '2026-01-31' });
    try {
      const preview = await previewAutoApplyBankSuggestions(ctx, bankId, { bankTransactionIds: [old] });
      expect(preview.wouldApply).toEqual([]);
      const said = preview.skipped.find((s) => s.bankTransactionId === old)?.reason;
      // The posting service's refusal, not one of the safety checks made before posting.
      expect(said).toMatch(/clos/i);
      const real = await autoApplyBankSuggestions(ctx, bankId, { bankTransactionIds: [old] });
      expect(real.applied).toEqual([]);
      expect(real.skipped.find((s) => s.bankTransactionId === old)?.reason).toBe(said);
      expect(await isWaiting(old)).toBe(true);
    } finally {
      await setClosingDate(ctx, { closingDate: null, password: null });
    }
  });
});

describe('auto-apply limited to the lines named', () => {
  it('posts only the named lines; a named line it cannot post says why; the rest wait', async () => {
    const c = await line('2026-03-10', '-44.83');
    const d = await line('2026-03-11', '-46.21');
    const stranger = randomUUID();
    const r = await autoApplyBankSuggestions(ctx, bankId, { bankTransactionIds: [c, stranger, historyLineId] });
    expect(r.applied.map((x) => x.bankTransactionId)).toEqual([c]);
    expect(r.skipped.find((s) => s.bankTransactionId === stranger)?.reason).toBe('Not a line waiting for review in this bank account.');
    expect(r.skipped.find((s) => s.bankTransactionId === historyLineId)?.reason).toBe('Not a line waiting for review in this bank account.');
    expect(await isWaiting(d)).toBe(true);

    // The preview takes the same list.
    const preview = await previewAutoApplyBankSuggestions(ctx, bankId, { bankTransactionIds: [d] });
    expect(preview.wouldApply.map((w) => w.bankTransactionId)).toEqual([d]);
    // An empty list posts nothing (never "every line").
    expect(await autoApplyBankSuggestions(ctx, bankId, { bankTransactionIds: [] })).toEqual({ applied: [], skipped: [], bankTransactionIds: [] });
    expect(await isWaiting(d)).toBe(true);
    const posted = await db.select().from(aiAutoApplied).where(inArray(aiAutoApplied.bankTransactionId, [c, d]));
    expect(posted.map((p) => p.bankTransactionId)).toEqual([c]);
  });
});

describe('auto-apply reads no AI server', () => {
  it('auto-apply and its preview read only the auto-apply settings; the suggestions list still loads them all', async () => {
    await line('2026-03-15', '-48.07');
    calls.loadSettings = 0;
    await previewAutoApplyBankSuggestions(ctx, bankId);
    const r = await autoApplyBankSuggestions(ctx, bankId);
    expect(r.applied.length).toBeGreaterThan(0);
    expect(calls.loadSettings).toBe(0);
    await suggestBankCategories(ctx, bankId);
    expect(calls.loadSettings).toBeGreaterThan(0);
  });

  it('turned off: the preview is refused as auto-apply is', async () => {
    await updateSettings(ctx, { autoApplyEnabled: false });
    try {
      await expect(previewAutoApplyBankSuggestions(ctx, bankId)).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(autoApplyBankSuggestions(ctx, bankId)).rejects.toMatchObject({ code: 'VALIDATION' });
    } finally {
      await updateSettings(ctx, { autoApplyEnabled: true });
    }
  });
});
