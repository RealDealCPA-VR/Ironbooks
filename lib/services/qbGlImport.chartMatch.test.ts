/**
 * General Ledger import onto a chart that is already in the file (the client's own chart,
 * imported first): numbered accounts land on their chart account without asking, whether QB
 * printed '42155 · Payroll' or '42155 Payroll', and even when the number alone would make the GL
 * guess a different type (4xxxx reads as Income). The chart's type wins and the proof still ties.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, companies, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { previewGlImport, runGlImport, suggestMatch, type ExistingAccount } from './qbGlImport';
import { SAMPLE_GL, glCsv, upload, type GlFixture } from '@/test/fixtures/qbGlFixtures';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-qbgl-chartmatch');

let db: DB;
let userId: string;

async function newCompany(name: string): Promise<ServiceContext> {
  const [company] = await db.insert(companies).values({ name, ownerId: userId }).returning();
  return { db, companyId: company.id, userId };
}

/** SAMPLE_GL with '66000 Payroll Expenses' renumbered 42155 and renamed. */
function renumbered(name: string): GlFixture {
  const fx: GlFixture = JSON.parse(JSON.stringify(SAMPLE_GL));
  for (const a of fx.accounts) {
    if (a.number === '66000') {
      a.number = '42155';
      a.name = name;
    }
  }
  for (const t of fx.txns) for (const l of t.lines) if (l.acct === '66000') l.acct = '42155';
  return fx;
}

describe('GL import matches the chart already in the file', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db
      .insert(users)
      .values({ email: 'qbgl-chart@test.local', name: 'Chart', passwordHash: 'x' })
      .returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("'42155 · Payroll' lands on chart account 42155 Payroll (an expense) without a check", async () => {
    const ctx = await newCompany('Numbered Co');
    const payroll = await createAccount(ctx, { code: '42155', name: 'Payroll', type: 'expense', subtype: 'payroll' });
    const file = upload('General Ledger.csv', glCsv(renumbered('Payroll')));
    const preview = await previewGlImport(ctx, { file });
    expect(preview.errors).toEqual([]);
    const a = preview.accounts.find((x) => x.number === '42155')!;
    expect(a.mapTo).toBe(payroll.id);
    expect(a.match?.reason).toBe('same number and name');
    expect(a.qbType).toBe('Expense');
    expect(a.confidence).toBe('exact');
    expect(a.typeReason).toMatch(/chart of accounts/i);
    expect(preview.warnings.join(' ')).not.toMatch(/42155.*which is a/);

    const r = await runGlImport(ctx, { file });
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    const dup = await db.select().from(accounts).where(eq(accounts.companyId, ctx.companyId));
    expect(dup.filter((x) => x.code === '42155')).toHaveLength(1);
  });

  it("'42155 Payroll' (number typed into the name, no '·') still lands on 42155 Payroll", async () => {
    const ctx = await newCompany('Plain Space Co');
    const payroll = await createAccount(ctx, { code: '42155', name: 'Payroll', type: 'expense', subtype: 'payroll' });
    const fx = renumbered('Payroll');
    // Every other account printed without numbers; this one carries its number in the name.
    fx.accounts.find((x) => x.number === '42155')!.name = '42155 Payroll';
    const file = upload('General Ledger.csv', glCsv(fx, { numbers: false }));
    const preview = await previewGlImport(ctx, { file });
    expect(preview.errors).toEqual([]);
    const a = preview.accounts.find((x) => x.name === '42155 Payroll')!;
    expect(a.mapTo).toBe(payroll.id);
    expect(a.confidence).toBe('exact');
    const r = await runGlImport(ctx, { file });
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
  });

  it('a number alone never pulls an account onto a differently named one', async () => {
    const ctx = await newCompany('Starter Co');
    await createAccount(ctx, { code: '62000', name: 'Advertising', type: 'expense', subtype: 'operating_expenses' });
    const file = upload('General Ledger.csv', glCsv(SAMPLE_GL));
    const preview = await previewGlImport(ctx, { file });
    const rent = preview.accounts.find((x) => x.number === '62000')!;
    expect(rent.mapTo).toBe('new');
  });

  // G1-2 regressions: Unicode-aware nameKey and never matching empty keys ('' === '').
  it('G1-2: suggestMatch distinguishes non-Latin names (Japanese, Cyrillic, accented), avoids merging distinct accounts, and never matches empty keys', () => {
    const existing: ExistingAccount[] = [
      { id: 'jp-cash', code: 'QB-1', name: '現金', type: 'asset', subtype: 'checking', parentId: null },
      { id: 'ru-cash1', code: 'QB-2', name: 'Касса 1', type: 'asset', subtype: 'checking', parentId: null },
      { id: 'ru-bank1', code: 'QB-3', name: 'Банк 1', type: 'asset', subtype: 'checking', parentId: null },
      { id: 'fr-cafe', code: '6100', name: 'Café & Résumé', type: 'expense', subtype: 'operating_expenses', parentId: null },
      { id: 'punct', code: '9999', name: '---', type: 'expense', subtype: 'operating_expenses', parentId: null },
    ];
    // Exact Japanese match succeeds; a DIFFERENT Japanese asset does NOT merge into 現金!
    expect(suggestMatch({ name: '現金', fullName: '現金' }, 'asset', existing)?.accountId).toBe('jp-cash');
    expect(suggestMatch({ name: '普通預金', fullName: '普通預金' }, 'asset', existing)).toBeNull();
    // Cyrillic names with identical digits do NOT collide on '1'.
    expect(suggestMatch({ name: 'Касса 1', fullName: 'Касса 1' }, 'asset', existing)?.accountId).toBe('ru-cash1');
    expect(suggestMatch({ name: 'Банк 1', fullName: 'Банк 1' }, 'asset', existing)?.accountId).toBe('ru-bank1');
    // NFKC normalizes fullwidth digits/ampersands and preserves accented letters.
    expect(suggestMatch({ number: '6100', name: 'Café ＆ Résumé', fullName: 'Café ＆ Résumé' }, 'expense', existing)?.accountId).toBe('fr-cafe');
    // Empty nameKey (punctuation-only names) NEVER matches '' === ''.
    expect(suggestMatch({ name: '***', fullName: '***' }, 'expense', existing)).toBeNull();
    expect(suggestMatch({ name: '---', fullName: '---' }, 'expense', existing)).toBeNull();
  });

  it('G1-2: two-period GL import with unnumbered non-Latin accounts matches every account cleanly without duplicating or doubling balances', async () => {
    const ctx = await newCompany('Unicode GL Co');
    const jan: GlFixture = {
      company: 'Unicode GL Co',
      periodLabel: 'January 1 through January 31, 2026',
      accounts: [
        { number: '101', name: '現金', type: 'Bank', begin: '1000.00' },
        { number: '102', name: '普通預金', type: 'Bank', begin: '2000.00' },
        { number: '301', name: '資本金', type: 'Equity', begin: '-2500.00' },
        { number: '302', name: '利益剰余金', type: 'Equity', begin: '-500.00' },
        { number: '401', name: '売上高', type: 'Income', begin: '0.00' },
        { number: '402', name: '雑収入', type: 'Income', begin: '0.00' },
        { number: '601', name: '旅費交通費', type: 'Expense', begin: '0.00' },
        { number: '602', name: '消耗品費', type: 'Expense', begin: '0.00' },
      ],
      txns: [
        {
          date: '01/15/2026',
          type: 'Deposit',
          num: '101',
          name: 'Client A',
          memo: 'Jan sales',
          lines: [
            { acct: '101', amount: '500.00' },
            { acct: '401', amount: '-500.00' },
          ],
        },
        {
          date: '01/20/2026',
          type: 'Check',
          num: '102',
          name: 'Vendor A',
          memo: 'Jan supplies',
          lines: [
            { acct: '602', amount: '200.00' },
            { acct: '102', amount: '-200.00' },
          ],
        },
      ],
    };
    const feb: GlFixture = {
      company: 'Unicode GL Co',
      periodLabel: 'February 1 through February 28, 2026',
      accounts: [
        { number: '101', name: '現金', type: 'Bank', begin: '1500.00' },
        { number: '102', name: '普通預金', type: 'Bank', begin: '1800.00' },
        { number: '301', name: '資本金', type: 'Equity', begin: '-2500.00' },
        { number: '302', name: '利益剰余金', type: 'Equity', begin: '-500.00' },
        { number: '401', name: '売上高', type: 'Income', begin: '-500.00' },
        { number: '402', name: '雑収入', type: 'Income', begin: '0.00' },
        { number: '601', name: '旅費交通費', type: 'Expense', begin: '0.00' },
        { number: '602', name: '消耗品費', type: 'Expense', begin: '200.00' },
      ],
      txns: [
        {
          date: '02/10/2026',
          type: 'Deposit',
          num: '201',
          name: 'Client B',
          memo: 'Feb misc',
          lines: [
            { acct: '102', amount: '300.00' },
            { acct: '402', amount: '-300.00' },
          ],
        },
        {
          date: '02/18/2026',
          type: 'Check',
          num: '202',
          name: 'Vendor B',
          memo: 'Feb travel',
          lines: [
            { acct: '601', amount: '100.00' },
            { acct: '101', amount: '-100.00' },
          ],
        },
      ],
    };
    const janFile = upload('GL-Jan.csv', glCsv(jan, { numbers: false }));
    const janPreview = await previewGlImport(ctx, { file: janFile });
    const typeOverrides = Object.fromEntries(
      janPreview.accounts.map((a) => {
        const fx = jan.accounts.find((x) => x.name === a.name)!;
        return [a.key, { qbType: fx.type }];
      }),
    );
    const r1 = await runGlImport(ctx, {
      file: janFile,
      accounts: typeOverrides,
    });
    expect(r1.ok).toBe(true);
    expect(r1.proof.allMatch).toBe(true);
    expect(r1.counts.accountsCreated).toBe(8);

    const febFile = upload('GL-Feb.csv', glCsv(feb, { numbers: false }));
    const preview2 = await previewGlImport(ctx, { file: febFile });
    expect(preview2.accounts.every((a) => a.mapTo !== 'new')).toBe(true);
    expect(new Set(preview2.accounts.map((a) => a.mapTo)).size).toBe(8);

    const r2 = await runGlImport(ctx, { file: febFile });
    expect(r2.ok).toBe(true);
    expect(r2.proof.allMatch).toBe(true);
    expect(r2.counts.accountsCreated).toBe(0);
    expect(r2.counts.accountsMapped).toBe(8);
    expect(r2.counts.openingEntryPosted).toBe(false);
    const allAccts = await db.select().from(accounts).where(eq(accounts.companyId, ctx.companyId));
    expect(allAccts.filter((a) => a.name === '現金')).toHaveLength(1);
    expect(allAccts.filter((a) => a.name === '普通預金')).toHaveLength(1);
  });
});
