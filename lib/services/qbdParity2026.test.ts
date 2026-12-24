/**
 * Integration tests covering the 2026 QuickBooks Desktop parity fixes:
 *  - openItemStatement foreign-currency invoice/payment home-currency consistency
 *  - jobEstimatesVsActuals per-job estimates + jobTypeId filtering
 *  - unbilledCostsByJob resolving Billing Rate Levels on time entries
 *  - Advanced Pricing rules matching salesRepId/jobId on estimates and classId/jobId on credit memos
 *  - Make Deposits negative extra lines (merchant fees) + classId on extra lines
 *  - Reconcile includeAfterStatementDate / allowAfterStatementDate toggle
 *  - Fixed Asset disposal GL posting (gain, loss, scrap)
 *  - W-2 full SSN rendering when unmaskSsn=true and combined batch W-2 PDF
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { PDFDocument } from 'pdf-lib';
import { getDb, closeDb, type DB } from '@/lib/db';
import {
  accounts,
  bankAccounts,
  classes,
  companies,
  customers,
  employees,
  items,
  jobs,
  jobTypes,
  journalEntryLines,
  salesReps,
  timeEntries,
  users,
} from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createBankAccount } from './bankAccounts';
import { setBaseCurrency, upsertCurrency } from './currencies';
import { createInvoice } from './invoices';
import { receivePayment } from './payments';
import { openItemStatement } from './statements';
import { createEstimate } from './estimates';
import { createCreditMemo } from './creditMemos';
import { createPriceRule, updatePricingSettings } from './pricing';
import { createBillingRateLevel, assignBillingRateLevel } from './lists/billingRates';
import { jobEstimatesVsActuals, unbilledCostsByJob } from './reportsJobsTime';
import { createDeposit, getDeposit } from './deposits';
import { startReconciliation, listClearable, toggleCleared } from './reconcile';
import { postJournalEntry } from './posting';
import { createAsset, postDepreciation, disposeAsset } from './fixedAssets';
import { trialBalance } from './reports';
import { renderW2BatchPdf, renderW2Pdf } from '@/lib/pdf/payrollForms';
import { drawnText } from '@/test/helpers/pdfDrawnText';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-qbd-parity-2026');

let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [user] = await db
    .insert(users)
    .values({ email: 'qbd-parity@test.local', name: 'QBD Tester', passwordHash: 'x' })
    .returning();
  const [company] = await db
    .insert(companies)
    .values({
      name: 'QBD Parity Co',
      ownerId: user.id,
      settings: { multiCurrencyEnabled: true, classTrackingEnabled: true },
    })
    .returning();
  ctx = { db, companyId: company.id, userId: user.id };

  const defs: Array<[string, string, string, string]> = [
    ['1000', 'Checking', 'asset', 'checking'],
    ['1050', 'Undeposited Funds', 'asset', 'undeposited_funds'],
    ['1200', 'Accounts Receivable', 'asset', 'accounts_receivable'],
    ['1500', 'Equipment', 'asset', 'fixed_assets'],
    ['1590', 'Accumulated Depreciation', 'asset', 'fixed_assets'],
    ['2200', 'Sales Tax Payable', 'liability', 'other_current_liability'],
    ['3000', 'Owner Equity', 'equity', 'owners_equity'],
    ['4000', 'Sales Income', 'revenue', 'sales'],
    ['6100', 'Merchant Fees', 'expense', 'operating_expenses'],
    ['6800', 'Depreciation Expense', 'expense', 'operating_expenses'],
    ['7100', 'Gain/Loss on Disposal of Assets', 'expense', 'other_expense'],
  ];
  for (const [code, name, type, subtype] of defs) {
    acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
  }

  await setBaseCurrency(ctx, { code: 'USD', name: 'US Dollar' });
  await upsertCurrency(ctx, { code: 'EUR', name: 'Euro', rateToBase: '1.20' });
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows file lock tolerance */
  }
});

describe('QBD Parity 2026 fixes', () => {
  it('openItemStatement converts foreign invoice totals & payments to home currency consistently', async () => {
    const [eurCust] = await db
      .insert(customers)
      .values({ companyId: ctx.companyId, displayName: 'Euro Client GmbH' })
      .returning();

    const inv = await createInvoice(ctx, {
      customerId: eurCust.id,
      date: d('2026-02-01'),
      dueDate: d('2026-03-01'),
      currency: 'EUR',
      exchangeRate: '1.20',
      lines: [{ description: 'Consulting', quantity: 1, rate: '1000.00', accountId: acct['4000'] }],
    });

    // Pay 400 EUR at 1.20 -> 480 USD paid, leaving 720 USD open.
    await receivePayment(ctx, {
      customerId: eurCust.id,
      date: d('2026-02-10'),
      method: 'check',
      amount: '400.00',
      currency: 'EUR',
      exchangeRate: '1.20',
      depositAccountId: acct['1050'],
      applications: [{ invoiceId: inv.id, amountApplied: '400.00' }],
    });

    const stmt = await openItemStatement(ctx, eurCust.id, d('2026-02-28'));
    expect(stmt.lines).toHaveLength(1);
    expect(stmt.lines[0].total).toBe('1200.00');
    expect(stmt.lines[0].balanceDue).toBe('720.00');
    expect(stmt.lines[0].amountPaid).toBe('480.00');
  });

  it('jobEstimatesVsActuals splits per-job estimates and filters by jobTypeId accurately', async () => {
    const [cust] = await db
      .insert(customers)
      .values({ companyId: ctx.companyId, displayName: 'Builders Inc' })
      .returning();
    const [remodelType] = await db
      .insert(jobTypes)
      .values({ companyId: ctx.companyId, name: 'Remodel' })
      .returning();
    const [serviceType] = await db
      .insert(jobTypes)
      .values({ companyId: ctx.companyId, name: 'Service' })
      .returning();

    const [kitchen] = await db
      .insert(jobs)
      .values({ companyId: ctx.companyId, customerId: cust.id, name: 'Kitchen', jobTypeId: remodelType.id })
      .returning();
    const [bath] = await db
      .insert(jobs)
      .values({ companyId: ctx.companyId, customerId: cust.id, name: 'Bath', jobTypeId: serviceType.id })
      .returning();

    await createEstimate(ctx, {
      customerId: cust.id,
      jobId: kitchen.id,
      date: d('2026-03-01'),
      lines: [{ description: 'Cabinets', quantity: 1, rate: '10000.00' }],
    });
    await createEstimate(ctx, {
      customerId: cust.id,
      jobId: bath.id,
      date: d('2026-03-02'),
      lines: [{ description: 'Tile', quantity: 1, rate: '4000.00' }],
    });
    // Mark estimates accepted so estimateFacts includes them (draft is excluded).
    const { estimates } = await import('@/lib/db/schema');
    await db.update(estimates).set({ status: 'accepted' }).where(eq(estimates.customerId, cust.id));

    await createInvoice(ctx, {
      customerId: cust.id,
      jobId: kitchen.id,
      date: d('2026-03-10'),
      lines: [{ description: 'Cabinets billed', quantity: 1, rate: '6000.00', accountId: acct['4000'], jobId: kitchen.id }],
    });

    const full = await jobEstimatesVsActuals(ctx, { from: '2026-03-01', to: '2026-03-31' });
    const kitchenRow = full.rows.find((r) => r.cells.label === 'Builders Inc:Kitchen');
    const bathRow = full.rows.find((r) => r.cells.label === 'Builders Inc:Bath');
    expect(kitchenRow?.cells).toMatchObject({ est: '10000.00', rev: '6000.00' });
    expect(bathRow?.cells).toMatchObject({ est: '4000.00', rev: '0.00' });

    // Filtering by Remodel jobType excludes Bath's estimate!
    const filtered = await jobEstimatesVsActuals(ctx, {
      from: '2026-03-01',
      to: '2026-03-31',
      jobTypeId: remodelType.id,
    });
    expect(filtered.rows.some((r) => r.cells.label === 'Builders Inc:Kitchen')).toBe(true);
    expect(filtered.rows.some((r) => r.cells.label === 'Builders Inc:Bath')).toBe(false);
  });

  it('unbilledCostsByJob resolves Billing Rate Levels for billable time without an explicit entry rate', async () => {
    const [cust] = await db
      .insert(customers)
      .values({ companyId: ctx.companyId, displayName: 'Time Client' })
      .returning();
    const [emp] = await db
      .insert(employees)
      .values({ companyId: ctx.companyId, firstName: 'Casey', lastName: 'Dev', payType: 'hourly', payRate: '50.00' })
      .returning();
    const level = await createBillingRateLevel(ctx, { name: 'Senior Consultant', type: 'fixed_rate', fixedRate: '150.00' });
    await assignBillingRateLevel(ctx, { employeeId: emp.id }, level.id);

    await db.insert(timeEntries).values({
      companyId: ctx.companyId,
      employeeId: emp.id,
      customerId: cust.id,
      date: d('2026-04-05'),
      hours: '4.00',
      rate: null,
      billable: true,
      description: 'Architecture work',
    });

    const report = await unbilledCostsByJob(ctx, { to: '2026-04-30' });
    const timeRow = report.rows.find((r) => r.cells.type === 'Time' && String(r.cells.memo).includes('Architecture work'));
    expect(timeRow?.cells.amount).toBe('600.00'); // 4.00 h * $150.00 billing rate level
  });

  it('Advanced Pricing applies salesRepId/jobId rules on estimates and classId/jobId rules on credit memos', async () => {
    await updatePricingSettings(ctx, { enabled: true, conflictMode: 'lowest' });
    const [cust] = await db
      .insert(customers)
      .values({ companyId: ctx.companyId, displayName: 'VIP Buyer' })
      .returning();
    const [job] = await db
      .insert(jobs)
      .values({ companyId: ctx.companyId, customerId: cust.id, name: 'Special Project' })
      .returning();
    const [rep] = await db
      .insert(salesReps)
      .values({ companyId: ctx.companyId, name: 'Jane Rep' })
      .returning();
    const [cls] = await db
      .insert(classes)
      .values({ companyId: ctx.companyId, name: 'Enterprise' })
      .returning();
    const [svc] = await db
      .insert(items)
      .values({
        companyId: ctx.companyId,
        name: 'Widget Pro',
        type: 'service',
        salesPrice: '200.00',
        incomeAccountId: acct['4000'],
      })
      .returning();

    await createPriceRule(ctx, {
      name: 'Rep + Job 25% off',
      isActive: true,
      conditions: { salesRepIds: [rep.id], jobIds: [job.id] },
      adjustment: { basis: 'price', method: 'percent', direction: 'decrease', value: '25' },
    });
    await createPriceRule(ctx, {
      name: 'Class 10% off',
      isActive: true,
      conditions: { classIds: [cls.id] },
      adjustment: { basis: 'price', method: 'percent', direction: 'decrease', value: '10' },
    });

    const est = await createEstimate(ctx, {
      customerId: cust.id,
      salesRepId: rep.id,
      jobId: job.id,
      date: d('2026-04-10'),
      lines: [{ itemId: svc.id, quantity: 1 }],
    });
    expect(est.subtotal).toBe('150.00'); // 25% off $200 via rep + job rule!

    const cm = await createCreditMemo(ctx, {
      customerId: cust.id,
      classId: cls.id,
      date: d('2026-04-12'),
      lines: [{ itemId: svc.id, quantity: 1 }],
    });
    expect(cm.subtotal).toBe('180.00'); // 10% off $200 via class rule!
  });

  it('Make Deposits supports negative extraLines (merchant fees) and optional classId + cashBackMemo', async () => {
    const [cls] = await db
      .insert(classes)
      .values({ companyId: ctx.companyId, name: 'Online Store' })
      .returning();

    const dep = await createDeposit(ctx, {
      depositAccountId: acct['1000'],
      date: d('2026-05-01'),
      memo: 'Stripe daily batch',
      extraLines: [
        { accountId: acct['4000'], amount: '100.00', description: 'Online orders', classId: cls.id },
        { accountId: acct['6100'], amount: '-3.20', description: 'Stripe fee', classId: cls.id },
      ],
      cashBack: { accountId: acct['3000'], amount: '6.80', memo: 'Owner petty cash' },
    });

    expect(dep.total).toBe('90.00'); // 100 - 3.20 - 6.80
    const detail = await getDeposit(ctx, dep.id);
    expect(detail.cashBackMemo).toBe('Owner petty cash');

    const gl = await db
      .select()
      .from(journalEntryLines)
      .where(eq(journalEntryLines.journalEntryId, dep.postedEntryId!));
    const feeLine = gl.find((l) => l.accountId === acct['6100']);
    const salesLine = gl.find((l) => l.accountId === acct['4000']);
    expect(feeLine?.debit).toBe('3.20');
    expect(feeLine?.classId).toBe(cls.id);
    expect(salesLine?.credit).toBe('100.00');
    expect(salesLine?.classId).toBe(cls.id);
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it('Reconcile allows viewing and clearing post-statement transactions when opted in', async () => {
    const ba = await createBankAccount(ctx, { accountId: acct['1000'], bankName: 'Recon Bank', accountNumber: '123456' });
    const postDated = await postJournalEntry(ctx, {
      date: d('2026-06-05'),
      description: 'Early clearing check',
      lines: [
        { accountId: acct['6100'], debit: '25.00' },
        { accountId: acct['1000'], credit: '25.00' },
      ],
    });
    const [bankLine] = await db
      .select()
      .from(journalEntryLines)
      .where(eq(journalEntryLines.journalEntryId, postDated.id));
    const lineId = (
      await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, postDated.id))
    ).find((l) => l.accountId === acct['1000'])!.id;
    expect(bankLine).toBeTruthy();

    const recon = await startReconciliation(ctx, {
      bankAccountId: ba.id,
      statementDate: d('2026-05-31'),
      statementBalance: '65.00',
    });

    // Default hides transactions after statement date and refuses clearing them.
    const hidden = await listClearable(ctx, ba.id, d('2026-05-31'), recon.id);
    expect(hidden.some((l) => l.journalEntryLineId === lineId)).toBe(false);
    await expect(toggleCleared(ctx, recon.id, lineId, true)).rejects.toMatchObject({ code: 'VALIDATION' });

    // Unchecked "Hide transactions after statement date" shows and allows clearing them.
    const shown = await listClearable(ctx, ba.id, d('2026-05-31'), recon.id, { includeAfterStatementDate: true });
    expect(shown.some((l) => l.journalEntryLineId === lineId)).toBe(true);
    await toggleCleared(ctx, recon.id, lineId, true, { allowAfterStatementDate: true });
  });

  it('Fixed Asset disposeAsset posts gain, loss, and scrap entries and deactivates the asset', async () => {
    // 1. Sale at a GAIN: cost $1,200, 1 month depr ($20), NBV $1,180, sold for $1,500 -> Gain $320.
    const van = await createAsset(ctx, {
      name: 'Delivery Van',
      cost: '1200.00',
      salvageValue: '0.00',
      usefulLifeMonths: 60,
      placedInService: d('2026-01-01'),
      assetAccountId: acct['1500'],
      accumulatedDepreciationAccountId: acct['1590'],
      depreciationExpenseAccountId: acct['6800'],
    });
    await postDepreciation(ctx, { assetId: van.id, date: d('2026-02-01') });
    const sold = await disposeAsset(ctx, van.id, {
      date: d('2026-03-01'),
      saleProceeds: '1500.00',
      depositAccountId: acct['1000'],
      gainLossAccountId: acct['7100'],
    });
    expect(sold.netBookValue).toBe('1180.00');
    expect(sold.gainOrLoss).toBe('320.00');
    expect(sold.asset.isActive).toBe(false);
    // Double disposal blocked
    await expect(
      disposeAsset(ctx, van.id, { date: d('2026-03-02'), saleProceeds: '0.00' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // 2. Scrap (loss): cost $500, accum $0, proceeds $0 -> Loss $500.
    const laptop = await createAsset(ctx, {
      name: 'Old Laptop',
      cost: '500.00',
      salvageValue: '0.00',
      usefulLifeMonths: 36,
      placedInService: d('2026-01-01'),
      assetAccountId: acct['1500'],
    });
    const scrapped = await disposeAsset(ctx, laptop.id, {
      date: d('2026-03-15'),
      saleProceeds: '0.00',
    });
    expect(scrapped.gainOrLoss).toBe('-500.00');
    expect(scrapped.asset.isActive).toBe(false);
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it('W-2 PDF masks dashed SSNs by default, supports unmaskSsn, and renders multi-page batch PDFs (T17-1)', async () => {
    const sampleA = {
      company: { name: 'Parity LLC', ein: '12-3456789' },
      employee: { firstName: 'Alice', lastName: 'Adams', ssn: '123-45-6789' },
      year: 2026,
      wages: '50000.00',
      federalWithheld: '5000.00',
      socialSecurity: '3100.00',
      medicare: '725.00',
    };
    const sampleB = {
      ...sampleA,
      employee: { firstName: 'Bob', lastName: 'Brown', ssn: '987-65-4321' },
    };

    // Default (unmaskSsn omitted / false): dashed SSN must be masked to ***-**-6789.
    const maskedBytes = await renderW2Pdf(sampleA);
    const maskedText = (await drawnText(maskedBytes)).map((t) => t.text);
    expect(maskedText).toContain('***-**-6789');
    expect(maskedText).not.toContain('123-45-6789');

    // Authorized caller (unmaskSsn: true): full SSN prints verbatim.
    const singleBytes = await renderW2Pdf({ ...sampleA, unmaskSsn: true });
    const singleDoc = await PDFDocument.load(singleBytes);
    expect(singleDoc.getPageCount()).toBe(1);
    const unmaskedText = (await drawnText(singleBytes)).map((t) => t.text);
    expect(unmaskedText).toContain('123-45-6789');
    expect(unmaskedText).not.toContain('***-**-6789');

    const batchBytes = await renderW2BatchPdf([
      { ...sampleA, unmaskSsn: true },
      { ...sampleB, unmaskSsn: false },
    ]);
    const batchDoc = await PDFDocument.load(batchBytes);
    expect(batchDoc.getPageCount()).toBe(2);
    const batchText = (await drawnText(batchBytes)).map((t) => t.text);
    expect(batchText).toContain('123-45-6789');
    expect(batchText).toContain('***-**-4321');
    expect(batchText).not.toContain('987-65-4321');
  });
});
