/**
 * Gap audit F31-04, scheduled reports: the Print right of a report was asked for by nothing on the
 * schedule's way out. A schedule saves the report as a file and may email it, unattended, so a role
 * with View but not Print on a report (unticked in the role editor) could still take a copy of it
 * every day through Scheduled Reports. Each report a schedule runs now needs its Print right, by the
 * rule of the report toolbar's CSV and Print (lib/reports/exportRight.ts mayCopyReportInBrowser):
 *  - setting a schedule up, or adding its recipients, is refused at once;
 *  - "Run due reports now" by such a person skips the schedule and leaves it due;
 *  - the timer's run (the creator's access) leaves out each report the creator may not copy, with
 *    the reason, so the run is partial or failed.
 * Only a Print box the role editor shows can take a schedule away: a report whose activity has none
 * (Sales Tax Reports, Time) keeps its schedules, in every format, so no built-in role loses one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';

const sent: Array<{ to: string }> = [];
vi.mock('./email', async (orig) => ({
  ...(await orig<typeof import('./email')>()),
  sendMail: vi.fn(async (opts: { to: string }) => {
    sent.push(opts);
  }),
}));

import { closeDb, getDb, type DB } from '@/lib/db';
import { companyRoles, reportSchedules, userCompanies, userRoleAssignments, users } from '@/lib/db/schema';
import { BUILTIN_ROLES, canRef, unionRoles, type PermissionGrant } from '@/lib/permissions/model';
import { CATALOG_BY_KEY, reportActivity } from '@/lib/reports/catalog';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { resolveAccess } from './access';
import {
  SCHEDULE_CREATOR_NO_PRINT_MESSAGE,
  SCHEDULE_NO_PRINT_MESSAGE,
  createMemorizedGroup,
  createReportSchedule,
  listReportSchedules,
  runDueSchedules,
  saveMemorizedReport,
  updateReportSchedule,
} from './memorizedReports';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B211-schedprint');
let OUT: string;
let db: DB;
let owner: ServiceContext;
let tbId: string;
let apId: string;
let taxId: string;
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const SCHEDULES: PermissionGrant = { 'file_utilities.schedules': ['view', 'create', 'modify', 'delete'] };
const AGENT = { id: '00000000-0000-4000-8000-0000000000b2', name: 'Reports agent', mode: 'post' as const };

/** Someone holding a custom role of these rights (with Scheduled Reports), signed in. */
async function person(name: string, grant: PermissionGrant): Promise<{ ctx: ServiceContext; roleId: string }> {
  const [u] = await db.insert(users).values({ email: `${name.toLowerCase()}@gf-b211.test`, name, passwordHash: 'x' }).returning();
  await db.insert(userCompanies).values({ userId: u.id, companyId: owner.companyId, role: 'accountant' });
  const [r] = await db
    .insert(companyRoles)
    .values({ companyId: owner.companyId, name, permissions: { ...SCHEDULES, ...grant } as Record<string, string[]>, flags: {} })
    .returning();
  await db.insert(userRoleAssignments).values({ companyId: owner.companyId, userId: u.id, roleKey: r.id });
  const { access } = await resolveAccess(db, owner.companyId, u.id);
  return { ctx: { db, companyId: owner.companyId, userId: u.id, access }, roleId: r.id };
}

/** The same rights as a session would carry them (no person behind them). */
const custom = (grant: PermissionGrant) =>
  unionRoles([{ key: 'custom', name: 'Custom', description: '', builtin: false, permissions: { ...SCHEDULES, ...grant }, flags: {} }]);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'bka-gf-b211-'));
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@gf-b211.test', name: 'Pat Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Print Schedule Co', ownerId: u.id });
  owner = { db, companyId: company.id, userId: u.id };
  // An Accountant & Taxes report, a Vendors & Payables report, and a Sales Tax report (whose
  // activity has no Print box in the role editor).
  tbId = (await saveMemorizedReport(owner, { name: 'Month TB', reportType: 'trial-balance', config: { params: { asOf: '2026-01-31' } } })).id;
  apId = (await saveMemorizedReport(owner, { name: 'Bills due', reportType: 'ap-aging-summary', config: {} })).id;
  taxId = (await saveMemorizedReport(owner, { name: 'Tax owed', reportType: 'sales-tax-liability', config: {} })).id;
}, 180_000);

beforeEach(async () => {
  sent.length = 0;
  await db.delete(reportSchedules).where(eq(reportSchedules.companyId, owner.companyId));
});

afterAll(async () => {
  await closeDb(TEST_DIR).catch(() => undefined);
  for (const dir of [TEST_DIR, OUT]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows may hold PGlite files briefly */
    }
  }
});

describe('setting a schedule up needs the Print right of what it runs', () => {
  it('View without Print: refused, naming the report; with Print: saved', async () => {
    const viewer = { ...owner, access: custom({ 'reports_financial.accountant': ['view'] }) };
    await expect(createReportSchedule(viewer, { name: 'TB', memorizedReportId: tbId, frequency: 'monthly' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringMatching(/cannot print or export "Month TB"/),
    });
    await expect(
      createReportSchedule(viewer, { name: 'TB', memorizedReportId: tbId, frequency: 'monthly', format: 'xlsx', emailTo: 'cpa@x.com' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await db.select().from(reportSchedules).where(eq(reportSchedules.companyId, owner.companyId))).toEqual([]);

    const printer = { ...owner, access: custom({ 'reports_financial.accountant': ['view', 'print'] }) };
    const s = await createReportSchedule(printer, { name: 'TB', memorizedReportId: tbId, frequency: 'monthly', format: 'xlsx', emailTo: 'cpa@x.com' });
    expect(s.id).toBeTruthy();
  });

  it('a group: every report in it, and the refusal names the ones missing', async () => {
    const g = await createMemorizedGroup(owner, { name: 'Month end pack' });
    await saveMemorizedReport(owner, { name: 'Pack TB', reportType: 'trial-balance', groupId: g.id, config: {} });
    await saveMemorizedReport(owner, { name: 'Pack A/P', reportType: 'ap-aging-summary', groupId: g.id, config: {} });
    const half = { ...owner, access: custom({ 'reports_financial.accountant': ['view', 'print'], 'reports_purchases.payables': ['view'] }) };
    const refused = createReportSchedule(half, { name: 'Pack', groupId: g.id, frequency: 'monthly' });
    await expect(refused).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(refused).rejects.toThrow(/"Pack A\/P"/);
    await expect(refused).rejects.not.toThrow(/Pack TB/);
    const both = { ...owner, access: custom({ 'reports_financial.accountant': ['view', 'print'], 'reports_purchases.payables': ['view', 'print'] }) };
    await expect(createReportSchedule(both, { name: 'Pack', groupId: g.id, frequency: 'monthly' })).resolves.toMatchObject({ name: 'Pack' });
  });

  it('a Report Builder report follows Custom Reports & Find: Print', async () => {
    const built = await saveMemorizedReport(owner, { name: 'Builder pack', reportType: 'custom', config: {} });
    const viewer = { ...owner, access: custom({ 'reports_financial.custom': ['view'] }) };
    await expect(createReportSchedule(viewer, { name: 'Built', memorizedReportId: built.id, frequency: 'monthly' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const printer = { ...owner, access: custom({ 'reports_financial.custom': ['view', 'print'] }) };
    await expect(createReportSchedule(printer, { name: 'Built', memorizedReportId: built.id, frequency: 'monthly' })).resolves.toMatchObject({ name: 'Built' });
  });

  it('a report with no Print box of its own keeps its schedules, in every format', async () => {
    // Sales Tax Reports has no Print right in the role editor: there is nothing to untick.
    const taxViewer = { ...owner, access: custom({ sales_tax: ['view'] }) };
    for (const [name, extra] of [
      ['Tax csv', {}],
      ['Tax xlsx', { format: 'xlsx' as const }],
      ['Tax mail', { emailTo: 'cpa@x.com' }],
    ] as const) {
      await expect(createReportSchedule(taxViewer, { name, memorizedReportId: taxId, frequency: 'monthly', ...extra }), name).resolves.toMatchObject({ name });
    }
  });

  it('adding recipients needs it too; other changes do not', async () => {
    const s = await createReportSchedule(owner, { name: 'TB', memorizedReportId: tbId, frequency: 'monthly', startDate: '2026-02-01' });
    const viewer = { ...owner, access: custom({ 'reports_financial.accountant': ['view'] }) };
    await expect(updateReportSchedule(viewer, s.id, { emailTo: 'me@outside.example' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row.emailTo).toBeNull();
    await expect(updateReportSchedule(viewer, s.id, { name: 'TB monthly' })).resolves.toMatchObject({ name: 'TB monthly' });
    const printer = { ...owner, access: custom({ 'reports_financial.accountant': ['view', 'print'] }) };
    await expect(updateReportSchedule(printer, s.id, { emailTo: 'cpa@x.com' })).resolves.toMatchObject({ emailTo: 'cpa@x.com' });
  });

  it("a person's recipients save that lets an agent-made schedule run needs it too", async () => {
    // Saving the same recipients changes none of them, but it lets the schedule an agent set up run
    // unattended and email the report: View without Print may not do that.
    const s = await createReportSchedule(
      { ...owner, agent: AGENT },
      { name: 'Agent TB', memorizedReportId: tbId, frequency: 'monthly', startDate: '2026-02-01', emailTo: 'cpa@acme.test' },
    );
    const waiting = async () => (await listReportSchedules(owner)).find((x) => x.id === s.id)?.waitingForAPerson;
    expect(await waiting()).toBe(true);
    const viewer = { ...owner, access: custom({ 'reports_financial.accountant': ['view'] }) };
    await expect(updateReportSchedule(viewer, s.id, { emailTo: 'cpa@acme.test' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringMatching(/cannot print or export "Month TB"/),
    });
    expect(await waiting()).toBe(true);
    await new Promise((r) => setTimeout(r, 5)); // audit rows are ordered by time
    const printer = { ...owner, access: custom({ 'reports_financial.accountant': ['view', 'print'] }) };
    await expect(updateReportSchedule(printer, s.id, { emailTo: 'cpa@acme.test' })).resolves.toMatchObject({ emailTo: 'cpa@acme.test' });
    expect(await waiting()).toBe(false);
  });
});

describe('"Run due reports now" by someone without the Print right', () => {
  it('skips the schedule and leaves it due; someone who may print it runs it', async () => {
    const s = await createReportSchedule(owner, { name: 'TB daily', memorizedReportId: tbId, frequency: 'daily', startDate: '2026-02-01' });
    const viewer = { ...owner, access: custom({ 'reports_financial.accountant': ['view'] }) };
    const [skipped] = await runDueSchedules(viewer, { now: d('2026-02-01'), outDir: OUT });
    expect(skipped).toMatchObject({ scheduleId: s.id, status: 'skipped', files: [], message: SCHEDULE_NO_PRINT_MESSAGE });
    const [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row.lastRunAt).toBeNull();
    expect(row.nextRunAt.toISOString().slice(0, 10)).toBe('2026-02-01');

    const printer = { ...owner, access: custom({ 'reports_financial.accountant': ['view', 'print'] }) };
    const [ran] = await runDueSchedules(printer, { now: d('2026-02-01'), outDir: OUT });
    expect(ran.status).toBe('ok');
    expect(ran.files).toHaveLength(1);
  });

  it('one report it may not print is enough to skip a group; nothing is saved or sent', async () => {
    const g = await createMemorizedGroup(owner, { name: 'Run-now pack' });
    await saveMemorizedReport(owner, { name: 'Run-now TB', reportType: 'trial-balance', groupId: g.id, config: {} });
    await saveMemorizedReport(owner, { name: 'Run-now A/P', reportType: 'ap-aging-summary', groupId: g.id, config: {} });
    await createReportSchedule(owner, { name: 'Pack mail', groupId: g.id, frequency: 'daily', startDate: '2026-02-01', emailTo: 'cpa@x.com' });
    const half = { ...owner, access: custom({ 'reports_financial.accountant': ['view', 'print'], 'reports_purchases.payables': ['view'] }) };
    const [r] = await runDueSchedules(half, { now: d('2026-02-01'), outDir: OUT });
    expect(r).toMatchObject({ status: 'skipped', files: [], message: SCHEDULE_NO_PRINT_MESSAGE });
    expect(sent).toEqual([]);
  });
});

describe("the timer's run uses the creator's Print right", () => {
  it('a report added later that the creator may not print is left out; the rest is saved and sent', async () => {
    const { ctx: clerk } = await person('Clerk', { 'reports_financial.accountant': ['view', 'print'], 'reports_purchases.payables': ['view'] });
    const g = await createMemorizedGroup(owner, { name: 'Clerk pack' });
    await saveMemorizedReport(owner, { name: 'Clerk TB', reportType: 'trial-balance', groupId: g.id, config: { params: { asOf: '2026-01-31' } } });
    const s = await createReportSchedule(clerk, { name: 'Clerk pack daily', groupId: g.id, frequency: 'daily', startDate: '2026-02-01', emailTo: 'boss@x.com' });
    // The owner later puts a report the clerk views but may not print into the clerk's group.
    await saveMemorizedReport(owner, { name: 'Clerk A/P', reportType: 'ap-aging-summary', groupId: g.id, config: {} });
    const [r] = await runDueSchedules(owner, { now: d('2026-02-01'), outDir: OUT });
    expect(r.scheduleId).toBe(s.id);
    expect(r.status).toBe('partial');
    expect(r.files.map((f) => path.basename(f))).toEqual([expect.stringMatching(/^Clerk TB /)]);
    expect(r.message).toBe(`Clerk A/P: ${SCHEDULE_CREATOR_NO_PRINT_MESSAGE}`);
    expect(sent.map((m) => m.to)).toEqual(['boss@x.com']);
  });

  it('a creator whose role has since lost Print gets a failed run and no file', async () => {
    const { ctx: clerk, roleId } = await person('Night Clerk', { 'reports_purchases.payables': ['view', 'print'] });
    const s = await createReportSchedule(clerk, { name: 'A/P daily', memorizedReportId: apId, frequency: 'daily', startDate: '2026-02-01' });
    await db.update(companyRoles).set({ permissions: { ...SCHEDULES, 'reports_purchases.payables': ['view'] } }).where(eq(companyRoles.id, roleId));
    const [r] = await runDueSchedules(owner, { now: d('2026-02-01'), outDir: OUT });
    expect(r).toMatchObject({ scheduleId: s.id, status: 'failed', files: [] });
    expect(r.message).toBe(`Bills due: ${SCHEDULE_CREATOR_NO_PRINT_MESSAGE}`);
    const [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row.lastStatus).toBe('failed');
  });
});

describe('built-in roles', () => {
  it('no built-in role loses an emailed Excel schedule of a report it views', async () => {
    // Scheduled Reports added to each, so only the report's own rights decide.
    const schedules = { key: 'schedules', name: 'Schedules', description: '', builtin: false, permissions: SCHEDULES, flags: {} };
    const lost: string[] = [];
    let tried = 0;
    for (const role of BUILTIN_ROLES) {
      const access = unionRoles([role, schedules]);
      for (const [id, key] of [
        [tbId, 'trial-balance'],
        [apId, 'ap-aging-summary'],
        [taxId, 'sales-tax-liability'],
      ] as const) {
        if (!canRef(access, reportActivity(CATALOG_BY_KEY[key]), 'view')) continue;
        tried++;
        try {
          await createReportSchedule({ ...owner, access }, { name: `${role.key} ${key}`, memorizedReportId: id, frequency: 'monthly', format: 'xlsx', emailTo: 'cpa@x.com' });
        } catch (e) {
          lost.push(`${role.key}: ${key}: ${(e as Error).message}`);
        }
      }
    }
    expect(tried).toBeGreaterThan(10);
    expect(lost).toEqual([]);
  }, 120_000);
});
