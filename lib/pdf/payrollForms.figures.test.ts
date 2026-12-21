/**
 * Printed W-2, W-3, 941 and 940: each amount lands in its own box or line, read back from the page
 * (test/helpers/pdfDrawnText). The data builders are tested elsewhere; before this, every test of
 * these PDFs checked only that bytes came out, so a box printing its neighbour's figure (Box 3
 * showing Box 5, a 941 line 5a tax in the wages column) would have passed.
 *
 * Every amount in the inputs is different, so a figure in the wrong box cannot match by chance.
 */
import { describe, expect, it } from 'vitest';
import { drawnText, onlyText, sameRow, type DrawnText } from '@/test/helpers/pdfDrawnText';
import { render940Pdf, render941Pdf, renderW2Pdf, renderW3Pdf, type Form941PdfInput } from './payrollForms';

/** Right edge of the page's text column (the forms' right margin). */
const RIGHT_MARGIN = 612 - 48;

/**
 * W-2 box: the value printed in the box whose caption is `label` (one line under the caption,
 * between the caption's left edge and the next box to its right).
 */
function boxValues(t: DrawnText[], label: string): string[] {
  const caption = onlyText(t, label);
  const next = sameRow(t, caption).find((i) => i.x > caption.x + 1);
  const boxRight = next ? next.x - 4 : RIGHT_MARGIN;
  return t
    .filter((i) => i.page === caption.page && Math.abs(i.y - (caption.y - 14)) < 0.5)
    .filter((i) => i.x >= caption.x - 4 && i.right <= boxRight + 0.5)
    .map((i) => i.text);
}

/** The strings printed on the same line as `label`, right of it (left to right). */
function after(t: DrawnText[], label: string, page?: number): DrawnText[] {
  const hits = t.filter((i) => i.text === label && (page === undefined || i.page === page));
  if (hits.length !== 1) throw new Error(`expected one "${label}", found ${hits.length}`);
  return sameRow(t, hits[0]).filter((i) => i.x > hits[0].x);
}

/** The last thing on the line of `label`: the line's value in the right-hand column. */
function lineValue(t: DrawnText[], label: string, page?: number): DrawnText {
  const row = after(t, label, page);
  if (!row.length) throw new Error(`nothing printed after "${label}"`);
  return row[row.length - 1];
}

describe('W-2: each amount in its own box', () => {
  const w2 = {
    company: { name: 'Acme Payroll LLC', address: '1 Main St, Springfield, IL 62701', ein: '12-3456789' },
    employee: { firstName: 'Pat', lastName: 'Worker', ssn: '123-45-6789' },
    year: 2026,
    wages: '52345.67',
    federalWithheld: '6123.45',
    ssWages: '54000.10',
    socialSecurity: '3348.01',
    medicareWages: '55000.20',
    medicare: '797.50',
    dependentCare: '1500.30',
    box12: [
      { code: 'D', amount: '2345.40' },
      { code: 'W', amount: '850.60' },
    ],
    box14: [{ label: 'Union dues', amount: '120.70' }],
    state: { code: 'IL', wages: '52000.11', withheld: '2574.02' },
    local: [{ locality: 'Chicago', wages: '51000.22', withheld: '400.33' }],
  };

  it('boxes 1-6, 10, 12, 15-20 hold their own figures', async () => {
    const t = await drawnText(await renderW2Pdf(w2));
    expect(boxValues(t, 'Wages, tips, other compensation')).toEqual(['$52,345.67']);
    expect(boxValues(t, 'Federal income tax withheld')).toEqual(['$6,123.45']);
    expect(boxValues(t, 'Social security wages')).toEqual(['$54,000.10']);
    expect(boxValues(t, 'Social security tax withheld')).toEqual(['$3,348.01']);
    expect(boxValues(t, 'Medicare wages and tips')).toEqual(['$55,000.20']);
    expect(boxValues(t, 'Medicare tax withheld')).toEqual(['$797.50']);
    expect(boxValues(t, 'Dependent care benefits')).toEqual(['$1,500.30']);
    expect(boxValues(t, 'Code D')).toEqual(['$2,345.40']);
    expect(boxValues(t, 'Code W')).toEqual(['$850.60']);
    expect(boxValues(t, 'State')).toEqual(['IL']);
    expect(boxValues(t, 'State wages, tips, etc.')).toEqual(['$52,000.11']);
    expect(boxValues(t, 'State income tax')).toEqual(['$2,574.02']);
    expect(boxValues(t, 'Local wages, tips, etc.')).toEqual(['$51,000.22']);
    expect(boxValues(t, 'Local income tax')).toEqual(['$400.33']);
    expect(boxValues(t, 'Locality name')).toEqual(['Chicago']);
  });

  it('the box numbers sit on the boxes they caption', async () => {
    const t = await drawnText(await renderW2Pdf(w2));
    // Box number 4 px above the caption's line, at the same left edge.
    for (const [num, label] of [['1', 'Wages, tips, other compensation'], ['4', 'Social security tax withheld'], ['12a', 'Code D'], ['17', 'State income tax']]) {
      const caption = onlyText(t, label);
      const n = t.filter((i) => i.text === num && Math.abs(i.x - caption.x) < 0.5 && Math.abs(i.y - (caption.y + 10)) < 0.5);
      expect(n, `box ${num}`).toHaveLength(1);
    }
  });

  it('the summary lines repeat the same figures, and the withholding total adds boxes 2 + 4 + 6', async () => {
    const t = await drawnText(await renderW2Pdf(w2));
    expect(lineValue(t, 'Box 1 — Wages, tips, other compensation').text).toBe('$52,345.67');
    expect(lineValue(t, 'Box 3 — Social security wages').text).toBe('$54,000.10');
    expect(lineValue(t, 'Box 5 — Medicare wages and tips').text).toBe('$55,000.20');
    expect(lineValue(t, 'Box 12 — Code D').text).toBe('$2,345.40');
    expect(lineValue(t, 'Box 14 — Union dues').text).toBe('$120.70');
    expect(lineValue(t, 'Box 16 — State wages (IL)').text).toBe('$52,000.11');
    expect(lineValue(t, 'Box 19 — Local income tax (Chicago)').text).toBe('$400.33');
    // 6,123.45 + 3,348.01 + 797.50
    expect(lineValue(t, 'Total taxes withheld (Boxes 2 + 4 + 6)').text).toBe('$10,268.96');
    for (const label of ['Box 1 — Wages, tips, other compensation', 'Total taxes withheld (Boxes 2 + 4 + 6)']) {
      expect(lineValue(t, label).right).toBeCloseTo(RIGHT_MARGIN, 1);
    }
  });

  it('boxes 3 and 5 fall back to box 1 when the builder leaves them out', async () => {
    const t = await drawnText(await renderW2Pdf({ ...w2, ssWages: undefined, medicareWages: undefined }));
    expect(boxValues(t, 'Social security wages')).toEqual(['$52,345.67']);
    expect(boxValues(t, 'Medicare wages and tips')).toEqual(['$52,345.67']);
  });
});

describe('W-3: the totals on their own lines', () => {
  it('boxes 1-6, 10, 12a, 16-19, the W-2 count and the withholding total', async () => {
    const t = await drawnText(
      await renderW3Pdf({
        company: { name: 'Acme Payroll LLC', ein: '12-3456789' },
        year: 2026,
        w2Count: 3,
        wages: '150000.01',
        federalWithheld: '18000.02',
        ssWages: '152000.03',
        socialSecurity: '9424.04',
        medicareWages: '153000.05',
        medicare: '2218.06',
        dependentCare: '2500.07',
        deferredCompensation: '6000.08',
        stateWages: '149000.09',
        stateWithheld: '7300.10',
        localWages: '148000.11',
        localWithheld: '900.12',
      }),
    );
    const expected: Array<[string, string, string]> = [
      ['1', 'Wages, tips, other compensation', '$150,000.01'],
      ['2', 'Federal income tax withheld', '$18,000.02'],
      ['3', 'Social security wages', '$152,000.03'],
      ['4', 'Social security tax withheld', '$9,424.04'],
      ['5', 'Medicare wages and tips', '$153,000.05'],
      ['6', 'Medicare tax withheld', '$2,218.06'],
      ['10', 'Dependent care benefits', '$2,500.07'],
      ['12a', 'Deferred compensation', '$6,000.08'],
      ['16', 'State wages, tips, etc.', '$149,000.09'],
      ['17', 'State income tax', '$7,300.10'],
      ['18', 'Local wages, tips, etc.', '$148,000.11'],
      ['19', 'Local income tax', '$900.12'],
    ];
    for (const [box, label, amount] of expected) {
      const row = sameRow(t, onlyText(t, label));
      expect(row.map((i) => i.text), `box ${box}`).toEqual([box, label, amount]);
      expect(row[2].right).toBeCloseTo(RIGHT_MARGIN, 1);
    }
    expect(onlyText(t, 'c  Total number of Forms W-2:  3')).toBeTruthy();
    // 18,000.02 + 9,424.04 + 2,218.06
    expect(lineValue(t, 'Total federal taxes withheld (Boxes 2 + 4 + 6)').text).toBe('$29,642.12');
  });
});

describe('Form 941: lines and the two columns of line 5', () => {
  const lines = {
    line1: 3,
    line2: '45000.01',
    line3: '5400.02',
    line4: false,
    line5aWages: '44000.03',
    line5aTax: '5456.04',
    line5bWages: '0.00',
    line5bTax: '0.00',
    line5cWages: '44100.05',
    line5cTax: '1278.90',
    line5dWages: '0.00',
    line5dTax: '0.00',
    line5e: '6734.94',
    line5f: '0.00',
    line6: '12134.96',
    line7: '0.01',
    line8: '0.00',
    line9: '0.00',
    line10: '12134.97',
    line11: '0.00',
    line12: '12134.97',
    line13: '12000.00',
    line14: '134.97',
    line15: '0.00',
  };
  const base: Form941PdfInput = {
    company: { name: 'Acme Payroll LLC', tradeName: 'Acme', address: '1 Main St', ein: '12-3456789' },
    quarter: 1,
    year: 2026,
    lines,
    schedule: { kind: 'monthly', months: ['4000.11', '4100.22', '4034.64'], total: '12134.97', scheduleB: null },
  };

  it('each line prints its own figure in column 2; line 5 wages go in column 1', async () => {
    const t = await drawnText(await render941Pdf(base));
    const col1 = onlyText(t, 'Column 1');
    const col2 = onlyText(t, 'Column 2');
    const value = (description: string) => {
      const v = lineValue(t, description);
      expect(v.right, description).toBeCloseTo(col2.right, 1);
      return v.text;
    };
    expect(value('Number of employees who received pay for the pay period including the 12th')).toBe('3');
    expect(value('Wages, tips, and other compensation')).toBe('$45,000.01');
    expect(value('Federal income tax withheld from wages, tips, and other compensation')).toBe('$5,400.02');
    expect(value('No wages, tips, and other compensation are subject to social security or Medicare tax')).toBe('-');
    expect(value('Total social security and Medicare taxes (5a + 5b + 5c + 5d)')).toBe('$6,734.94');
    expect(value('Total taxes before adjustments (3 + 5e + 5f)')).toBe('$12,134.96');
    expect(value("Current quarter's adjustment for fractions of cents")).toBe('$0.01');
    expect(value('Total taxes after adjustments (6 through 9)')).toBe('$12,134.97');
    expect(value('Total taxes after adjustments and nonrefundable credits (10 - 11)')).toBe('$12,134.97');
    expect(value('Total deposits for this quarter')).toBe('$12,000.00');
    expect(value('Balance due (12 - 13 when 12 is more)')).toBe('$134.97');
    expect(value('Overpayment (13 - 12 when 13 is more)')).toBe('$0.00');

    // Line 5a and 5c: wages in column 1, the tax in column 2.
    for (const [description, wages, tax] of [
      ['Taxable social security wages  (x 0.124)', '$44,000.03', '$5,456.04'],
      ['Taxable Medicare wages & tips  (x 0.029)', '$44,100.05', '$1,278.90'],
    ]) {
      const row = after(t, description);
      expect(row.map((i) => i.text), description).toEqual([wages, tax]);
      expect(row[0].right).toBeCloseTo(col1.right, 1);
      expect(row[1].right).toBeCloseTo(col2.right, 1);
    }
  });

  it('line 4 says Checked when no wages are subject to social security or Medicare tax', async () => {
    const t = await drawnText(await render941Pdf({ ...base, lines: { ...lines, line4: true } }));
    expect(lineValue(t, 'No wages, tips, and other compensation are subject to social security or Medicare tax').text).toBe('Checked');
  });

  it('line 16, monthly depositor: each month and the quarter total', async () => {
    const t = await drawnText(await render941Pdf(base));
    expect(lineValue(t, 'Month 1 (January)').text).toBe('$4,000.11');
    expect(lineValue(t, 'Month 2 (February)').text).toBe('$4,100.22');
    expect(lineValue(t, 'Month 3 (March)').text).toBe('$4,034.64');
    expect(lineValue(t, 'Total liability for quarter (must equal line 12)').text).toBe('$12,134.97');
  });

  it('semiweekly depositor: Schedule B on page 2 lists each day and month', async () => {
    const t = await drawnText(
      await render941Pdf({
        ...base,
        quarter: 2,
        schedule: {
          kind: 'semiweekly',
          months: ['0', '0', '0'],
          total: '12134.97',
          scheduleB: [
            { month: 1, days: [{ day: 15, amount: '2000.13' }, { day: 30, amount: '2000.14' }], total: '4000.27' },
            { month: 2, days: [], total: '0.00' },
            { month: 3, days: [{ day: 13, amount: '8134.70' }], total: '8134.70' },
          ],
        },
      }),
    );
    expect(onlyText(t, 'Schedule B (Form 941) for 2026').page).toBe(2);
    expect(lineValue(t, 'Day 15', 2).text).toBe('$2,000.13');
    expect(lineValue(t, 'Day 30', 2).text).toBe('$2,000.14');
    expect(lineValue(t, 'Day 13', 2).text).toBe('$8,134.70');
    expect(lineValue(t, 'Tax liability for month 1', 2).text).toBe('$4,000.27');
    expect(lineValue(t, 'Tax liability for month 2', 2).text).toBe('$0.00');
    expect(lineValue(t, 'Tax liability for month 3', 2).text).toBe('$8,134.70');
    expect(lineValue(t, 'Total liability for the quarter (must equal line 12 of Form 941)', 2).text).toBe('$12,134.97');
    expect(onlyText(t, 'Month 1 - April').page).toBe(2);
  });
});

describe('Form 940: each line its own figure', () => {
  it('lines 3-8, the line 4 boxes, lines 9-15, the quarters and line 17', async () => {
    const t = await drawnText(
      await render940Pdf({
        company: { name: 'Acme Payroll LLC', ein: '12-3456789' },
        year: 2026,
        employeeCount: 3,
        totalPayments: '150000.01',
        exemptPayments: '1200.02',
        excessOver7000: '127800.03',
        subtotal: '129000.05',
        taxableFutaWages: '20999.96',
        futaTaxCalculated: '126.00',
        futaTaxAccrued: '125.99',
        quarters: [
          { quarter: 1, futaLiability: '100.01' },
          { quarter: 2, futaLiability: '20.02' },
          { quarter: 3, futaLiability: '3.03' },
          { quarter: 4, futaLiability: '2.94' },
        ],
        totalQuarterlyLiability: '126.00',
        exemptBreakdown: { fringeBenefits: '1000.04', groupTermLife: '0', retirement: '0', dependentCare: '199.98', other: '0' },
        line9: '0.00',
        line10: '0.00',
        line12: '126.00',
        line13: '100.50',
        line14: '25.50',
        line15: '0.00',
      }),
    );
    const value = (label: string) => {
      const v = lineValue(t, label);
      expect(v.right, label).toBeCloseTo(RIGHT_MARGIN, 1);
      return v.text;
    };
    expect(value('Total payments to all employees')).toBe('$150,000.01');
    expect(value('Payments exempt from FUTA tax')).toBe('$1,200.02');
    expect(value('Total of payments made to each employee in excess of $7,000')).toBe('$127,800.03');
    expect(value('Subtotal (line 4 + line 5)')).toBe('$129,000.05');
    expect(value('Total taxable FUTA wages (line 3 minus line 6)')).toBe('$20,999.96');
    expect(value('FUTA tax before adjustments (line 7 × 0.006)')).toBe('$126.00');
    expect(value('Total FUTA tax after adjustments (lines 8 + 9 + 10 + 11)')).toBe('$126.00');
    expect(value('FUTA tax deposited for the year')).toBe('$100.50');
    expect(value('Balance due (line 12 - line 13 when 12 is more)')).toBe('$25.50');
    expect(value('Overpayment (line 13 - line 12 when 13 is more)')).toBe('$0.00');
    expect(value('FUTA tax accrued on paychecks (per-check employer accrual)')).toBe('$125.99');
    expect(value('16a  1st quarter (January 1 – March 31)')).toBe('$100.01');
    expect(value('16b  2nd quarter (April 1 – June 30)')).toBe('$20.02');
    expect(value('16c  3rd quarter (July 1 – September 30)')).toBe('$3.03');
    expect(value('16d  4th quarter (October 1 – December 31)')).toBe('$2.94');
    expect(value('17   Total tax liability for the year')).toBe('$126.00');

    // Line 4's boxes print in their own narrower column, left of the line amounts; boxes at zero
    // are left out.
    const line4 = lineValue(t, 'Payments exempt from FUTA tax');
    for (const [label, amount] of [['4a  Fringe benefits (Section 125, HSA)', '$1,000.04'], ['4d  Dependent care', '$199.98']]) {
      const v = lineValue(t, label);
      expect(v.text).toBe(amount);
      expect(v.right).toBeLessThan(line4.x);
    }
    expect(t.some((i) => i.text.startsWith('4b '))).toBe(false);
  });
});
