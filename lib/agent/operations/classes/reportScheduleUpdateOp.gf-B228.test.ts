/**
 * Gap audit 2026-12-20, batch B228 (F41-10): PATCH /api/report-schedules/:id takes a schedule's
 * sub-folder and next run (folder, nextRunDate) since the Scheduled Reports page's Edit window
 * sends them. An agent's change to either must show on the line a person approves, as its other
 * fields do, and the body schema an agent is given must name them.
 */
import { describe, expect, it } from 'vitest';
import { operationById } from '../registry';
import type { Operation } from '../types';
import { DESCRIBE_LINE_MAX, describeRequest } from '@/lib/agent/describe';
import { updateReportScheduleSchema } from '@/lib/validation/reports';

const REPORT_ID = '0f3c2b1a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const RECIPIENTS = 'ceo@acme.com, cfo@acme.com, x@outside.example';
const HELD = 'held until a person saves its recipients';

const op = (): Operation => {
  const found = operationById('report-schedules.update');
  if (!found) throw new Error('no operation report-schedules.update');
  return found;
};
const line = (body: Record<string, unknown>) => describeRequest(op(), { params: { id: REPORT_ID }, body });

describe('report-schedules.update: sub-folder and next run', () => {
  it('shows a new sub-folder and next run on the line', () => {
    expect(line({ folder: 'Board', nextRunDate: '2027-03-15' })).toBe(`Change report schedule ${REPORT_ID}, ${HELD} (folder: Board) (next run: 2027-03-15)`);
    expect(line({ nextRunDate: '2027-03-15' })).toBe(`Change report schedule ${REPORT_ID}, ${HELD} (next run: 2027-03-15)`);
  });

  it('with new recipients, a sub-folder and a next run, the line keeps all three and says it is held', () => {
    const moved = line({ emailTo: RECIPIENTS, folder: 'Month end', nextRunDate: '2027-03-15', name: 'N'.repeat(60) });
    expect(moved.length).toBeLessThanOrEqual(DESCRIBE_LINE_MAX);
    expect(moved).toContain(HELD);
    expect(moved).toMatch(new RegExp(`\\(email to: ${RECIPIENTS.replace(/\./g, '\\.')}\\) \\(folder: Month end\\) \\(next run: 2027-03-15\\)$`));
  });

  it('every field sent: still within the line, with every value whole (describe.ts cuts its own words first)', () => {
    const full = line({ emailTo: RECIPIENTS, isActive: true, frequency: 'monthly', format: 'xlsx', folder: 'Month end', nextRunDate: '2027-03-15', name: 'N'.repeat(60) });
    expect(full.length).toBeLessThanOrEqual(DESCRIBE_LINE_MAX);
    for (const shown of [`(email to: ${RECIPIENTS})`, '(turned on: yes)', '(how often: monthly)', '(file type: xlsx)', '(folder: Month end)', '(next run: 2027-03-15)']) {
      expect(full, shown).toContain(shown);
    }
  });

  it('says so in its why', () => {
    expect(op().why).toMatch(/sub-folder/);
    expect(op().why).toMatch(/nextRunDate/);
  });

  it('the route schema takes both, with the folder rules of a new schedule', () => {
    expect(updateReportScheduleSchema.parse({ folder: ' Board ', nextRunDate: '2027-03-15' })).toEqual({ folder: 'Board', nextRunDate: '2027-03-15' });
    expect(updateReportScheduleSchema.parse({ folder: null })).toEqual({ folder: null });
    for (const bad of [{ folder: '../x' }, { folder: 'a\\b' }, { nextRunDate: '2027-02-30' }]) {
      expect(updateReportScheduleSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
