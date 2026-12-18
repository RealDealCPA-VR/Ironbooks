/**
 * Conversion Assistant: files that used to stop a whole conversion for no good reason.
 *
 *   - An empty Open Invoices or Unpaid Bills report (a company with nothing open, exporting what
 *     the checklist asks) is an answer, not a problem: the step brings nothing, and the report card
 *     still compares A/R (A/P) with the report's total.
 *   - A file the conversion does not use (a Balance Sheet, a Customer Balance Detail, QuickBooks'
 *     own company file, any other CSV) is left out with the reason in the notes, like a General
 *     Ledger already was. A file that cannot be read at all still stops it: it may be one of the
 *     reports the conversion needs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { invoices, journalEntries, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { conversionSampleFiles } from '@/test/fixtures/conversionSample';
import { identifyFile } from './identify';
import { planConversion, runConversion, type ConversionFile } from './run';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-conversion-left-out');
const enc = (s: string) => new TextEncoder().encode(s);

const FILES: ConversionFile[] = conversionSampleFiles().map((f) => ({ name: f.name, bytes: enc(f.text) }));
const TB = FILES.find((f) => f.name.startsWith('Trial'))!;

const EMPTY_OPEN_INVOICES = enc(
  ['"Rock Castle Test Co"', '"Open Invoices"', '"As of March 31, 2024"', ',,Type,Date,Num,Terms,Due Date,Aging,Open Balance', 'TOTAL,,,,,,,,0.00'].join('\n'),
);
const EMPTY_UNPAID_BILLS = enc(
  ['"Rock Castle Test Co"', '"Unpaid Bills Detail"', '"As of March 31, 2024"', ',Type,Date,Num,Due Date,Aging,Open Balance', 'TOTAL,,,,,,0.00'].join('\n'),
);
const CUSTOMER_BALANCE_DETAIL = enc(
  [
    '"Rock Castle Test Co"',
    '"Customer Balance Detail"',
    '"All Transactions"',
    ',,Type,Date,Num,Account,Amount,Balance',
    'Acme Corp,,,,,,,',
    ',,Invoice,03/15/2024,5001,Accounts Receivable,1000.00,1000.00',
    'Total Acme Corp,,,,,,1000.00,1000.00',
  ].join('\n'),
);
const OLD_XLS = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);

describe('Conversion: an empty Open Invoices or Unpaid Bills report', () => {
  it('is recognised with no problem', async () => {
    const oi = await identifyFile({ name: 'Open Invoices.csv', bytes: EMPTY_OPEN_INVOICES });
    expect([oi.kind, oi.count, oi.problems, oi.dates.asOf]).toEqual(['open-invoices', 0, [], '2024-03-31']);
    expect(oi.label).toBe('Open Invoices as of Mar 31, 2024: no open invoices');
    const ub = await identifyFile({ name: 'Unpaid Bills.csv', bytes: EMPTY_UNPAID_BILLS });
    expect([ub.kind, ub.count, ub.problems]).toEqual(['unpaid-bills', 0, []]);
  });

  it('does not stop the plan, and stays a step', async () => {
    const plan = await planConversion([
      TB,
      { name: 'Open Invoices.csv', bytes: EMPTY_OPEN_INVOICES },
      { name: 'Unpaid Bills.csv', bytes: EMPTY_UNPAID_BILLS },
    ]);
    expect(plan.problems).toEqual([]);
    expect(plan.steps.map((s) => s.key)).toEqual(['opening', 'open-invoices', 'unpaid-bills']);
  });
});

describe('Conversion: files it does not use are left out, files it cannot read still stop it', () => {
  it('leaves out a Customer Balance Detail, a stray CSV and the QuickBooks company file, with the reason', async () => {
    const plan = await planConversion([
      TB,
      { name: 'CBD.csv', bytes: CUSTOMER_BALANCE_DETAIL },
      { name: 'notes.csv', bytes: enc('a,b\n1,2\n') },
      { name: 'Acme.QBW', bytes: enc('x') },
    ]);
    expect(plan.problems).toEqual([]);
    expect(plan.steps.map((s) => s.key)).toEqual(['opening']);
    expect(plan.files.map((f) => [f.name, f.notUsed ?? false, f.problems.length])).toEqual([
      [TB.name, false, 0],
      ['CBD.csv', true, 0],
      ['notes.csv', true, 0],
      ['Acme.QBW', true, 0],
    ]);
    const notes = plan.notes.join('\n');
    expect(notes).toMatch(/^CBD\.csv is left out\. This is a Customer Balance Detail report, which the conversion does not use\. .*export Open Invoices instead/m);
    expect(notes).toMatch(/^notes\.csv is left out\. This file is not one of the QuickBooks reports the conversion uses/m);
    expect(notes).toMatch(/^Acme\.QBW is left out\. This is QuickBooks' own company file or backup/m);
  });

  it('an empty file or an old .xls still stops it: it may be the report it needs', async () => {
    const plan = await planConversion([
      TB,
      { name: 'Open Invoices.xls', bytes: OLD_XLS },
      { name: 'Unpaid Bills.csv', bytes: new Uint8Array() },
    ]);
    expect(plan.files.map((f) => [f.name, f.notUsed ?? false, f.unreadable ?? false])).toEqual([
      [TB.name, false, false],
      ['Open Invoices.xls', false, true],
      ['Unpaid Bills.csv', false, true],
    ]);
    expect(plan.problems).toHaveLength(2);
    expect(plan.problems[0]).toMatch(/^Open Invoices\.xls: .*\.xlsx/);
    expect(plan.problems[1]).toBe('Unpaid Bills.csv: The file is empty.');
  });

  it('an empty report whose title does not name it is a problem, not Open Invoices by default', async () => {
    // No report title: with no lines, nothing says whether this is Open Invoices or Unpaid Bills
    // (the reader falls back to A/R). It must not stand as an empty Open Invoices report.
    const untitled = enc(['"Rock Castle Test Co"', '"As of March 31, 2024"', ',Type,Date,Num,Due Date,Aging,Open Balance', 'TOTAL,,,,,,0.00'].join('\n'));
    const f = await identifyFile({ name: 'report.csv', bytes: untitled });
    expect([f.kind, f.count, f.unreadable]).toEqual(['unknown', 0, true]);
    expect(f.problems).toHaveLength(1);
    expect(f.problems[0]).toMatch(/^This looks like an Open Invoices or Unpaid Bills report with nothing in it, but its title does not say which\. Export it again with its title block/);
    const plan = await planConversion([TB, { name: 'report.csv', bytes: untitled }]);
    expect(plan.files[1].notUsed ?? false).toBe(false);
    expect(plan.problems).toHaveLength(1);
    expect(plan.problems[0]).toMatch(/^report\.csv: This looks like an Open Invoices or Unpaid Bills report with nothing in it/);
    expect(plan.steps.map((s) => s.key)).toEqual(['opening']);
  });

  it('an open-items report the reader refuses stays a problem, with the reader\'s own reason', async () => {
    // Re-saved in a European Excel: "1.234,56". It has the Open Balance column, so it is the
    // report the conversion needs, and used to fall through to "not one of the reports" and now
    // would be left out in silence.
    const decimalComma = enc(
      [
        '"Rock Castle Test Co"',
        '"Open Invoices"',
        '"As of March 31, 2024"',
        ',,Type,Date,Num,Terms,Due Date,Aging,Open Balance',
        'Acme Corp,,,,,,,,',
        ',,Invoice,03/15/2024,5001,Net 30,04/14/2024,,"1.234,56"',
        'Total Acme Corp,,,,,,,,"1.234,56"',
        'TOTAL,,,,,,,,"1.234,56"',
      ].join('\n'),
    );
    const f = await identifyFile({ name: 'Open Invoices.csv', bytes: decimalComma });
    expect([f.kind, f.unreadable]).toEqual(['unknown', true]);
    expect(f.problems.join(' ')).toMatch(/decimal comma/);
    // Without the Type column the reader cannot place the lines: the same, with its own fix.
    const noType = enc(['"Open Invoices"', '"As of March 31, 2024"', ',,Date,Num,Open Balance', ',,03/15/2024,5001,100.00'].join('\n'));
    const g = await identifyFile({ name: 'Open Invoices.csv', bytes: noType });
    expect([g.kind, g.unreadable]).toEqual(['unknown', true]);
    expect(g.problems.join(' ')).toMatch(/Type, Date, Num and Open Balance columns/);
    const plan = await planConversion([TB, { name: 'Open Invoices.csv', bytes: decimalComma }]);
    expect(plan.files[1].notUsed ?? false).toBe(false);
    expect(plan.problems).toHaveLength(1);
    expect(plan.problems[0]).toMatch(/^Open Invoices\.csv: .*decimal comma/);
  });

  it('two files left out are never "the same step"', async () => {
    const plan = await planConversion([TB, { name: 'a.csv', bytes: enc('a,b\n1,2\n') }, { name: 'b.csv', bytes: enc('c,d\n3,4\n') }]);
    expect(plan.problems).toEqual([]);
  });
});

describe('Conversion: a rehearsal with an empty report and an unused file', () => {
  let db: DB;
  let userId: string;

  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'conv-left-out@test.local', name: 'Conv', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('runs: the empty report brings nothing and the report card compares A/R with its zero total', async () => {
    const company = await createCompany(db, { name: 'Left Out Co', ownerId: userId });
    const ctx: ServiceContext = { db, companyId: company.id, userId };
    const files = FILES.map((f) => (f.name.startsWith('Open') ? { ...f, bytes: EMPTY_OPEN_INVOICES } : f)).concat({
      name: 'CBD.csv',
      bytes: CUSTOMER_BALANCE_DETAIL,
    });
    const r = await runConversion(ctx, files, { rehearse: true });
    expect(r.rehearsal).toBe(true);
    expect(r.steps.map((s) => s.key)).toEqual(['lists', 'opening', 'open-invoices', 'unpaid-bills']);
    expect(r.steps[2].summary).toBe('No open invoices in the report: nothing to bring');
    expect(r.steps[2].openItems).toBeUndefined();
    expect(r.steps[3].summary).toBe('1 bill');
    // The sample's Trial Balance has A/R; QuickBooks' own report says nothing is open, and the
    // card says so in words instead of "no report was converted".
    const ar = r.card.differences.filter((d) => d.startsWith('Accounts receivable'));
    expect(ar.join(' ')).toMatch(/Open Invoices report \(0\.00\) does not equal the Trial Balance/);
    expect(ar.join(' ')).not.toMatch(/No Open Invoices report was converted/);
    // A rehearsal saves nothing.
    const n = async (t: typeof invoices | typeof journalEntries) =>
      (await db.select({ n: sql<number>`count(*)::int` }).from(t).where(eq(t.companyId, ctx.companyId)))[0].n;
    expect(await n(invoices)).toBe(0);
    expect(await n(journalEntries)).toBe(0);
  });
});
