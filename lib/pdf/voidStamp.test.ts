/**
 * A voided invoice, sales receipt or credit memo prints "VOID" on every page (lib/pdf/voidStamp.ts).
 * It used to print exactly like a live one.
 */
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { readPdfReceipt } from '@/lib/receipts/pdfText';
import { renderFormPdf, sampleFormDocument } from './template';
import { VOID_STAMP_NOTE, stampIfVoid, stampVoid } from './voidStamp';

async function twoPageInvoice(): Promise<Uint8Array> {
  const doc = sampleFormDocument('invoice', 'Acme');
  // Enough lines to run onto a second page.
  doc.lines = Array.from({ length: 80 }, (_, i) => ({ description: `Line ${i + 1}`, quantity: 1, rate: '10.00', amount: '10.00' }));
  return renderFormPdf(doc);
}

describe('VOID stamp', () => {
  it('a live form is left exactly as it was', async () => {
    const bytes = await twoPageInvoice();
    expect(await stampIfVoid(bytes, 'open')).toBe(bytes);
    expect(await stampIfVoid(bytes, null)).toBe(bytes);
    expect((await readPdfReceipt(bytes)).text).not.toContain('VOID');
  });

  it('a voided form says VOID on every page, and keeps everything else', async () => {
    const bytes = await twoPageInvoice();
    const pages = (await PDFDocument.load(bytes)).getPageCount();
    expect(pages).toBeGreaterThan(1);

    const stamped = await stampIfVoid(bytes, 'void');
    expect((await PDFDocument.load(stamped)).getPageCount()).toBe(pages);
    const text = (await readPdfReceipt(stamped)).text;
    // The plain line and the large stamp, once per page each.
    expect(text.split(VOID_STAMP_NOTE).length - 1).toBe(pages);
    expect(text).toContain('Line 80');
    expect(text).toContain('Acme');
  });

  it('stampVoid works on any PDF', async () => {
    const blank = await PDFDocument.create();
    blank.addPage([300, 200]);
    const text = (await readPdfReceipt(await stampVoid(await blank.save()))).text;
    expect(text).toContain('VOID');
  });
});
