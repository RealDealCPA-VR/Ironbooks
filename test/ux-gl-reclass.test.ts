/**
 * Wave 2A tests: Mass GL Reclassification backend, pre-flight eligibility, skip_ineligible mode,
 * dry-run impact preview, 1-click Batch Undo + UndoToast wiring, GL/TD/Register/Find metadata,
 * Client Data Review uncategorized check, and route permissions.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, billLines, bills, expenseLines, expenses, journalEntryLines, users } from '@/lib/db/schema';
import type { ServiceContext } from '@/lib/services/_base';
import { createCompany, setClosingDate } from '@/lib/services/company';
import { createAccount } from '@/lib/services/accounts';
import { createVendor } from '@/lib/services/vendors';
import { createCustomer } from '@/lib/services/customers';
import { createClass } from '@/lib/services/dimensions';
import { createItem } from '@/lib/services/items';
import { createBill } from '@/lib/services/bills';
import { createExpense } from '@/lib/services/expenses';
import { createDeposit } from '@/lib/services/deposits';
import { createVendorCredit } from '@/lib/services/vendorCredits';
import { createManualEntry, accountRegister } from '@/lib/services/journal';
import { trialBalance } from '@/lib/services/reports';
import { generalLedgerReport, transactionDetailByAccount } from '@/lib/services/reportsStandard';
import { findTransactions } from '@/lib/services/reportsAnalysis';
import { clientDataReview } from '@/lib/services/accountant/clientDataReview';
import {
  listReclassifyAccounts,
  listReclassifyHistory,
  listReclassifyLines,
  reclassifyLines,
  undoReclassifyBatch,
} from '@/lib/services/accountant/reclassify';
import { performUndo } from '@/lib/services/undo';
import { apiActivityFor, apiRuleFor } from '@/lib/permissions/routes';
import { createUndoTracker, onUndoArmed, UNDO_RESOURCES, type ArmedUndo } from '@/lib/undoClient';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-ux-gl-reclass');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
let vendorId: string;
let customerId: string;
let classEastId: string;
let classWestId: string;

const D = (s: string) => new Date(`${s}T12:00:00Z`);

async function expectBalanced() {
  const tb = await trialBalance(ctx);
  expect(tb.balanced).toBe(true);
  expect(tb.totalDebit).toBe(tb.totalCredit);
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db
    .insert(users)
    .values({ email: 'ux-gl-reclass@test.local', name: 'GL Auditor', passwordHash: 'x' })
    .returning();
  const company = await createCompany(db, { name: 'GL Reclass Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };

  const all = await db.select().from(accounts).where(eq(accounts.companyId, company.id));
  for (const a of all) acct[a.code] = a.id;
  acct['6310'] = (await createAccount(ctx, { code: '6310', name: 'Office Supplies', type: 'expense' as never, subtype: 'operating_expenses' })).id;
  acct['6320'] = (await createAccount(ctx, { code: '6320', name: 'Software Subscriptions', type: 'expense' as never, subtype: 'operating_expenses' })).id;
  acct['6999'] = (await createAccount(ctx, { code: '6999', name: 'Ask My Accountant', type: 'expense' as never, subtype: 'operating_expenses' })).id;
  acct['3910'] = (await createAccount(ctx, { code: '3910', name: 'Owner Contributions', type: 'equity' as never, subtype: 'owners_equity' })).id;

  vendorId = (await createVendor(ctx, { displayName: 'Acme Cloud' })).id;
  customerId = (await createCustomer(ctx, { displayName: 'Beta Client' })).id;
  classEastId = (await createClass(ctx, { name: 'East' })).id;
  classWestId = (await createClass(ctx, { name: 'West' })).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('permissions & client undo tracker', () => {
  it('maps /api/accountant/reclassify/undo and /history to accounting.accountant_tools', () => {
    expect(apiRuleFor('/api/accountant/reclassify/undo', 'POST')).toEqual({ area: 'accounting', action: 'modify' });
    expect(apiRuleFor('/api/accountant/reclassify/history', 'GET')).toEqual({ area: 'accounting', action: 'view' });
    expect(apiActivityFor('/api/accountant/reclassify/undo', 'POST')).toBe('accounting.accountant_tools');
    expect(apiActivityFor('/api/accountant/reclassify/history', 'GET')).toBe('accounting.accountant_tools');
  });

  it('createUndoTracker announces server-armed batch undo without mutating UNDO_RESOURCES', () => {
    expect('reclassify' in UNDO_RESOURCES).toBe(false);
    const seen: ArmedUndo[] = [];
    const off = onUndoArmed((u) => seen.push(u));
    try {
      const tracker = createUndoTracker();
      tracker.after(
        { method: 'POST', path: '/api/accountant/reclassify', body: {} },
        {
          batchId: '11111111-2222-4333-8444-555555555555',
          undo: {
            token: '22222222-3333-4444-8555-666666666666',
            label: '3 lines to 6320 · Software',
            kind: 'update',
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
            message: 'Reclassified 3 lines to 6320 · Software.',
          },
        },
        null,
      );
      expect(seen).toHaveLength(1);
      expect(seen[0].token).toBe('22222222-3333-4444-8555-666666666666');
      expect(seen[0].message).toContain('Reclassified 3 lines');
    } finally {
      off();
    }
  });
});

describe('mass GL reclassification backend, pre-flight, skip_ineligible & 1-click undo', () => {
  it('supports Deposit & Bill Credit filtering, enriched metadata, pre-flight eligibility, and account summary', async () => {
    await createDeposit(ctx, {
      depositAccountId: acct['1000'],
      date: D('2026-04-02'),
      memo: 'Owner cash in',
      extraLines: [{ accountId: acct['3910'], amount: '400.00', description: 'Capital' }],
    });
    await createVendorCredit(ctx, {
      vendorId,
      date: D('2026-04-03'),
      refNumber: 'VC-42',
      lines: [{ accountId: acct['6999'], amount: '35.00', description: 'Refund credit' }],
    });

    const depRes = await listReclassifyLines(ctx, { accountId: acct['3910'], sourceType: 'Deposit' });
    expect(depRes.lines).toHaveLength(1);
    expect(depRes.lines[0].sourceType).toBe('Deposit');
    expect(depRes.lines[0].canReclassifyAccount).toBe(true);
    expect(depRes.lines[0].canReclassifyClass).toBe(false);
    expect(depRes.lines[0].split).toContain('1000');

    const vcRes = await listReclassifyLines(ctx, { accountId: acct['6999'], sourceType: 'Bill Credit' });
    expect(vcRes.lines).toHaveLength(1);
    expect(vcRes.lines[0].name).toBe('Acme Cloud');
    expect(vcRes.lines[0].docNum).toContain('VC-42');
    expect(vcRes.lines[0].canReclassifyAccount).toBe(true);
    expect(vcRes.lines[0].canReclassifyClass).toBe(true);

    const summary = await listReclassifyAccounts(ctx, { from: D('2026-04-01'), to: D('2026-04-30') });
    const ask = summary.accounts.find((a) => a.id === acct['6999'])!;
    expect(ask.isUncategorized).toBe(true);
    expect(ask.lineCount).toBeGreaterThanOrEqual(1);
  });

  it('skip_ineligible mode moves eligible lines, skips item lines with reasons, supports dryRun, and 1-click Undo restores both ledger and source docs', async () => {
    const item = await createItem(ctx, {
      name: 'Cloud License Item',
      type: 'non_inventory' as never,
      expenseAccountId: acct['6999'],
    });
    const exp = await createExpense(ctx, {
      vendorId,
      date: D('2026-05-05'),
      method: 'check',
      reference: 'CHK-501',
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6999'], amount: '125.00', description: 'Monthly SaaS' }],
    });
    const billItem = await createBill(ctx, {
      vendorId,
      date: D('2026-05-06'),
      billNumber: 'BILL-502',
      lines: [{ itemId: item.id, quantity: 1, amount: '80.00', description: 'Itemized license' }],
    });

    const listed = await listReclassifyLines(ctx, {
      accountId: acct['6999'],
      from: D('2026-05-01'),
      to: D('2026-05-31'),
    });
    const expLine = listed.lines.find((l) => l.sourceRef === `expense:${exp.id}`)!;
    const itemLine = listed.lines.find((l) => l.sourceRef === `bill:${billItem.id}`)!;
    expect(expLine.canReclassifyAccount).toBe(true);
    expect(itemLine.canReclassifyAccount).toBe(false);
    expect(itemLine.isItemLine).toBe(true);

    // Dry run computes impact without mutating DB.
    const preview = await reclassifyLines(ctx, {
      lineIds: [expLine.lineId, itemLine.lineId],
      newAccountId: acct['6320'],
      newClassId: classEastId,
      mode: 'skip_ineligible',
      dryRun: true,
    });
    expect(preview.batchId).toBeNull();
    expect(preview.linesChanged).toBe(1);
    expect(preview.skipped).toHaveLength(1);
    expect(preview.impact.debit).toBe('125.00');

    // Actual run in skip_ineligible mode moves the expense line & skips the item line.
    const res = await reclassifyLines(ctx, {
      lineIds: [expLine.lineId, itemLine.lineId],
      newAccountId: acct['6320'],
      newClassId: classEastId,
      mode: 'skip_ineligible',
    });
    expect(res.batchId).toBeTruthy();
    expect(res.linesChanged).toBe(1);
    expect(res.documentsUpdated).toBe(1);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].lineId).toBe(itemLine.lineId);
    expect(res.skipped[0].reason).toMatch(/item/i);
    expect(res.undo?.token).toBeTruthy();

    const [movedLine] = await db.select().from(journalEntryLines).where(eq(journalEntryLines.id, expLine.lineId));
    expect(movedLine.accountId).toBe(acct['6320']);
    expect(movedLine.classId).toBe(classEastId);
    const [movedDocLine] = await db.select().from(expenseLines).where(eq(expenseLines.expenseId, exp.id));
    expect(movedDocLine.accountId).toBe(acct['6320']);
    expect(movedDocLine.classId).toBe(classEastId);

    // History lists the batch as applied.
    const histBefore = await listReclassifyHistory(ctx);
    expect(histBefore.batches.some((b) => b.batchId === res.batchId && !b.undone)).toBe(true);

    // 1-click Undo through UndoToast performUndo restores BOTH ledger line and expense line.
    const undoRes = await performUndo(ctx, res.undo!.token);
    expect(undoRes.entityType).toBe('reclassify_batch');
    expect(undoRes.message).toMatch(/restored 1 line/i);

    const [restoredLine] = await db.select().from(journalEntryLines).where(eq(journalEntryLines.id, expLine.lineId));
    expect(restoredLine.accountId).toBe(acct['6999']);
    expect(restoredLine.classId).toBeNull();
    const [restoredDocLine] = await db.select().from(expenseLines).where(eq(expenseLines.expenseId, exp.id));
    expect(restoredDocLine.accountId).toBe(acct['6999']);
    expect(restoredDocLine.classId).toBeNull();

    // Second undo is refused cleanly with CONFLICT.
    await expect(undoReclassifyBatch(ctx, res.batchId!)).rejects.toMatchObject({ code: 'CONFLICT' });
    const histAfter = await listReclassifyHistory(ctx);
    expect(histAfter.batches.find((b) => b.batchId === res.batchId)?.undone).toBe(true);
    await expectBalanced();
  });

  it('refuses undo if a line was reclassified again afterwards, and exposes GL / TD / Register / Find / CDR metadata', async () => {
    const je = await createManualEntry(ctx, {
      date: D('2026-06-10'),
      description: 'Miscoded office purchase',
      lines: [
        { accountId: acct['6999'], debit: '50.00', classId: classEastId },
        { accountId: acct['1000'], credit: '50.00' },
      ],
    });
    const { lines } = await listReclassifyLines(ctx, { accountId: acct['6999'], from: D('2026-06-01'), to: D('2026-06-30') });
    const line = lines.find((l) => l.entryId === je.id)!;

    // 1) GL & Transaction Detail report rows carry accrual reclassify metadata; cash basis marks non-reclassifiable.
    const glAccrual = await generalLedgerReport(ctx, { from: '2026-06-01', to: '2026-06-30', accountId: acct['6999'], basis: 'accrual' });
    const glRow = glAccrual.rows.find((r) => r.reclassify?.lineId === line.lineId);
    expect(glRow?.reclassify?.canAccount).toBe(true);
    expect(glRow?.reclassify?.canClass).toBe(true);

    const tdaCash = await transactionDetailByAccount(ctx, { from: '2026-06-01', to: '2026-06-30', accountId: acct['6999'], basis: 'cash' });
    const cashRow = tdaCash.rows.find((r) => r.reclassify?.lineId === line.lineId);
    expect(cashRow?.reclassify?.canAccount).toBe(false);
    expect(cashRow?.reclassify?.blockReason).toMatch(/Accrual basis/i);

    // 2) Account Register exposes otherLineId & otherClassId for 2-line transactions.
    const reg = await accountRegister(ctx, acct['1000'], { from: D('2026-06-01'), to: D('2026-06-30') });
    const regRow = reg.rows.find((r) => r.journalEntryId === je.id)!;
    expect(regRow.otherLineId).toBe(line.lineId);
    expect(regRow.otherClassId).toBe(classEastId);

    // 3) Find Transactions exposes non-control reclassifyLines.
    const found = await findTransactions(ctx, { from: '2026-06-01', to: '2026-06-30', memo: 'Miscoded office' });
    const findRow = found.rows.find((r) => r.entryId === je.id)!;
    expect(findRow.reclassifyLines?.map((l) => l.lineId)).toEqual([line.lineId]);

    // 4) Client Data Review flags uncategorized "Ask My Accountant" with link to /accountant/reclassify.
    const cdr = await clientDataReview(ctx);
    const uncatTask = cdr.tasks.find((t) => t.key === 'uncategorized_reclassify')!;
    expect(uncatTask.issues.some((i) => i.id === `uncat:${acct['6999']}` && i.fix?.kind === 'link' && i.fix.href.includes('/accountant/reclassify'))).toBe(true);

    // 5) Reclassify batch 1 (6999 -> 6310), then batch 2 (6310 -> 6320): undoing batch 1 is refused (stale), undoing batch 2 succeeds!
    const b1 = await reclassifyLines(ctx, { lineIds: [line.lineId], newAccountId: acct['6310'], newClassId: classWestId });
    const b2 = await reclassifyLines(ctx, { lineIds: [line.lineId], newAccountId: acct['6320'] });
    await expect(undoReclassifyBatch(ctx, b1.batchId!)).rejects.toMatchObject({ code: 'CONFLICT' });
    const u2 = await undoReclassifyBatch(ctx, b2.batchId!);
    expect(u2.linesRestored).toBe(1);
    const u1 = await undoReclassifyBatch(ctx, b1.batchId!);
    expect(u1.linesRestored).toBe(1);
    const [finalLine] = await db.select().from(journalEntryLines).where(eq(journalEntryLines.id, line.lineId));
    expect(finalLine.accountId).toBe(acct['6999']);
    expect(finalLine.classId).toBe(classEastId);

    // 6) Verify closing-date override in skip_ineligible when ALL selected lines are closed-period re-throws PERIOD_CLOSED for password prompt.
    await setClosingDate(ctx, { closingDate: '2026-06-30', password: 'secret' });
    await expect(
      reclassifyLines(ctx, { lineIds: [line.lineId], newAccountId: acct['6310'], mode: 'skip_ineligible' }),
    ).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    await setClosingDate(ctx, { closingDate: null });
    await expectBalanced();
  });
});

describe('Wave 2B UI integration wiring (GL/TD, Account Registers, Find)', () => {
  const readSource = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

  it('wires direct inline & bulk reclassification into StdReportTable and StdReportView with print-hidden safety', () => {
    const tableSrc = readSource('app/reports/_components/StdReportTable.tsx');
    expect(tableSrc).toContain('renderRowStart');
    expect(tableSrc).toContain('renderHeaderStart');
    expect(tableSrc).toContain('renderRowActions');
    expect(tableSrc).toContain('export function matchesReportRowFilter');
    expect(tableSrc).toContain('data-filter-form=""');
    expect(tableSrc).toContain('print-hidden');

    const viewSrc = readSource('app/reports/_components/StdReportView.tsx');
    expect(viewSrc).toContain("reportKey === 'general-ledger' || reportKey === 'transaction-detail-by-account'");
    expect(viewSrc).toContain("canDoActivity(me, 'accounting.accountant_tools', 'modify')");
    expect(viewSrc).toContain('useRangeSelection');
    expect(viewSrc).toContain('<ReclassifyBar');
    expect(viewSrc).toContain('QuickReclassifyLineModal');
    expect(viewSrc).toContain('Switch to Accrual basis');
    expect(viewSrc).toContain('groupEligibleLineIds');
    expect(viewSrc).toContain('refreshInPlace');
    expect(viewSrc).toContain('bka:dataChangedAt');
  });

  it('wires quick-reclassify & bulk reclassify into Account Registers preserving split expansion and scroll', () => {
    const regSrc = readSource('app/registers/[accountId]/page.tsx');
    expect(regSrc).toContain('otherLineId?: string | null');
    expect(regSrc).toContain("canDoActivity(me, 'accounting.accountant_tools', 'modify')");
    expect(regSrc).toContain('useRangeSelection');
    expect(regSrc).toContain('<ReclassifyBar');
    expect(regSrc).toContain('QuickReclassifyRegisterModal');
    expect(regSrc).toContain('Bulk Reclassify');
    expect(regSrc).toContain('/accountant/reclassify?accountId=');
    expect(regSrc).toContain('toggleSplit');
    expect(regSrc).toContain('bka:dataChangedAt');
  });

  it('wires bulk reclassify & batch void handoff into Find Transactions', () => {
    const findSrc = readSource('app/find/page.tsx');
    expect(findSrc).toContain("canDoActivity(me, 'accounting.accountant_tools', 'modify')");
    expect(findSrc).toContain('useRangeSelection');
    expect(findSrc).toContain('r.reclassifyLines');
    expect(findSrc).toContain('<ReclassifyBar');
    expect(findSrc).toContain('renderHeaderStart=');
    expect(findSrc).toContain('renderRowStart=');
    expect(findSrc).toContain('/accountant/batch-void');
    expect(findSrc).toContain('bka:dataChangedAt');
  });
});
