/**
 * Gap audit 2026-12-20, batch B072 (F41-10): a scheduled report cannot be edited on screen, so
 * changing its name, how often it runs or its file type means deleting it and making it again.
 * The Edit window the Scheduled Reports page needs sends those three through
 * PATCH /api/report-schedules/:id; this checks the route keeps the rest of the schedule (who it
 * emails, its sub-folder, its next run, its pause) and records the change in the audit trail,
 * file type and sub-folder included. (The window is test/dom/reportScheduleEdit.dom.tsx.)
 *
 * The service can also move the sub-folder and the next run (updateReportSchedule `folder` and
 * `nextRunDate`), checked on the service here; batch B228 let the route take them too
 * (lib/validation/reports.ts updateReportScheduleSchema), with the folder rules of a new schedule.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { closeDb, getDb, type DB } from '@/lib/db';
import { auditLogs, reportSchedules, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createReportSchedule, listReportSchedules, nextRunAfter, saveMemorizedReport, updateReportSchedule } from './memorizedReports';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B072-sched-edit');
let db: DB;
let ctx: ServiceContext;
let reportId: string;

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));

import { PATCH } from '@/app/api/report-schedules/[id]/route';

const patch = (id: string, body: unknown) =>
  PATCH(new NextRequest(`http://localhost/api/report-schedules/${id}`, { method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), {
    params: Promise.resolve({ id }),
  });

/** Local midnight of a calendar day, as the service stores a first or next run. */
const localDay = (y: number, m: number, day: number) => new Date(y, m - 1, day);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b072@test.local', name: 'Pat Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Schedules Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  reportId = (await saveMemorizedReport(ctx, { name: 'Month TB', reportType: 'trial-balance', config: { params: { asOf: '2026-01-31' } } })).id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

async function newSchedule() {
  return createReportSchedule(ctx, {
    name: 'Month-end pack',
    memorizedReportId: reportId,
    frequency: 'monthly',
    startDate: '2027-01-31',
    format: 'csv',
    folder: 'Month end',
    emailTo: 'owner@example.com',
  });
}

describe('editing a schedule (PATCH /api/report-schedules/:id)', () => {
  it('changes the name, how often and the file type, and keeps everything else', async () => {
    const s = await newSchedule();
    await updateReportSchedule(ctx, s.id, { isActive: false });
    const res = await patch(s.id, { name: '  Weekly pack ', frequency: 'weekly', format: 'xlsx' });
    expect(res.status).toBe(200);
    const [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row).toMatchObject({ name: 'Weekly pack', frequency: 'weekly', format: 'xlsx', folder: 'Month end', emailTo: 'owner@example.com', isActive: false });
    expect(row.nextRunAt.getTime()).toBe(localDay(2027, 1, 31).getTime());
    // The edit is in the audit trail, file type included (it used to record only name, frequency,
    // pause and recipients).
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'report_schedule'), eq(auditLogs.entityId, s.id), eq(auditLogs.action, 'update')))
      .orderBy(desc(auditLogs.createdAt))
      .limit(1);
    expect(audit.oldValues).toMatchObject({ name: 'Month-end pack', frequency: 'monthly', format: 'csv', folder: 'Month end' });
    expect(audit.newValues).toMatchObject({ name: 'Weekly pack', frequency: 'weekly', format: 'xlsx', folder: 'Month end' });
    // Not a recipients confirmation: only the recipients Save is.
    expect((audit.newValues as Record<string, unknown>).recipientsConfirmed).toBeUndefined();
  });

  it('refuses an empty name or an unknown frequency or file type, and changes nothing', async () => {
    const s = await newSchedule();
    for (const body of [{ name: '   ' }, { frequency: 'hourly' }, { format: 'pdf' }]) {
      const res = await patch(s.id, body);
      expect(res.status).toBe(400);
    }
    const [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row).toMatchObject({ name: 'Month-end pack', frequency: 'monthly', format: 'csv' });
  });

  it('lists the edited schedule as it now is', async () => {
    const s = await newSchedule();
    await patch(s.id, { name: 'Renamed pack', frequency: 'daily', format: 'xlsx' });
    const listed = (await listReportSchedules(ctx)).find((x) => x.id === s.id);
    expect(listed).toMatchObject({ name: 'Renamed pack', frequency: 'daily', format: 'xlsx', waitingForAPerson: false });
  });
});

describe('updateReportSchedule: sub-folder and next run', () => {
  it('moves the next run to local midnight of the day chosen, and a monthly schedule keeps that day', async () => {
    const s = await newSchedule();
    const row = await updateReportSchedule(ctx, s.id, { nextRunDate: '2027-03-15' });
    expect(row.nextRunAt.getTime()).toBe(localDay(2027, 3, 15).getTime());
    expect(row.anchorDay).toBe(15);
    expect(nextRunAfter(row.nextRunAt, 'monthly', row.anchorDay).getTime()).toBe(localDay(2027, 4, 15).getTime());
  });

  it('refuses a day that does not exist', async () => {
    const s = await newSchedule();
    await expect(updateReportSchedule(ctx, s.id, { nextRunDate: '2027-02-30' })).rejects.toThrow(/Invalid next run date/);
    const [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row.nextRunAt.getTime()).toBe(localDay(2027, 1, 31).getTime());
  });

  it('changes or clears the sub-folder; leaving it out keeps it', async () => {
    const s = await newSchedule();
    expect((await updateReportSchedule(ctx, s.id, { name: 'Same folder' })).folder).toBe('Month end');
    expect((await updateReportSchedule(ctx, s.id, { folder: ' Board ' })).folder).toBe('Board');
    expect((await updateReportSchedule(ctx, s.id, { folder: '' })).folder).toBeNull();
  });
});

// Batch B228: the Edit window sends the sub-folder and the next run through the route.
describe('PATCH /api/report-schedules/:id: sub-folder and next run', () => {
  it('moves the sub-folder and the next run, and records both in the audit trail', async () => {
    const s = await newSchedule();
    const res = await patch(s.id, { name: 'Month-end pack', frequency: 'monthly', format: 'csv', folder: ' Board ', nextRunDate: '2027-03-15' });
    expect(res.status).toBe(200);
    const [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row).toMatchObject({ folder: 'Board', anchorDay: 15, emailTo: 'owner@example.com', isActive: true });
    expect(row.nextRunAt.getTime()).toBe(localDay(2027, 3, 15).getTime());
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'report_schedule'), eq(auditLogs.entityId, s.id), eq(auditLogs.action, 'update')))
      .orderBy(desc(auditLogs.createdAt))
      .limit(1);
    expect(audit.oldValues).toMatchObject({ folder: 'Month end' });
    expect(audit.newValues).toMatchObject({ folder: 'Board' });
    expect(new Date(String((audit.newValues as Record<string, unknown>).nextRunAt)).getTime()).toBe(localDay(2027, 3, 15).getTime());
  });

  it('a null or empty sub-folder goes back to the default; leaving both out keeps them', async () => {
    const s = await newSchedule();
    expect((await patch(s.id, { name: 'Renamed' })).status).toBe(200);
    let [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row.folder).toBe('Month end');
    expect(row.nextRunAt.getTime()).toBe(localDay(2027, 1, 31).getTime());
    expect(row.anchorDay).toBe(31);
    expect((await patch(s.id, { folder: null })).status).toBe(200);
    [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row.folder).toBeNull();
    await patch(s.id, { folder: 'Board' });
    expect((await patch(s.id, { folder: '' })).status).toBe(200);
    [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row.folder).toBeNull();
  });

  it('refuses a sub-folder a new schedule could not have, or a next run that is not a real day, and changes nothing', async () => {
    const s = await newSchedule();
    for (const body of [
      { folder: '..' },
      { folder: 'a/b' },
      { folder: 'C:\\Windows' },
      { folder: 'x'.repeat(101) },
      { nextRunDate: '2027-02-30' },
      { nextRunDate: '15/03/2027' },
      { nextRunDate: '' },
    ]) {
      const res = await patch(s.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const [row] = await db.select().from(reportSchedules).where(eq(reportSchedules.id, s.id));
    expect(row.folder).toBe('Month end');
    expect(row.nextRunAt.getTime()).toBe(localDay(2027, 1, 31).getTime());
  });
});
