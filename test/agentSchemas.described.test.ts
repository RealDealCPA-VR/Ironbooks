/**
 * Agent full access: every field an agent may send to an enter / change operation says what it is
 * (plan §6.3, "A test fails when an enter / change operation's top-level fields have no
 * description").
 *
 * An agent learns an operation's body from describe_operation: the JSON Schema of the zod schema
 * the route parses its body with (lib/agent/operations/schemas.ts). A field with no description,
 * or only the generic text of a helper ("Id (a uuid) of an existing record."), leaves the agent
 * guessing which record, and what leaving the field out does. So, for every enter / change
 * operation an agent can reach:
 *
 *  - with a body schema: each top-level field of the described body (every branch of a union,
 *    fields the guards leave out excepted) has its own description. Write it in the voice of
 *    lib/validation/invoices.ts: what the field is, and what leaving it out does, on a new record
 *    and on an edit.
 *  - without one: the operation is on KNOWN_NO_SCHEMA below. That list may only get shorter. A
 *    route that reads its body by hand gets a zod schema in lib/validation that accepts exactly what
 *    the handler reads (lib/validation/bankTransactions.ts shows how), and comes off the list.
 *  - a route that parses its body with a zod schema written inside the route file is not allowed:
 *    the registry cannot load such a schema, so the agent would see no body at all. Move it to
 *    lib/validation (scripts/agent-registry.mjs inlineBodySchemas lists them).
 *
 * Every other operation that reads a body (any class: settings, files, sign-in, bulk runs, period
 * close...) is held to the same rule more loosely: those that still read it by hand are on
 * KNOWN_HAND_READ, which may also only get shorter, so a new route that reads a body gets a schema.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { allOperations } from '@/lib/agent/operations/registry';
import { describeSchemas, loadBodySchema } from '@/lib/agent/operations/schemas';
import type { Operation } from '@/lib/agent/operations/types';
import {
  zDate,
  zDecimal,
  zDecimalPositive,
  zLines,
  zMoney,
  zMoneyPositive,
  zUuid,
} from '@/lib/validation/helpers';
import {
  categorizeBankLineSchema,
  excludeBankLineSchema,
  matchBankLineSchema,
  unmatchBankLineSchema,
} from '@/lib/validation/bankTransactions';
import { batchCountSchema, inventoryActionSchema, physicalCountSchema, valueAdjustSchema } from '@/lib/validation/inventory';
import { payPayrollLiabilitiesSchema, paySalesTaxSchema } from '@/lib/validation/liabilities';
import { reverseJournalEntrySchema } from '@/lib/validation/journal';
import { estimateActionSchema } from '@/lib/validation/estimates';
import { creditMemoActionSchema } from '@/lib/validation/creditMemos';
import { vendorCreditActionSchema } from '@/lib/validation/vendorCredits';
import { createExpenseReportSchema, expenseReportActionSchema } from '@/lib/validation/expenseReports';
import { reconciliationUpdateSchema, startReconciliationSchema, undoReconciliationSchema } from '@/lib/validation/reconciliations';
import { createRuleSchema } from '@/lib/validation/rules';
import { assessFinanceChargesSchema } from '@/lib/validation/financeCharges';
import { closeFiscalPeriodSchema, yearEndCloseSchema } from '@/lib/validation/fiscalClose';
import { importBankFileSchema } from '@/lib/validation/bankImport';
import { openItemsImportSchema } from '@/lib/validation/openItemsImport';
import { createTodoSchema, updateTodoSchema } from '@/lib/validation/prefs';
import { condenseSchema } from '@/lib/validation/condense';
import { homeCurrencyAdjustmentSchema } from '@/lib/validation/currencies';
import { zodToJsonSchema } from '@/lib/agent/jsonSchema';
import { z } from 'zod';

const root = path.resolve(__dirname, '..');

/**
 * Enter / change operations whose route reads a JSON body by hand, with no zod schema (so
 * describe_operation shows no body). Take an operation off when its route gets a schema; never add
 * one. The count below is the length of this list and may only go down.
 *
 * Empty since wave 5: the 26 routes that read their body by hand (ai.posts.undo, assemblies.*,
 * bank-accounts.create, billing-groups.*, sales-reps.* and the rest) all have a schema in
 * lib/validation now. A new route that reads a body with no schema fails the first expectation of
 * the test below; give it a schema rather than a place here.
 */
const KNOWN_NO_SCHEMA: string[] = [];
const KNOWN_NO_SCHEMA_MAX = 0;

/**
 * The other route operations (any class or availability but an agent's enter / change, which
 * KNOWN_NO_SCHEMA covers) whose handler reads a body by hand, with no zod schema. Take one off when
 * its route gets a schema in lib/validation; never add one: give a new route a schema instead.
 *
 * Started 2026-12-20 (gap audit F32-02) at 92, after the To Do list (todos.*, calendar.todos.*),
 * finance charges, the batch count, fiscal periods, year-end close, starting and undoing a
 * reconciliation, the bank file import and the open items import got theirs. Condense and the
 * home currency adjustment followed (90), so every money-moving route the audit named has one.
 */
const KNOWN_HAND_READ: string[] = [
  'accountant-copy.changes.export',
  'accountant-copy.changes.import',
  'accountant-copy.changes.review',
  'accountant-copy.create',
  'accountant-copy.open',
  'agent.actions',
  'agent.service.post',
  'ai.categorizer.retrain',
  'ai.chatgpt.sign-in',
  'ai.proposals.action',
  'ai.pull',
  'ai.test',
  'attention.invoice-reminder',
  'attention.state',
  'auth.2fa.disable',
  'auth.2fa.enable',
  'auth.2fa.recovery-codes.post',
  'auth.2fa.setup',
  'auth.challenge.post',
  'auth.logout',
  'auth.recover',
  'auth.request-reset',
  'auth.reset',
  'auth.signup',
  'backup.company.restore',
  'backup.restore',
  'backups.preview',
  'backups.restore',
  'backups.update',
  'bank-transactions.bulk',
  'bills.read-document',
  'checks.pdf',
  'collections.contacts',
  'collections.email',
  'collections.letter',
  'collections.notes.create',
  'collections.notes.update',
  'companies.create',
  'companies.select',
  'companies.update',
  'company-file.save-as',
  'condense.archives.post',
  'conversion.run',
  'currencies.save',
  'custom-fields.update',
  'employees.portal-password',
  'estimates.expire',
  'expenses.print',
  'file-lock.change',
  'file-protection.file-key',
  'file-protection.protect',
  'file-protection.recovery-key',
  'finance-charges.settings.replace',
  'finance-charges.settings.update',
  'import.csv-preview',
  'import.qb',
  'import.rebuild.run',
  'income-tracker.actions',
  'invoices.email',
  'invoices.read-document',
  'lists.update',
  'network-policy.replace',
  'network-policy.update',
  'payroll.accruals.update',
  'payroll.calc',
  'payroll.state-tax',
  'period-copy',
  'portable.post',
  'portable.restore',
  'portal.login',
  'purchase-orders.email',
  'qb-import',
  'receipts.create',
  'receipts.extract',
  'receipts.mobile.action',
  'receipts.settings.update',
  'report-builder',
  'reports.1099.mapping.update',
  'sales-forms.email',
  'sales-forms.queue.run',
  'sales-forms.statement-email',
  'sandbox.keep',
  'sessions.sign-out-all',
  'single-user.switch',
  'tax-agencies.create',
  'tax-rates.components.update',
  'undo.commit',
  'undo.prepare',
  'unlock',
  'unlock.admin',
];
const KNOWN_HAND_READ_MAX = 90;

/** The texts the shared helpers carry: right for a field nobody described, not a description of it. */
const GENERIC_TEXTS = new Set(
  [zUuid, zDate, zMoney, zMoneyPositive, zDecimal, zDecimalPositive, zLines(z.object({}))]
    .map((s) => s.description?.trim())
    .filter((t): t is string => !!t),
);

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A node with the branches of its anyOf / oneOf / allOf and the $defs it points at. */
function partsOf(node: Node, root: Node, seen = new Set<Node>()): Node[] {
  if (seen.has(node)) return [];
  seen.add(node);
  const out = [node];
  for (const k of ['anyOf', 'oneOf', 'allOf']) {
    const list = node[k];
    if (Array.isArray(list)) for (const o of list) if (isNode(o)) out.push(...partsOf(o, root, seen));
  }
  const ref = node.$ref;
  if (typeof ref === 'string' && ref.startsWith('#/$defs/') && isNode(root.$defs)) {
    const target = (root.$defs as Node)[ref.slice('#/$defs/'.length)];
    if (isNode(target)) out.push(...partsOf(target, root, seen));
  }
  return out;
}

/** The description an agent reads for a field: its own, or the first one inside its branches. */
function descriptionOf(field: unknown, root: Node): string {
  if (!isNode(field)) return '';
  for (const p of partsOf(field, root)) {
    if (typeof p.description === 'string' && p.description.trim()) return p.description.trim();
  }
  return '';
}

/** The top-level fields of a described body: every property of the root and of each branch. */
function topLevelFields(body: Node): Array<{ name: string; description: string }> {
  const out: Array<{ name: string; description: string }> = [];
  for (const part of partsOf(body, body)) {
    if (!isNode(part.properties)) continue;
    for (const [name, field] of Object.entries(part.properties)) out.push({ name, description: descriptionOf(field, body) });
  }
  return out;
}

/** Enter / change operations an agent can ask for. */
const enterOrChange = (): Operation[] =>
  allOperations().filter((o) => (o.class === 'enter' || o.class === 'change') && o.availability === 'agent');

/** A route operation that is sent a body: anything but a DELETE or GET with body 'none'. */
const takesBody = (o: Operation) => o.body !== 'none' || (o.method !== 'DELETE' && o.method !== 'GET');

/** Route operations of that kind with no body schema. */
const withoutSchema = () => enterOrChange().filter((o) => o.kind === 'route' && !o.bodySchema && takesBody(o));

describe('agent operation bodies: every top-level field is described (plan §6.3)', () => {
  it('describes every top-level field of every enter / change body schema', async () => {
    const problems: string[] = [];
    let checked = 0;
    for (const op of enterOrChange()) {
      if (op.kind === 'route' && !op.bodySchema) continue;
      let loaded: unknown;
      try {
        loaded = await loadBodySchema(op);
      } catch (err) {
        problems.push(`${op.id}: its body schema does not load (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      if (!loaded) continue;
      const { body } = await describeSchemas(op);
      if (!isNode(body)) {
        problems.push(`${op.id}: no body schema could be described`);
        continue;
      }
      checked += 1;
      const missing = new Set<string>();
      const generic = new Set<string>();
      for (const f of topLevelFields(body)) {
        if (!f.description) missing.add(f.name);
        else if (GENERIC_TEXTS.has(f.description)) generic.add(f.name);
      }
      const where = op.bodySchema ? ` (${op.bodySchema})` : '';
      if (missing.size) problems.push(`${op.id}${where}: no description on ${[...missing].join(', ')}`);
      if (generic.size) problems.push(`${op.id}${where}: only a helper's generic text on ${[...generic].join(', ')}`);
    }
    expect(problems, 'add .describe() text to these fields (lib/validation, in the voice of invoices.ts)').toEqual([]);
    // The registry really has bodies to check (a loader or registry change that hid them would
    // make this test pass on nothing).
    expect(checked).toBeGreaterThan(120);
  }, 120_000);

  it('lists every enter / change route that has no body schema, and the list only gets shorter', () => {
    const now = withoutSchema()
      .map((o) => o.id)
      .sort();
    const known = new Set(KNOWN_NO_SCHEMA);
    expect(
      now.filter((id) => !known.has(id)),
      'these enter / change routes read a body with no zod schema: give each one a schema in lib/validation',
    ).toEqual([]);
    expect(
      KNOWN_NO_SCHEMA.filter((id) => !now.includes(id)),
      'these now have a body schema (or are gone): take them off KNOWN_NO_SCHEMA and lower KNOWN_NO_SCHEMA_MAX',
    ).toEqual([]);
    expect(new Set(KNOWN_NO_SCHEMA).size, 'KNOWN_NO_SCHEMA lists an operation twice').toBe(KNOWN_NO_SCHEMA.length);
    expect(KNOWN_NO_SCHEMA.length, 'KNOWN_NO_SCHEMA may only get shorter').toBeLessThanOrEqual(KNOWN_NO_SCHEMA_MAX);
  });

  it('lists every other route operation that reads a body with no schema, and that list only gets shorter (F32-02)', () => {
    const covered = new Set(enterOrChange().map((o) => o.id));
    const now = allOperations()
      .filter((o) => o.kind === 'route' && o.method !== 'GET' && o.body !== 'none' && !o.bodySchema && !covered.has(o.id))
      .map((o) => o.id)
      .sort();
    const known = new Set(KNOWN_HAND_READ);
    expect(
      now.filter((id) => !known.has(id)),
      'these routes read a body with no zod schema: give each one a schema in lib/validation (lib/validation/bankTransactions.ts shows how for a body read by hand)',
    ).toEqual([]);
    expect(
      KNOWN_HAND_READ.filter((id) => !now.includes(id)),
      'these now have a body schema (or are gone): take them off KNOWN_HAND_READ and lower KNOWN_HAND_READ_MAX',
    ).toEqual([]);
    expect(new Set(KNOWN_HAND_READ).size, 'KNOWN_HAND_READ lists an operation twice').toBe(KNOWN_HAND_READ.length);
    expect(KNOWN_HAND_READ.length, 'KNOWN_HAND_READ may only get shorter').toBeLessThanOrEqual(KNOWN_HAND_READ_MAX);
  });

  it('has no route that parses its body with a zod schema written inside the route file', () => {
    // The generator reads every route file with the TypeScript parser; run it in its own process.
    const url = pathToFileURL(path.join(root, 'scripts', 'agent-registry.mjs')).href;
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `import { inlineBodySchemas } from ${JSON.stringify(url)}; console.log(JSON.stringify(inlineBodySchemas()));`],
      { cwd: root, encoding: 'utf8', timeout: 110_000 },
    );
    const inline = JSON.parse(out.trim().split('\n').pop() ?? '[]') as string[];
    expect(inline, 'move each schema to lib/validation and import it in the route').toEqual([]);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// The schemas of routes that read their body by hand accept what the handler accepts
// ---------------------------------------------------------------------------

/**
 * These routes check their body with a schema written for agents, after their own checks
 * (lib/validation/bankTransactions.ts and the files it names). The schema must not refuse a body
 * the route used to take: a field the handler ignores, converts or leaves to its service passes
 * with any value. Each body below gets past the route's own checks today, odd values included.
 */
const UUID = '7d3c1f9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const HANDLER_ACCEPTS: Array<[string, z.ZodTypeAny, unknown]> = [
  ['categorize: the usual body', categorizeBankLineSchema, { bankTransactionId: UUID, accountId: UUID, payee: 'Shell', memo: null, exchangeRate: '1.10' }],
  ['categorize: splits instead of an account, odd extras', categorizeBankLineSchema, { bankTransactionId: UUID, splits: [{ accountId: UUID, percent: '100' }], classId: '', payee: 12, exchangeRate: 1.1 }],
  ['match', matchBankLineSchema, { bankTransactionId: UUID, journalEntryId: UUID }],
  ['unmatch', unmatchBankLineSchema, { bankTransactionId: UUID }],
  ['exclude: restore as any truthy value', excludeBankLineSchema, { bankTransactionId: UUID, restore: 'yes' }],
  ['inventory adjust: site fields of any type', inventoryActionSchema, { action: 'adjust', itemId: UUID, quantityChange: '5', unitCost: 2, date: '2026-03-01', siteId: 3, serialNumbers: 'x', lotNumber: 7 }],
  ['inventory cogs', inventoryActionSchema, { action: 'cogs', itemId: UUID, quantity: -2, date: '2026-03-01', memo: null }],
  ['physical count of zero, blank account', physicalCountSchema, { itemId: UUID, countedQty: 0, date: '2026-03-01', adjustmentAccountId: '' }],
  ['value adjust by unit cost', valueAdjustSchema, { itemId: UUID, date: '2026-03-01', newUnitCost: 4.25, reason: null, classId: 5 }],
  ['pay sales tax: agency rows left to the service', paySalesTaxSchema, { date: '2026-03-01', paymentAccountId: UUID, payments: [{ agencyId: '', amount: '' }, null], toPrint: 'yes', memo: 3 }],
  ['pay payroll liabilities: check fields of any type', payPayrollLiabilitiesSchema, { amount: ' 120.00 ', date: '2026-03-01', paymentAccountId: UUID, vendorId: 7, toPrint: 1, checkNumber: 1001 }],
  ['reverse with no body', reverseJournalEntrySchema, {}],
  ['reverse with a date of any type', reverseJournalEntrySchema, { asOfDate: 5 }],
  ['estimate convert', estimateActionSchema, { action: 'convert', overrideCreditLimit: 'yes' }],
  ['estimate progress by lines of any shape', estimateActionSchema, { action: 'progress', lines: [{ lineId: 3, amount: 'x' }], date: '2026-03-01' }],
  ['estimate void', estimateActionSchema, { action: 'void' }],
  ['credit memo apply', creditMemoActionSchema, { action: 'apply', invoiceId: UUID, amount: 5 }],
  ['credit memo refund', creditMemoActionSchema, { action: 'refund', bankAccountId: UUID, amount: '5.00', memo: 3 }],
  ['credit memo unapply', creditMemoActionSchema, { action: 'unapply', applicationId: UUID }],
  ['vendor credit refund', vendorCreditActionSchema, { action: 'refund', bankAccountId: UUID, amount: 5, exchangeRate: 'x', date: 20260301 }],
  ['vendor credit unapply', vendorCreditActionSchema, { action: 'unapply', billId: UUID, amount: '1.00' }],
  ['expense report: fields left to the service', createExpenseReportSchema, { employeeId: 5, title: null, lines: 'x' }],
  ['expense report reimburse', expenseReportActionSchema, { action: 'reimburse', bankAccountId: 7 }],
  ['reconcile complete', reconciliationUpdateSchema, { action: 'complete', adjust: 'yes' }],
  ['reconcile mark many, ids of any type', reconciliationUpdateSchema, { action: 'setClearedMany', journalEntryLineIds: [1, UUID], isCleared: true }],
  ['reconcile statement', reconciliationUpdateSchema, { action: 'updateStatement', statementBalance: 5, statementDate: null }],
  ['reconcile adjustments of any shape', reconciliationUpdateSchema, { action: 'adjustments', serviceCharge: 'x', interestEarned: { amount: 1 } }],
  ['rule: payee and priority of any type', createRuleSchema, { name: 'n', matchField: 'payee', matchOperator: 'equals', matchValue: 'v', setAccountId: UUID, setPayee: 5, priority: 'high' }],
  // Gap audit F32-02: the money-moving routes that read their body by hand.
  ['finance charges: the usual body', assessFinanceChargesSchema, { asOf: '2026-03-31', customerIds: [UUID] }],
  ['finance charges: customers and settings of any type', assessFinanceChargesSchema, { asOf: '2026-03-31', customerIds: [5, 'x'], settings: 'x' }],
  ['finance charges: settings left to the service', assessFinanceChargesSchema, { asOf: '2026-03-31', settings: { annualRate: 18, graceDays: '10', accountId: '', calculateFrom: 'x' } }],
  ['batch count: a quantity left to the service, odd dimensions', batchCountSchema, { date: '2026-03-01', counts: [{ itemId: UUID, countedQty: 'x' }, { itemId: 'b', countedQty: 4 }], adjustmentAccountId: '', classId: 5 }],
  ['year-end close: a number', yearEndCloseSchema, { fiscalYear: 2025 }],
  ['year-end close: text', yearEndCloseSchema, { fiscalYear: '2025' }],
  ['year-end close: a list Number() reads as a year', yearEndCloseSchema, { fiscalYear: [2025] }],
  ['close a period', closeFiscalPeriodSchema, { periodStart: '2026-01-01', periodEnd: '2026-01-31' }],
  ['start a reconciliation, balance as a number', startReconciliationSchema, { bankAccountId: UUID, statementDate: '2026-03-31', statementBalance: 0 }],
  ['start a reconciliation, balance as text', startReconciliationSchema, { bankAccountId: 'x', statementDate: '2026-02-30', statementBalance: '10.5' }],
  ['undo a reconciliation', undoReconciliationSchema, { bankAccountId: UUID }],
  ['undo with a statement date of any type', undoReconciliationSchema, { bankAccountId: UUID, expectStatementDate: 5 }],
  ['import a csv file, mapping and name of any type', importBankFileSchema, { bankAccountId: UUID, fileType: 'csv', content: 'a,b', csvMapping: 'x', filename: 7 }],
  ['import reviewed rows, odd rows and statement', importBankFileSchema, { bankAccountId: UUID, fileType: 'rows', rows: [{ date: '2026-03-01', description: 'x', amount: 5 }, 'junk'], statement: { kind: 'bank', openingBalance: 5, acknowledgeDifference: 'yes' } }],
  ['import an ofx file with no content (the route answers that)', importBankFileSchema, { bankAccountId: UUID, fileType: 'ofx' }],
  ['open items: nothing', openItemsImportSchema, {}],
  ['open items: every field of the wrong type', openItemsImportSchema, { action: 'go', file: { name: 'x.csv', data: 5 }, items: 'x', side: 'both', alreadyInGl: 'yes', arAccountId: 7, apAccountId: '', createMissingNames: 0 }],
  ['condense: a preview', condenseSchema, { beforeDate: '2026-01-01', dryRun: true }],
  ['condense: dryRun of another type (the route condenses for real)', condenseSchema, { beforeDate: '2026-01-01', dryRun: 'yes', extra: 1 }],
  ['home currency adjustment: the usual body', homeCurrencyAdjustmentSchema, { date: '2026-12-31', rates: { EUR: '1.12', GBP: 1.3 }, memo: 'Year end', preview: true }],
  ['home currency adjustment: just a date', homeCurrencyAdjustmentSchema, { date: '2026-12-31' }],
  ['home currency adjustment: null rates and memo', homeCurrencyAdjustmentSchema, { date: '2026-12-31', rates: null, memo: null }],
  ['home currency adjustment: blank rates and a home rate of any type', homeCurrencyAdjustmentSchema, { date: '2026-12-31', rates: { EUR: '', CAD: null, USD: true } }],
  ['home currency adjustment: flags of any type', homeCurrencyAdjustmentSchema, { date: '2026-12-31', preview: 'yes', updateCurrencyList: 0 }],
];

/**
 * Bodies these schemas refuse: each is one the service refused anyway (a 400 with the service's
 * words before, the schema's now), never one it could have used.
 */
const SERVICE_REFUSES: Array<[string, z.ZodTypeAny, unknown]> = [
  ['start a reconciliation: an account id that is not text', startReconciliationSchema, { bankAccountId: 5, statementDate: '2026-03-31', statementBalance: '1' }],
  ['start a reconciliation: a date that is not text', startReconciliationSchema, { bankAccountId: UUID, statementDate: 20260331, statementBalance: '1' }],
  ['start a reconciliation: a balance that is not a number', startReconciliationSchema, { bankAccountId: UUID, statementDate: '2026-03-31', statementBalance: { a: 1 } }],
  ['batch count: a row that is not a count', batchCountSchema, { date: '2026-03-01', counts: [null] }],
  ['batch count: an item id that is not text', batchCountSchema, { date: '2026-03-01', counts: [{ itemId: 5, countedQty: 1 }] }],
  ['batch count: a date that is not text', batchCountSchema, { date: 5, counts: [{ itemId: UUID, countedQty: 1 }] }],
];

describe('schemas of routes that read their body by hand', () => {
  it.each(HANDLER_ACCEPTS)('accepts what the handler accepts: %s', (_name, schema, body) => {
    const parsed = schema.safeParse(body);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });

  it.each(SERVICE_REFUSES)('refuses only what the service refused anyway: %s', (_name, schema, body) => {
    expect(schema.safeParse(body).success).toBe(false);
  });

  // Not enter / change operations, so the first test above does not read them: they are described
  // all the same (gap audit F32-02 and F32-03).
  it.each([
    ['assessFinanceChargesSchema', assessFinanceChargesSchema],
    ['batchCountSchema', batchCountSchema],
    ['yearEndCloseSchema', yearEndCloseSchema],
    ['closeFiscalPeriodSchema', closeFiscalPeriodSchema],
    ['startReconciliationSchema', startReconciliationSchema],
    ['undoReconciliationSchema', undoReconciliationSchema],
    ['importBankFileSchema', importBankFileSchema],
    ['openItemsImportSchema', openItemsImportSchema],
    ['createTodoSchema', createTodoSchema],
    ['updateTodoSchema', updateTodoSchema],
    ['condenseSchema', condenseSchema],
    ['homeCurrencyAdjustmentSchema', homeCurrencyAdjustmentSchema],
  ] as Array<[string, z.ZodTypeAny]>)('describes every top-level field of %s', (_name, schema) => {
    const body = zodToJsonSchema(schema) as Node;
    const fields = topLevelFields(body);
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.filter((f) => !f.description).map((f) => f.name), 'no description').toEqual([]);
    expect(fields.filter((f) => GENERIC_TEXTS.has(f.description)).map((f) => f.name), "only a helper's generic text").toEqual([]);
  });
});

/**
 * lib/validation/index.ts says no route imports a schema from it, only from the domain file: the
 * registry names a schema by the file it is imported from (gap audit F32-07).
 */
describe('schemas are imported from their domain file, not the lib/validation barrel', () => {
  it('has no file in app, lib or components importing from @/lib/validation itself', () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'node_modules' && !e.name.startsWith('.')) walk(p);
        } else if (/\.(ts|tsx)$/.test(e.name) && /from\s+['"]@\/lib\/validation['"]/.test(fs.readFileSync(p, 'utf8'))) {
          found.push(path.relative(root, p));
        }
      }
    };
    for (const d of ['app', 'lib', 'components']) walk(path.join(root, d));
    expect(found).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// The receipt save texts follow the service's schema
// ---------------------------------------------------------------------------

/**
 * lib/validation/receipts.ts describes the fields of the receipts service's own schema. It never
 * throws when the two drift apart (a person's receipt save must keep working), so the check that
 * every field has a text, and that no text names a field the service dropped, lives here.
 */
describe('receipt save: the descriptions follow lib/services/receipts.ts saveReceiptSchema', () => {
  it('has a text for every field of the service schema and none for a field it does not have', async () => {
    const { saveReceiptSchema } = await import('@/lib/services/receipts');
    const { RECEIPT_FIELD_TEXTS, innerObjectOf, saveReceiptBodySchema } = await import('@/lib/validation/receipts');
    const service = innerObjectOf(saveReceiptSchema);
    const described = innerObjectOf(saveReceiptBodySchema);
    expect(service, 'saveReceiptSchema is no longer an object with refinements: update lib/validation/receipts.ts').not.toBeNull();
    expect(described).not.toBeNull();
    const fields = Object.keys(service!.shape).sort();
    const texts = Object.keys(RECEIPT_FIELD_TEXTS).sort();
    expect(fields.filter((k) => !texts.includes(k)), 'describe these fields in lib/validation/receipts.ts').toEqual([]);
    expect(texts.filter((k) => !fields.includes(k)), 'the service no longer has these fields: drop their texts').toEqual([]);
    // The route checks the very fields the service parses, refinements included.
    expect(Object.keys(described!.shape).sort()).toEqual(fields);
    for (const k of fields) expect((described!.shape as Record<string, z.ZodTypeAny>)[k].description).toBe(RECEIPT_FIELD_TEXTS[k]);
    expect(saveReceiptBodySchema).toBeInstanceOf(z.ZodEffects);
  }, 60_000);
});
