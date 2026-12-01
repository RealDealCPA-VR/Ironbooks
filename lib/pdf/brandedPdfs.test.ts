/**
 * The company brand on the PDFs that do not print through a form template: financial reports,
 * the open-item statement, and checks (blank stock and voucher stubs). Each takes the logo when
 * given one, prints exactly as before without, and never fails on a logo it cannot read.
 */
import { describe, expect, it } from 'vitest';
import { PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { buildReportPdf } from '@/lib/export/reportPdf';
import { renderOpenItemStatementPdf } from '@/app/api/export/statements/openItemPdf';
import type { OpenItemStatement } from '@/lib/services/statements';
import { renderChecksPdf, type CheckPdfData } from './check';
import { LOGO_MESSAGES, checkLogoUpload } from './logoFile';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwADhQGAWjR9awAAAABJRU5ErkJggg==';
const PNG = { bytes: new Uint8Array(Buffer.from(TINY_PNG_B64, 'base64')), mimeType: 'image/png' };
const BROKEN = { bytes: new Uint8Array([1, 2, 3, 4, 5]), mimeType: 'image/png' };

async function imageCount(bytes: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(bytes);
  let n = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) n++;
  }
  return n;
}

/** How many images one page draws (pdf-lib gives every page an XObject table, often empty). */
function pageImages(doc: PDFDocument, pageIndex: number): number {
  const table = doc.getPage(pageIndex).node.Resources()?.lookup(PDFName.of('XObject'));
  return table instanceof PDFDict ? table.keys().length : 0;
}

const REPORT = {
  title: 'Profit & Loss',
  company: 'Brand Co',
  subtitle: 'January 2026',
  columns: [{ header: 'Account' }, { header: 'Amount', numeric: true }],
  rows: [
    ['Sales Income', '1,200.00'],
    ['Rent', '400.00'],
  ],
  totals: [['Net Income', '800.00']],
};

describe('brand on report PDFs', () => {
  it('draws the logo once, on the first page only', async () => {
    const plain = await buildReportPdf(REPORT);
    expect(await imageCount(plain)).toBe(0);
    const branded = await buildReportPdf({ ...REPORT, brand: { logo: PNG, color: '#1f4e79' } });
    expect(await imageCount(branded)).toBeGreaterThan(0);

    const long = await buildReportPdf({
      ...REPORT,
      rows: Array.from({ length: 200 }, (_, i) => [`Account ${i}`, '1.00']),
      brand: { logo: PNG },
    });
    const doc = await PDFDocument.load(long);
    expect(doc.getPageCount()).toBeGreaterThan(1);
    expect(pageImages(doc, 0)).toBe(1);
    expect(pageImages(doc, 1)).toBe(0);
  });

  it('an empty brand, a bad color or an unreadable logo prints the plain report', async () => {
    const plain = await buildReportPdf(REPORT);
    for (const brand of [null, {}, { logo: null, color: null }, { color: 'blue' }, { logo: BROKEN }]) {
      const bytes = await buildReportPdf({ ...REPORT, brand });
      expect(await imageCount(bytes)).toBe(0);
      expect((await PDFDocument.load(bytes)).getPageCount()).toBe((await PDFDocument.load(plain)).getPageCount());
    }
  });
});

describe('brand on the open-item statement', () => {
  const statement: OpenItemStatement = {
    customer: { id: 'c1', displayName: 'Jane Customer', companyName: null, email: null },
    asOf: '2026-06-30',
    lines: [],
    aging: { current: '0.00', days1_30: '0.00', days31_60: '0.00', days61_90: '0.00', days90Plus: '0.00', total: '0.00' },
    totalDue: '0.00',
  } as unknown as OpenItemStatement;

  it('prints the logo above the company name, and prints without one as before', async () => {
    expect(await imageCount(await renderOpenItemStatementPdf(statement, 'Brand Co'))).toBe(0);
    expect(await imageCount(await renderOpenItemStatementPdf(statement, 'Brand Co', { logo: PNG, color: '#1f4e79' }))).toBeGreaterThan(0);
    expect(await imageCount(await renderOpenItemStatementPdf(statement, 'Brand Co', { logo: BROKEN, color: 'nope' }))).toBe(0);
  });
});

describe('brand on checks', () => {
  const check = (logo: CheckPdfData['company']['logo']): CheckPdfData => ({
    company: { name: 'Brand Co', addressLines: ['1 Main St', 'Springfield, IL 62701'], logo },
    payee: 'Acme Supply Co.',
    amountNumeric: '1250.00',
    date: '2026-06-15',
    memo: 'Invoice 4471',
    checkNumber: '1042',
    voucher: [{ account: 'Bill 4471', description: 'Supplies', amount: '1250.00' }],
  });

  it('the voucher stub carries the logo, on pre-printed and on blank stock', async () => {
    for (const stock of ['preprinted', 'blank'] as const) {
      expect(await imageCount(await renderChecksPdf([check(null)], { style: 'voucher', stock }))).toBe(0);
      expect(await imageCount(await renderChecksPdf([check(PNG)], { style: 'voucher', stock }))).toBeGreaterThan(0);
    }
  });

  it('a pre-printed check with no voucher prints nothing but its fields', async () => {
    // Standard checks have no stub, and the face of pre-printed paper already has its artwork.
    const bytes = await renderChecksPdf([{ ...check(PNG), voucher: undefined }], { style: 'standard', stock: 'preprinted' });
    expect(pageImages(await PDFDocument.load(bytes), 0)).toBe(0);
  });

  it('blank stock prints the logo beside the company name; an unreadable logo is left off', async () => {
    const blank = await renderChecksPdf([{ ...check(PNG), voucher: undefined }], { style: 'standard', stock: 'blank' });
    expect(pageImages(await PDFDocument.load(blank), 0)).toBe(1);
    const broken = await renderChecksPdf([check(BROKEN)], { style: 'voucher', stock: 'blank' });
    expect(await imageCount(broken)).toBe(0);
  });

  it('one logo is embedded for a whole run of checks', async () => {
    const one = await imageCount(await renderChecksPdf([check(PNG)], { style: 'voucher', stock: 'blank' }));
    const three = await imageCount(await renderChecksPdf([check(PNG), check(PNG), check(PNG)], { style: 'voucher', stock: 'blank' }));
    expect(three).toBe(one);
  });
});

describe('logo upload check', () => {
  it('accepts PNG and JPEG by their first bytes, whatever the name says', () => {
    const png = checkLogoUpload({ mimeType: 'image/png', base64: TINY_PNG_B64 });
    expect(png).toMatchObject({ mimeType: 'image/png', defaultName: 'logo.png' });
    const jpgBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(8)]).toString('base64');
    // A JPEG sent as image/png is stored as what it is.
    expect(checkLogoUpload({ mimeType: 'image/png', base64: jpgBytes })).toMatchObject({ mimeType: 'image/jpeg' });
    expect(checkLogoUpload({ mimeType: 'IMAGE/JPG', base64: jpgBytes })).toMatchObject({ mimeType: 'image/jpeg' });
  });

  it('names what is wrong with anything else', () => {
    expect(checkLogoUpload({ mimeType: 'image/svg+xml', base64: TINY_PNG_B64 })).toBe('type');
    expect(checkLogoUpload({ mimeType: 'image/png', base64: '' })).toBe('empty');
    expect(checkLogoUpload({ mimeType: 'image/png', base64: Buffer.from('<svg/>').toString('base64') })).toBe('unreadable');
    const big = Buffer.alloc(2 * 1024 * 1024 + 1, 1).toString('base64');
    expect(checkLogoUpload({ mimeType: 'image/png', base64: big })).toBe('size');
    expect(LOGO_MESSAGES.size).toContain('2 MB');
  });
});
