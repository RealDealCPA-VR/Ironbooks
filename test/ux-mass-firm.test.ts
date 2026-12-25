/**
 * UX Workspace Suite Pillars 4 & 5 tests:
 *  - Zod schema `.describe()` completeness & validation (`lib/validation/uxMassFirm.ts`)
 *  - Mass Payee & Memo Cleanup (`lib/services/accountant/massCleanup.ts`)
 *  - Smart Duplicate Name Finder & Merger (`lib/services/lists/duplicateFinder.ts`)
 *  - Saved Split Templates CRUD & penny-exact remainder math (`lib/services/splitTemplates.ts`)
 *  - Inline Register Spreadsheet Batch Edit (`lib/services/registerBatchEdit.ts`)
 *  - Firm Overview multi-tenant isolation & live counts (`lib/services/firmOverview.ts`)
 *  - Per-Company Accent Color permissions & validation (`updateCompanyAccent`)
 *  - Cross-Company Template Copy idempotency & multi-tenant security (`lib/services/companyTemplateCopy.ts`)
 *  - UI / AppShell / Nav wiring contracts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { closeDb, getDb, type DB } from '@/lib/db';
import {
  accountantCopies,
  accounts,
  bankAccounts,
  bankTransactions,
  bills,
  companies,
  customers,
  depositLines,
  expenseLines,
  expenses,
  journalEntries,
  journalEntryLines,
  memorizedReports,
  reconciliationItems,
  reconciliations,
  singleUserMode,
  transactionRules,
  userCompanies,
  users,
  vendors,
} from '@/lib/db/schema';
import type { ServiceContext } from '@/lib/services/_base';
import { createCompany, setClosingDate } from '@/lib/services/company';
import { endSession, startSession } from '@/lib/services/sessions';
import { createAccount } from '@/lib/services/accounts';
import { createVendor } from '@/lib/services/vendors';
import { createCustomer } from '@/lib/services/customers';
import { createClass } from '@/lib/services/dimensions';
import { createBill } from '@/lib/services/bills';
import { createExpense } from '@/lib/services/expenses';
import { createDeposit } from '@/lib/services/deposits';
import { createInvoice } from '@/lib/services/invoices';
import { createManualEntry, accountRegister } from '@/lib/services/journal';
import { createTransfer } from '@/lib/services/transfers';
import { createBankRule } from '@/lib/services/bankRules';
import { trialBalance } from '@/lib/services/reports';
import { Money } from '@/lib/money';
import { runMassCleanup } from '@/lib/services/accountant/massCleanup';
import {
  computeNameSimilarity,
  findDuplicateNames,
  mergeDuplicatePairs,
  normalizeEntityName,
} from '@/lib/services/lists/duplicateFinder';
import {
  applySplitTemplate,
  createSplitTemplate,
  deleteSplitTemplate,
  listSplitTemplates,
  updateSplitTemplate,
} from '@/lib/services/splitTemplates';
import { batchEditRegisterRows, stripStandardPayeePrefix } from '@/lib/services/registerBatchEdit';
import { getFirmOverview, updateCompanyAccent } from '@/lib/services/firmOverview';
import { copyCompanyTemplate } from '@/lib/services/companyTemplateCopy';
import { resolveAttachmentTarget } from '@/components/RowDropAttach';
import { computeSplitAllocation } from '@/components/SplitTemplatePicker';
import * as uxSchemas from '@/lib/validation/uxMassFirm';
import { navGroups } from '@/lib/nav';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-ux-mass-firm');
let db: DB;
let userA: { id: string };
let userB: { id: string };
let userViewer: { id: string };
let company1Id: string;
let company2Id: string;
let company3Id: string; // belongs ONLY to userB
let ctx1: ServiceContext;
let ctx2: ServiceContext;
let ctx3: ServiceContext;
const acct1: Record<string, string> = {};
let classOpsId: string;
let classAdminId: string;
let bank1Id: string;

const D = (s: string) => new Date(`${s}T12:00:00Z`);

async function expectBalanced(ctx: ServiceContext) {
  const tb = await trialBalance(ctx);
  expect(tb.balanced).toBe(true);
  expect(tb.totalDebit).toBe(tb.totalCredit);
}

/** Recursively check that every field inside a Zod object/array schema carries a non-empty `.description`. */
function assertEveryFieldDescribed(schema: z.ZodTypeAny, label: string) {
  const unwrap = (s: z.ZodTypeAny): z.ZodTypeAny => {
    if (s instanceof z.ZodEffects) return unwrap(s._def.schema);
    if (s instanceof z.ZodOptional || s instanceof z.ZodNullable || s instanceof z.ZodDefault) {
      return unwrap(s._def.innerType);
    }
    return s;
  };
  const core = unwrap(schema);
  if (core instanceof z.ZodObject) {
    const shape = core.shape as Record<string, z.ZodTypeAny>;
    for (const [k, field] of Object.entries(shape)) {
      const desc = field.description ?? unwrap(field).description;
      expect(desc && desc.trim().length > 0, `${label}.${k} must have .describe()`).toBe(true);
      assertEveryFieldDescribed(field, `${label}.${k}`);
    }
  } else if (core instanceof z.ZodArray) {
    assertEveryFieldDescribed(core.element, `${label}[]`);
  }
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);

  const [uA] = await db
    .insert(users)
    .values({ email: 'firm-admin@test.local', name: 'Firm Admin', passwordHash: 'x' })
    .returning();
  const [uB] = await db
    .insert(users)
    .values({ email: 'other-tenant@test.local', name: 'Other Tenant', passwordHash: 'x' })
    .returning();
  const [uV] = await db
    .insert(users)
    .values({ email: 'firm-viewer@test.local', name: 'Firm Viewer', passwordHash: 'x' })
    .returning();
  userA = uA;
  userB = uB;
  userViewer = uV;

  const c1 = await createCompany(db, { name: 'Alpha Advisory LLC', ownerId: userA.id });
  const c2 = await createCompany(db, { name: 'Beta Client Co', ownerId: userA.id });
  const c3 = await createCompany(db, { name: 'Gamma Outsider Inc', ownerId: userB.id });
  company1Id = c1.id;
  company2Id = c2.id;
  company3Id = c3.id;

  // Give userViewer read-only access to company1 and company2.
  await db.insert(userCompanies).values([
    { userId: userViewer.id, companyId: company1Id, role: 'viewer', isActive: true },
    { userId: userViewer.id, companyId: company2Id, role: 'viewer', isActive: true },
  ]);

  ctx1 = { db, companyId: company1Id, userId: userA.id };
  ctx2 = { db, companyId: company2Id, userId: userA.id };
  ctx3 = { db, companyId: company3Id, userId: userB.id };

  const all1 = await db.select().from(accounts).where(eq(accounts.companyId, company1Id));
  for (const a of all1) acct1[a.code] = a.id;

  acct1['6310'] = (await createAccount(ctx1, { code: '6310', name: 'Software Tools', type: 'expense' as never, subtype: 'operating_expenses' })).id;
  acct1['6320'] = (await createAccount(ctx1, { code: '6320', name: 'Cloud Hosting', type: 'expense' as never, subtype: 'operating_expenses' })).id;
  acct1['6330'] = (await createAccount(ctx1, { code: '6330', name: 'Shared Utilities', type: 'expense' as never, subtype: 'operating_expenses' })).id;

  classOpsId = (await createClass(ctx1, { name: 'Operations' })).id;
  classAdminId = (await createClass(ctx1, { name: 'Admin' })).id;

  const [b1] = await db
    .insert(bankAccounts)
    .values({ companyId: company1Id, accountId: acct1['1000'], bankName: 'Main Checking', accountNumber: '1000-4242' })
    .returning();
  bank1Id = b1.id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('Zod schema validation & .describe() coverage', () => {
  it('annotates every schema field with .describe() and validates payloads cleanly', () => {
    assertEveryFieldDescribed(uxSchemas.massCleanupSchema, 'massCleanupSchema');
    assertEveryFieldDescribed(uxSchemas.duplicatesQuerySchema, 'duplicatesQuerySchema');
    assertEveryFieldDescribed(uxSchemas.duplicateMergeSchema, 'duplicateMergeSchema');
    assertEveryFieldDescribed(uxSchemas.splitTemplateLineSchema, 'splitTemplateLineSchema');
    assertEveryFieldDescribed(uxSchemas.createSplitTemplateSchema, 'createSplitTemplateSchema');
    assertEveryFieldDescribed(uxSchemas.updateSplitTemplateSchema, 'updateSplitTemplateSchema');
    assertEveryFieldDescribed(uxSchemas.registerBatchEditItemSchema, 'registerBatchEditItemSchema');
    assertEveryFieldDescribed(uxSchemas.registerBatchEditSchema, 'registerBatchEditSchema');
    assertEveryFieldDescribed(uxSchemas.companyAccentSchema, 'companyAccentSchema');
    assertEveryFieldDescribed(uxSchemas.companyCopyTemplateSchema, 'companyCopyTemplateSchema');

    expect(uxSchemas.companyAccentSchema.parse({ accentColor: 'teal' }).accentColor).toBe('#0f766e');
    expect(uxSchemas.companyAccentSchema.parse({ accentColor: '#1D4ED8' }).accentColor).toBe('#1d4ed8');
    expect(uxSchemas.companyAccentSchema.parse({ accentColor: null }).accentColor).toBeNull();
    expect(uxSchemas.companyAccentSchema.safeParse({ accentColor: 'not-a-color' }).success).toBe(false);
    expect(uxSchemas.massCleanupSchema.safeParse({ lineIds: [] }).success).toBe(false);
  });
});

describe('Pillar 4.1: Mass Payee & Memo Cleanup', () => {
  it('updates memos & payees on eligible expenses/deposits/JEs while skipping A/P bills, A/R invoices, reconciled, and closed rows', async () => {
    const vOrig = await createVendor(ctx1, { displayName: 'Old Supplier' });
    const vClean = await createVendor(ctx1, { displayName: 'Amazon' });
    const cust = await createCustomer(ctx1, { displayName: 'Acme Customer' });

    const exp = await createExpense(ctx1, {
      vendorId: vOrig.id,
      date: D('2026-04-10'),
      method: 'check',
      reference: 'CHK-101',
      paymentAccountId: acct1['1000'],
      memo: 'Initial',
      lines: [{ accountId: acct1['6310'], amount: '75.00', description: 'Old line memo' }],
    });

    const bill = await createBill(ctx1, {
      vendorId: vOrig.id,
      date: D('2026-04-11'),
      billNumber: 'BILL-101',
      lines: [{ accountId: acct1['6310'], amount: '120.00', description: 'Bill line' }],
    });

    const inv = await createInvoice(ctx1, {
      customerId: cust.id,
      date: D('2026-04-12'),
      dueDate: D('2026-05-12'),
      lines: [{ accountId: acct1['4000'], description: 'Consulting', quantity: 1, rate: '200.00', amount: '200.00' }],
    });

    const je = await createManualEntry(ctx1, {
      date: D('2026-04-13'),
      description: 'Raw manual entry',
      lines: [
        { accountId: acct1['6310'], debit: '30.00', memo: 'JE memo' },
        { accountId: acct1['1000'], credit: '30.00', memo: 'JE cash' },
      ],
    });

    // Reconciled check that MUST be skipped.
    const recExp = await createExpense(ctx1, {
      vendorId: vOrig.id,
      date: D('2026-04-14'),
      method: 'check',
      reference: 'CHK-102',
      paymentAccountId: acct1['1000'],
      lines: [{ accountId: acct1['6310'], amount: '45.00', description: 'Reconciled item' }],
    });
    const [rec] = await db
      .insert(reconciliations)
      .values({
        bankAccountId: bank1Id,
        statementDate: D('2026-04-30'),
        statementBalance: '-45.00',
        status: 'completed',
        createdBy: userA.id,
      })
      .returning();
    const recLines = await db
      .select()
      .from(journalEntryLines)
      .where(eq(journalEntryLines.journalEntryId, recExp.postedEntryId!));
    const recBankLine = recLines.find((l) => l.accountId === acct1['1000'])!;
    const recExpLine = recLines.find((l) => l.accountId === acct1['6310'])!;
    await db.insert(reconciliationItems).values({
      reconciliationId: rec.id,
      journalEntryLineId: recBankLine.id,
      isCleared: true,
    });

    const [expLine] = await db
      .select()
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, exp.postedEntryId!), eq(journalEntryLines.accountId, acct1['6310'])));
    const [billLine] = await db
      .select()
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, bill.postedEntryId!), eq(journalEntryLines.accountId, acct1['6310'])));
    const [invLine] = await db
      .select()
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, inv.postedEntryId!), eq(journalEntryLines.accountId, acct1['4000'])));
    const [jeLine] = await db
      .select()
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, je.id), eq(journalEntryLines.accountId, acct1['6310'])));

    // 1) Payee + Memo cleanup in skip_ineligible mode:
    //    - exp + je succeed; bill, inv, and reconciled check MUST be skipped with Entry # reasons!
    const res = await runMassCleanup(ctx1, {
      lineIds: [expLine.id, billLine.id, invLine.id, jeLine.id, recExpLine.id],
      memo: 'Standardized Q2',
      memoMode: 'replace',
      vendorId: vClean.id,
      mode: 'skip_ineligible',
    });

    expect(res.entriesUpdated).toBe(2);
    expect(res.linesUpdated).toBe(2);
    expect(res.skipped).toHaveLength(3);
    expect(res.skipped.some((s) => s.lineId === billLine.id && /Entry #\d+/.test(s.reason))).toBe(true);
    expect(res.skipped.some((s) => s.lineId === invLine.id && /Entry #\d+/.test(s.reason))).toBe(true);
    expect(res.skipped.some((s) => s.lineId === recExpLine.id && /reconcil/i.test(s.reason))).toBe(true);

    // Expense doc & journal entry synced cleanly.
    const [updatedExp] = await db.select().from(expenses).where(eq(expenses.id, exp.id));
    expect(updatedExp.vendorId).toBe(vClean.id);
    expect(updatedExp.payeeName).toBe('Amazon');
    const [updatedExpDocLine] = await db.select().from(expenseLines).where(eq(expenseLines.expenseId, exp.id));
    expect(updatedExpDocLine.description).toBe('Standardized Q2');
    const [updatedJe] = await db.select().from(journalEntries).where(eq(journalEntries.id, je.id));
    expect(updatedJe.description).toBe('Amazon');

    // Bill & reconciled expense untouched!
    const [untouchedBill] = await db.select().from(bills).where(eq(bills.id, bill.id));
    expect(untouchedBill.vendorId).toBe(vOrig.id);
    const [untouchedRecExp] = await db.select().from(expenses).where(eq(expenses.id, recExp.id));
    expect(untouchedRecExp.vendorId).toBe(vOrig.id);

    // 2) Memo-only cleanup works on open bills (append mode) and respects closing dates!
    const memoRes = await runMassCleanup(ctx1, {
      lineIds: [billLine.id],
      memo: '[Reviewed]',
      memoMode: 'append',
      mode: 'skip_ineligible',
    });
    expect(memoRes.linesUpdated).toBe(1);
    const [appendedBillLine] = await db.select().from(journalEntryLines).where(eq(journalEntryLines.id, billLine.id));
    expect(appendedBillLine.memo).toContain('[Reviewed]');

    // Closed period check: closing date 2026-04-30 blocks April entry without override.
    await setClosingDate(ctx1, { closingDate: '2026-04-30', password: 'pw' });
    await expect(
      runMassCleanup(ctx1, { lineIds: [expLine.id], memo: 'Blocked', mode: 'skip_ineligible' }),
    ).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    await setClosingDate(ctx1, { closingDate: null });

    await expectBalanced(ctx1);
  });
});

describe('Pillar 4.1b: Smart Duplicate Name Finder & Merger', () => {
  it('normalizes AMZN/Amazon & corporate suffixes, clusters duplicates, and merges via lib/services/merge.ts', async () => {
    expect(normalizeEntityName('AMZN Mktp US')).toBe('amazon');
    expect(normalizeEntityName('Amazon.com, Inc.')).toBe('amazon');
    expect(normalizeEntityName('SQ *BLUE BOTTLE COFFEE #412')).toBe('blue bottle coffee');
    expect(computeNameSimilarity('AMZN Mktp US', 'Amazon.com, Inc.')).toBe(1);

    const v1 = await createVendor(ctx1, { displayName: 'AMZN Mktp US' });
    const v2 = await createVendor(ctx1, { displayName: 'Amazon.com, Inc.' });
    const vDistinct = await createVendor(ctx1, { displayName: 'Zebra Logistics LLC' });

    // Create 2 expenses on v2 and 1 on v1 so v2 is picked as master.
    await createExpense(ctx1, {
      vendorId: v2.id,
      date: D('2026-05-01'),
      method: 'check',
      paymentAccountId: acct1['1000'],
      lines: [{ accountId: acct1['6310'], amount: '25.00' }],
    });
    await createExpense(ctx1, {
      vendorId: v2.id,
      date: D('2026-05-02'),
      method: 'check',
      paymentAccountId: acct1['1000'],
      lines: [{ accountId: acct1['6310'], amount: '35.00' }],
    });
    await createExpense(ctx1, {
      vendorId: v1.id,
      date: D('2026-05-03'),
      method: 'check',
      paymentAccountId: acct1['1000'],
      lines: [{ accountId: acct1['6310'], amount: '15.00' }],
    });

    const found = await findDuplicateNames(ctx1, { type: 'vendor' });
    const amznCluster = found.clusters.find(
      (c) => c.items.some((i) => i.id === v1.id) && c.items.some((i) => i.id === v2.id),
    );
    expect(amznCluster).toBeDefined();
    expect(amznCluster!.similarityScore).toBeGreaterThanOrEqual(0.95);
    expect(amznCluster!.items.some((i) => i.id === vDistinct.id)).toBe(false);
    expect(amznCluster!.suggestedMasterId).toBe(v2.id);

    // Merge v1 into v2 via duplicateFinder -> mergeVendors.
    const mergeRes = await mergeDuplicatePairs(ctx1, 'vendor', [{ fromId: v1.id, toId: v2.id }]);
    expect(mergeRes.merged).toHaveLength(1);
    expect(mergeRes.failed).toHaveLength(0);

    const [deactivated] = await db.select().from(vendors).where(eq(vendors.id, v1.id));
    expect(deactivated.isActive).toBe(false);
    const v2Expenses = await db.select().from(expenses).where(eq(expenses.vendorId, v2.id));
    expect(v2Expenses.length).toBeGreaterThanOrEqual(3);
    await expectBalanced(ctx1);
  });
});

describe('Pillar 4.2: Saved Split Templates CRUD & penny-exact allocation', () => {
  it('performs full CRUD and allocates percentage remainders with zero penny drift', async () => {
    const created = await createSplitTemplate(ctx1, {
      name: 'Three-Way Office Split',
      description: 'Equal thirds across departments',
      mode: 'percent',
      lines: [
        { accountId: acct1['6310'], classId: classOpsId, percent: 33.33, memo: 'Ops share' },
        { accountId: acct1['6320'], classId: classAdminId, percent: 33.33, memo: 'Admin share' },
        { accountId: acct1['6330'], percent: 33.34, memo: 'Remainder share' },
      ],
    });
    expect(created.id).toBeTruthy();
    expect(created.lines).toHaveLength(3);

    // Reject percent total != 100%.
    await expect(
      createSplitTemplate(ctx1, {
        name: 'Bad Split',
        mode: 'percent',
        lines: [
          { accountId: acct1['6310'], percent: 50 },
          { accountId: acct1['6320'], percent: 40 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // Penny-exact remainder math across tricky edge cases:
    const alloc100 = applySplitTemplate(created, '100.00');
    expect(alloc100.lines.map((l) => l.amount)).toEqual(['33.33', '33.33', '33.34']);
    expect(Money.add(...alloc100.lines.map((l) => l.amount)).toFixed(2)).toBe('100.00');
    expect(alloc100.remainder).toBe('0.00');

    const alloc10 = applySplitTemplate(
      {
        mode: 'percent',
        lines: [
          { accountId: acct1['6310'], percent: 33.3333 },
          { accountId: acct1['6320'], percent: 33.3333 },
          { accountId: acct1['6330'], percent: 33.3334 },
        ],
      },
      '10.00',
    );
    expect(alloc10.lines.map((l) => l.amount)).toEqual(['3.33', '3.33', '3.34']);
    expect(alloc10.allocatedTotal).toBe('10.00');

    const allocPenny = applySplitTemplate(
      {
        mode: 'percent',
        lines: [
          { accountId: acct1['6310'], percent: 50 },
          { accountId: acct1['6320'], percent: 50 },
        ],
      },
      '0.01',
    );
    expect(allocPenny.lines.map((l) => l.amount)).toEqual(['0.01', '0.00']);
    expect(allocPenny.allocatedTotal).toBe('0.01');

    const allocNegative = applySplitTemplate(created, '-100.00');
    expect(allocNegative.lines.map((l) => l.amount)).toEqual(['-33.33', '-33.33', '-33.34']);
    expect(allocNegative.allocatedTotal).toBe('-100.00');

    // Tiny-amount clamping: $0.02 split [30, 30, 30, 10] must NEVER invert the final line's sign!
    const tinyTpl = {
      mode: 'percent' as const,
      lines: [
        { accountId: acct1['6310'], percent: 30 },
        { accountId: acct1['6320'], percent: 30 },
        { accountId: acct1['6330'], percent: 30 },
        { accountId: acct1['6000'], percent: 10 },
      ],
    };
    const allocTiny = applySplitTemplate(tinyTpl, '0.02');
    expect(allocTiny.lines.map((l) => l.amount)).toEqual(['0.01', '0.01', '0.00', '0.00']);
    expect(allocTiny.allocatedTotal).toBe('0.02');
    expect(allocTiny.lines.every((l) => !Money.of(l.amount).isNegative())).toBe(true);
    expect(computeSplitAllocation(tinyTpl, '0.02').map((l) => l.amount)).toEqual(['0.01', '0.01', '0.00', '0.00']);

    // Inactive accounts must be rejected on create/update.
    const inactiveAcct = await createAccount(ctx1, {
      code: '6399',
      name: 'Retired Expense',
      type: 'expense' as never,
      subtype: 'operating_expenses',
    });
    await db.update(accounts).set({ isActive: false }).where(eq(accounts.id, inactiveAcct.id));
    await expect(
      createSplitTemplate(ctx1, {
        name: 'Uses Inactive Account',
        mode: 'percent',
        lines: [
          { accountId: inactiveAcct.id, percent: 50 },
          { accountId: acct1['6310'], percent: 50 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // Update & soft-delete
    const updated = await updateSplitTemplate(ctx1, created.id, { name: 'Updated Split' });
    expect(updated.name).toBe('Updated Split');

    const activeBefore = await listSplitTemplates(ctx1);
    expect(activeBefore.some((t) => t.id === created.id)).toBe(true);

    await deleteSplitTemplate(ctx1, created.id);
    const activeAfter = await listSplitTemplates(ctx1);
    expect(activeAfter.some((t) => t.id === created.id)).toBe(false);
  });
});

describe('Pillar 4.3: Inline Register Spreadsheet Batch Edit', () => {
  it('saves ref/memo/payee/offsetAccount/class inline and skips reconciled & split rows cleanly', async () => {
    const editableExp = await createExpense(ctx1, {
      payeeName: 'Draft Payee',
      date: D('2026-06-05'),
      method: 'check',
      reference: '2001',
      paymentAccountId: acct1['1000'],
      memo: 'Old memo',
      lines: [{ accountId: acct1['6310'], amount: '60.00', description: 'Old memo' }],
    });

    const splitExp = await createExpense(ctx1, {
      payeeName: 'Split Payee',
      date: D('2026-06-06'),
      method: 'check',
      reference: '2002',
      paymentAccountId: acct1['1000'],
      lines: [
        { accountId: acct1['6310'], amount: '40.00' },
        { accountId: acct1['6320'], amount: '20.00' },
      ],
    });

    const recExp = await createExpense(ctx1, {
      payeeName: 'Locked Payee',
      date: D('2026-06-07'),
      method: 'check',
      reference: '2003',
      paymentAccountId: acct1['1000'],
      lines: [{ accountId: acct1['6310'], amount: '55.00' }],
    });
    const [rec2] = await db
      .insert(reconciliations)
      .values({
        bankAccountId: bank1Id,
        statementDate: D('2026-06-30'),
        statementBalance: '-55.00',
        status: 'completed',
        createdBy: userA.id,
      })
      .returning();
    const [recBankLine] = await db
      .select()
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, recExp.postedEntryId!), eq(journalEntryLines.accountId, acct1['1000'])));
    await db.insert(reconciliationItems).values({
      reconciliationId: rec2.id,
      journalEntryLineId: recBankLine.id,
      isCleared: true,
    });

    const reg = await accountRegister(ctx1, acct1['1000'], { from: D('2026-06-01'), to: D('2026-06-30') });
    const rowEditable = reg.rows.find((r) => r.journalEntryId === editableExp.postedEntryId)!;
    const rowSplit = reg.rows.find((r) => r.journalEntryId === splitExp.postedEntryId)!;
    const rowRec = reg.rows.find((r) => r.journalEntryId === recExp.postedEntryId)!;

    const batchRes = await batchEditRegisterRows(ctx1, acct1['1000'], {
      edits: [
        {
          lineId: rowEditable.lineId,
          ref: '2099',
          memo: 'Inline updated memo',
          payeeName: 'Clean Payee Inc',
          offsetAccountId: acct1['6320'],
          classId: classOpsId,
        },
        { lineId: rowSplit.lineId, memo: 'Should skip split' },
        { lineId: rowRec.lineId, memo: 'Should skip reconciled' },
      ],
      mode: 'skip_ineligible',
    });

    expect(batchRes.updated).toBe(1);
    expect(batchRes.skipped).toHaveLength(2);
    expect(batchRes.skipped.some((s) => s.lineId === rowSplit.lineId && /split/i.test(s.reason))).toBe(true);
    expect(batchRes.skipped.some((s) => s.lineId === rowRec.lineId && /reconcil/i.test(s.reason))).toBe(true);

    // Verify ledger + source expense synced cleanly!
    const [expAfter] = await db.select().from(expenses).where(eq(expenses.id, editableExp.id));
    expect(expAfter.reference).toBe('2099');
    expect(expAfter.payeeName).toBe('Clean Payee Inc');
    expect(expAfter.memo).toBe('Inline updated memo');
    const [expLineAfter] = await db.select().from(expenseLines).where(eq(expenseLines.expenseId, editableExp.id));
    expect(expLineAfter.accountId).toBe(acct1['6320']);
    expect(expLineAfter.classId).toBe(classOpsId);

    // Reconciled check untouched!
    const [recAfter] = await db.select().from(expenses).where(eq(expenses.id, recExp.id));
    expect(recAfter.payeeName).toBe('Locked Payee');

    // Double-prefix stripping: passing "Check — Clean Payee Inc" never saves "Check — Check — ..."!
    expect(stripStandardPayeePrefix('Check — Amazon')).toBe('Amazon');
    expect(stripStandardPayeePrefix('Credit card charge — Uber')).toBe('Uber');
    await batchEditRegisterRows(ctx1, acct1['1000'], {
      edits: [{ lineId: rowEditable.lineId, payeeName: 'Check — Clean Payee Prime' }],
      mode: 'all',
    });
    const [expNoDouble] = await db.select().from(expenses).where(eq(expenses.id, editableExp.id));
    expect(expNoDouble.payeeName).toBe('Clean Payee Prime');
    const [jeNoDouble] = await db.select().from(journalEntries).where(eq(journalEntries.id, editableExp.postedEntryId!));
    expect(jeNoDouble.description).toBe('Check — Clean Payee Prime');

    // Transfer entries must be cleanly skipped (never rewritten without syncing transfers table).
    const xfer = await createTransfer(ctx1, {
      date: D('2026-06-08'),
      fromAccountId: acct1['1000'],
      toAccountId: acct1['1010'],
      amount: '100.00',
      memo: 'Bank transfer',
    });
    const regAfterXfer = await accountRegister(ctx1, acct1['1000'], { from: D('2026-06-01'), to: D('2026-06-30') });
    const rowXfer = regAfterXfer.rows.find((r) => r.journalEntryId === xfer.postedEntryId)!;
    const xferEdit = await batchEditRegisterRows(ctx1, acct1['1000'], {
      edits: [{ lineId: rowXfer.lineId, memo: 'Should skip transfer' }],
      mode: 'skip_ineligible',
    });
    expect(xferEdit.updated).toBe(0);
    expect(xferEdit.skipped).toHaveLength(1);
    expect(xferEdit.skipped[0].reason).toMatch(/transfer/i);

    // Deposit payee-only edit preserves existing depositLines.description and clears stale GL entity!
    const vDep = await createVendor(ctx1, { displayName: 'Refund Vendor' });
    const dep = await createDeposit(ctx1, {
      depositAccountId: acct1['1000'],
      date: D('2026-06-09'),
      memo: 'Deposit header memo',
      extraLines: [
        { accountId: acct1['4900'], amount: '80.00', description: 'Keep this line memo', entityType: 'vendor', entityId: vDep.id },
      ],
    });
    const regDep = await accountRegister(ctx1, acct1['1000'], { from: D('2026-06-01'), to: D('2026-06-30') });
    const rowDep = regDep.rows.find((r) => r.journalEntryId === dep.postedEntryId)!;
    const depEdit = await batchEditRegisterRows(ctx1, acct1['1000'], {
      edits: [{ lineId: rowDep.lineId, payeeName: 'Deposit — Reimbursed Co' }],
      mode: 'all',
    });
    expect(depEdit.updated).toBe(1);
    const [depLineAfter] = await db.select().from(depositLines).where(eq(depositLines.depositId, dep.id));
    expect(depLineAfter.description).toBe('Keep this line memo');
    expect(depLineAfter.entityId).toBeNull();
    const [depGlCredit] = await db
      .select()
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, dep.postedEntryId!), eq(journalEntryLines.accountId, acct1['4900'])));
    expect(depGlCredit.entityId).toBeNull();

    // Non-control register: classId edit updates the expense detail line, NEVER the bank control line!
    const expReg = await accountRegister(ctx1, acct1['6320'], { from: D('2026-06-01'), to: D('2026-06-30') });
    const expRegRow = expReg.rows.find((r) => r.journalEntryId === editableExp.postedEntryId)!;
    const expClassEdit = await batchEditRegisterRows(ctx1, acct1['6320'], {
      edits: [{ lineId: expRegRow.lineId, classId: classAdminId }],
      mode: 'all',
    });
    expect(expClassEdit.updated).toBe(1);
    const expLinesCheck = await db
      .select()
      .from(journalEntryLines)
      .where(eq(journalEntryLines.journalEntryId, editableExp.postedEntryId!));
    expect(expLinesCheck.find((l) => l.accountId === acct1['6320'])?.classId).toBe(classAdminId);
    expect(expLinesCheck.find((l) => l.accountId === acct1['1000'])?.classId).toBeNull();

    // Accountant's Copy guard: active accountant-side copy rejects inline batch edit with FORBIDDEN.
    const [acRow] = await db
      .insert(accountantCopies)
      .values({
        companyId: company1Id,
        side: 'accountant',
        dividingDate: '2026-06-30',
        status: 'open',
        fileToken: 'test-ac-token-batch-edit',
      })
      .returning();
    try {
      await expect(
        batchEditRegisterRows(ctx1, acct1['1000'], {
          edits: [{ lineId: rowEditable.lineId, memo: 'Blocked by Accountant Copy' }],
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    } finally {
      await db.delete(accountantCopies).where(eq(accountantCopies.id, acRow.id));
    }

    await expectBalanced(ctx1);
  });
});

describe('Pillar 5: Firm Overview, Accent Color & Cross-Company Template Copy', () => {
  it('strictly isolates firm overview by membership and computes live health counts', async () => {
    // Seed 2 unreviewed bank transactions in company1.
    await db.insert(bankTransactions).values([
      { companyId: company1Id, bankAccountId: bank1Id, date: D('2026-07-01'), description: 'Coffee', amount: '-5.50', matched: false, excluded: false },
      { companyId: company1Id, bankAccountId: bank1Id, date: D('2026-07-02'), description: 'Lunch', amount: '-18.00', matched: false, excluded: false },
    ]);
    await setClosingDate(ctx1, { closingDate: '2026-03-31' });

    const overviewA = await getFirmOverview(db, userA.id, company1Id);
    const idsA = overviewA.companies.map((c) => c.companyId);
    expect(idsA).toContain(company1Id);
    expect(idsA).toContain(company2Id);
    expect(idsA).not.toContain(company3Id); // strict multi-tenant isolation!

    const c1Row = overviewA.companies.find((c) => c.companyId === company1Id)!;
    expect(c1Row.isActive).toBe(true);
    expect(c1Row.unreviewedBankCount).toBe(2);
    expect(c1Row.closedThroughDate).toBe('2026-03-31');
    expect(c1Row.lastReconciledDate).toBe('2026-06-30');
    expect(c1Row.openAttentionCount).toBeGreaterThanOrEqual(2);

    // Outsider userB ONLY sees company3.
    const overviewB = await getFirmOverview(db, userB.id, company3Id);
    expect(overviewB.companies.map((c) => c.companyId)).toEqual([company3Id]);

    await setClosingDate(ctx1, { closingDate: null });
  });

  it('enforces admin/owner permissions and membership isolation on accent color updates', async () => {
    const setRes = await updateCompanyAccent(db, userA.id, company1Id, 'teal');
    expect(setRes.accentColor).toBe('#0f766e');

    const [row] = await db.select({ accentColor: companies.accentColor }).from(companies).where(eq(companies.id, company1Id));
    expect(row.accentColor).toBe('#0f766e');

    // Viewer cannot change accent color (403 FORBIDDEN).
    await expect(updateCompanyAccent(db, userViewer.id, company1Id, '#1d4ed8')).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Non-member outsider gets 404 NOT_FOUND even when single-user mode is active (zero info leak!),
    // while an authorized member on another session still hits 403 FORBIDDEN (proving the lock is live).
    const holderSess = await startSession(db, { userId: userA.id, companyId: company1Id });
    const otherSess = await startSession(db, { userId: userA.id, companyId: company1Id });
    await db.insert(singleUserMode).values({
      id: company1Id,
      sessionId: holderSess.id,
      userId: userA.id,
    });
    try {
      await expect(
        updateCompanyAccent(db, userA.id, company1Id, '#1d4ed8', otherSess.id),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        updateCompanyAccent(db, userB.id, company1Id, '#1d4ed8', otherSess.id),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        copyCompanyTemplate(
          db,
          userB.id,
          { sourceCompanyId: company3Id, targetCompanyId: company1Id, chartOfAccounts: true },
          otherSess.id,
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      await db.delete(singleUserMode).where(eq(singleUserMode.id, company1Id));
      await endSession(db, holderSess.id);
      await endSession(db, otherSess.id);
    }

    // Clearing accent sets null.
    const cleared = await updateCompanyAccent(db, userA.id, company1Id, null);
    expect(cleared.accentColor).toBeNull();
  });

  it('copies Chart of Accounts, Bank Rules, and Memorized Reports idempotently with strict cross-tenant guards', async () => {
    // Seed a custom parent/child account, a bank rule, and a memorized report in company1.
    const parentAcct = await createAccount(ctx1, {
      code: '6800',
      name: 'Firm Technology',
      type: 'expense' as never,
      subtype: 'operating_expenses',
    });
    const childAcct = await createAccount(ctx1, {
      code: '6810',
      name: 'AI Subscriptions',
      type: 'expense' as never,
      subtype: 'operating_expenses',
      parentId: parentAcct.id,
    });
    await createBankRule(ctx1, {
      name: 'OpenAI Auto Rule',
      matchField: 'any',
      matchOperator: 'contains',
      matchValue: 'OPENAI',
      setAccountId: childAcct.id,
      setPayee: 'OpenAI',
      mode: 'suggest',
    });
    // Create a matching class in target company2 & embed classId + cross-tenant customerId/vendorIds in memorized report config.
    const tgtClassOpsId = (await createClass(ctx2, { name: 'Operations' })).id;
    const srcOnlyCustomer = await createCustomer(ctx1, { displayName: 'Source Only Client' });
    const srcOnlyVendor = await createVendor(ctx1, { displayName: 'Source Only Vendor' });
    await db.insert(memorizedReports).values({
      companyId: company1Id,
      name: 'Monthly Tech Spend',
      reportType: 'general-ledger',
      config: {
        basis: 'accrual',
        accountId: childAcct.id,
        classId: classOpsId,
        classIds: [classOpsId, classAdminId],
        customerId: srcOnlyCustomer.id,
        vendorIds: [srcOnlyVendor.id],
      },
    });

    // Security: viewer on target company2 is forbidden; outsider userB is NOT_FOUND.
    await expect(
      copyCompanyTemplate(db, userViewer.id, {
        sourceCompanyId: company1Id,
        targetCompanyId: company2Id,
        chartOfAccounts: true,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      copyCompanyTemplate(db, userA.id, {
        sourceCompanyId: company1Id,
        targetCompanyId: company3Id,
        chartOfAccounts: true,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // First copy into company2: copies missing COA + remaps parentId + remaps rule & memorized report accountId!
    const first = await copyCompanyTemplate(db, userA.id, {
      sourceCompanyId: company1Id,
      targetCompanyId: company2Id,
      chartOfAccounts: true,
      bankRules: true,
      memorizedReports: true,
    });
    expect(first.accountsCopied).toBeGreaterThanOrEqual(5); // 6310, 6320, 6330, 6800, 6810
    expect(first.rulesCopied).toBe(1);
    expect(first.reportsCopied).toBe(1);

    const tgtAccts = await db.select().from(accounts).where(eq(accounts.companyId, company2Id));
    const tgtParent = tgtAccts.find((a) => a.code === '6800')!;
    const tgtChild = tgtAccts.find((a) => a.code === '6810')!;
    expect(tgtParent).toBeDefined();
    expect(tgtChild.parentId).toBe(tgtParent.id);

    const tgtRules = await db.select().from(transactionRules).where(eq(transactionRules.companyId, company2Id));
    const copiedRule = tgtRules.find((r) => r.name === 'OpenAI Auto Rule')!;
    expect(copiedRule.setAccountId).toBe(tgtChild.id); // remapped to company2's account ID!
    expect(copiedRule.bankAccountId).toBeNull();

    const tgtReports = await db.select().from(memorizedReports).where(eq(memorizedReports.companyId, company2Id));
    const copiedReport = tgtReports.find((r) => r.name === 'Monthly Tech Spend')!;
    const copiedCfg = copiedReport.config as Record<string, unknown>;
    expect(copiedCfg.accountId).toBe(tgtChild.id);
    expect(copiedCfg.classId).toBe(tgtClassOpsId);
    expect(copiedCfg.classIds).toEqual([tgtClassOpsId]); // unmapped Admin class dropped cleanly
    expect(copiedCfg.customerId).toBeUndefined(); // cross-tenant customer UUID stripped
    expect(copiedCfg.vendorIds).toBeUndefined(); // cross-tenant vendor UUID array stripped

    // Second copy is 100% idempotent — zero duplicates created!
    const second = await copyCompanyTemplate(db, userA.id, {
      sourceCompanyId: company1Id,
      targetCompanyId: company2Id,
      chartOfAccounts: true,
      bankRules: true,
      memorizedReports: true,
    });
    expect(second.accountsCopied).toBe(0);
    expect(second.rulesCopied).toBe(0);
    expect(second.reportsCopied).toBe(0);
    expect(second.skipped.accounts).toBeGreaterThanOrEqual(5);
    expect(second.skipped.rules).toBeGreaterThanOrEqual(1);
    expect(second.skipped.reports).toBeGreaterThanOrEqual(1);
  });
});

describe('UI & Navigation contracts', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

  it('registers Client Questions under Admin/Accountant in lib/nav.ts', () => {
    const admin = navGroups.find((g) => g.heading === 'Admin')!;
    expect(admin.links.some((l) => l.path === '/accountant/client-questions' && l.label === 'Client Questions')).toBe(true);
  });

  it('wires accent strip, Ctrl+Shift+C CompanySwitcherModal, and preserves AppShell invariants', () => {
    const shell = read('components/AppShell.tsx');
    expect(shell).toContain("className={rc('flex lg:hidden w-40')}");
    expect(shell).toContain('{nav.path === AGENT_REQUESTS_HREF && <AgentRequestsBadge />}');
    expect(shell).toContain('data-company-accent-strip=""');
    expect(shell).toContain('<CompanySwitcherModal');
    expect(shell).toContain('Switch company (Ctrl+Shift+C)');
  });

  it('wires inline edit, RowDropAttachTr, SplitTemplatePicker, and ShortcutHintBar into Register while preserving invariants', () => {
    const reg = read('app/registers/[accountId]/page.tsx');
    expect(reg).toContain('onSaved={() => load(resultFrom, resultTo, resultSearch)}');
    expect(reg).toContain('Edit inline');
    expect(reg).toContain('<RowDropAttachTr');
    expect(reg).toContain('<SplitTemplatePicker');
    expect(reg).toContain('<ShortcutHintBar');
    expect(reg).toContain('/batch-edit');
  });

  it('wires Bulk Memo & Payee Cleanup into Reclassify while preserving KB labels and ids', () => {
    const rc = read('app/accountant/reclassify/page.tsx');
    expect(rc).toContain('Account to look in');
    expect(rc).toContain('Show transactions');
    expect(rc).toContain('id="rc-acct"');
    expect(rc).toContain('accountInputId="rc-new"');
    expect(rc).toContain('classSelectId="rc-class"');
    expect(rc).toContain('Bulk Memo &amp; Payee Cleanup');
    expect(rc).toContain('/api/accountant/mass-cleanup');
  });

  it('resolveAttachmentTarget falls back to journal_entry for customer:/vendor: payment sourceRefs', () => {
    const jeId = '11111111-2222-4333-8444-555555555555';
    const docId = '22222222-3333-4444-8555-666666666666';
    expect(resolveAttachmentTarget(`expense:${docId}`, jeId)).toEqual({ entityType: 'expense', entityId: docId });
    expect(resolveAttachmentTarget(`bill:${docId}`, jeId)).toEqual({ entityType: 'bill', entityId: docId });
    expect(resolveAttachmentTarget(`customer:${docId}`, jeId)).toEqual({ entityType: 'journal_entry', entityId: jeId });
    expect(resolveAttachmentTarget(`vendor:${docId}`, jeId)).toEqual({ entityType: 'journal_entry', entityId: jeId });
    expect(resolveAttachmentTarget('manual', jeId)).toEqual({ entityType: 'journal_entry', entityId: jeId });
  });
});
