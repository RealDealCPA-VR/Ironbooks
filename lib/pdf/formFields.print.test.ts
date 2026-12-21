/**
 * Form template fields that print nothing (gap audit F49-04). The designer offered Rep, Project,
 * a credit memo P.O. Number, P.O. Ship Via / F.O.B., the invoice Serviced column and the
 * statement Message, and the preview's sample filled them in, but no real form ever printed them:
 * the documents do not record them. The preview now leaves exactly those empty, so it shows what a
 * printed form shows. The invoice Rep and Project do print now (buildInvoicePdf passes the
 * invoice's sales rep and job; see forms.invoiceRep.gf.test.ts), so its preview shows them.
 * Migrations 0104 to 0107 gave estimates a rep and job, credit memos a P.O. number, purchase orders
 * Ship Via and F.O.B. and invoice lines a service date; batch B303 prints them
 * (forms.recordedFields.gf-B303.test.ts), so only the statement Message is left on the list.
 */
import { describe, expect, it } from 'vitest';
import { drawnText, sameRow } from '@/test/helpers/pdfDrawnText';
import { FORM_COLUMNS, FORM_FIELDS, FORM_TYPES, NOT_RECORDED_YET, defaultDesign, notRecordedYet, type FormType } from './design';
import { renderFormPdf, sampleFormDocument } from './template';
import { renderInvoicePdf } from './invoice';

/** A design for `formType` that prints every header field and every column. */
function everything(formType: FormType) {
  const d = defaultDesign(formType);
  for (const k of Object.keys(d.fields)) d.fields[k].show = true;
  d.columns = d.columns.map((c) => ({ ...c, show: true }));
  return d;
}

/** The value printed after a header field's label ("Rep: " → "JS"), or null. */
function headerValue(t: Awaited<ReturnType<typeof drawnText>>, label: string): string | null {
  const l = t.find((i) => i.text === `${label}: `);
  if (!l) return null;
  return sameRow(t, l).find((i) => i.x > l.x)?.text ?? null;
}

describe('fields and columns the forms do not record yet', () => {
  it('every key on the list is a real field or column of that form', () => {
    for (const formType of FORM_TYPES) {
      const keys = new Set([...FORM_FIELDS[formType].map(([k]) => k), ...FORM_COLUMNS[formType].map(([k]) => k)]);
      for (const k of NOT_RECORDED_YET[formType]) expect(keys.has(k), `${formType}.${k}`).toBe(true);
    }
    expect(notRecordedYet('invoice', 'poNumber')).toBe(false);
    // The invoice print passes its sales rep and job, so they are recorded and printed.
    expect(notRecordedYet('invoice', 'rep')).toBe(false);
    expect(notRecordedYet('invoice', 'project')).toBe(false);
    // 0104-0107: recorded and printed now.
    expect(notRecordedYet('invoice', 'serviceDate')).toBe(false);
    expect(notRecordedYet('estimate', 'rep')).toBe(false);
    expect(notRecordedYet('estimate', 'project')).toBe(false);
    expect(notRecordedYet('credit_memo', 'poNumber')).toBe(false);
    expect(notRecordedYet('purchase_order', 'shipVia')).toBe(false);
    expect(notRecordedYet('purchase_order', 'fob')).toBe(false);
    // A statement still has no message to print.
    expect(notRecordedYet('statement', 'memo')).toBe(true);
    expect(Object.entries(NOT_RECORDED_YET).filter(([, keys]) => keys.length > 0)).toEqual([['statement', ['memo']]]);
  });

  it('the preview sample leaves them empty, and only them', () => {
    for (const formType of FORM_TYPES) {
      const doc = sampleFormDocument(formType, 'Acme');
      for (const k of NOT_RECORDED_YET[formType]) {
        expect(doc.fields[k], `${formType} field ${k}`).toBeUndefined();
        for (const line of doc.lines) expect(line[k], `${formType} column ${k}`).toBeUndefined();
      }
      if (notRecordedYet(formType, 'memo')) expect(doc.memo).toBeNull();
    }
    // What the forms do record still shows in the preview.
    const invoice = sampleFormDocument('invoice');
    expect(invoice.fields.poNumber).toBe('A-778');
    expect(invoice.fields.shipVia).toBe('UPS Ground');
    expect(invoice.fields.rep).toBe('JS');
    expect(invoice.fields.project).toBe('Kitchen remodel');
    expect(invoice.lines[0].unit).toBe('hr');
    expect(invoice.lines[0].serviceDate).toBe('2026-06-10');
    expect(sampleFormDocument('purchase_order').fields.expectedDate).toBe('2026-06-30');
  });

  it('a preview with every field switched on shows the estimate Rep / Project, Serviced date, P.O. Ship Via and credit memo P.O. a real form prints', async () => {
    const estimate = await drawnText(await renderFormPdf(sampleFormDocument('estimate'), everything('estimate')));
    expect(headerValue(estimate, 'Rep')).toBe('JS');
    expect(headerValue(estimate, 'Project')).toBe('Kitchen remodel');
    expect(headerValue(estimate, 'Expires')).toBe('2026-07-15');

    const invoice = await drawnText(await renderFormPdf(sampleFormDocument('invoice'), everything('invoice')));
    // A real invoice prints its rep and job, so the preview shows the sample's.
    expect(headerValue(invoice, 'Rep')).toBe('JS');
    expect(headerValue(invoice, 'Project')).toBe('Kitchen remodel');
    expect(headerValue(invoice, 'P.O. Number')).toBe('A-778');
    // The sample's Serviced date (with the column on; with every column on it is too narrow for a date on one line).
    const serviced = defaultDesign('invoice');
    serviced.columns = serviced.columns.map((c) => (c.key === 'serviceDate' ? { ...c, show: true } : c));
    const withServiced = await drawnText(await renderFormPdf(sampleFormDocument('invoice'), serviced));
    expect(withServiced.some((i) => i.text === '2026-06-10')).toBe(true);

    const credit = await drawnText(await renderFormPdf(sampleFormDocument('credit_memo'), everything('credit_memo')));
    expect(headerValue(credit, 'P.O. Number')).toBe('A-778');

    const po = await drawnText(await renderFormPdf(sampleFormDocument('purchase_order'), everything('purchase_order')));
    expect(headerValue(po, 'Ship Via')).toBe('UPS Ground');
    expect(headerValue(po, 'F.O.B.')).toBe('Origin');
    expect(headerValue(po, 'Expected')).toBe('2026-06-30');

    const statement = await drawnText(await renderFormPdf(sampleFormDocument('statement'), everything('statement')));
    expect(statement.some((i) => i.text === 'MESSAGE')).toBe(false);
  });

  it('the invoice renderer prints the Rep and Project it is given, where the template asks', async () => {
    const data = {
      company: { name: 'Acme' },
      customerName: 'Jane',
      invoice: {
        number: 7,
        date: '2026-06-01',
        subtotal: '100',
        discount: '0',
        tax: '0',
        total: '100',
        balanceDue: '100',
        rep: 'Dana Seller',
        project: 'Kitchen remodel',
      },
      lines: [{ description: 'Work', quantity: 1, rate: '100', amount: '100' }],
    };
    const shown = await drawnText(await renderInvoicePdf(data, { design: everything('invoice') }));
    expect(headerValue(shown, 'Rep')).toBe('Dana Seller');
    expect(headerValue(shown, 'Project')).toBe('Kitchen remodel');
    // The standard invoice layout leaves both off, as before.
    const standard = await drawnText(await renderInvoicePdf(data));
    expect(headerValue(standard, 'Rep')).toBeNull();
    expect(headerValue(standard, 'Project')).toBeNull();
  });
});
