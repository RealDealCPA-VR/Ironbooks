/**
 * Printed pay stub: every line's amount sits on its own row under CURRENT, its year-to-date figure
 * under YTD, and gross / net pay, the YTD net and the taxable wages read what the paycheck says
 * (test/helpers/pdfDrawnText). Before this, tests of the stub checked only bytes, names or VOID.
 */
import { describe, expect, it } from 'vitest';
import { drawnText, findText, onlyText, sameRow, type DrawnText } from '@/test/helpers/pdfDrawnText';
import { renderPaystubPdf, type PaystubPdfData } from './paystub';

const stub: PaystubPdfData = {
  company: { name: 'Acme Payroll LLC' },
  employee: { firstName: 'Pat', lastName: 'Worker' },
  paycheck: {
    payDate: '2026-03-13',
    periodStart: '2026-02-28',
    periodEnd: '2026-03-13',
    grossPay: '2307.69',
    netPay: '1702.11',
    ytdGross: '11538.45',
    ytdNet: '8510.55',
  },
  lines: [
    { kind: 'earning', name: 'Salary', amount: '2307.69', ytdAmount: '11538.45' },
    { kind: 'tax', name: 'Federal Income Tax', amount: '230.12', ytdAmount: '1150.60' },
    { kind: 'tax', name: 'Social Security', amount: '143.08', ytdAmount: '715.40' },
    { kind: 'tax', name: 'Medicare', amount: '33.46', ytdAmount: '167.30' },
    { kind: 'deduction', name: '401(k) Employee', amount: '198.92', ytdAmount: '994.60' },
    { kind: 'employer_contribution', name: '401(k) Match', amount: '69.23', ytdAmount: '346.15' },
  ],
  accruals: { sickBalance: '12.50', vacationBalance: '40.00' },
  taxableWages: { current: { federal: '2108.77', fica: '2307.69' }, ytd: { federal: '10543.85', fica: '11538.45' } },
};

/** The amounts printed on the row of `name`, left to right. */
function rowOf(t: DrawnText[], name: string): DrawnText[] {
  return sameRow(t, onlyText(t, name)).filter((i) => i.text !== name);
}

/** The column heading of a section: the CURRENT / YTD printed on the section label's row. */
function heading(t: DrawnText[], section: string, col: 'CURRENT' | 'YTD'): DrawnText {
  const hit = sameRow(t, onlyText(t, section)).find((i) => i.text === col);
  if (!hit) throw new Error(`no ${col} on the ${section} row`);
  return hit;
}

describe('pay stub figures', () => {
  it('each line: current amount under CURRENT, year to date under YTD, in its own section', async () => {
    const t = await drawnText(await renderPaystubPdf(stub));
    const sections: Array<[string, Array<[string, string, string]>]> = [
      ['EARNINGS', [['Salary', '$2,307.69', '$11,538.45']]],
      [
        'TAXES WITHHELD',
        [
          ['Federal Income Tax', '$230.12', '$1,150.60'],
          ['Social Security', '$143.08', '$715.40'],
          ['Medicare', '$33.46', '$167.30'],
        ],
      ],
      ['DEDUCTIONS', [['401(k) Employee', '$198.92', '$994.60']]],
      ['EMPLOYER CONTRIBUTIONS', [['401(k) Match', '$69.23', '$346.15']]],
    ];
    let previousY = Infinity;
    for (const [section, lines] of sections) {
      const label = onlyText(t, section);
      expect(label.y, `${section} follows the section before it`).toBeLessThan(previousY);
      const current = heading(t, section, 'CURRENT');
      const ytd = heading(t, section, 'YTD');
      let y = label.y;
      for (const [name, amount, ytdAmount] of lines) {
        const row = rowOf(t, name);
        expect(row.map((i) => i.text), name).toEqual([amount, ytdAmount]);
        expect(row[0].right).toBeCloseTo(current.right, 1);
        expect(row[1].right).toBeCloseTo(ytd.right, 1);
        // Under its own section heading, in the order given.
        expect(row[0].y).toBeLessThan(y);
        y = row[0].y;
      }
      previousY = y;
    }
  });

  it('gross pay, net pay, YTD net, balances and taxable wages', async () => {
    const t = await drawnText(await renderPaystubPdf(stub));
    const gross = rowOf(t, 'Gross Pay');
    expect(gross.map((i) => i.text)).toEqual(['$2,307.69', '$11,538.45']);
    expect(gross[0].right).toBeCloseTo(heading(t, 'EARNINGS', 'CURRENT').right, 1);
    expect(rowOf(t, 'NET PAY').map((i) => i.text)).toEqual(['$1,702.11']);
    expect(onlyText(t, 'YTD Net Pay: $8,510.55')).toBeTruthy();
    expect(onlyText(t, 'Sick balance: 12.50 hrs   •   Vacation balance: 40.00 hrs')).toBeTruthy();
    expect(
      onlyText(t, 'Federal taxable wages: $2,108.77 (YTD $10,543.85)   •   Social Security/Medicare wages: $2,307.69 (YTD $11,538.45)'),
    ).toBeTruthy();
    expect(onlyText(t, 'Pay Date: 2026-03-13')).toBeTruthy();
    expect(onlyText(t, 'Period: 2026-02-28 – 2026-03-13')).toBeTruthy();
    expect(onlyText(t, 'Pat Worker')).toBeTruthy();
  });

  it('without year-to-date figures the amounts sit at the right margin and no YTD column prints', async () => {
    const t = await drawnText(
      await renderPaystubPdf({
        ...stub,
        paycheck: { ...stub.paycheck, ytdGross: null, ytdNet: null },
        lines: stub.lines.map((l) => ({ ...l, ytdAmount: null })),
      }),
    );
    expect(findText(t, 'YTD')).toEqual([]);
    expect(findText(t, 'CURRENT')).toEqual([]);
    for (const [name, amount] of [['Salary', '$2,307.69'], ['Medicare', '$33.46'], ['Gross Pay', '$2,307.69']]) {
      const row = rowOf(t, name);
      expect(row.map((i) => i.text), name).toEqual([amount]);
      expect(row[0].right).toBeCloseTo(612 - 48, 1);
    }
    expect(t.some((i) => i.text.startsWith('YTD Net Pay'))).toBe(false);
  });
});
