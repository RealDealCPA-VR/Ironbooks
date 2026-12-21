/**
 * Gap audit 2026-12-20, batch B032 (F14-03): the Doc Center could file a document to a vendor
 * credit, but the Vendor Credit form had no attachment panel; and an item receipt (Receive Items)
 * was not a filing record at all, so a document "filed" to one was a free-form reference anyone
 * with the Doc Center could see, never checked against the company's receipts. Now:
 *   - the Vendor Credit and Receive Items forms show the attachment panel for their own record;
 *   - an item receipt is a real filing record: checked against the company's receipts and guarded
 *     by Receive Items (Inventory), like a bill by Enter Bills;
 *   - the Doc Center's "Attach to" list offers both.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, getDb, type DB } from '@/lib/db';
import { itemReceipts, users, vendorCredits, vendors } from '@/lib/db/schema';
import { normalizeGrant, type EffectiveAccess, type PermissionGrant } from '@/lib/permissions/model';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { listAttachments, saveAttachment, searchAttachments } from './attachments';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B032-attach');
let db: DB;
let ctx: ServiceContext;
let receiptId: string;
let creditId: string;
const b64 = (s: string) => Buffer.from(s).toString('base64');
const file = (entityType: string, entityId: string) => ({ entityType, entityId, filename: 'slip.pdf', mimeType: 'application/pdf', base64: b64('slip') });

function withAccess(grant: PermissionGrant): ServiceContext {
  const access: EffectiveAccess = {
    roleKeys: ['custom'],
    permissions: normalizeGrant(grant),
    flags: { sensitivePayroll: false, fullAccountNumbers: false, closedPeriod: false },
    isAdmin: false,
  };
  return { ...ctx, access };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  process.env.BKA_DATA_DIR = TEST_DIR;
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b032-attach@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Packing Slip Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  const [vendor] = await db.insert(vendors).values({ companyId: company.id, displayName: 'Acme Supply' }).returning();
  const date = new Date('2026-03-02T12:00:00Z');
  receiptId = (await db.insert(itemReceipts).values({ companyId: company.id, vendorId: vendor.id, date, reference: 'PS-1' }).returning())[0].id;
  creditId = (await db.insert(vendorCredits).values({ companyId: company.id, vendorId: vendor.id, date }).returning())[0].id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  delete process.env.BKA_DATA_DIR;
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('documents filed to item receipts and vendor credits', () => {
  it('a document filed to an item receipt needs Receive Items, not only the Doc Center', async () => {
    const listsOnly = withAccess({ lists: ['full'] });
    await expect(saveAttachment(listsOnly, file('item_receipt', receiptId))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const inventory = withAccess({ inventory: ['full'] });
    const doc = await saveAttachment(inventory, file('item_receipt', receiptId));
    expect(doc).toMatchObject({ entityType: 'item_receipt', entityId: receiptId });
    expect((await listAttachments(inventory, { entityType: 'item_receipt', entityId: receiptId })).map((a) => a.id)).toContain(doc.id);
    await expect(listAttachments(listsOnly, { entityType: 'item_receipt', entityId: receiptId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // The Doc Center's own list leaves it out for someone who may not see item receipts.
    expect((await searchAttachments(listsOnly)).map((a) => a.id)).not.toContain(doc.id);
    expect((await searchAttachments(inventory)).map((a) => a.id)).toContain(doc.id);
  });

  it('an item receipt id that is not one of the company receipts is refused', async () => {
    await expect(saveAttachment(ctx, file('item_receipt', randomUUID()))).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('a document filed to a vendor credit needs Vendor Credits', async () => {
    await expect(saveAttachment(withAccess({ inventory: ['full'] }), file('vendor_credit', creditId))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const doc = await saveAttachment(withAccess({ vendors: ['full'] }), file('vendor_credit', creditId));
    expect(doc).toMatchObject({ entityType: 'vendor_credit', entityId: creditId });
  });

  it('the Vendor Credit and Receive Items forms show the panel for their own record, and the Doc Center can file to both', () => {
    const src = (...p: string[]) => fs.readFileSync(path.resolve(process.cwd(), ...p), 'utf8');
    for (const [page, type] of [
      ['vendor-credits', 'vendor_credit'],
      ['item-receipts', 'item_receipt'],
    ] as const) {
      const s = src('app', page, 'page.tsx');
      expect(s, page).toContain("import AttachmentPanel from '@/components/AttachmentPanel'");
      expect(s, page).toMatch(new RegExp(`<AttachmentPanel[^>]*entityType="${type}"[^>]*entityId=\\{editId\\}`));
      expect(src('app', 'attachments', 'page.tsx'), type).toMatch(new RegExp(`DocType\\('${type}'`));
    }
  });
});
