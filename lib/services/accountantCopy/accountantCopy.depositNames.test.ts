/**
 * Gap audit F53-02: the Accountant's Copy changes file did not carry a deposit line's Received From
 * name. A deposit the accountant added arrived without it, and an accountant's edit of a client
 * deposit (which rewrites every line) wiped the name the client's line had.
 *
 *  - the file carries it (null when a line has none) and the shape check takes only real kinds;
 *  - the client's review shows it on both sides;
 *  - the import posts it, an Other Name the accountant added included, and a changes file made
 *    before it travelled keeps the name the client's line has.
 *
 * Also F53-03: a deposit made with Batch Enter Transactions in the copy (the route gate now allows
 * it) travels like one made on Make Deposits.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, depositLines, deposits, journalEntryLines, otherNames, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { createCustomer } from '../customers';
import { createVendor } from '../vendors';
import { createDeposit, updateDeposit } from '../deposits';
import { createEntry } from '../lists/simpleLists';
import { batchEnterTransactions } from '../accountant/batchEnter';
import { trialBalance } from '../reports';
import { createAccountantCopy, importChangesFile, reviewChangesFile } from './client';
import { exportChangesFile, openAccountantCopyFile } from './accountant';
import { parseChangesFile, serializeChangesFile, type ChangesFileBody, type DepositPayload } from './format';

const ROOT = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B060-depnames');
const CLIENT_DIR = path.join(ROOT, 'client');
const ACCT_DIR = path.join(ROOT, 'accountant');
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);

let db: DB;
let ctx: ServiceContext;
let actx: ServiceContext;
const acct: Record<string, string> = {};
const R: Record<string, string> = {};
let changes: Buffer;

type Body = ChangesFileBody;
const bodyOf = (buf: Buffer): Body => {
  const { sha256: _s, ...body } = parseChangesFile(buf);
  return JSON.parse(JSON.stringify(body)) as Body;
};
const depositAfter = (b: Body, id: string): DepositPayload => {
  const t = b.transactions.find((x) => x.type === 'deposit' && x.id === id);
  if (!t || t.type !== 'deposit' || t.op === 'void') throw new Error(`no deposit ${id} in the file`);
  return t.after;
};

/** The deposit's own extra lines and the Name on each credited journal line. */
async function namesOn(depositId: string) {
  const [dep] = await db.select().from(deposits).where(eq(deposits.id, depositId));
  const lines = (await db.select().from(depositLines).where(eq(depositLines.depositId, depositId)))
    .filter((l) => l.accountId)
    .map((l) => ({ accountId: l.accountId, amount: l.amount, entityType: l.entityType, entityId: l.entityId }))
    .sort((a, b) => a.amount.localeCompare(b.amount));
  const gl = (await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, dep.postedEntryId!)))
    .filter((l) => l.credit && lines.some((x) => x.accountId === l.accountId))
    .map((l) => ({ accountId: l.accountId, credit: l.credit, entityType: l.entityType, entityId: l.entityId }))
    .sort((a, b) => String(a.credit).localeCompare(String(b.credit)));
  return { total: dep.total, lines, gl };
}

describe("Accountant's Copy: a deposit line's Received From name", () => {
  beforeAll(async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    db = await getDb(CLIENT_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b060@test.local', name: 'Owner', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'Received From Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
    R.lender = (await createCustomer(ctx, { displayName: 'Lender Co' })).id;
    R.vendor = (await createVendor(ctx, { displayName: 'Refunding Vendor' })).id;

    // The client's March deposits, each with a named line.
    R.depA = (
      await createDeposit(ctx, {
        depositAccountId: acct['1000'],
        date: d('2026-03-15'),
        extraLines: [{ accountId: acct['3000'], amount: '100.00', description: 'Owner money', entityType: 'customer', entityId: R.lender }],
      })
    ).id;
    R.depB = (
      await createDeposit(ctx, {
        depositAccountId: acct['1000'],
        date: d('2026-03-16'),
        extraLines: [{ accountId: acct['4100'], amount: '50.00', description: 'Vendor refund', entityType: 'vendor', entityId: R.vendor }],
      })
    ).id;

    const transfer = (await createAccountantCopy(ctx, { dividingDate: '2026-03-31', dataDir: CLIENT_DIR })).buffer;
    await openAccountantCopyFile(transfer, ACCT_DIR);
    actx = { db: await getDb(ACCT_DIR), companyId: ctx.companyId, userId: ctx.userId };

    // The accountant: names depA's line after an Other Name made in the copy, corrects depB's
    // amount (its name stays), and adds a deposit with a named and an unnamed line.
    R.partner = (await createEntry(actx, 'other-names', { name: 'Bank Partner' })).id;
    await updateDeposit(actx, R.depA, {
      depositAccountId: acct['1000'],
      date: d('2026-03-15'),
      extraLines: [{ accountId: acct['3000'], amount: '100.00', description: 'Owner money', entityType: 'other', entityId: R.partner }],
    });
    await updateDeposit(actx, R.depB, {
      depositAccountId: acct['1000'],
      date: d('2026-03-16'),
      extraLines: [{ accountId: acct['4100'], amount: '60.00', description: 'Vendor refund', entityType: 'vendor', entityId: R.vendor }],
    });
    R.depC = (
      await createDeposit(actx, {
        depositAccountId: acct['1000'],
        date: d('2026-03-20'),
        extraLines: [
          { accountId: acct['4100'], amount: '25.00', description: 'Rebate', entityType: 'vendor', entityId: R.vendor },
          { accountId: acct['3000'], amount: '10.00', description: 'Top-up' },
        ],
      })
    ).id;
    // Batch Enter Transactions works in the copy (F53-03): it saves through createDeposit.
    const batch = await batchEnterTransactions(actx, {
      type: 'deposit',
      bankAccountId: acct['1000'],
      rows: [{ date: '2026-03-25', name: 'Lender Co', account: '3000', amount: '42.00', memo: 'Batch top-up' }],
    });
    expect(batch.failed).toBe(0);
    R.depBatch = batch.results[0].id!;

    changes = (await exportChangesFile(actx, {})).buffer;
  }, 240_000);

  afterAll(async () => {
    for (const dir of [CLIENT_DIR, ACCT_DIR]) await closeDb(dir).catch(() => undefined);
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it('the changes file carries the name of each line, and null for a line without one', () => {
    const b = bodyOf(changes);
    expect(depositAfter(b, R.depA).extraLines).toEqual([
      { accountId: acct['3000'], amount: '100.00', description: 'Owner money', entityType: 'other', entityId: R.partner },
    ]);
    const c = [...depositAfter(b, R.depC).extraLines].sort((x, y) => x.amount.localeCompare(y.amount));
    expect(c).toEqual([
      { accountId: acct['3000'], amount: '10.00', description: 'Top-up', entityType: null, entityId: null },
      { accountId: acct['4100'], amount: '25.00', description: 'Rebate', entityType: 'vendor', entityId: R.vendor },
    ]);
    // A deposit batch-entered in the copy travels too, with its Received From.
    expect(depositAfter(b, R.depBatch).extraLines).toMatchObject([{ accountId: acct['3000'], amount: '42.00', entityType: 'customer', entityId: R.lender }]);
  });

  it('a file whose line names a kind of name that does not exist is refused as incomplete', async () => {
    const b = bodyOf(changes);
    (depositAfter(b, R.depA).extraLines[0] as { entityType: unknown }).entityType = 'robot';
    await expect(reviewChangesFile(ctx, serializeChangesFile(b))).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/incomplete/) });
    const b2 = bodyOf(changes);
    (depositAfter(b2, R.depA).extraLines[0] as { entityId: unknown }).entityId = 'nobody';
    await expect(reviewChangesFile(ctx, serializeChangesFile(b2))).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it("the client's review shows who the money came from, before and after", async () => {
    const r = await reviewChangesFile(ctx, changes);
    const a = r.items.find((i) => i.key === `deposit:edit:${R.depA}`);
    expect(a?.before?.join('\n')).toContain('received from Lender Co');
    expect(a?.after?.join('\n')).toContain('received from Bank Partner');
    const c = r.items.find((i) => i.key === `deposit:add:${R.depC}`);
    expect(c?.after?.join('\n')).toContain('received from Refunding Vendor');
    expect(r.canImport).toBe(true);
  });

  it('the import posts the names; a changes file made before they travelled keeps the client’s', async () => {
    // depB's edit as an older file wrote it: no Received From fields on its lines.
    const b = bodyOf(changes);
    for (const l of depositAfter(b, R.depB).extraLines) {
      delete l.entityType;
      delete l.entityId;
    }
    await importChangesFile(ctx, serializeChangesFile(b));

    const [partner] = await db.select().from(otherNames).where(and(eq(otherNames.companyId, ctx.companyId), eq(otherNames.name, 'Bank Partner')));
    expect(partner).toBeTruthy();
    const a = await namesOn(R.depA);
    expect(a.lines).toEqual([{ accountId: acct['3000'], amount: '100.00', entityType: 'other', entityId: partner.id }]);
    expect(a.gl).toEqual([{ accountId: acct['3000'], credit: '100.00', entityType: 'other', entityId: partner.id }]);

    const bDep = await namesOn(R.depB);
    expect(bDep.total).toBe('60.00');
    expect(bDep.lines).toEqual([{ accountId: acct['4100'], amount: '60.00', entityType: 'vendor', entityId: R.vendor }]);
    expect(bDep.gl).toEqual([{ accountId: acct['4100'], credit: '60.00', entityType: 'vendor', entityId: R.vendor }]);

    const [cRow] = await db.select().from(deposits).where(and(eq(deposits.companyId, ctx.companyId), eq(deposits.total, '35.00')));
    const c = await namesOn(cRow.id);
    expect(c.lines).toEqual([
      { accountId: acct['3000'], amount: '10.00', entityType: null, entityId: null },
      { accountId: acct['4100'], amount: '25.00', entityType: 'vendor', entityId: R.vendor },
    ]);
    expect(c.gl).toEqual([
      { accountId: acct['3000'], credit: '10.00', entityType: null, entityId: null },
      { accountId: acct['4100'], credit: '25.00', entityType: 'vendor', entityId: R.vendor },
    ]);
    const [batchRow] = await db.select().from(deposits).where(and(eq(deposits.companyId, ctx.companyId), eq(deposits.total, '42.00')));
    expect((await namesOn(batchRow.id)).gl).toEqual([{ accountId: acct['3000'], credit: '42.00', entityType: 'customer', entityId: R.lender }]);
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });
});
