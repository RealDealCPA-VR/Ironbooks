/**
 * Gap audit batch B035, Undo:
 *
 * F42-04: deleting an account for good (an account that was never used, deleteUnusedAccount; the
 * "Delete" button on the Account Registers list) armed an Undo whose toast said the account was
 * "made inactive", and whose Undo could only fail: there was no row left to make active again.
 * commitUndo now refuses (no toast), and performUndo refuses a token armed before that.
 *
 * F04-02: the Undo of a void of a document a QuickBooks import put on top of a General Ledger
 * import says to import the file again. For a document from an IIF file that a payment in the
 * same file had reduced, that brings it back refused or at its full amount
 * (_vr_tmp/IMPORT-FIX-PLAN.md, "Known limit of the Undo advice"). The message now says so for an
 * IIF document ([qbdoc:…] tag), and stays as it was for a report-file document ([qbopen:…]).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, customers, undoActions, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount, deactivateAccount, deleteUnusedAccount, getAccount } from './accounts';
import { createCompany } from './company';
import { createInvoice, voidInvoice } from './invoices';
import { postJournalEntry } from './posting';
import { OPEN_ITEM_OFFSET_PREFIX } from './openItemsOffset';
import { commitUndo, performUndo, prepareUndo } from './undo';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B035-undo');
let db: DB;
let ctx: ServiceContext;
let seq = 0;

async function accountOf(where: { code?: string; type?: string; subtype?: string }) {
  const rows = await db.select().from(accounts).where(eq(accounts.companyId, ctx.companyId));
  const a = rows.find(
    (r) => (!where.code || r.code === where.code) && (!where.type || r.type === where.type) && (!where.subtype || r.subtype === where.subtype),
  );
  if (!a) throw new Error(`no account like ${JSON.stringify(where)}`);
  return a;
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b035-undo@test.local', name: 'Dana', passwordHash: 'x' }).returning();
  const co = await createCompany(db, { name: 'B035 Undo Co', ownerId: user.id });
  ctx = { db, companyId: co.id, userId: user.id };
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

describe('F42-04: an account deleted for good gets no Undo', () => {
  it('commitUndo refuses, so no "made inactive" toast is shown', async () => {
    const acct = await createAccount(ctx, { code: `69${++seq}0`, name: `Never used ${seq}`, type: 'expense', subtype: 'operating_expenses' });
    const { token } = await prepareUndo(ctx, { resource: 'accounts', kind: 'delete', id: acct.id });
    await deleteUnusedAccount(ctx, acct.id);
    await expect(commitUndo(ctx, { resource: 'accounts', kind: 'delete', token })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'There is nothing to undo: the account was deleted for good, not made inactive.',
    });
    const [row] = await db.select().from(undoActions).where(eq(undoActions.id, token));
    expect(row.status).toBe('pending');
  });

  it('a token armed anyway is refused by performUndo with a plain message', async () => {
    const acct = await createAccount(ctx, { code: `69${++seq}0`, name: `Never used ${seq}`, type: 'expense', subtype: 'operating_expenses' });
    const { token } = await prepareUndo(ctx, { resource: 'accounts', kind: 'delete', id: acct.id });
    await deleteUnusedAccount(ctx, acct.id);
    // As commitUndo armed it before the fix: no version after the change.
    await db
      .update(undoActions)
      .set({ status: 'armed', entityId: acct.id, afterVersion: null, armedAt: new Date(), expiresAt: new Date(Date.now() + 30_000) })
      .where(eq(undoActions.id, token));
    await expect(performUndo(ctx, token)).rejects.toMatchObject({ code: 'CONFLICT', message: "Can't undo: the account no longer exists." });
    expect(await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, acct.id)))).toEqual([]);
  });

  it('making an account inactive still gets its Undo', async () => {
    const acct = await createAccount(ctx, { code: `69${++seq}0`, name: `Kept ${seq}`, type: 'expense', subtype: 'operating_expenses' });
    const { token } = await prepareUndo(ctx, { resource: 'accounts', kind: 'delete', id: acct.id });
    await deactivateAccount(ctx, acct.id);
    const armed = await commitUndo(ctx, { resource: 'accounts', kind: 'delete', token });
    expect(armed.message).toMatch(/made inactive\.$/);
    await performUndo(ctx, armed.token);
    expect((await getAccount(ctx, acct.id)).isActive).toBe(true);
  });
});

describe('F04-02: the Undo advice for a void of an imported document', () => {
  /** An invoice the import would have made, with its offset entry ([tag] in the memo). */
  async function importedInvoice(tag: string) {
    const ar = await accountOf({ subtype: 'accounts_receivable' });
    const sales = await accountOf({ type: 'revenue' });
    const clearing = await accountOf({ type: 'equity' });
    const [cust] = await db.insert(customers).values({ companyId: ctx.companyId, displayName: `Imported ${++seq}` }).returning();
    const date = new Date('2025-11-15T12:00:00Z');
    const inv = await createInvoice(ctx, {
      customerId: cust.id,
      refNumber: null,
      date,
      memo: `QuickBooks invoice 10${seq} [${tag}]`,
      lines: [{ accountId: sales.id, description: 'Consulting', quantity: '1', rate: '500.00', taxable: false }],
    });
    await postJournalEntry(ctx, {
      date,
      description: 'QuickBooks conversion offset',
      sourceRef: `${OPEN_ITEM_OFFSET_PREFIX}${tag}`,
      lines: [
        { accountId: clearing.id, debit: '500.00', memo: 'QB conversion clearing' },
        { accountId: ar.id, credit: '500.00', memo: 'Already in the General Ledger import' },
      ],
    });
    return inv;
  }

  async function voidAndArm(id: string) {
    const { token } = await prepareUndo(ctx, { resource: 'invoices', kind: 'void', id });
    await voidInvoice(ctx, id);
    return commitUndo(ctx, { resource: 'invoices', kind: 'void', token });
  }

  it('an invoice from an IIF file: the message says the re-import may not bring it back the same', async () => {
    const inv = await importedInvoice('qbdoc:0123456789abcdef');
    const err = await voidAndArm(inv.id).catch((e) => e);
    expect(err).toMatchObject({ code: 'CONFLICT' });
    expect(err.message).toContain('To bring the invoice back, import the QuickBooks file it came from again.');
    expect(err.message).toContain(
      'If a payment in that IIF file had reduced the invoice, the import may refuse it or bring it back at its full amount, so compare it with QuickBooks afterwards.',
    );
  });

  it('an invoice from an Open Invoices report file: the message is unchanged', async () => {
    const inv = await importedInvoice('qbopen:fedcba9876543210');
    const err = await voidAndArm(inv.id).catch((e) => e);
    expect(err).toMatchObject({ code: 'CONFLICT' });
    expect(err.message).toMatch(/To bring the invoice back, import the QuickBooks file it came from again\.$/);
    expect(err.message).not.toContain('IIF');
  });
});
