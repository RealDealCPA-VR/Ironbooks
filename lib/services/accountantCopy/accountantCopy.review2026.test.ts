/**
 * Regression tests for Accountant's Copy review items:
 *  - G3-1: App update adding nullable columns while a copy is open must not mark untouched forms
 *    as "changed" (and client recordUnchanged must still match across app versions).
 *  - G3-2: General Journal foreignAmount, currency, and exchangeRate survive export, review, and
 *    import even after the client updates its currency list rate.
 *  - G3-3: Added (and re-taxed) taxed forms carry taxRateValue + lineTaxRates, import at the
 *    accountant's rate even when the client updated the tax item, and refuse/flag total mismatches
 *    for older files lacking kept rates.
 *  - G3-4: Sales receipt lines preserve `jobId` on add, edit, and edits from older changes files
 *    that omit `jobId`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import {
  accountantCopyBaseline,
  accounts,
  journalEntryLines,
  users,
} from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany, updateCompany } from '../company';
import { createAccount } from '../accounts';
import { setAccountCurrency, setBaseCurrency, upsertCurrency } from '../currencies';
import { createCustomer } from '../customers';
import { createVendor } from '../vendors';
import { createJob } from '../jobs';
import { createTaxRate, updateTaxRate } from '../salesTax';
import { createInvoice, getInvoice, updateInvoice } from '../invoices';
import { createSalesReceipt, getSalesReceipt, updateSalesReceipt } from '../salesReceipts';
import { createCreditMemo, getCreditMemo } from '../creditMemos';
import { createBill } from '../bills';
import { receivePayment } from '../payments';
import { createManualEntry, updateEntry } from '../journal';
import {
  cancelAccountantCopy,
  createAccountantCopy,
  importChangesFile,
  reviewChangesFile,
} from './client';
import {
  accountantChanges,
  exportChangesFile,
  openAccountantCopyFile,
} from './accountant';
import { parseChangesFile, serializeChangesFile } from './format';

const ROOT = path.resolve(process.cwd(), '.bookkeeper-data', `test-acctcopy-review2026-${process.pid}`);
const CLIENT_DIR = path.join(ROOT, 'client');
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const DIVIDING = '2026-03-31';

let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
const R: Record<string, string> = {};
let copySeq = 0;

async function openFreshCopy() {
  copySeq += 1;
  const acctDir = path.join(ROOT, `acct-${copySeq}`);
  const created = await createAccountantCopy(ctx, { dividingDate: DIVIDING, dataDir: CLIENT_DIR });
  await openAccountantCopyFile(created.buffer, acctDir);
  const adb = await getDb(acctDir);
  const actx: ServiceContext = { db: adb, companyId: ctx.companyId, userId: ctx.userId };
  return { acctDir, adb, actx, copyId: created.copy.id };
}

beforeAll(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  db = await getDb(CLIENT_DIR);
  const [user] = await db
    .insert(users)
    .values({ email: 'acct-review2026@test.local', name: 'Owner', passwordHash: 'x' })
    .returning();
  const company = await createCompany(db, { name: 'Review 2026 Copy Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) {
    acct[a.code] = a.id;
  }

  // Enable multi-currency and add a EUR bank account (list rate 1.10).
  await updateCompany(ctx, { settings: { multiCurrencyEnabled: true } });
  await setBaseCurrency(ctx, { code: 'USD', name: 'US Dollar' });
  await upsertCurrency(ctx, { code: 'EUR', name: 'Euro', rateToBase: '1.10' });
  const eurBank = await createAccount(ctx, { code: '1020', name: 'Euro Checking', type: 'asset' as never, subtype: 'checking' });
  await setAccountCurrency(ctx, eurBank.id, 'EUR');
  acct['1020'] = eurBank.id;

  R.cust = (await createCustomer(ctx, { displayName: 'Smith Contracting' })).id;
  R.job1 = (await createJob(ctx, { customerId: R.cust, name: 'Kitchen' })).id;
  R.job2 = (await createJob(ctx, { customerId: R.cust, name: 'Deck' })).id;
  R.vendor = (await createVendor(ctx, { displayName: 'Timber Supply' })).id;
  R.rateState = (await createTaxRate(ctx, { name: 'State 8%', rate: '0.08' })).id;
  R.rateCounty = (await createTaxRate(ctx, { name: 'County 5%', rate: '0.05' })).id;

  // Baseline forms: one pre-dividing invoice, one post-dividing invoice, one bill, one sales receipt with job, one EUR JE.
  R.invPre = (
    await createInvoice(ctx, {
      customerId: R.cust,
      date: d('2026-02-10'),
      refNumber: 'INV-PRE',
      lines: [{ accountId: acct['4000'], description: 'Pre-dividing work', quantity: 1, rate: '300.00', taxable: false }],
    })
  ).id;
  R.invPost = (
    await createInvoice(ctx, {
      customerId: R.cust,
      date: d('2026-04-15'),
      refNumber: 'INV-POST',
      lines: [{ accountId: acct['4000'], description: 'Post-dividing work', quantity: 1, rate: '500.00', taxable: false }],
    })
  ).id;
  R.billPre = (
    await createBill(ctx, {
      vendorId: R.vendor,
      billNumber: 'BILL-PRE',
      date: d('2026-02-12'),
      lines: [{ accountId: acct['6000'] ?? acct['6100'] ?? Object.values(acct)[0], description: 'Lumber', amount: '120.00' }],
    })
  ).id;
  R.srWithJob = (
    await createSalesReceipt(ctx, {
      customerId: R.cust,
      date: d('2026-02-15'),
      refNumber: 'SR-JOB',
      depositAccountId: acct['1000'],
      memo: 'Original memo',
      lines: [{ accountId: acct['4000'], description: 'Cabinet install', quantity: 1, rate: '5000.00', taxable: false, jobId: R.job1 }],
    })
  ).id;
  R.jeFxExisting = (
    await createManualEntry(ctx, {
      date: d('2026-02-20'),
      description: 'Initial EUR funding',
      currency: 'EUR',
      exchangeRate: '1.10',
      lines: [
        { accountId: acct['1020'], debit: '550.00', foreignAmount: '500.00' },
        { accountId: acct['4000'], credit: '550.00' },
      ],
    })
  ).id;
}, 180_000);

afterAll(async () => {
  await closeDb(CLIENT_DIR).catch(() => undefined);
  for (let i = 1; i <= copySeq; i++) {
    await closeDb(path.join(ROOT, `acct-${i}`)).catch(() => undefined);
  }
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("Accountant's Copy G3-1, G3-2, G3-3, G3-4 regressions", () => {
  it('G3-1: app update adding nullable columns does not mark untouched forms changed and keeps recordUnchanged green across versions', async () => {
    const { acctDir, adb, actx, copyId } = await openFreshCopy();
    try {
      // Simulate a future app migration adding nullable columns on the accountant's copy only.
      await adb.execute(sql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS future_note text`);
      await adb.execute(sql`ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS future_tag text`);
      await adb.execute(sql`ALTER TABLE bills ADD COLUMN IF NOT EXISTS future_code text`);

      // Also simulate a legacy pre-v2 baseline digest on the untouched bill row: version equality
      // must still keep it marked unchanged.
      await adb
        .update(accountantCopyBaseline)
        .set({ digest: '00000000000000000000000000000000' })
        .where(
          and(
            eq(accountantCopyBaseline.copyId, copyId),
            eq(accountantCopyBaseline.entityType, 'bill'),
            eq(accountantCopyBaseline.entityId, R.billPre),
          ),
        );

      // Accountant adds ONE adjusting journal entry and edits ONLY the pre-dividing invoice memo.
      await createManualEntry(actx, {
        date: d('2026-03-20'),
        description: 'Accrual adjustment',
        isAdjusting: true,
        lines: [
          { accountId: acct['6000'] ?? acct['6100'] ?? Object.values(acct)[0], debit: '75.00' },
          { accountId: acct['1000'], credit: '75.00' },
        ],
      });
      await updateInvoice(actx, R.invPre, {
        customerId: R.cust,
        date: d('2026-02-10'),
        refNumber: 'INV-PRE',
        memo: 'Accountant note',
        lines: [{ accountId: acct['4000'], description: 'Pre-dividing work', quantity: 1, rate: '300.00', taxable: false }],
      });

      const delta = await accountantChanges(actx);
      // Untouched post-dividing invoice, bill, and sales receipt must NOT appear as changed!
      expect(delta.documents.map((x) => `${x.type}:${x.op}:${x.id}`)).toEqual([`invoice:edit:${R.invPre}`]);
      expect(delta.transactions).toHaveLength(1);

      // Client receives a payment after dividing date on invPre (moves invoices.updated_at on client!).
      await receivePayment(ctx, {
        customerId: R.cust,
        date: d('2026-04-20'),
        method: 'check',
        amount: '100.00',
        applications: [{ invoiceId: R.invPre, amountApplied: '100.00' }],
      });

      const exported = await exportChangesFile(actx, {});
      const review = await reviewChangesFile(ctx, exported.buffer);
      expect(review.canImport).toBe(true);
      expect(review.items.every((i) => !i.problem)).toBe(true);

      const imported = await importChangesFile(ctx, exported.buffer);
      expect(imported.trialBalance.balanced).toBe(true);
      expect((await getInvoice(ctx, R.invPre)).memo).toBe('Accountant note');
    } finally {
      await closeDb(acctDir).catch(() => undefined);
    }
  });

  it('G3-2: General Journal foreignAmount, currency, and exchangeRate survive export, review, and import despite client list rate changes', async () => {
    const { acctDir, actx } = await openFreshCopy();
    try {
      // Accountant posts a new EUR journal entry at 1.10 (EUR 1,000.00 = $1,100.00)
      await createManualEntry(actx, {
        date: d('2026-03-15'),
        description: 'EUR wire receipt',
        currency: 'EUR',
        exchangeRate: '1.10',
        lines: [
          { accountId: acct['1020'], debit: '1100.00', foreignAmount: '1000.00' },
          { accountId: acct['4000'], credit: '1100.00' },
        ],
      });
      // Accountant also edits the existing EUR JE to correct its foreign amount from 500 to 450.
      await updateEntry(actx, R.jeFxExisting, {
        date: d('2026-02-20'),
        description: 'Initial EUR funding (corrected FX)',
        lines: [
          { accountId: acct['1020'], debit: '550.00', foreignAmount: '450.00' },
          { accountId: acct['4000'], credit: '550.00' },
        ],
      });

      // Client updates EUR list rate from 1.10 to 1.20 while copy is out.
      await upsertCurrency(ctx, { code: 'EUR', name: 'Euro', rateToBase: '1.20' });

      const exported = await exportChangesFile(actx, {});
      const review = await reviewChangesFile(ctx, exported.buffer);
      expect(review.canImport).toBe(true);

      // Review summary must surface the foreign amount and exchange rate!
      const addedReview = review.items.find((i) => i.group === 'transaction' && i.op === 'add' && i.title.includes('EUR wire receipt'));
      expect(addedReview).toBeDefined();
      expect(addedReview!.after!.join('\n')).toMatch(/EUR 1000\.00 @ 1\.10/);

      const imported = await importChangesFile(ctx, exported.buffer);
      expect(imported.trialBalance.balanced).toBe(true);

      // Verify imported added JE line has exact EUR 1,000.00 @ 1.10000000 (NOT 916.67 @ 1.20!)
      const eurLines = await db
        .select({
          debit: journalEntryLines.debit,
          currency: journalEntryLines.currency,
          foreignAmount: journalEntryLines.foreignAmount,
          exchangeRate: journalEntryLines.exchangeRate,
        })
        .from(journalEntryLines)
        .innerJoin(accounts, eq(accounts.id, journalEntryLines.accountId))
        .where(eq(journalEntryLines.accountId, acct['1020']));

      const addedLine = eurLines.find((l) => l.debit === '1100.00');
      expect(addedLine).toMatchObject({
        currency: 'EUR',
        foreignAmount: '1000.00',
        exchangeRate: '1.10000000',
      });
      // Verify edited JE line kept the accountant's corrected 450.00 foreign amount!
      const editedLine = eurLines.find((l) => l.debit === '550.00' && l.foreignAmount === '450.00');
      expect(editedLine).toBeDefined();
    } finally {
      await closeDb(acctDir).catch(() => undefined);
    }
  });

  it('G3-3: added taxed forms keep accountant taxRateValue and lineTaxRates, and refuse older files with mismatched totals', async () => {
    const { acctDir, actx } = await openFreshCopy();
    try {
      // Client updates State 8% -> 8.5% and County 5% -> 6% while copy is out.
      await updateTaxRate(ctx, R.rateState, { rate: '0.085' });
      await updateTaxRate(ctx, R.rateCounty, { rate: '0.06' });

      // Accountant adds a taxed sales receipt ($100 + 8% = $108), a taxed invoice with per-line tax
      // ($200 @ 8% + $100 @ 5% = $321), and a taxed credit memo ($50 + 8% = $54).
      const addedSr = await createSalesReceipt(actx, {
        customerId: R.cust,
        date: d('2026-03-10'),
        refNumber: 'SR-TAX',
        taxRateId: R.rateState,
        depositAccountId: acct['1000'],
        lines: [{ accountId: acct['4000'], description: 'Taxed sale', quantity: 1, rate: '100.00', taxable: true }],
      });
      expect(addedSr.total).toBe('108.00');

      const addedInv = await createInvoice(actx, {
        customerId: R.cust,
        date: d('2026-03-11'),
        refNumber: 'INV-TAX',
        taxRateId: R.rateState,
        lines: [
          { accountId: acct['4000'], description: 'State taxed', quantity: 1, rate: '200.00', taxable: true },
          { accountId: acct['4000'], description: 'County taxed', quantity: 1, rate: '100.00', taxable: true, taxRateId: R.rateCounty },
        ],
      });
      expect(addedInv.total).toBe('321.00');

      const addedCm = await createCreditMemo(actx, {
        customerId: R.cust,
        date: d('2026-03-12'),
        refNumber: 'CM-TAX',
        taxRateId: R.rateState,
        lines: [{ accountId: acct['4000'], description: 'Taxed credit', quantity: 1, rate: '50.00', taxable: true }],
      });
      expect(addedCm.total).toBe('54.00');

      const exported = await exportChangesFile(actx, {});

      // 1) Older file simulation: strip taxRateValue from the added sales receipt -> review flags
      //    problem and import refuses total mismatch ($108.50 vs $108.00)!
      const { sha256: _s, ...legacyBody } = parseChangesFile(exported.buffer);
      legacyBody.documents = legacyBody.documents.map((doc) => {
        if (doc.type === 'sales_receipt' && doc.op === 'add') {
          const { taxRateValue: _v, lineTaxRates: _l, ...rest } = doc.after;
          return { ...doc, after: rest };
        }
        return doc;
      });
      const legacyBuf = serializeChangesFile(legacyBody);
      const legacyReview = await reviewChangesFile(ctx, legacyBuf);
      const legacySrItem = legacyReview.items.find((i) => i.key === `sales_receipt:add:${addedSr.id}`);
      expect(legacySrItem?.problem).toMatch(/\$108\.50.*\$108\.00/);
      expect(legacyReview.canImport).toBe(false);
      await expect(importChangesFile(ctx, legacyBuf)).rejects.toThrow(/imported total.*\$108\.50.*differs.*\$108\.00/i);

      // 2) Full file with taxRateValue + lineTaxRates: review notes kept rate and import preserves exact totals!
      const review = await reviewChangesFile(ctx, exported.buffer);
      expect(review.canImport).toBe(true);
      const srItem = review.items.find((i) => i.key === `sales_receipt:add:${addedSr.id}`);
      expect(srItem?.note).toMatch(/8%.*kept.*8\.5%/i);

      const imported = await importChangesFile(ctx, exported.buffer);
      expect(imported.trialBalance.balanced).toBe(true);

      const clientSr = (await db.execute(sql`SELECT id::text AS id FROM sales_receipts WHERE company_id = ${ctx.companyId}::uuid AND ref_number = 'SR-TAX'`)).rows[0] as { id: string };
      const savedSr = await getSalesReceipt(ctx, clientSr.id);
      expect(savedSr.total).toBe('108.00');
      expect(savedSr.taxAmount).toBe('8.00');
      expect(savedSr.taxRateValue).toBe('0.080000');

      const clientInv = (await db.execute(sql`SELECT id::text AS id FROM invoices WHERE company_id = ${ctx.companyId}::uuid AND ref_number = 'INV-TAX'`)).rows[0] as { id: string };
      const savedInv = await getInvoice(ctx, clientInv.id);
      expect(savedInv.total).toBe('321.00');
      expect(savedInv.taxAmount).toBe('21.00');
      expect(savedInv.taxRateValue).toBe('0.080000');
      expect(savedInv.lineTaxRates).toEqual({ [R.rateCounty]: '0.050000' });

      const clientCm = (await db.execute(sql`SELECT id::text AS id FROM credit_memos WHERE company_id = ${ctx.companyId}::uuid AND ref_number = 'CM-TAX'`)).rows[0] as { id: string };
      const savedCm = await getCreditMemo(ctx, clientCm.id);
      expect(savedCm.total).toBe('54.00');
      expect(savedCm.taxAmount).toBe('4.00');
      expect(savedCm.taxRateValue).toBe('0.080000');
    } finally {
      await closeDb(acctDir).catch(() => undefined);
    }
  });

  it('G3-4: sales receipt line jobId survives accountant edits, adds, and edits from older files without jobId', async () => {
    // Part A: modern file carrying jobId on both edit and add
    const copy1 = await openFreshCopy();
    try {
      await updateSalesReceipt(copy1.actx, R.srWithJob, {
        customerId: R.cust,
        date: d('2026-02-15'),
        refNumber: 'SR-JOB',
        depositAccountId: acct['1000'],
        memo: 'Memo edited by accountant',
        lines: [{ accountId: acct['4000'], description: 'Cabinet install', quantity: 1, rate: '5000.00', taxable: false, jobId: R.job1 }],
      });
      await createSalesReceipt(copy1.actx, {
        customerId: R.cust,
        date: d('2026-03-05'),
        refNumber: 'SR-JOB-NEW',
        depositAccountId: acct['1000'],
        lines: [{ accountId: acct['4000'], description: 'Deck rails', quantity: 1, rate: '1200.00', taxable: false, jobId: R.job2 }],
      });

      const exported = await exportChangesFile(copy1.actx, {});
      const imported = await importChangesFile(ctx, exported.buffer);
      expect(imported.trialBalance.balanced).toBe(true);

      const edited = await getSalesReceipt(ctx, R.srWithJob);
      expect(edited.memo).toBe('Memo edited by accountant');
      expect(edited.lines[0].jobId).toBe(R.job1);

      const newRow = (await db.execute(sql`SELECT id::text AS id FROM sales_receipts WHERE company_id = ${ctx.companyId}::uuid AND ref_number = 'SR-JOB-NEW'`)).rows[0] as { id: string };
      expect((await getSalesReceipt(ctx, newRow.id)).lines[0].jobId).toBe(R.job2);
    } finally {
      await closeDb(copy1.acctDir).catch(() => undefined);
    }

    // Part B: older file omitting jobId on edited sales receipt lines still preserves client's stored jobId
    const copy2 = await openFreshCopy();
    try {
      await updateSalesReceipt(copy2.actx, R.srWithJob, {
        customerId: R.cust,
        date: d('2026-02-15'),
        refNumber: 'SR-JOB',
        depositAccountId: acct['1000'],
        memo: 'Legacy file memo edit',
        lines: [{ accountId: acct['4000'], description: 'Cabinet install', quantity: 1, rate: '5000.00', taxable: false, jobId: R.job1 }],
      });
      const exported = await exportChangesFile(copy2.actx, {});
      const { sha256: _s, ...legacyBody } = parseChangesFile(exported.buffer);
      legacyBody.documents = legacyBody.documents.map((doc) => {
        if (doc.type === 'sales_receipt' && doc.op === 'edit') {
          const lines = (doc.after.lines as Array<Record<string, unknown>>).map(({ jobId: _j, ...rest }) => rest);
          return { ...doc, after: { ...doc.after, lines } };
        }
        return doc;
      });
      const legacyBuf = serializeChangesFile(legacyBody);
      await importChangesFile(ctx, legacyBuf);

      const edited = await getSalesReceipt(ctx, R.srWithJob);
      expect(edited.memo).toBe('Legacy file memo edit');
      expect(edited.lines[0].jobId).toBe(R.job1);
    } finally {
      await closeDb(copy2.acctDir).catch(() => undefined);
      await cancelAccountantCopy(ctx).catch(() => undefined);
    }
  });
});
