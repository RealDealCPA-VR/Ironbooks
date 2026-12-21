/**
 * Gap audit F53-06: Review List Changes may be marked in an Accountant's Copy (the route gate
 * allows it), but the marks are not in the changes file. They were lost without a word; the
 * changes file now warns about them, so the accountant sees it before sending and the client sees
 * it in the review.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb } from '@/lib/db';
import { users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { createCustomer } from '../customers';
import { listListChanges, markListChangesReviewed } from '../accountant/listChanges';
import { createAccountantCopy, reviewChangesFile } from './client';
import { accountantChanges, exportChangesFile, openAccountantCopyFile } from './accountant';

const ROOT = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B060-listmarks');
const CLIENT_DIR = path.join(ROOT, 'client');
const ACCT_DIR = path.join(ROOT, 'accountant');
const MARKS = /Review List Changes marks .* were saved 1 time\(s\) in this copy\. They are not sent back to your client/;

let ctx: ServiceContext;
let actx: ServiceContext;

describe("Accountant's Copy: Review List Changes marks made in the copy are warned about", () => {
  beforeAll(async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    const db = await getDb(CLIENT_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b060-marks@test.local', name: 'Owner', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'List Marks Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    await createCustomer(ctx, { displayName: 'Client Added Customer' });

    const transfer = (await createAccountantCopy(ctx, { dividingDate: '2026-03-31', dataDir: CLIENT_DIR })).buffer;
    await openAccountantCopyFile(transfer, ACCT_DIR);
    actx = { db: await getDb(ACCT_DIR), companyId: ctx.companyId, userId: ctx.userId };
  }, 240_000);

  afterAll(async () => {
    for (const dir of [CLIENT_DIR, ACCT_DIR]) await closeDb(dir).catch(() => undefined);
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it('no marks, no warning', async () => {
    expect((await accountantChanges(actx)).warnings.filter((w) => /Review List Changes/.test(w))).toEqual([]);
  });

  it('a mark made in the copy is named in the warnings and travels in the changes file to the client', async () => {
    const { rows } = await listListChanges(actx);
    const row = rows.find((r) => r.label === 'Client Added Customer');
    expect(row).toBeTruthy();
    expect((await markListChangesReviewed(actx, { auditLogIds: [row!.auditLogId], reviewed: true })).updated).toBe(1);

    const c = await accountantChanges(actx);
    expect(c.warnings.filter((w) => MARKS.test(w))).toHaveLength(1);
    // Nothing else is reported as lost.
    expect(c.warnings.filter((w) => /can't be sent back/.test(w))).toEqual([]);

    // Marks alone are not a change to send: the accountant writes a note (as the warning suggests).
    const review = await reviewChangesFile(ctx, (await exportChangesFile(actx, { note: 'I reviewed the new customer.' })).buffer);
    expect(review.warnings.filter((w) => MARKS.test(w))).toHaveLength(1);
  });
});
