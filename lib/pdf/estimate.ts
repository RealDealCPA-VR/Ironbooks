/**
 * Estimate PDF: builds a FormDocument and prints it through the shared template renderer
 * (lib/pdf/template.ts) with the selected estimate template (default layout when none).
 */
import { renderFormPdf } from './template';
import { shipToObjectLines, type PdfTemplate } from './invoice';

export interface EstimatePdfLine {
  description: string;
  quantity: string | number;
  rate: string | number;
  amount: string | number;
  item?: string | null;
}

export interface EstimatePdfData {
  company: { name: string; addressLines?: string[]; phone?: string | null; email?: string | null };
  customerName: string;
  estimate: {
    number: number | string;
    date: string;
    expirationDate?: string | null;
    subtotal: string | number;
    taxAmount: string | number;
    total: string | number;
    memo?: string | null;
    /** The estimate's sales rep (the template's Rep field). */
    rep?: string | null;
    /** The estimate's job (the template's Project field). */
    project?: string | null;
  };
  billToLines?: string[];
  /** p1/salesforms: the estimate's ship-to address. */
  shipTo?: Record<string, string> | null;
  lines: EstimatePdfLine[];
  currency?: string;
  /** salesar (B8): the estimate's Customer Message. */
  customerMessage?: string | null;
}

export async function renderEstimatePdf(data: EstimatePdfData, template?: PdfTemplate | null): Promise<Uint8Array> {
  const e = data.estimate;
  const tax = parseFloat(String(e.taxAmount)) || 0;
  return renderFormPdf(
    {
      formType: 'estimate',
      company: data.company,
      currency: data.currency,
      fields: { number: e.number, date: e.date, expirationDate: e.expirationDate, rep: e.rep ?? null, project: e.project ?? null },
      parties: {
        billTo: [data.customerName, ...(data.billToLines ?? [])],
        shipTo: shipToObjectLines(data.shipTo).length ? [data.customerName, ...shipToObjectLines(data.shipTo)] : null,
      },
      lines: data.lines.map((l) => ({
        description: l.description || '—',
        quantity: l.quantity,
        rate: l.rate,
        amount: l.amount,
        item: l.item,
      })),
      totals: [
        { label: 'Subtotal', value: e.subtotal },
        ...(tax !== 0 ? [{ label: 'Tax', value: e.taxAmount }] : []),
        { label: 'Total', value: e.total, emphasis: 'total' as const },
      ],
      memo: e.memo,
      customerMessage: data.customerMessage ?? null,
    },
    template?.design,
    template?.logo,
  );
}
