/**
 * The 1099-NEC page names the amount at which the form is required. It said $600 for every year;
 * for payments from 2026 the amount is $2,000 (lib/services/statements.ts threshold1099).
 */
import { describe, expect, it } from 'vitest';
import { formatCurrency } from '@/lib/money';
import { threshold1099 } from '@/lib/services/statements';
import { readPdfReceipt } from '@/lib/receipts/pdfText';
import { necThresholdNote, render1099NecPdf } from './form1099';

describe('1099-NEC threshold note', () => {
  it.each([2024, 2025, 2026, 2027])('%i: names the same amount the worksheet uses', (year) => {
    const amount = formatCurrency(threshold1099(year).toFixed(2)).replace(/\.00$/, '');
    expect(necThresholdNote(year)).toContain(`${amount} or more`);
  });

  it('2025 says $600 and 2026 says $2,000, on the printed page too', async () => {
    expect(necThresholdNote(2025)).toContain('$600 or more');
    expect(necThresholdNote(2026)).toContain('$2,000 or more');
    const bytes = await render1099NecPdf({
      company: { name: 'Payer Co' },
      vendor: { name: 'Pat Contractor', taxId: '***-**-6789', addressLines: ['1 Main St'] },
      year: 2026,
      nonemployeeComp: '2500.00',
    } as never);
    const text = (await readPdfReceipt(bytes)).text;
    expect(text).toContain('$2,000 or more');
    expect(text).not.toContain('$600');
  });
});
