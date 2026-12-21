/**
 * Gap audit (B007): the 1099-NEC PDF route. One vendor's form (as before) and, new, every vendor
 * that gets a 1099-NEC in one PDF (all=1), which the 1099 Worksheets' "Print all 1099-NEC" opens.
 * The worksheet services are stubbed: these tests are about what the route does with their rows.
 */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PDFDocument } from 'pdf-lib';
import { readPdfReceipt } from '@/lib/receipts/pdfText';

const ROWS = [
  { vendorId: 'v-big', vendorName: 'Big Build LLC', taxId: '12-3456789', total: '9000.00' },
  { vendorId: 'v-small', vendorName: 'Pat Painter', taxId: '***-**-6789', total: '2500.00' },
];
const { nec1099Recipients } = vi.hoisted(() => ({ nec1099Recipients: vi.fn(async (..._a: unknown[]) => [] as typeof ROWS) }));
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ({ db: null, companyId: 'c', userId: 'u' })) }));
vi.mock('@/lib/services/form1099Xml', () => ({
  nec1099Recipients,
  payer1099Info: vi.fn(async () => ({ name: 'Payer Co', tin: '98-7654321', addressLines: ['1 Payer Way'], phone: null })),
  recipient1099Addresses: vi.fn(async (_ctx: unknown, ids: string[]) => new Map(ids.map((id) => [id, [`${id} street`]]))),
}));
import { GET } from '@/app/api/reports/1099-pdf/route';

const get = (qs: string) => GET(new NextRequest(`http://localhost/api/reports/1099-pdf?${qs}`));

async function pdfOf(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/pdf');
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { pages: (await PDFDocument.load(bytes)).getPageCount(), text: (await readPdfReceipt(bytes)).text };
}

describe('GET /api/reports/1099-pdf', () => {
  it('one vendor: that vendor\'s 1099-NEC on one page', async () => {
    nec1099Recipients.mockResolvedValue(ROWS);
    const res = await get('vendorId=v-small&year=2026');
    expect(res.headers.get('content-disposition')).toContain('1099-nec-pat-painter-2026.pdf');
    const { pages, text } = await pdfOf(res);
    expect(pages).toBe(1);
    expect(text).toContain('Pat Painter');
    expect(text).not.toContain('Big Build LLC');
  });

  it('all=1: every vendor that gets a 1099-NEC, one page each, in the worksheet order', async () => {
    nec1099Recipients.mockResolvedValue(ROWS);
    const res = await get('all=1&year=2026');
    expect(res.headers.get('content-disposition')).toContain('1099-nec-all-vendors-2026.pdf');
    const { pages, text } = await pdfOf(res);
    expect(pages).toBe(2);
    expect(text).toContain('Big Build LLC');
    expect(text).toContain('Pat Painter');
    expect(text.indexOf('Big Build LLC')).toBeLessThan(text.indexOf('Pat Painter'));
    expect(text).toContain('v-small street');
  });

  it('all=1 with no vendor over the threshold is a 404 that says why', async () => {
    nec1099Recipients.mockResolvedValue([]);
    const res = await get('all=1&year=2026');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain('No vendor gets a 1099-NEC for 2026');
  });

  it('a vendor with no 1099-NEC is still a 404, and neither vendorId nor all=1 is a 400', async () => {
    nec1099Recipients.mockResolvedValue(ROWS);
    expect((await get('vendorId=someone-else&year=2026')).status).toBe(404);
    expect((await get('year=2026')).status).toBe(400);
    expect((await get('all=0&year=2026')).status).toBe(400);
  });
});
