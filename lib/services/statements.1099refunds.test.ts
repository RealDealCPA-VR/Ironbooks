/**
 * 1099 totals are what the vendor was paid in the year LESS what the vendor gave back in it.
 *
 * Money back comes in two ways: a Make Deposits line "received from" the vendor, and a vendor
 * credit refunded to the bank (Vendor Credits > Refund). Neither was taken off: a contractor
 * paid 1,000 who returned 300 got a 1099 for 1,000.
 *
 *  - No account mapping: every dollar back comes off NEC box 1, as every dollar paid goes on it.
 *  - With a mapping: money back comes off the box of the account it was booked to (a deposit
 *    line's account; a refunded credit's lines, in proportion). An unmapped account takes
 *    nothing off, as a payment to an unmapped account puts nothing on.
 *  - Not counted: a voided deposit, money back in another year, a vendor not marked 1099.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { companies, users, vendors } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createDeposit, voidDeposit } from './deposits';
import { createExpense } from './expenses';
import { createVendorCredit, refundVendorCredit } from './vendorCredits';
import { set1099Mapping, vendor1099Report, vendor1099Worksheet } from './statements';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-1099-refunds');
const YEAR = 2025;
let ctx: ServiceContext;
let db: DB;
const acct: Record<string, string> = {};
const vendor: Record<string, string> = {};
const day = (md: string, year = YEAR) => new Date(`${year}-${md}T12:00:00.000Z`);

async function pay(v: string, md: string, lines: Array<[string, string]>, year = YEAR) {
  await createExpense(ctx, {
    vendorId: vendor[v],
    date: day(md, year),
    method: 'cash',
    paymentAccountId: acct['1000'],
    lines: lines.map(([code, amount]) => ({ accountId: acct[code], description: 'Work', amount })),
  });
}

async function moneyBack(v: string, md: string, code: string, amount: string, year = YEAR) {
  return createDeposit(ctx, {
    depositAccountId: acct['1000'],
    date: day(md, year),
    extraLines: [{ accountId: acct[code], amount, description: 'Refund', entityType: 'vendor', entityId: vendor[v] }],
  });
}

const reportTotal = async (v: string) => (await vendor1099Report(ctx, { year: YEAR })).find((r) => r.vendorId === vendor[v])?.total ?? null;
const worksheetRow = async (v: string) => (await vendor1099Worksheet(ctx, { year: YEAR })).rows.find((r) => r.vendorId === vendor[v]) ?? null;

describe('1099 totals: money the vendor gave back in the year', () => {
  beforeAll(async () => {
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: '1099-refunds@test.local', name: 'Refunds', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: '1099 Refunds Co', ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    const defs: Array<[string, string, string, string]> = [
      ['1000', 'Checking', 'asset', 'checking'],
      ['1050', 'Undeposited Funds', 'asset', 'checking'],
      ['2000', 'Accounts Payable', 'liability', 'accounts_payable'],
      ['6000', 'Subcontractors', 'expense', 'operating_expenses'],
      ['6100', 'Rent', 'expense', 'operating_expenses'],
      ['6300', 'Office Supplies', 'expense', 'operating_expenses'],
    ];
    for (const [code, name, type, subtype] of defs) acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
    for (const [key, name, is1099] of [
      ['deposit', 'Refund By Deposit', true],
      ['credit', 'Refund Of A Credit', true],
      ['under', 'Back Under The Threshold', true],
      ['mapped', 'Mapped Boxes', true],
      ['plain', 'Not A 1099 Vendor', false],
    ] as const) {
      const [row] = await db.insert(vendors).values({ companyId: company.id, displayName: name, is1099 }).returning();
      vendor[key] = row.id;
    }
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('a deposit received from the vendor comes off the total', async () => {
    await pay('deposit', '03-10', [['6000', '1000.00']]);
    expect(await reportTotal('deposit')).toBe('1000.00');
    await moneyBack('deposit', '04-02', '6000', '300.00');
    expect(await reportTotal('deposit')).toBe('700.00');
    expect((await worksheetRow('deposit'))?.nec1).toBe('700.00');
  });

  it('a voided deposit, one in another year, and one from another vendor take nothing off', async () => {
    const voided = await moneyBack('deposit', '05-01', '6000', '50.00');
    expect(await reportTotal('deposit')).toBe('650.00');
    await voidDeposit(ctx, voided.id);
    expect(await reportTotal('deposit')).toBe('700.00');
    await moneyBack('deposit', '01-15', '6000', '40.00', YEAR + 1);
    await moneyBack('plain', '04-02', '6000', '40.00');
    expect(await reportTotal('deposit')).toBe('700.00');
    expect(await reportTotal('plain')).toBeNull();
  });

  it('a vendor credit refunded to the bank comes off the total', async () => {
    await pay('credit', '02-01', [['6000', '900.00']]);
    const credit = await createVendorCredit(ctx, {
      vendorId: vendor.credit,
      date: day('02-20'),
      lines: [{ accountId: acct['6000'], description: 'Overbilled hours', amount: '200.00' }],
    });
    // The credit alone is not money back: nothing was received yet.
    expect(await reportTotal('credit')).toBe('900.00');
    await refundVendorCredit(ctx, { vendorCreditId: credit.id, bankAccountId: acct['1000'], amount: '150.00', date: day('03-01') });
    expect(await reportTotal('credit')).toBe('750.00');
    expect((await worksheetRow('credit'))?.nec1).toBe('750.00');
  });

  it('money back that takes the vendor under the threshold takes them off the report', async () => {
    await pay('under', '06-01', [['6000', '700.00']]);
    expect(await reportTotal('under')).toBe('700.00');
    await moneyBack('under', '06-20', '6000', '150.00');
    expect(await reportTotal('under')).toBeNull();
    const row = await worksheetRow('under');
    expect(row?.nec1 ?? '550.00').toBe('550.00');
    expect(row?.necEligible ?? false).toBe(false);
  });

  it('with accounts mapped to boxes, money back comes off the box of the account it was booked to', async () => {
    await pay('mapped', '07-01', [
      ['6000', '2000.00'],
      ['6100', '3000.00'],
      ['6300', '400.00'],
    ]);
    await set1099Mapping(ctx, {
      boxes: [
        { box: 'nec_1', accountIds: [acct['6000']] },
        { box: 'misc_1', accountIds: [acct['6100']] },
      ],
    });
    let row = await worksheetRow('mapped');
    expect([row?.nec1, row?.misc1]).toEqual(['2000.00', '3000.00']);

    await moneyBack('mapped', '07-15', '6100', '500.00'); // rent given back
    await moneyBack('mapped', '07-16', '6300', '100.00'); // supplies: not on a 1099 box
    const credit = await createVendorCredit(ctx, {
      vendorId: vendor.mapped,
      date: day('08-01'),
      lines: [
        { accountId: acct['6000'], description: 'Labor', amount: '300.00' },
        { accountId: acct['6300'], description: 'Supplies', amount: '100.00' },
      ],
    });
    await refundVendorCredit(ctx, { vendorCreditId: credit.id, bankAccountId: acct['1000'], amount: '400.00', date: day('08-10') });

    row = await worksheetRow('mapped');
    // NEC: 2,000 less the labor part of the refunded credit (300). Rents: 3,000 less 500.
    expect([row?.nec1, row?.misc1, row?.misc3]).toEqual(['1700.00', '2500.00', '0.00']);
  });
});
