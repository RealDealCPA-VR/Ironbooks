/**
 * Gap audit (B007): render1099NecPdfs puts several vendors' 1099-NEC in one PDF ("Print all
 * 1099-NEC" on the 1099 Worksheets). Each page is the single-vendor page; a sandbox copy is
 * stamped once per page, not twice.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { readPdfReceipt } from '@/lib/receipts/pdfText';
import { SANDBOX_STAMP_NOTE } from './sandboxStamp';
import { render1099NecPdf, render1099NecPdfs, type Form1099NecPdfData } from './form1099';

const form = (name: string, amount: string): Form1099NecPdfData => ({
  company: { name: 'Payer Co', addressLines: ['1 Payer Way'], tin: '98-7654321' },
  vendor: { name, taxId: '***-**-6789', addressLines: ['2 Main St'] },
  year: 2025,
  nonemployeeComp: amount,
});

const origSandbox = process.env.BKA_SANDBOX;
afterEach(() => {
  if (origSandbox === undefined) delete process.env.BKA_SANDBOX;
  else process.env.BKA_SANDBOX = origSandbox;
});

describe('render1099NecPdfs', () => {
  it('one page per vendor, in the order given, each the same as the single-vendor page', async () => {
    const bytes = await render1099NecPdfs([form('Alpha Co', '1200.00'), form('Beta Co', '800.00'), form('Gamma Co', '650.00')]);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(3);
    const text = (await readPdfReceipt(bytes)).text;
    expect(text.indexOf('Alpha Co')).toBeLessThan(text.indexOf('Beta Co'));
    expect(text.indexOf('Beta Co')).toBeLessThan(text.indexOf('Gamma Co'));
    expect(text).toContain('$1,200.00');
    const single = (await readPdfReceipt(await render1099NecPdf(form('Beta Co', '800.00')))).text;
    expect(text).toContain(single.trim().split('\n')[0]);
  });

  it('a sandbox copy: every page stamped once, and the document tagged', async () => {
    process.env.BKA_SANDBOX = '1';
    const bytes = await render1099NecPdfs([form('Alpha Co', '1200.00'), form('Beta Co', '800.00')]);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getKeywords()).toContain('SANDBOX');
    const text = (await readPdfReceipt(bytes)).text;
    expect(text.split(SANDBOX_STAMP_NOTE).length - 1).toBe(2);
  });
});
