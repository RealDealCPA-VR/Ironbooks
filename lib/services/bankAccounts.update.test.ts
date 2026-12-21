/**
 * A linked bank account's name and account number can be changed (first review: no screen and
 * no route could, so a number typed wrong when the account was added stayed for good).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-bank-account-update');
process.env.BKA_DATA_DIR = TEST_DIR;

import { getDb, closeDb, type DB } from '@/lib/db';
import { auditLogs, bankAccounts, users, companies } from '@/lib/db/schema';
import { apiRuleFor } from '@/lib/permissions/routes';
import { updateBankAccountSchema } from '@/lib/validation/bankTransactions';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createBankAccount, updateBankAccount } from './bankAccounts';

let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
let id: string;
let glId: string;
const stored = async () => (await db.select().from(bankAccounts).where(eq(bankAccounts.id, id)))[0];

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const mk = async (n: string) => {
    const [user] = await db.insert(users).values({ email: `ba-update-${n}@test.local`, name: 'Owner', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: `Bank Update ${n}`, ownerId: user.id }).returning();
    return { db, companyId: company.id, userId: user.id } as ServiceContext;
  };
  ctx = await mk('a');
  other = await mk('b');
  glId = (await createAccount(ctx, { code: '1000', name: 'Checking', type: 'asset' as never, subtype: 'checking' })).id;
  id = (await createBankAccount(ctx, { accountId: glId, bankName: 'Frist National', accountNumber: '1234' })).id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('changing a linked bank account', () => {
  it('the name and the number can each be changed; what is left out is kept', async () => {
    const renamed = await updateBankAccount(ctx, id, { bankName: '  First National  ' });
    expect(renamed.bankName).toBe('First National');
    expect((await stored()).accountNumber).toBe('1234');

    await updateBankAccount(ctx, id, { accountNumber: ' 000123456789 ' });
    expect(await stored()).toMatchObject({ bankName: 'First National', accountNumber: '000123456789', accountId: glId });

    await updateBankAccount(ctx, id, { bankName: 'First National Bank', accountNumber: '' });
    expect(await stored()).toMatchObject({ bankName: 'First National Bank', accountNumber: '' });
    await updateBankAccount(ctx, id, { accountNumber: '5566778899' });
    await updateBankAccount(ctx, id, { accountNumber: null });
    expect((await stored()).accountNumber).toBe('');
  });

  it('refuses a masked number, an empty name, nothing at all, and an account that is not this company\'s', async () => {
    await updateBankAccount(ctx, id, { accountNumber: '000123456789' });
    for (const bad of [
      { accountNumber: '••••6789' },
      { accountNumber: '***6789' },
      { bankName: '   ' },
      { bankName: 5 as never },
      { accountNumber: 7 as never },
      { accountNumber: '9'.repeat(101) },
      {},
    ]) {
      await expect(updateBankAccount(ctx, id, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'VALIDATION' });
    }
    await expect(updateBankAccount(other, id, { bankName: 'Mine now' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(updateBankAccount(ctx, 'not-an-id', { bankName: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await stored()).toMatchObject({ bankName: 'First National Bank', accountNumber: '000123456789' });
  });

  it('the audit trail records the change with the last four digits only', async () => {
    await updateBankAccount(ctx, id, { accountNumber: '111122223333' });
    const rows = await db.select().from(auditLogs).where(eq(auditLogs.entityId, id));
    const last = rows.filter((r) => r.action === 'update').at(-1)!;
    expect(last.newValues).toMatchObject({ accountNumberLast4: '3333' });
    expect(JSON.stringify(rows)).not.toContain('111122223333');
  });

  it('the route is mapped to Banking, and its body is described for agents', () => {
    const rule = apiRuleFor(`/api/bank-accounts/${id}`, 'PATCH');
    expect(rule).not.toBeNull();
    expect(rule).toEqual({ area: 'banking', action: 'modify' });
    // DELETE unlinks an unused link (gap F38-09): Bank Accounts has no Delete right, so it needs Modify.
    expect(apiRuleFor(`/api/bank-accounts/${id}`, 'DELETE')).toEqual({ area: 'banking', action: 'modify' });
    expect(updateBankAccountSchema.safeParse({ bankName: 'First National' }).success).toBe(true);
    expect(updateBankAccountSchema.safeParse({}).success).toBe(true);
  });
});
