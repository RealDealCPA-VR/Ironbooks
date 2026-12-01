/**
 * Drop a vendor's bill on Enter Bills, with the REAL reader (no fakes): a PDF with a text layer
 * goes through readReceiptText, and with no AI set up the heuristics alone fill the bill.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createVendor } from './vendors';
import { readDocument } from './documentCapture';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-doccapture-realpdf');
let db: DB;
let ctx: ServiceContext;

async function billPdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let y = 740;
  for (const l of lines) {
    page.drawText(l, { x: 50, y, size: 11, font });
    y -= 18;
  }
  return doc.save();
}

describe('reading a real PDF bill (no AI)', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'doc-real@test.local', name: 'Doc', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'Real PDF Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    await createVendor(ctx, { displayName: 'Acme Office Supply' });
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('fills vendor, number, dates and total from the text layer', async () => {
    const bytes = await billPdf([
      'Acme Office Supply',
      '123 Main Street, Springfield',
      'INVOICE',
      'Invoice #: INV-20931',
      'Invoice Date: 11/15/2026',
      'Due Date: 12/15/2026',
      'Terms: Net 30',
      'Description                Qty     Rate      Amount',
      'Copy paper, case           2       45.00     90.00',
      'Toner cartridge            1       60.00     60.00',
      'Subtotal                                    150.00',
      'Total Due                                   150.00',
    ]);
    const r = await readDocument(ctx, { kind: 'bill', filename: 'acme-bill.pdf', bytes });
    expect(r.method).toBe('pdf-text');
    expect(r.ai.used).toBe(false);
    expect(r.match?.name).toBe('Acme Office Supply');
    expect(r.number).toBe('INV-20931');
    expect(r.date).toBe('2026-11-15');
    expect(r.dueDate).toBe('2026-12-15');
    expect(r.total).toBe('150.00');
    const sum = r.lines.reduce((s, l) => s + Number(l.amount), 0);
    expect(sum.toFixed(2)).toBe('150.00');
  });
});
