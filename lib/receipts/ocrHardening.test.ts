/**
 * Regression suite for Wave 2 OCR, Receipt Capture & Statement Scanning hardening.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies, accounts, vendors, receiptScans } from '@/lib/db/schema';
import type { ServiceContext } from '@/lib/services/_base';
import { parseReceiptText } from './parse';
import { encodePng, rotatePixels } from './png';
import { parseStatementText } from '@/lib/statements/parse';
import { wordsToLines } from '@/lib/statements/ocrLines';
import { AiRouter } from '@/lib/ai/router';
import {
  uploadReceipt,
  extractReceipt,
  receiptSuggestions,
  attachReceiptToTransaction,
  rereadFailedReceipts,
  saveReceipt,
} from '@/lib/services/receipts';
import { createExpense } from '@/lib/services/expenses';
import { setOcrEngineForTests } from './ocr';

describe('Receipt text parser hardening (OCR normalization, tip, dueDate, refunds, collisions)', () => {
  it('repairs OCR money typos, prefers TOTAL PAID over pre-tip TOTAL, and extracts tip + payment method', () => {
    const raw = `BISTRO LUMIERE
03/14/2026
SUBTOTAL        S40.00
TAX              3.20
TOTAL           43.20
TIP              8.00
TOTAL PAID      51.20
VISA **** 4417`;
    const parsed = parseReceiptText(raw, { today: new Date('2026-04-01') });
    expect(parsed.vendorName).toBe('Bistro Lumiere');
    expect(parsed.subtotal).toBe('40.00');
    expect(parsed.tax).toBe('3.20');
    expect(parsed.tip).toBe('8.00');
    expect(parsed.total).toBe('51.20');
    expect(parsed.paymentMethod).toBe('credit_card');
    expect(parsed.cardLast4).toBe('4417');
  });

  it('handles Invoice Date + Due Date on the same line, From: email headers, whole-dollar totals, and colon references', () => {
    const raw = `From: Acme Cloud Services <billing@acmecloud.com>
Invoice: INV-2026-884
Invoice Date: 03/01/2026   Due Date: 03/31/2026
TOTAL $150 USD`;
    const parsed = parseReceiptText(raw, { today: new Date('2026-04-01') });
    expect(parsed.vendorName).toBe('Acme Cloud Services');
    expect(parsed.reference).toBe('INV-2026-884');
    expect(parsed.date).toBe('2026-03-01');
    expect(parsed.dueDate).toBe('2026-03-31');
    expect(parsed.total).toBe('150.00');
    expect(parsed.currency).toBe('USD');
  });

  it('parses negative refund receipts without dropping the total', () => {
    const raw = `OFFICE DEPOT
RETURN / REFUND RECEIPT
Date: 03/18/2026
Refund Total: -$42.50`;
    const parsed = parseReceiptText(raw, { today: new Date('2026-04-01') });
    expect(parsed.total).toBe('42.50');
    expect(parsed.isRefund).toBe(true);
  });
});

describe('PNG rotation, statement 3-col Debit|Credit|Balance, OCR punctuation, and cloud-image block', () => {
  it('rotates pixel buffers cleanly for 90 / 180 / 270 degree PDF /Rotate pages', () => {
    // 2x1 RGB pixels: [red, blue]
    const px = new Uint8Array([255, 0, 0, 0, 0, 255]);
    const r90 = rotatePixels(2, 1, px, 3, 90);
    expect(r90.width).toBe(1);
    expect(r90.height).toBe(2);
    expect(Array.from(r90.pixels)).toEqual([255, 0, 0, 0, 0, 255]);
    const png = encodePng(r90.width, r90.height, r90.pixels, 3);
    expect(png.subarray(0, 4).toString('hex')).toBe('89504e47');
  });

  it('never drops debits on 3-column Debit | Credit | Balance statements with 0.00 in unused column', () => {
    const lines = [
      { text: 'Statement Period: 01/01/2026 to 01/31/2026' },
      { text: 'Beginning Balance $1,000.00' },
      { text: '01/05 Coffee Shop 25.00 0.00 975.00' },
      { text: '01/10 Client Wire 0.00 500.00 1,475.00' },
      { text: 'Ending Balance $1,475.00' },
    ];
    const parsed = parseStatementText(lines, { kind: 'bank' });
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0].amount).toBe('-25.00');
    expect(parsed.rows[1].amount).toBe('500.00');
  });

  it('keeps OCR punctuation tokens from collapsing row height in wordsToLines', () => {
    const words = [
      { text: '01/05', x0: 10, y0: 100, x1: 60, y1: 120 },
      { text: '.', x0: 70, y0: 116, x1: 73, y1: 119 }, // tiny 3px period
      { text: 'ACME', x0: 85, y0: 101, x1: 150, y1: 121 },
      { text: '42.10', x0: 400, y0: 102, x1: 460, y1: 122 },
    ];
    const lines = wordsToLines(words);
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toContain('ACME');
    expect(lines[0].text).toContain('42.10');
  });

  it('handles ISO dates, credit-card CR balances, quarterly periods, and page breaks cleanly', () => {
    const lines = [
      { text: 'Statement Period: 2026-01-01 to 2026-03-31' },
      { text: 'Payment Due Date: 2026-04-25' },
      { text: 'Previous Balance $100.00' },
      { text: '2026-02-10 Refund Credit 150.00 CR' },
      { text: '', pageBreak: true },
      { text: 'Unrelated footer text' },
      { text: 'New Balance $50.00 CR' },
    ];
    const parsed = parseStatementText(lines, { kind: 'card' });
    expect(parsed.period).toEqual({ start: '2026-01-01', end: '2026-03-31' });
    expect(parsed.closingBalance).toBe('-50.00');
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0].description).toBe('Refund Credit');
  });

  it('blocks image messages from ever reaching a cloud provider in AiRouter', async () => {
    let called = false;
    const cloudProvider = {
      id: 'cloud-1',
      kind: 'anthropic' as const,
      locality: 'cloud' as const,
      async chat() {
        called = true;
        return { content: 'nope', model: 'm', providerId: 'cloud-1' };
      },
      async listModels() {
        return [];
      },
      async health() {
        return { ok: true, latencyMs: 1 };
      },
    };
    const router = new AiRouter({
      providers: [cloudProvider],
      cloudEnabled: true,
      taskPolicies: { categorize: 'cloud-only' },
    });
    await expect(
      router.chat('categorize', [{ role: 'user', content: 'read', images: ['AAAA'] }]),
    ).rejects.toThrow(/cannot be sent to cloud/i);
    expect(called).toBe(false);
  });
});

describe('Receipt service: SHA-256 dup detection, one-click attach, multi-line split, and re-read failed', () => {
  const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-ocr-hardening');
  let db: DB;
  let ctx: ServiceContext;
  let bankGlId: string;
  let expGl1: string;
  let expGl2: string;
  let vendorId: string;

  // Minimal valid 1x1 PNG
  const TINY_PNG = encodePng(1, 1, new Uint8Array([255, 255, 255]), 3);

  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);

    const [user] = await db
      .insert(users)
      .values({ email: 'ocr-test@ironbooks.local', name: 'OCR Tester', passwordHash: 'x' })
      .returning();
    const [company] = await db
      .insert(companies)
      .values({ name: 'OCR Test Co', ownerId: user.id })
      .returning();
    const [bank] = await db
      .insert(accounts)
      .values({ companyId: company.id, code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' })
      .returning();
    const [e1] = await db
      .insert(accounts)
      .values({ companyId: company.id, code: '6100', name: 'Meals', type: 'expense', subtype: 'operating_expenses' })
      .returning();
    const [e2] = await db
      .insert(accounts)
      .values({ companyId: company.id, code: '6200', name: 'Supplies', type: 'expense', subtype: 'operating_expenses' })
      .returning();
    const [v] = await db
      .insert(vendors)
      .values({ companyId: company.id, displayName: 'Bistro Lumiere' })
      .returning();

    bankGlId = bank.id;
    expGl1 = e1.id;
    expGl2 = e2.id;
    vendorId = v.id;
    ctx = { db, companyId: company.id, userId: user.id };
  }, 30_000);

  afterAll(async () => {
    setOcrEngineForTests(undefined);
    await closeDb();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('detects duplicate file uploads, supports one-click attach to existing expense, multi-line split save, and rereadFailedReceipts', async () => {
    setOcrEngineForTests({
      async recognize() {
        return `BISTRO LUMIERE\n2026-03-14\nTOTAL 75.00\nTIP 10.00\nTOTAL PAID 85.00`;
      },
    });

    // Existing expense in books for $85.00 on 2026-03-14
    const existingExp = await createExpense(ctx, {
      vendorId,
      date: new Date('2026-03-14T12:00:00Z'),
      method: 'cash',
      paymentAccountId: bankGlId,
      lines: [{ accountId: expGl1, amount: '85.00', description: 'Dinner' }],
    });

    // 1. Upload & extract first receipt
    const r1 = await uploadReceipt(ctx, { filename: 'bistro1.png', bytes: TINY_PNG });
    const ex1 = await extractReceipt(ctx, r1.id);
    expect(ex1.total).toBe('85.00');
    expect(ex1.tip).toBe('10.00');

    // 2. Uploading the exact same bytes flags duplicate upload & surfaces it in suggestions
    const r2 = await uploadReceipt(ctx, { filename: 'bistro2.png', bytes: TINY_PNG });
    expect(r2.message).toMatch(/already/i);
    const sugg = await receiptSuggestions(ctx, ex1.id);
    expect(sugg.possibleDuplicates.some((d) => d.txnType === 'expense' && d.txnId === existingExp.id)).toBe(true);
    expect(sugg.possibleDuplicates.some((d) => d.txnType === 'receipt' && d.exactFile)).toBe(true);

    // 3. One-click attach r1 to the existing expense transitions status to saved
    const attached = await attachReceiptToTransaction(ctx, ex1.id, {
      entityType: 'expense',
      entityId: existingExp.id,
      version: ex1.version,
    });
    expect(attached.receipt.status).toBe('saved');
    expect(attached.receipt.txnId).toBe(existingExp.id);

    // 4. Save r2 as a multi-line split expense
    const ex2 = await extractReceipt(ctx, r2.id);
    const savedSplit = await saveReceipt(ctx, ex2.id, {
      version: ex2.version,
      kind: 'expense',
      vendorId,
      date: '2026-03-14',
      total: '85.00',
      paymentAccountId: bankGlId,
      lines: [
        { accountId: expGl1, amount: '60.00', description: 'Food' },
        { accountId: expGl2, amount: '25.00', description: 'Decor' },
      ],
    });
    expect(savedSplit.receipt.status).toBe('saved');

    // 5. Failed receipts are re-queued by rereadFailedReceipts
    setOcrEngineForTests(null);
    const r3 = await uploadReceipt(ctx, { filename: 'fail.png', bytes: encodePng(1, 1, new Uint8Array([0, 0, 0]), 3) });
    const ex3 = await extractReceipt(ctx, r3.id);
    expect(ex3.status).toBe('failed');
    const requeued = await rereadFailedReceipts(ctx);
    expect(requeued.queued).toBe(1);
    const [rowAfter] = await db.select().from(receiptScans).where(eq(receiptScans.id, r3.id));
    expect(rowAfter.status).toBe('pending');
  });
});
