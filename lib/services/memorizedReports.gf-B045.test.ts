/**
 * Gap audit batch B045, scheduled reports and Process Multiple Reports:
 *  - F41-04: their CSV and Excel files dropped the report's notes ("Only the first 50,000 lines
 *    were included", the Trial Balance's fiscal-year note), so a file of a report that was cut
 *    short looked complete. Every file now ends with them.
 *  - F56-11: a report memorized with its rows collapsed came out expanded. Its files are collapsed
 *    now, as the report opens on screen; they keep plain amounts (CSV and Excel).
 *  - F41-08 / F55-08: the email a schedule sends read a "report" Send Forms template that could
 *    never be saved. It is now the "Scheduled Report" template of Preferences > Send Forms.
 *  - F51-07: .env.example names the variables people may set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { eq } from 'drizzle-orm';

const sent: Array<{ to: string; subject: string; text: string }> = [];
vi.mock('./email', async (orig) => ({
  ...(await orig<typeof import('./email')>()),
  sendMail: vi.fn(async (opts: (typeof sent)[number]) => {
    sent.push(opts);
  }),
}));

import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, reportSchedules, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany, getPreferences, updateCompany } from './company';
import { createAccount } from './accounts';
import { postJournalEntry } from './posting';
import {
  createMemorizedGroup,
  createReportSchedule,
  processMultipleReports,
  reportsToWorkbook,
  runDueSchedules,
  saveMemorizedReport,
} from './memorizedReports';
import { DEFAULT_SEND_FORMS, EMAIL_MERGE_FIELDS, EMAIL_TEMPLATE_LABELS, EMAIL_TEMPLATE_TYPES, resolveCompanyPreferences } from '@/lib/preferences';
import { companySettingsSchema } from '@/lib/validation/company';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B045-sched');
let OUT: string;
let db: DB;
let ctx: ServiceContext;
let tbId: string;
let collapsedTbId: string;
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
/** The Trial Balance always says where earlier years' income went. */
const TB_NOTE = 'earlier years’ net income is in Retained Earnings.';

/** Every worksheet's XML in a workbook. */
function sheetsOf(content: Buffer): string[] {
  return new AdmZip(content)
    .getEntries()
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.entryName))
    .map((e) => e.getData().toString('utf8'));
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'bka-gf-b045-'));
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b045@test.local', name: 'Pat Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Notes Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  const code: Record<string, string> = {};
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) code[a.code] = a.id;
  // Utilities with two sub-accounts: the Trial Balance shows a heading that collapses.
  const util = await createAccount(ctx, { code: '6900', name: 'Utilities', type: 'expense', subtype: 'operating_expenses' });
  const gas = await createAccount(ctx, { code: '6910', name: 'Gas', type: 'expense', subtype: 'operating_expenses', parentId: util.id });
  const water = await createAccount(ctx, { code: '6920', name: 'Water', type: 'expense', subtype: 'operating_expenses', parentId: util.id });
  await postJournalEntry(ctx, { date: d('2026-01-10'), description: 'Sale', lines: [{ accountId: code['1000'], debit: '125.00' }, { accountId: code['4000'], credit: '125.00' }] });
  await postJournalEntry(ctx, {
    date: d('2026-01-12'),
    description: 'Utility bills',
    lines: [
      { accountId: gas.id, debit: '100.00' },
      { accountId: water.id, debit: '50.00' },
      { accountId: code['1000'], credit: '150.00' },
    ],
  });
  tbId = (await saveMemorizedReport(ctx, { name: 'Month TB', reportType: 'trial-balance', config: { params: { asOf: '2026-01-31' } } })).id;
  collapsedTbId = (
    await saveMemorizedReport(ctx, {
      name: 'Folded TB',
      reportType: 'trial-balance',
      config: { params: { asOf: '2026-01-31' }, display: { collapsed: true, numberFormat: { negative: 'parens', thousands: true } } },
    })
  ).id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.rmSync(OUT, { recursive: true, force: true });
});

beforeEach(async () => {
  sent.length = 0;
  await db.delete(reportSchedules).where(eq(reportSchedules.companyId, ctx.companyId));
});

describe('report notes in scheduled and batch files (F41-04)', () => {
  it('a scheduled CSV ends with the report notes', async () => {
    await createReportSchedule(ctx, { name: 'TB csv', memorizedReportId: tbId, frequency: 'monthly', startDate: '2026-02-01' });
    const [r] = await runDueSchedules(ctx, { now: d('2026-02-01'), outDir: OUT });
    expect(r.status).toBe('ok');
    const lines = fs.readFileSync(r.files[0], 'utf8').split('\r\n');
    expect(lines.at(-2)).toBe('');
    expect(lines.at(-1)).toContain(TB_NOTE);
  });

  it('a scheduled Excel file of one report carries its notes', async () => {
    await createReportSchedule(ctx, { name: 'TB xlsx', memorizedReportId: tbId, frequency: 'monthly', startDate: '2026-02-01', format: 'xlsx' });
    const [r] = await runDueSchedules(ctx, { now: d('2026-02-01'), outDir: OUT });
    expect(r.status).toBe('ok');
    const [sheet] = sheetsOf(fs.readFileSync(r.files[0]));
    expect(sheet).toContain(TB_NOTE);
  });

  it('a scheduled group workbook and the Process Multiple Reports workbook carry every report’s notes', async () => {
    const g = await createMemorizedGroup(ctx, { name: 'Month end' });
    await saveMemorizedReport(ctx, { name: 'TB one', reportType: 'trial-balance', groupId: g.id, config: { params: { asOf: '2026-01-31' } } });
    await saveMemorizedReport(ctx, { name: 'TB two', reportType: 'trial-balance', groupId: g.id, config: { params: { asOf: '2026-01-15' } } });
    await createReportSchedule(ctx, { name: 'Group xlsx', groupId: g.id, frequency: 'monthly', startDate: '2026-02-01', format: 'xlsx' });
    const [r] = await runDueSchedules(ctx, { now: d('2026-02-01'), outDir: OUT });
    expect(r.status).toBe('ok');
    const scheduled = sheetsOf(fs.readFileSync(r.files[0]));
    expect(scheduled).toHaveLength(2);
    for (const sheet of scheduled) expect(sheet).toContain(TB_NOTE);

    const batch = (await processMultipleReports(ctx, { groupId: g.id })).filter((p) => p.report).map((p) => p.report!);
    const sheets = sheetsOf(reportsToWorkbook(batch));
    expect(sheets).toHaveLength(2);
    for (const sheet of sheets) expect(sheet).toContain(TB_NOTE);
  });
});

describe('a report memorized collapsed exports collapsed (F56-11)', () => {
  it('Process Multiple Reports runs it collapsed: the heading carries the rolled-up total', async () => {
    const [plain, folded] = await processMultipleReports(ctx, { ids: [tbId, collapsedTbId] }).then((out) =>
      [tbId, collapsedTbId].map((id) => out.find((p) => p.id === id)!.report!),
    );
    const labels = (r: typeof plain) => r.rows.map((row) => String(row.cells.label ?? ''));
    expect(labels(plain).some((l) => l.includes('Gas'))).toBe(true);
    expect(labels(plain).some((l) => l.includes('Total Utilities'))).toBe(true);
    expect(labels(folded).some((l) => l.includes('Gas') || l.includes('Water') || l.includes('Total Utilities'))).toBe(false);
    const heading = folded.rows.find((row) => String(row.cells.label ?? '').includes('Utilities'))!;
    expect(heading.cells.debit).toBe('150.00');
  });

  it('its scheduled CSV is collapsed, with plain amounts', async () => {
    await createReportSchedule(ctx, { name: 'Folded csv', memorizedReportId: collapsedTbId, frequency: 'monthly', startDate: '2026-02-01' });
    const [r] = await runDueSchedules(ctx, { now: d('2026-02-01'), outDir: OUT });
    expect(r.status).toBe('ok');
    const csv = fs.readFileSync(r.files[0], 'utf8');
    expect(csv).not.toContain('Gas');
    expect(csv).not.toContain('Total Utilities');
    expect(csv).toMatch(/"[^"]*Utilities","150\.00"/);
    // The saved number format (parentheses) is for the screen and the PDF, not a spreadsheet file.
    expect(csv).not.toMatch(/\(\d/);
  });
});

describe('the scheduled report email is the "Scheduled Report" Send Forms template (F41-08, F55-08)', () => {
  it('is a template people can change, with its own fill-in fields', () => {
    expect(EMAIL_TEMPLATE_TYPES).toContain('report');
    expect(EMAIL_TEMPLATE_LABELS.report).toBe('Scheduled Report');
    expect(EMAIL_MERGE_FIELDS.report).toEqual(['report.name', 'report.list', 'date', 'schedule.frequency']);
    const saved = { sendForms: { report: { subject: 'Pack {{report.name}}', body: 'See {{report.list}}' } } };
    expect(companySettingsSchema.safeParse(saved).success).toBe(true);
    expect(resolveCompanyPreferences(saved).sendForms.report).toEqual({ subject: 'Pack {{report.name}}', body: 'See {{report.list}}' });
    // Not changed: the wording schedules always sent.
    expect(resolveCompanyPreferences({}).sendForms.report).toEqual(DEFAULT_SEND_FORMS.report);
  });

  it('without a saved template the email reads as it always did', async () => {
    await createReportSchedule(ctx, { name: 'Default words', memorizedReportId: tbId, frequency: 'monthly', startDate: '2026-02-01', emailTo: 'boss@x.com' });
    const [r] = await runDueSchedules(ctx, { now: d('2026-02-01'), outDir: OUT });
    expect(r.status).toBe('ok');
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe('Default words — 2026-02-01 from Notes Co');
    expect(sent[0].text).toBe('Hello,\n\nAttached: Month TB.\n\nThis report was sent by a schedule in Notes Co (every month).\n\nNotes Co');
  });

  it('the company’s own wording is used, with the sender fields', async () => {
    await updateCompany(ctx, {
      settings: {
        sendForms: {
          report: { subject: '{{report.name}} for {{date}}', body: '{{report.list}} ({{schedule.frequency}}), from {{sender.name}} at {{company.name}}' },
        },
      },
    } as never);
    try {
      expect((await getPreferences(ctx)).sendForms.report.subject).toBe('{{report.name}} for {{date}}');
      await createReportSchedule(ctx, { name: 'Board pack', memorizedReportId: tbId, frequency: 'weekly', startDate: '2026-02-01', emailTo: 'boss@x.com' });
      const [r] = await runDueSchedules(ctx, { now: d('2026-02-01'), outDir: OUT });
      expect(r.status).toBe('ok');
      expect(sent).toHaveLength(1);
      expect(sent[0].subject).toBe('Board pack for 2026-02-01');
      expect(sent[0].text).toBe('Month TB (every week), from Pat Owner at Notes Co');
    } finally {
      await updateCompany(ctx, { settings: { sendForms: { report: DEFAULT_SEND_FORMS.report } } } as never);
    }
  });
});

describe('.env.example names the variables people may set (F51-07)', () => {
  it('lists the network cap and the report export folder, and notes the internals', () => {
    const text = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
    for (const name of ['BKA_DATA_DIR', 'BKA_NETWORK_MODE', 'BKA_REPORT_EXPORT_DIR', 'BKA_OCR_LANG_DIR', 'BKA_MAX_UNPACKED_BYTES', 'IRONBOOKS_AGENT_TOKEN', 'IRONBOOKS_AGENT_START']) {
      expect(text, name).toContain(name);
    }
    expect(text).toMatch(/BKA_NETWORK_MODE="(offline|tailnet-only|allow-cloud)"/);
  });
});
