/**
 * Gap audit F26-06: "run the due scheduled reports" was described to agents as having no dry run,
 * because its files and emails did not go through the effects outbox. They do now
 * (lib/services/memorizedReports.ts saveExport and sendMail), so both run-due routes are dry run
 * like any other change: the files it would save are listed and nothing is saved, and its changes
 * to the schedules are rolled back. The real run saves the files once its changes are saved.
 *
 * The real registry operation and route handler through the bridge, on a PGlite company.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => {
  const root = `${process.cwd()}/.bookkeeper-data/test-gf-B039-rundue`;
  process.env.BKA_DATA_DIR = `${root}/data`;
  process.env.BKA_AUTH_SECRET = 'gf-b039-rundue-secret';
  process.env.IRONBOOKS_AGENT_ENDPOINT_DIR = `${root}/endpoints`;
  process.env.BKA_AGENT_FILES_DIR = `${root}/agent-files`;
  // The scheduled exports go here (reportExportRoot), a folder the agent is allowed to save in.
  process.env.BKA_REPORT_EXPORT_DIR = `${root}/exports`;
  delete process.env.BKA_DEVICE_VAULT;
  delete process.env.BKA_LAUNCH_PASS;
  delete process.env.BKA_COMPANY_STATE;
  delete process.env.BKA_COMPANY_FILE;
  return { root, cookies: new Map<string, string>(), headers: new Map<string, string>() };
});
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (env.cookies.has(n) ? { name: n, value: env.cookies.get(n)! } : undefined) }),
  headers: async () => new Headers([...env.headers.entries()]),
}));

import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { readOnlyDb } from '@/lib/db/readOnly';
import { reportSchedules } from '@/lib/db/schema';
import { fullAccess, type EffectiveAccess } from '@/lib/permissions/model';
import { seedRichCompany, type RichCompany } from '@/lib/services/companyFile.fixture';
import { agentAccess, createAgent } from '@/lib/services/agents';
import { createReportSchedule, saveMemorizedReport } from '@/lib/services/memorizedReports';
import type { ServiceContext } from '@/lib/services/_base';
import { allOperations } from './operations/registry';
import type { Operation } from './operations/types';
import type { BridgeActor } from './contract';
import { runOperation } from './bridge';

const ROOT = path.resolve(env.root);
const TEST_DIR = path.resolve(process.env.BKA_DATA_DIR!);
const EXPORTS = path.resolve(process.env.BKA_REPORT_EXPORT_DIR!);

let db: DB;
let rich: RichCompany;
let agentId: string;
let access: EffectiveAccess;
let agentBase: ServiceContext;
let scheduleId: string;

function op(id: string): Operation {
  const o = allOperations().find((x) => x.id === id);
  if (!o) throw new Error(`No operation ${id}`);
  return o;
}

const actor = (): BridgeActor => ({
  agent: { id: agentId, name: 'Schedule Agent', preset: 'trusted_bookkeeper', onBehalfOf: rich.ctx.userId },
  access,
  role: 'accountant',
  userId: null,
  approval: { approvedBy: null, requestId: null, grantId: null },
  reveal: false,
  secrets: {},
  folders: [EXPORTS],
  atHost: true,
});

const scheduleRow = async () => (await db.select().from(reportSchedules).where(eq(reportSchedules.id, scheduleId)))[0];

beforeAll(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(EXPORTS, { recursive: true });
  db = await getDb(TEST_DIR);
  rich = await seedRichCompany(db, TEST_DIR, 'Run Due Co');
  const admin: ServiceContext = { ...rich.ctx, role: 'owner', access: fullAccess() };
  const made = await createAgent(admin, { name: 'Schedule Agent', roleKeys: ['full_access'], preset: 'trusted_bookkeeper' });
  agentId = made.agent.id;
  access = await agentAccess(db, { companyId: rich.ctx.companyId, roleKeys: ['full_access'] });
  agentBase = {
    db: readOnlyDb(db),
    companyId: rich.ctx.companyId,
    userId: null,
    role: 'viewer',
    closingDateOverride: false,
    access,
    agent: { id: agentId, name: 'Schedule Agent', mode: 'post', onBehalfOf: rich.ctx.userId },
    readOnly: true,
  };
  // A person set the schedule up (one an agent made would wait for a person), files only, due now.
  const report = await saveMemorizedReport(admin, { name: 'Monthly P&L', reportType: 'profit-loss', config: { params: { from: '2026-01-01', to: '2026-01-31' } } });
  scheduleId = (await createReportSchedule(admin, { name: 'Monthly', memorizedReportId: report.id, frequency: 'monthly', startDate: '2026-01-01', format: 'csv', folder: 'Monthly' })).id;
}, 240_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('running the due scheduled reports is dry run like any other change', () => {
  it('both paths are classed for a rolled-back dry run, saying the outbox only records the files and emails', () => {
    for (const id of ['report-schedules.run-due', 'reports.schedules.run-due']) {
      const o = op(id);
      expect(o, id).toMatchObject({ class: 'outside', dryRun: 'transaction', effects: ['file', 'email'] });
      expect(o.why, id).toMatch(/go through the effects outbox, so a dry run saves and sends nothing/);
      expect(o.why, id).not.toMatch(/not through the effects outbox/);
    }
  });

  it('a dry run lists the file it would save, saves nothing and leaves the schedule due', async () => {
    const before = await scheduleRow();
    const r = await runOperation(agentBase, op('report-schedules.run-due'), {}, 'dry_run', actor());
    expect(r.outcome, JSON.stringify(r.error)).toBe('ok');
    // It really ran (rolled back), not only described from the declared effects.
    expect(r.preview?.routePreview ?? null).toBeNull();
    const files = (r.preview?.effects ?? []).filter((e) => e.kind === 'file');
    expect(files).toHaveLength(1);
    expect(files[0].detail).toMatchObject({ dir: path.join(EXPORTS, 'Monthly') });
    expect(String(files[0].detail.name)).toMatch(/^Monthly P&L \d{4}-\d{2}-\d{2}\.csv$/);
    expect(files[0].summary).toMatch(/^Save Monthly P&L \d{4}-\d{2}-\d{2}\.csv \(\d+ (bytes|KB)\) in /);
    expect(JSON.stringify(r.result)).toContain('Would save 1 file(s)');
    // Nothing saved, no folder made, the schedule as it was.
    expect(fs.existsSync(path.join(EXPORTS, 'Monthly'))).toBe(false);
    const after = await scheduleRow();
    expect(after.nextRunAt.getTime()).toBe(before.nextRunAt.getTime());
    expect(after.lastRunAt).toEqual(before.lastRunAt);
    expect(after.lastStatus).toEqual(before.lastStatus);
  });

  it('the real run saves the file once its changes are saved, and moves the schedule on', async () => {
    const before = await scheduleRow();
    const r = await runOperation(agentBase, op('report-schedules.run-due'), {}, 'commit', actor());
    expect(r.outcome, JSON.stringify(r.error)).toBe('ok');
    const saved = fs.readdirSync(path.join(EXPORTS, 'Monthly'));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(/^Monthly P&L \d{4}-\d{2}-\d{2}\.csv$/);
    const after = await scheduleRow();
    expect(after.nextRunAt.getTime()).toBeGreaterThan(before.nextRunAt.getTime());
    expect(after.lastStatus).toBe('ok');
  });
});
