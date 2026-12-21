/**
 * Gap audit batch B081, F32-05: a memorized report's display options (config.display: number
 * format, collapsed rows, hidden columns, custom title and subtitle) went in unchecked
 * (`config: z.record(z.unknown())`), though the report screen and every scheduled or batch run read
 * them. reportDisplaySchema now checks them when a report is memorized or changed, and a run of a
 * report saved before that no longer fails on a title that is not text.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { memorizeReportSchema, updateMemorizedReportSchema } from '@/lib/validation/reports';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { runMemorizedReport, saveMemorizedReport } from './memorizedReports';

/** The config the report screen's Memorize sends (app/reports/_components/StdReportView.tsx). */
const SCREEN_CONFIG = {
  params: { asOf: '2026-01-31', basis: 'accrual' },
  display: {
    numberFormat: { negative: 'parens', thousands: true, divideBy1000: false },
    collapsed: false,
    hiddenColumns: ['debit'],
    title: 'January trial balance',
    subtitle: 'For the board',
  },
};

describe('memorizing a report checks its display options', () => {
  it('takes what the report screen saves, and keeps the report settings as sent', () => {
    const parsed = memorizeReportSchema.safeParse({ name: 'Month TB', reportType: 'trial-balance', config: SCREEN_CONFIG });
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data!.config).toEqual(SCREEN_CONFIG);
    const changed = updateMemorizedReportSchema.safeParse({ config: SCREEN_CONFIG });
    expect(changed.success).toBe(true);
    expect(changed.data!.config).toEqual(SCREEN_CONFIG);
  });

  it('takes a report with no display options, and a report builder config, unchanged', () => {
    for (const config of [{ params: { from: '2026-01-01' } }, { from: '2026-01-01', to: '2026-03-31', groupBy: 'account', accountTypes: ['expense'] }, {}]) {
      const parsed = memorizeReportSchema.safeParse({ name: 'R', reportType: 'custom', config });
      expect(parsed.success).toBe(true);
      expect(parsed.data!.config).toEqual(config);
    }
    expect(memorizeReportSchema.parse({ name: 'R', reportType: 'custom' }).config).toEqual({});
    expect(memorizeReportSchema.safeParse({ name: 'R', reportType: 'custom', config: { display: null } }).success).toBe(true);
  });

  it('takes many hidden columns (a column per class, job or employee)', () => {
    const hiddenColumns = Array.from({ length: 300 }, (_, i) => `e${i}`);
    expect(memorizeReportSchema.safeParse({ name: 'R', reportType: 'payroll-summary', config: { display: { hiddenColumns } } }).success).toBe(true);
  });

  it('drops display keys it does not know', () => {
    const parsed = memorizeReportSchema.parse({ name: 'R', reportType: 'trial-balance', config: { display: { collapsed: true, fontSize: 40 } } });
    expect(parsed.config).toEqual({ display: { collapsed: true } });
  });

  it('refuses display options of the wrong kind, naming the field', () => {
    const bad: Array<[string, unknown]> = [
      ['title', 5],
      ['subtitle', { text: 'x' }],
      ['collapsed', 'yes'],
      ['hiddenColumns', 'debit'],
      ['hiddenColumns', [3]],
      ['numberFormat', 'parens'],
      ['title', 'x'.repeat(201)],
    ];
    for (const [field, value] of bad) {
      for (const schema of [memorizeReportSchema, updateMemorizedReportSchema]) {
        const parsed = schema.safeParse({ name: 'R', reportType: 'trial-balance', config: { params: {}, display: { [field]: value } } });
        expect(parsed.success, `${field}: ${JSON.stringify(value)}`).toBe(false);
        expect(parsed.error!.issues[0].path.slice(0, 3)).toEqual(['config', 'display', field]);
      }
    }
    expect(memorizeReportSchema.safeParse({ name: 'R', reportType: 'trial-balance', config: { display: 'collapsed' } }).success).toBe(false);
  });
});

describe('a report memorized before the check still runs', () => {
  const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B081-memdisplay');
  let db: DB;
  let ctx: ServiceContext;

  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b081@test.local', name: 'Pat Owner', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'Display Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('leaves out a title or subtitle that is not text instead of failing', async () => {
    // Saved straight through the service, as the routes let any config through before.
    const row = await saveMemorizedReport(ctx, {
      name: 'Old TB',
      reportType: 'trial-balance',
      config: { params: { asOf: '2026-01-31' }, display: { title: 5, subtitle: { x: 1 } } },
    });
    const report = await runMemorizedReport(ctx, row.id);
    expect(report.title).toBe('Old TB');
    expect(typeof report.subtitle).toBe('string');
  });

  it('still prints a text title and subtitle', async () => {
    const row = await saveMemorizedReport(ctx, {
      name: 'Named TB',
      reportType: 'trial-balance',
      config: { params: { asOf: '2026-01-31' }, display: { title: '  Board pack  ', subtitle: 'January' } },
    });
    const report = await runMemorizedReport(ctx, row.id);
    expect(report.title).toBe('Board pack');
    expect(report.subtitle).toBe('January');
  });
});
