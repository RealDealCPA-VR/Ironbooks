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
import { previewGlImport, runGlImport } from './qbGlImport';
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
});
