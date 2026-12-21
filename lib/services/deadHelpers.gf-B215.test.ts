/**
 * Gap fix B215 (F34-10, follow-up of B034): exported service functions that nothing but their own
 * tests called are gone. Each one had a live path doing the same work, named here, and the tests
 * that used them now go through that path. This test keeps them from coming back unnoticed: no
 * module declares them and no app, component or library file (tests aside) refers to them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

/** Removed function → the file that declared it, and what the app uses instead. */
const REMOVED: Array<{ name: string; file: string; live: string }> = [
  { name: 'committedQuantity', file: 'lib/services/inventory.ts', live: 'stockStatus' },
  { name: 'deactivateRule', file: 'lib/services/rules.ts', live: 'deleteBankRule (bankRules.ts)' },
  { name: 'getRule', file: 'lib/services/rules.ts', live: 'getBankRule (bankRules.ts)' },
  { name: 'refreshEstimatesForInvoice', file: 'lib/services/estimateBilling.ts', live: 'invoices.ts, per estimatesBilledByInvoice' },
  { name: 'deleteDocumentInventoryDetails', file: 'lib/services/inventorySites.ts', live: 'none needed: documents are voided, never deleted' },
  { name: 'entryHasReconciledLines', file: 'lib/services/postedEdit.ts', live: 'prepareReconciledRepost (reconciledEdits.ts)' },
  { name: 'closestLabel', file: 'lib/services/accountant/batchEnterMatch.ts', live: 'closestMatcher' },
  { name: 'messagesByRow', file: 'lib/services/accountant/batchEnterMatch.ts', live: 'the grid maps job.rows itself' },
  { name: 'partyNames', file: 'lib/services/accountantCopy/docs.ts', live: 'none' },
  { name: 'onRequestChange', file: 'lib/services/agentRequests.ts', live: 'GET /api/agent-requests/count (polled)' },
  { name: 'attachmentArea', file: 'lib/services/attachments.ts', live: 'attachmentRef (activity-level)' },
  { name: 'getBankAccount', file: 'lib/services/bankAccounts.ts', live: 'listBankAccounts' },
  { name: 'billIdsForPayments', file: 'lib/services/billPayments.ts', live: 'getBillPayment' },
  { name: 'conversionQuestions', file: 'lib/services/conversion/run.ts', live: 'ConversionAssistant.tsx questionsOf' },
  { name: 'currencyLabel', file: 'lib/services/exchangeRates.ts', live: 'none' },
  { name: 'salesTaxDue', file: 'lib/services/liabilityPayments.ts', live: 'salesTaxLiabilityByAgency' },
  { name: 'exportListCsv', file: 'lib/services/listExport.ts', live: "exportList(ctx, list, 'csv')" },
  { name: 'billingRateLevelInUse', file: 'lib/services/lists/billingRates.ts', live: 'deleteBillingRateLevel / Clean Up' },
  { name: 'uomSetInUse', file: 'lib/services/lists/uom.ts', live: 'deleteUomSet / Clean Up' },
  { name: 'defaultSalesTaxCode', file: 'lib/services/lists/fields.ts', live: 'none' },
  { name: 'itemsWithPreferredVendor', file: 'lib/services/lists/itemTools.ts', live: 'none' },
  { name: 'listDef', file: 'lib/services/lists/simpleLists.ts', live: 'none' },
  { name: 'requireEntry', file: 'lib/services/lists/simpleLists.ts', live: 'getEntry' },
  { name: 'listPayments', file: 'lib/services/payments.ts', live: 'searchPayments' },
  { name: 'sumByTracking', file: 'lib/services/payrollTaxTracking.ts', live: 'none' },
  { name: 'isAssemblyType', file: 'lib/services/qbImport.ts', live: 'the INVITEMCOMP component rows' },
  { name: 'listMembers', file: 'lib/services/rbac.ts', live: 'listUsers (users.ts)' },
  { name: 'salesTaxLiability', file: 'lib/services/salesTax.ts', live: 'salesTaxLiabilityReport (accountant/salesTaxLedger.ts)' },
  { name: 'salesTaxLiabilityNet', file: 'lib/services/salesTax.ts', live: 'salesTaxLiabilityReport (accountant/salesTaxLedger.ts)' },
  { name: 'moveTodos', file: 'lib/services/todos.ts', live: 'moveNotesAndTodos (lists/notes.ts), convertLeadToCustomer' },
  { name: 'isForeignApplication', file: 'lib/services/vendorCreditsFx.ts', live: 'vendorCredits.ts' },
  { name: 'assertHomeRefundAccount', file: 'lib/services/vendorCreditsFx.ts', live: 'refundVendorCredit (vendorCredits.ts)' },
  { name: 'vendorPrefillAccounts', file: 'lib/services/vendorPurchaseFields.ts', live: 'vendorPrefillAccountIds (lib/purchasesClient.ts)' },
  { name: 'listSessionsForAdmin', file: 'lib/services/sessions.ts', live: 'whoIsLoggedIn' },
  // B242: annual wages as one period through statePerPeriod give the same figure.
  { name: 'computeStateWithholding', file: 'lib/services/statePayrollTax.ts', live: 'statePerPeriod (periodsPerYear: 1)' },
];

/** The live functions the app (and the rewritten tests) use instead, by file. */
const LIVE: Array<{ name: string; file: string }> = [
  { name: 'stockStatus', file: 'lib/services/inventory.ts' },
  { name: 'deleteBankRule', file: 'lib/services/bankRules.ts' },
  { name: 'closestMatcher', file: 'lib/services/accountant/batchEnterMatch.ts' },
  { name: 'exportList', file: 'lib/services/listExport.ts' },
  { name: 'searchPayments', file: 'lib/services/payments.ts' },
  { name: 'whoIsLoggedIn', file: 'lib/services/sessions.ts' },
  { name: 'moveNotesAndTodos', file: 'lib/services/lists/notes.ts' },
  { name: 'vendorPrefillAccountIds', file: 'lib/purchasesClient.ts' },
  { name: 'statePerPeriod', file: 'lib/services/statePayrollTax.ts' },
];

const declares = (src: string, name: string) =>
  new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s+${name}\\b|\\bexport\\s+const\\s+${name}\\b`).test(src);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('F34-10: superseded service helpers stay removed', () => {
  it('no module declares a removed helper', () => {
    for (const r of REMOVED) {
      const src = fs.readFileSync(path.join(ROOT, r.file), 'utf8');
      expect(declares(src, r.name), `${r.file} ${r.name} (use ${r.live})`).toBe(false);
    }
  });

  it('nothing in app, components or lib refers to one (tests aside)', () => {
    const files = ['app', 'components', 'lib'].flatMap((d) => sourceFiles(path.join(ROOT, d)));
    expect(files.length).toBeGreaterThan(100);
    const pattern = new RegExp(`\\b(${REMOVED.map((r) => r.name).join('|')})\\b`);
    const hits = files
      .map((f) => ({ f: path.relative(ROOT, f), m: fs.readFileSync(f, 'utf8').match(pattern) }))
      .filter((h) => h.m)
      .map((h) => `${h.f}: ${h.m![1]}`);
    expect(hits).toEqual([]);
  });

  it('the live paths that replace them are there', () => {
    for (const l of LIVE) {
      const src = fs.readFileSync(path.join(ROOT, l.file), 'utf8');
      expect(declares(src, l.name), `${l.file} ${l.name}`).toBe(true);
    }
  });
});
