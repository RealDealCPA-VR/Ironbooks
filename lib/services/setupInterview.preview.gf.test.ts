/**
 * Gap fix B031 (F02-11): the setup interview's review step shows what Finish will save.
 *
 * The review summary was built in the browser (buildSetupPlan) while applySetupInterview, on a
 * re-run, keeps default terms and the purchase order switch as set in Preferences since. The
 * server now answers the review (previewSetupInterview, POST with preview: true) from the same
 * plan Finish applies, and saves nothing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany, getCompany, updateCompany } from './company';
import { applySetupInterview, previewSetupInterview, type SetupInterviewInput } from './setupInterview';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { POST } from '@/app/api/company/setup-interview/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B031-setup-preview');
let db: DB;

const answers: SetupInterviewInput = {
  businessType: 'construction',
  entityType: 's_corp',
  fiscalYearStartMonth: 1,
  taxYearStartMonth: 1,
  startDate: '2026-01-01',
  reportBasis: 'accrual',
  salesTax: false,
  inventory: true,
  employees: false,
  currency: 'USD',
  company: { name: 'Preview Builders' },
};

const settingsNow = async () => ((await getCompany(ctx))?.settings ?? {}) as Record<string, unknown>;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b031-setup@test.local', name: 'GF', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Preview Builders', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* best effort */
  }
});

describe('setup interview review = what Finish saves (gap fix B031)', () => {
  it('first run: the preview is the plan, and nothing is saved', async () => {
    const before = await settingsNow();
    const p = await previewSetupInterview(ctx, answers);
    expect(p.summary).toContain('Purchase orders: on');
    expect(p.summary.some((r) => r.includes('kept as set in Preferences'))).toBe(false);
    expect(p.accounts.length).toBeGreaterThan(0);
    expect(await settingsNow()).toEqual(before);
  });

  it('re-run: the preview says the default terms and purchase orders are kept, like Finish does', async () => {
    await applySetupInterview(ctx, answers);
    await updateCompany(ctx, { settings: { defaultCustomerTerms: 'net_15', defaultVendorTerms: 'net_60', purchaseOrdersEnabled: false } });
    const before = await settingsNow();

    const p = await previewSetupInterview(ctx, answers);
    expect(p.summary).toContain('Purchase orders: off (kept as set in Preferences)');
    expect(p.summary).toContain('Default payment terms: kept as set in Preferences');
    expect(p.accounts).toEqual([]); // the chart is already there
    expect(await settingsNow()).toEqual(before);

    // The route: preview: true answers the same and saves nothing.
    const res = await POST(
      new NextRequest(new URL('/api/company/setup-interview', 'http://localhost'), {
        method: 'POST',
        body: JSON.stringify({ ...answers, preview: true }),
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary).toEqual(p.summary);
    expect(await settingsNow()).toEqual(before);

    // Finish saves exactly what the preview listed.
    const done = await applySetupInterview(ctx, answers);
    expect(done.plan.summary).toEqual(p.summary);
    const s = await settingsNow();
    expect([s.defaultCustomerTerms, s.defaultVendorTerms, s.purchaseOrdersEnabled]).toEqual(['net_15', 'net_60', false]);
  });
});
