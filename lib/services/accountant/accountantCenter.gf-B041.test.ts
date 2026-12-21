/**
 * Gap audit B041: the Accountant Center summary carries each memorized report's saved settings,
 * so its link can open the report as it was memorized (app/accountant/page.tsx builds the link
 * with memorizedReportHref, like the Memorized Report List).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { memorizedReports, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { accountantCenterSummary } from './accountantCenter';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B041-center');
let db: DB;
let ctx: ServiceContext;

describe('Accountant Center memorized reports', () => {
  beforeAll(async () => {
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b041@test.local', name: 'Accountant', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'B041 Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    // Rows as each kind is stored: a standard report ({ params, display }), a Report Builder
    // report (its own config), and an older standard row whose settings sit at the top level.
    await db.insert(memorizedReports).values([
      {
        companyId: company.id,
        name: 'Monthly P&L',
        reportType: 'profit-loss',
        config: { params: { dates: 'this_month', basis: 'cash', compare: true, ignored: { nested: 1 } }, display: { title: 'P&L' } },
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
      {
        companyId: company.id,
        name: 'Builder report',
        reportType: 'custom',
        config: { columns: ['date', 'amount'], from: '2026-01-01' },
        createdAt: new Date('2026-01-02T00:00:00Z'),
      },
      {
        companyId: company.id,
        name: 'Old AJE',
        reportType: 'adjusting-journal-entries',
        config: { from: '2026-01-01', to: '2026-12-31', display: { title: 'x' } },
        createdAt: new Date('2026-01-03T00:00:00Z'),
      },
    ]);
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('returns each report with the settings its link needs', async () => {
    const s = await accountantCenterSummary(ctx);
    expect(s.memorizedReports).toEqual([
      { id: expect.any(String), name: 'Old AJE', reportType: 'adjusting-journal-entries', params: { from: '2026-01-01', to: '2026-12-31' } },
      { id: expect.any(String), name: 'Builder report', reportType: 'custom', params: {} },
      { id: expect.any(String), name: 'Monthly P&L', reportType: 'profit-loss', params: { dates: 'this_month', basis: 'cash', compare: 'true' } },
    ]);
  });
});
