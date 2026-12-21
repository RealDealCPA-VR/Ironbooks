/**
 * Review R3 (gap audit F02-12): the Total units figure on a packing slip, read back from the
 * printed PDF. A long slip used to stop after page 1 and count only the lines printed there.
 */
import { describe, expect, it } from 'vitest';
import { readPdfDocument } from '@/lib/receipts/pdfText';
import { renderPackingSlipPdf, type PackingSlipData } from './packingSlip';

const BASE: PackingSlipData = {
  company: { name: 'Ironbooks Test Co' },
  customerName: 'Acme Corp',
  shipToLines: ['123 Main St', 'Springfield, IL 62704'],
  slip: { invoiceNumber: 1042, date: '2026-06-09', orderNumber: 17 },
  lines: [],
};

async function printed(data: PackingSlipData) {
  const doc = await readPdfDocument(await renderPackingSlipPdf(data), { maxPages: 20, maxScannedPages: 0 });
  return { pages: doc.pages, lines: doc.lines.map((l) => l.text) };
}

const totalUnitsLine = (lines: string[]) => lines.find((l) => l.includes('Total units'));

describe('packing slip Total units, read from the PDF', () => {
  it('a one-page slip adds up its quantities (string, number and fractional)', async () => {
    const { pages, lines } = await printed({
      ...BASE,
      lines: [
        { itemName: 'Widget', description: 'Blue widget', quantity: '2.0000' },
        { itemName: null, description: 'Sampler', quantity: 1 },
        { itemName: 'Gadget', description: 'Gadget XL', quantity: '0.5000' },
      ],
    });
    expect(pages).toBe(1);
    expect(totalUnitsLine(lines)).toMatch(/Total units\s*3\.5$/);
  });

  it('a slip that runs onto later pages prints every line and counts them all', async () => {
    // 60 lines of 1..60 units: 1830 in all. Page 1 holds far fewer than 60 lines.
    const { pages, lines } = await printed({
      ...BASE,
      lines: Array.from({ length: 60 }, (_, i) => ({ itemName: `Item ${i + 1}`, description: `Line ${i + 1}`, quantity: i + 1 })),
    });
    expect(pages).toBeGreaterThan(1);
    expect(lines.some((l) => /^Item 60\b/.test(l))).toBe(true);
    expect(totalUnitsLine(lines)).toMatch(/Total units\s*1830$/);
  });
});
