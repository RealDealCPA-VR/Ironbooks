/**
 * Gap audit F38-09 / F38-08: a bank account link could be created and renamed but never removed,
 * so one linked by mistake (Reconcile links an account just by picking it) stayed in every bank
 * picker for good. DELETE /api/bank-accounts/[id] (deleteBankAccount) now unlinks a link nothing
 * hangs on, and refuses one with imported lines, reconciliations or bank rules of its own. The
 * list also carries the GL account's balance (the Banking screen shows it).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  headers: new Map<string, string>(),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (n: string) => (h.cookies.has(n) ? { name: n, value: h.cookies.get(n)! } : undefined),
  }),
  headers: async () => new Headers([...h.headers.entries()]),
}));

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B024-unlink');
process.env.BKA_DATA_DIR = TEST_DIR;
process.env.BKA_AUTH_SECRET = 'gf-b024-unlink-secret';

import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, auditLogs, bankAccounts, companies, users } from '@/lib/db/schema';
import { createSessionToken, hashPassword, SESSION_COOKIE } from '@/lib/auth';
import { COMPANY_COOKIE } from '@/lib/context';
import { apiRuleFor, ROUTE_METHOD_HEADER, ROUTE_PATH_HEADER } from '@/lib/permissions/routes';
import { OPERATION_CLASSES } from '@/lib/agent/operations/classes';
import { DELETE as bankAccountDELETE } from '@/app/api/bank-accounts/[id]/route';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createBankAccount, deleteBankAccount, listBankAccounts } from './bankAccounts';
import { importTransactions } from './import';
import { cancelReconciliation, completeReconciliation, startReconciliation } from './reconcile';
import { createBankRule, deleteBankRule } from './bankRules';
import { postJournalEntry } from './posting';

let db: DB;
let owner: string;
let companyId: string;
let ctx: ServiceContext;
const acct: Record<string, string> = {};

/** A link inserted as the screens make it (one per GL account). */
async function link(code: string, bankName: string, accountNumber = '000123456789') {
  return (await db.insert(bankAccounts).values({ companyId, accountId: acct[code], bankName, accountNumber }).returning())[0].id;
}
const stillThere = async (id: string) => (await db.select().from(bankAccounts).where(eq(bankAccounts.id, id))).length === 1;

function as(userId: string, method: string, routePath: string) {
  h.headers.clear();
  h.headers.set(ROUTE_PATH_HEADER, routePath);
  h.headers.set(ROUTE_METHOD_HEADER, method);
  h.cookies.clear();
  h.cookies.set(SESSION_COOKIE, createSessionToken(userId));
  h.cookies.set(COMPANY_COOKIE, companyId);
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@gf-b024.local', name: 'Owner', passwordHash: await hashPassword('pass12345') }).returning();
  owner = u.id;
  companyId = (await createCompany(db, { name: 'Unlink B024', ownerId: owner })).id;
  ctx = { db, companyId, userId: owner } as ServiceContext;
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, companyId))) acct[r.code] = r.id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('unlinking a bank account', () => {
  it('a link nothing hangs on is removed; the GL account stays, and it can be linked again', async () => {
    const id = await link('1010', 'Wrong Bank', '000123456789');
    const before = (await db.select().from(accounts).where(eq(accounts.id, acct['1010'])))[0];

    expect(await deleteBankAccount(ctx, id)).toEqual({ id, deleted: true });
    expect(await stillThere(id)).toBe(false);
    expect((await listBankAccounts(ctx)).some((b) => b.id === id)).toBe(false);
    // The chart account itself is untouched.
    expect((await db.select().from(accounts).where(eq(accounts.id, acct['1010'])))[0]).toEqual(before);
    // Audited, with the last four digits only (people who read the trail may not see full numbers).
    const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, id), eq(auditLogs.action, 'delete')));
    expect(audit).toHaveLength(1);
    expect(audit[0].oldValues).toMatchObject({ bankName: 'Wrong Bank', accountId: acct['1010'], accountNumberLast4: '6789' });
    expect(JSON.stringify(audit)).not.toContain('000123456789');
    // The one-link-per-account check no longer sees it.
    const again = await createBankAccount(ctx, { accountId: acct['1010'], bankName: 'Right Bank', accountNumber: '1' });
    expect(again.id).not.toBe(id);
  });

  it('a link with imported bank lines cannot be unlinked', async () => {
    const id = await link('1500', 'Lines Bank');
    const s = await importTransactions(ctx, {
      bankAccountId: id,
      fileType: 'rows',
      content: '',
      rows: [{ date: '2026-11-03', description: 'Deposit', amount: '25.00' }],
      skipAutoPost: true,
    });
    expect(s.imported).toBe(1);
    const err = await deleteBankAccount(ctx, id).catch((e) => e);
    expect(err).toMatchObject({ code: 'CONFLICT', details: { bankTransactions: 1 } });
    expect(err.message).toBe('"Lines Bank" cannot be unlinked: it has 1 imported bank line. Imported lines and reconciliations stay with the bank account they belong to, so it stays linked.');
    expect(await stillThere(id)).toBe(true);
  });

  it('a reconciliation in progress keeps it until cancelled; a finished one keeps it for good', async () => {
    const id = await link('2100', 'Card Bank');
    const recon = await startReconciliation(ctx, { bankAccountId: id, statementDate: '2026-11-30', statementBalance: '0.00' });
    const open = await deleteBankAccount(ctx, id).catch((e) => e);
    expect(open).toMatchObject({ code: 'CONFLICT', details: { reconciliationsInProgress: 1, reconciliations: 0 } });
    expect(open.message).toBe('"Card Bank" cannot be unlinked: it has a reconciliation in progress. Cancel the reconciliation in progress on Reconcile first.');
    await cancelReconciliation(ctx, recon.id);
    await deleteBankAccount(ctx, id);
    expect(await stillThere(id)).toBe(false);

    const id2 = await link('2100', 'Card Bank 2');
    const r2 = await startReconciliation(ctx, { bankAccountId: id2, statementDate: '2026-11-30', statementBalance: '0.00' });
    await completeReconciliation(ctx, r2.id);
    const done = await deleteBankAccount(ctx, id2).catch((e) => e);
    expect(done).toMatchObject({ code: 'CONFLICT', details: { reconciliations: 1 } });
    expect(done.message).toContain('it has 1 reconciliation.');
    expect(await stillThere(id2)).toBe(true);
  });

  it('a bank rule limited to it keeps it until that rule is deleted', async () => {
    const id = await link('2200', 'Rule Bank');
    const rule = await createBankRule(ctx, {
      name: 'Fees here',
      matchField: 'description',
      matchOperator: 'contains',
      matchValue: 'FEE',
      bankAccountId: id,
      setAccountId: acct['6100'],
    });
    const err = await deleteBankAccount(ctx, id).catch((e) => e);
    expect(err).toMatchObject({ code: 'CONFLICT', details: { bankRules: 1 } });
    expect(err.message).toBe('"Rule Bank" cannot be unlinked: it has 1 bank rule that applies only to it. Change or delete those rules in Bank Rules first.');
    await deleteBankRule(ctx, rule.id);
    await deleteBankAccount(ctx, id);
    expect(await stillThere(id)).toBe(false);
  });

  it('another company’s link, or an id that is not one, is not found', async () => {
    const id = await link('1250', 'Mine');
    const [u2] = await db.insert(users).values({ email: 'other@gf-b024.local', name: 'Other', passwordHash: 'x' }).returning();
    const [c2] = await db.insert(companies).values({ name: 'Other B024', ownerId: u2.id }).returning();
    const other = { db, companyId: c2.id, userId: u2.id } as ServiceContext;
    await expect(deleteBankAccount(other, id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(deleteBankAccount(ctx, 'not-an-id')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await stillThere(id)).toBe(true);
  });

  it('the route unlinks (200) or says why not (409 with details), needs Banking: Modify, and is classified for agents', async () => {
    const free = await link('1000', 'Route Bank');
    as(owner, 'DELETE', '/api/bank-accounts/[id]');
    const ok = await bankAccountDELETE(new NextRequest(`http://127.0.0.1/api/bank-accounts/${free}`, { method: 'DELETE' }), params(free));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: free, deleted: true });

    const busy = (await db.select().from(bankAccounts).where(eq(bankAccounts.bankName, 'Card Bank 2')))[0].id;
    const no = await bankAccountDELETE(new NextRequest(`http://127.0.0.1/api/bank-accounts/${busy}`, { method: 'DELETE' }), params(busy));
    expect(no.status).toBe(409);
    const body = await no.json();
    expect(body).toMatchObject({ code: 'CONFLICT', details: { reconciliations: 1 } });
    expect(body.error).toContain('cannot be unlinked');

    // Bank Accounts has no Delete right: unlinking needs Modify, like changing the link.
    expect(apiRuleFor(`/api/bank-accounts/${free}`, 'DELETE')).toEqual({ area: 'banking', action: 'modify' });
    expect(OPERATION_CLASSES['DELETE /api/bank-accounts/[id]']?.class).toBe('remove');
  });
});

describe('the bank account list', () => {
  it('carries the linked GL account’s balance', async () => {
    await postJournalEntry(ctx, {
      date: new Date('2026-11-01'),
      description: 'Owner investment',
      lines: [
        { accountId: acct['1010'], debit: '750.25' },
        { accountId: acct['3000'], credit: '750.25' },
      ],
    });
    const savings = (await listBankAccounts(ctx)).find((b) => b.accountId === acct['1010']);
    expect(savings?.balance).toBe('750.25');
  });
});
