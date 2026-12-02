/**
 * A whole "Start fresh" conversion as QuickBooks Desktop would export it, from the sample company
 * in qbGlFixtures.ts: the lists IIF, the Trial Balance, Open Invoices and Unpaid Bills, all as of
 * March 31, 2024. The open invoice and the unpaid bill equal the A/R and A/P balances, so a
 * conversion of these files matches QuickBooks to the penny.
 *
 * Used by lib/services/conversion/run.test.ts and, written to disk by
 * scripts/write-conversion-sample.ts, by the packaged-app check (scripts/e2e-conversion.mjs).
 */
import type { QbAccountType } from '../../lib/services/qbGlParse';
import { SAMPLE_GL, fxByNumber, fxEnding, trialBalanceCsv } from './qbGlFixtures';

export const SAMPLE_AS_OF = '2024-03-31';

const IIF_TYPE: Record<QbAccountType, string> = {
  Bank: 'BANK',
  'Accounts Receivable': 'AR',
  'Other Current Asset': 'OCASSET',
  'Fixed Asset': 'FIXASSET',
  'Other Asset': 'OASSET',
  'Accounts Payable': 'AP',
  'Credit Card': 'CCARD',
  'Other Current Liability': 'OCLIAB',
  'Long Term Liability': 'LTLIAB',
  Equity: 'EQUITY',
  Income: 'INC',
  'Cost of Goods Sold': 'COGS',
  Expense: 'EXP',
  'Other Income': 'EXINC',
  'Other Expense': 'EXEXP',
};

/** The sample's lists as QuickBooks' "Lists to IIF Files" writes them. `without`: account numbers to leave out. */
export function sampleListsIif(without: string[] = []): string {
  const by = fxByNumber(SAMPLE_GL);
  const full = (num: string): string => {
    const a = by.get(num)!;
    return a.parent ? `${full(a.parent)}:${a.name}` : a.name;
  };
  return [
    '!ACCNT\tNAME\tACCNTTYPE\tACCNUM',
    ...SAMPLE_GL.accounts.filter((a) => !without.includes(a.number)).map((a) => `ACCNT\t${full(a.number)}\t${IIF_TYPE[a.type]}\t${a.number}`),
    '!CUST\tNAME',
    'CUST\tAcme Corp',
    '!VEND\tNAME',
    'VEND\tParts Inc',
    '',
  ].join('\n');
}

/** Each account's ending balance on the sample's last day (debit-positive), by account number. */
export const SAMPLE_ENDING = fxEnding(SAMPLE_GL);
const AR = SAMPLE_ENDING.get('11000')!.toFixed(2);
const AP = SAMPLE_ENDING.get('20000')!.negated().toFixed(2);

export const SAMPLE_OPEN_INVOICES = [
  '"Rock Castle Test Co"',
  '"Open Invoices"',
  '"As of March 31, 2024"',
  ',,Type,Date,Num,Terms,Due Date,Aging,Open Balance',
  'Acme Corp,,,,,,,,',
  `,,Invoice,03/15/2024,5001,Net 30,04/14/2024,,"${AR}"`,
  `Total Acme Corp,,,,,,,,"${AR}"`,
  `TOTAL,,,,,,,,"${AR}"`,
].join('\n');

export const SAMPLE_UNPAID_BILLS = [
  '"Rock Castle Test Co"',
  '"Unpaid Bills Detail"',
  '"As of March 31, 2024"',
  ',Type,Date,Num,Due Date,Aging,Open Balance',
  'Parts Inc,,,,,,',
  `,Bill,03/20/2024,B-77,04/19/2024,,"${AP}"`,
  `Total Parts Inc,,,,,,"${AP}"`,
  `TOTAL,,,,,,"${AP}"`,
].join('\n');

/** The four files, in no particular order (the plan sorts them). */
export function conversionSampleFiles(): Array<{ name: string; text: string }> {
  return [
    { name: 'Unpaid Bills.csv', text: SAMPLE_UNPAID_BILLS },
    { name: 'Trial Balance.csv', text: trialBalanceCsv(SAMPLE_GL) },
    { name: 'Open Invoices.csv', text: SAMPLE_OPEN_INVOICES },
    { name: 'Lists.IIF', text: sampleListsIif() },
  ];
}
