/**
 * Pillar 3 tests: Real-Time Entry Guardrails, "Turn This Fix Into a Rule" Loop,
 * and Missing-Recurring Radar (plus attention & month-end close integration).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import { BUILTIN_ROLES, unionRoles } from '@/lib/permissions/model';
import { parseAttentionKey } from '@/lib/attentionKinds';
import type { ServiceContext } from '@/lib/services/_base';
import { createCompany } from '@/lib/services/company';
import { createAccount } from '@/lib/services/accounts';
import { createVendor } from '@/lib/services/vendors';
import { createCustomer } from '@/lib/services/customers';
import { createExpense, voidExpense } from '@/lib/services/expenses';
import { createBill } from '@/lib/services/bills';
import { createDeposit } from '@/lib/services/deposits';
import { createManualEntry } from '@/lib/services/journal';
import { checkDateGuardrail, checkEntryGuardrails } from '@/lib/services/entryGuardrails';
import { detectMissingRecurring } from '@/lib/services/missingRecurring';
import { getAttention, setAttentionState } from '@/lib/services/attention';
import { getMonthEndChecklist, MONTH_END_STEP_KEYS } from '@/lib/services/monthEndClose';
import {
  entryGuardrailCheckSchema,
  missingRecurringQuerySchema,
} from '@/lib/validation/uxGuardrails';
import { zodToJsonSchema } from '@/lib/agent/jsonSchema';
import {
  RULE_SUGGESTION_EVENT,
  clearRuleSuggestionState,
  dismissRuleSuggestion,
  hasEquivalentBankRule,
  isRuleSuggestionDismissed,
  recordPayeeCoding,
  type RuleSuggestionPayload,
} from '@/lib/ruleSuggestion';

let routeCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => routeCtx) }));
import * as guardrailsRoute from '@/app/api/transactions/guardrails/route';
import * as missingRecurringRoute from '@/app/api/attention/missing-recurring/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-ux-guardrails');
let db: DB;
let ctx: ServiceContext;
let ctxOther: ServiceContext;
const acct: Record<string, string> = {};
const otherAcct: Record<string, string> = {};

const D = (iso: string) => new Date(`${iso}T12:00:00.000Z`);

function postJsonReq(url: string, rawBody: string): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: rawBody,
  });
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);

  const [user] = await db
    .insert(users)
    .values({ email: 'ux-guardrails@test.local', name: 'Guardrails Tester', passwordHash: 'x' })
    .returning();
  const company = await createCompany(db, { name: 'Guardrails Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  routeCtx = ctx;

  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) {
    acct[a.code] = a.id;
  }
  if (!acct['6250']) {
    acct['6250'] = (
      await createAccount(ctx, { code: '6250', name: 'Office Supplies', type: 'expense' as never, subtype: 'operating_expenses' })
    ).id;
  }
  if (!acct['6450']) {
    acct['6450'] = (
      await createAccount(ctx, { code: '6450', name: 'Software Subscriptions', type: 'expense' as never, subtype: 'operating_expenses' })
    ).id;
  }
  if (!acct['6100']) {
    acct['6100'] = (
      await createAccount(ctx, { code: '6100', name: 'Rent Expense', type: 'expense' as never, subtype: 'operating_expenses' })
    ).id;
  }
  if (!acct['4010']) {
    acct['4010'] = (
      await createAccount(ctx, { code: '4010', name: 'Consulting Revenue', type: 'revenue' as never, subtype: 'service_revenue' })
    ).id;
  }

  // Second company for tenant isolation tests.
  const [user2] = await db
    .insert(users)
    .values({ email: 'ux-guardrails-other@test.local', name: 'Other Co Owner', passwordHash: 'x' })
    .returning();
  const company2 = await createCompany(db, { name: 'Isolated Co', ownerId: user2.id });
  ctxOther = { db, companyId: company2.id, userId: user2.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company2.id))) {
    otherAcct[a.code] = a.id;
  }
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('Zod schemas & .describe() agent-schema compliance', () => {
  it('describes every top-level field on entryGuardrailCheckSchema and missingRecurringQuerySchema', () => {
    for (const [name, schema] of [
      ['entryGuardrailCheckSchema', entryGuardrailCheckSchema],
      ['missingRecurringQuerySchema', missingRecurringQuerySchema],
    ] as const) {
      const json = zodToJsonSchema(schema) as { properties?: Record<string, { description?: string }> };
      const props = json.properties ?? {};
      expect(Object.keys(props).length, name).toBeGreaterThan(0);
      for (const [field, def] of Object.entries(props)) {
        expect(typeof def.description, `${name}.${field}`).toBe('string');
        expect((def.description ?? '').trim().length, `${name}.${field}`).toBeGreaterThan(10);
      }
    }
  });

  it('rejects malformed dates, amounts, kinds, and out-of-range query params cleanly', () => {
    expect(entryGuardrailCheckSchema.safeParse({ kind: 'nope', date: '2026-06-15', amount: '10.00' }).success).toBe(false);
    expect(entryGuardrailCheckSchema.safeParse({ kind: 'expense', date: '2026-02-30', amount: '10.00' }).success).toBe(false);
    expect(entryGuardrailCheckSchema.safeParse({ kind: 'expense', date: '2026-06-15', amount: 'not-money' }).success).toBe(false);
    expect(entryGuardrailCheckSchema.safeParse({ kind: 'expense', date: '2026-06-15', amount: '10.00', vendorId: 'bad-uuid' }).success).toBe(false);
    expect(missingRecurringQuerySchema.safeParse({ asOf: '2026-13-01' }).success).toBe(false);
    expect(missingRecurringQuerySchema.safeParse({ lookbackMonths: 99 }).success).toBe(false);
    expect(missingRecurringQuerySchema.safeParse({ overdueGraceDays: -1 }).success).toBe(false);
  });
});

describe('Real-Time Entry Guardrails (service + POST /api/transactions/guardrails)', () => {
  it('detects exact-penny duplicates within ±3 days, excludes self and voided entries, and isolates companies', async () => {
    const staples = await createVendor(ctx, { displayName: 'Staples Office' });
    const otherVendor = await createVendor(ctx, { displayName: 'Different Supplier' });

    const exp = await createExpense(ctx, {
      vendorId: staples.id,
      date: D('2026-12-08'),
      method: 'check',
      reference: '1042',
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6250'], amount: '145.50', description: 'Paper & ink' }],
    });

    // Exact match within ±3 days -> flagged with crisp message & links.
    const dup = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-12-10', amount: '145.50', vendorId: staples.id },
      { today: '2026-12-10' },
    );
    expect(dup.hasBlocking).toBe(false);
    const dupWarn = dup.warnings.find((w) => w.code === 'duplicate');
    expect(dupWarn).toBeDefined();
    expect(dupWarn?.message).toContain('Check #1042');
    expect(dupWarn?.message).toContain('12/08');
    expect(dupWarn?.message).toContain('$145.50');
    expect(dupWarn?.relatedEntryId).toBe(exp.postedEntryId);
    expect(dupWarn?.relatedHref).toBe(`/expenses?focus=${exp.id}`);

    // Cross-form check: entering a Bill for the exact same vendor/amount within ±3 days also catches it!
    const billDup = await checkEntryGuardrails(
      ctx,
      { kind: 'bill', date: '2026-12-09', amount: '145.50', vendorId: staples.id },
      { today: '2026-12-10' },
    );
    expect(billDup.warnings.some((w) => w.code === 'duplicate')).toBe(true);

    // Self-exclusion via excludeDocId and excludeEntryId -> no duplicate warning.
    const selfDoc = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-12-08', amount: '145.50', vendorId: staples.id, excludeDocId: exp.id },
      { today: '2026-12-10' },
    );
    expect(selfDoc.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const selfEntry = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-12-08', amount: '145.50', vendorId: staples.id, excludeEntryId: exp.postedEntryId },
      { today: '2026-12-10' },
    );
    expect(selfEntry.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    // Different amount (1 cent off), outside ±3 days (4 days away), or different vendor -> no duplicate.
    const offByCent = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-12-08', amount: '145.51', vendorId: staples.id },
      { today: '2026-12-10' },
    );
    expect(offByCent.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const tooFar = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-12-12', amount: '145.50', vendorId: staples.id },
      { today: '2026-12-12' },
    );
    expect(tooFar.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const diffVendor = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-12-08', amount: '145.50', vendorId: otherVendor.id },
      { today: '2026-12-10' },
    );
    expect(diffVendor.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    // Company isolation: another company never sees Guardrails Co's check.
    const otherCo = await checkEntryGuardrails(
      ctxOther,
      { kind: 'expense', date: '2026-12-08', amount: '145.50', payeeName: 'Staples Office' },
      { today: '2026-12-10' },
    );
    expect(otherCo.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    // Voided expense is excluded from duplicate detection.
    const toVoid = await createExpense(ctx, {
      vendorId: otherVendor.id,
      date: D('2026-12-05'),
      method: 'check',
      reference: '1099',
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6250'], amount: '77.77', description: 'Cancelled' }],
    });
    await voidExpense(ctx, toVoid.id);
    const afterVoid = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-12-05', amount: '77.77', vendorId: otherVendor.id },
      { today: '2026-12-06' },
    );
    expect(afterVoid.warnings.some((w) => w.code === 'duplicate')).toBe(false);
  });

  it('detects deposit and journal entry duplicates with self-exclusion', async () => {
    const cust = await createCustomer(ctx, { displayName: 'Dup Deposit Client' });
    const dep = await createDeposit(ctx, {
      depositAccountId: acct['1000'],
      date: D('2026-08-10'),
      memo: 'August retainer deposit',
      extraLines: [{ accountId: acct['4010'], amount: '650.00', description: 'Retainer', entityType: 'customer', entityId: cust.id }],
    });

    const depDup = await checkEntryGuardrails(
      ctx,
      { kind: 'deposit', date: '2026-08-11', amount: '650.00', customerId: cust.id, payeeName: 'August retainer deposit' },
      { today: '2026-08-11' },
    );
    expect(depDup.warnings.some((w) => w.code === 'duplicate' && w.relatedHref === `/deposits?open=${dep.id}`)).toBe(true);

    const depSelf = await checkEntryGuardrails(
      ctx,
      { kind: 'deposit', date: '2026-08-10', amount: '650.00', customerId: cust.id, excludeDocId: dep.id },
      { today: '2026-08-11' },
    );
    expect(depSelf.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const je = await createManualEntry(ctx, {
      date: D('2026-08-14'),
      description: 'Monthly depreciation accrual',
      lines: [
        { accountId: acct['6250'], debit: '333.33' },
        { accountId: acct['1000'], credit: '333.33' },
      ],
    });
    const jeDup = await checkEntryGuardrails(
      ctx,
      { kind: 'journal', date: '2026-08-15', amount: '333.33', payeeName: 'Monthly depreciation accrual' },
      { today: '2026-08-15' },
    );
    expect(jeDup.warnings.some((w) => w.code === 'duplicate' && w.relatedEntryId === je.id)).toBe(true);

    const jeSelf = await checkEntryGuardrails(
      ctx,
      { kind: 'journal', date: '2026-08-14', amount: '333.33', payeeName: 'Monthly depreciation accrual', excludeEntryId: je.id },
      { today: '2026-08-15' },
    );
    expect(jeSelf.warnings.some((w) => w.code === 'duplicate')).toBe(false);
  });

  it('triggers Vendor Coding Memory only at >=3 lines and >=70% consistency', async () => {
    const cloud = await createVendor(ctx, { displayName: 'CloudHost Inc' });

    // Only 2 prior lines -> below minimum of 3.
    await createExpense(ctx, {
      vendorId: cloud.id,
      date: D('2026-01-10'),
      method: 'check',
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6450'], amount: '99.00' }],
    });
    await createExpense(ctx, {
      vendorId: cloud.id,
      date: D('2026-02-10'),
      method: 'check',
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6450'], amount: '99.00' }],
    });

    const tooFew = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-04-10', amount: '99.00', vendorId: cloud.id, accountIds: [acct['6250']] },
      { today: '2026-04-10' },
    );
    expect(tooFew.warnings.some((w) => w.code === 'unusual_account')).toBe(false);

    // Add a 3rd expense to Software Subscriptions (3 of 3 = 100%) -> now triggers when coding to Office Supplies!
    await createBill(ctx, {
      vendorId: cloud.id,
      date: D('2026-03-10'),
      lines: [{ accountId: acct['6450'], amount: '99.00' }],
    });

    const unusual = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-04-10', amount: '105.00', vendorId: cloud.id, accountIds: [acct['6250']] },
      { today: '2026-04-10' },
    );
    const codingWarn = unusual.warnings.find((w) => w.code === 'unusual_account');
    expect(codingWarn).toBeDefined();
    expect(codingWarn?.suggestedAccountId).toBe(acct['6450']);
    expect(codingWarn?.suggestedAccountLabel).toBe('6450 · Software Subscriptions');
    expect(codingWarn?.message).toContain('CloudHost Inc');
    expect(codingWarn?.message).toContain('3 of 3 times');

    // Selecting the usual account produces no warning.
    const normal = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-04-10', amount: '105.00', vendorId: cloud.id, accountIds: [acct['6450']] },
      { today: '2026-04-10' },
    );
    expect(normal.warnings.some((w) => w.code === 'unusual_account')).toBe(false);

    // Add 2 expenses to Office Supplies -> now 3 of 5 = 60% (<70%) -> no longer triggers!
    await createExpense(ctx, {
      vendorId: cloud.id,
      date: D('2026-04-01'),
      method: 'check',
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6250'], amount: '40.00' }],
    });
    await createExpense(ctx, {
      vendorId: cloud.id,
      date: D('2026-04-02'),
      method: 'check',
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6250'], amount: '45.00' }],
    });
    const belowThreshold = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-04-12', amount: '55.00', vendorId: cloud.id, accountIds: [acct['6250']] },
      { today: '2026-04-12' },
    );
    expect(belowThreshold.warnings.some((w) => w.code === 'unusual_account')).toBe(false);

    // Punctuated vendor/payee names matched via payeeName (no vendorId) still resolve coding memory!
    const punctuated = await createVendor(ctx, { displayName: 'AT&T, Inc.' });
    for (const dt of ['2026-01-12', '2026-02-12', '2026-03-12']) {
      await createExpense(ctx, {
        vendorId: punctuated.id,
        date: D(dt),
        method: 'check',
        paymentAccountId: acct['1000'],
        lines: [{ accountId: acct['6450'], amount: '85.00' }],
      });
    }
    const punctCheck = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-04-12', amount: '85.00', payeeName: 'AT&T, Inc.', accountIds: [acct['6250']] },
      { today: '2026-04-12' },
    );
    expect(punctCheck.warnings.some((w) => w.code === 'unusual_account' && w.suggestedAccountId === acct['6450'])).toBe(true);

    // One-off punctuated payeeName (without a vendor record) also resolves coding memory!
    for (const dt of ['2026-01-14', '2026-02-14', '2026-03-14']) {
      await createExpense(ctx, {
        payeeName: 'Acme, Co. / West',
        date: D(dt),
        method: 'check',
        paymentAccountId: acct['1000'],
        lines: [{ accountId: acct['6250'], amount: '30.00' }],
      });
    }
    const oneOffPunct = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-04-14', amount: '30.00', payeeName: 'Acme, Co. / West', accountIds: [acct['6450']] },
      { today: '2026-04-14' },
    );
    expect(oneOffPunct.warnings.some((w) => w.code === 'unusual_account' && w.suggestedAccountId === acct['6250'])).toBe(true);
  });

  it('flags year-boundary Jan-Feb typos, far-future (>90d), stale (>2yr), and sign/direction errors', async () => {
    // Jan-Feb prior-year typo
    const janTypo = checkDateGuardrail('2025-01-14', '2026-01-15');
    expect(janTypo?.code).toBe('year_boundary');
    expect(janTypo?.message).toContain('2026-01-14');

    const febTypo = checkDateGuardrail('2025-02-05', '2026-02-10');
    expect(febTypo?.code).toBe('year_boundary');

    // Normal date in June -> clean
    expect(checkDateGuardrail('2026-06-15', '2026-06-15')).toBeNull();
    // >90 days in future -> flagged
    expect(checkDateGuardrail('2026-10-01', '2026-06-15')?.code).toBe('year_boundary');
    // >2 years in past -> flagged
    expect(checkDateGuardrail('2024-01-01', '2026-06-15')?.code).toBe('year_boundary');

    // Negative expense amount & expense coded to income account
    const badExp = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-06-15', amount: '-50.00', accountIds: [acct['4010']] },
      { today: '2026-06-15' },
    );
    const signCodes = badExp.warnings.filter((w) => w.code === 'unusual_sign');
    expect(signCodes).toHaveLength(2);
    expect(signCodes.some((w) => w.message.includes('negative'))).toBe(true);
    expect(signCodes.some((w) => w.message.includes('Income account'))).toBe(true);

    // CC Credit (isRefund: true) allows negative without false sign warning
    const refundExp = await checkEntryGuardrails(
      ctx,
      { kind: 'expense', date: '2026-06-15', amount: '-50.00', accountIds: [acct['6250']], isRefund: true },
      { today: '2026-06-15' },
    );
    expect(refundExp.warnings.some((w) => w.code === 'unusual_sign')).toBe(false);

    // Deposit coded to an expense account -> flagged
    const badDep = await checkEntryGuardrails(
      ctx,
      { kind: 'deposit', date: '2026-06-15', amount: '200.00', accountIds: [acct['6250']] },
      { today: '2026-06-15' },
    );
    expect(badDep.warnings.some((w) => w.code === 'unusual_sign' && w.message.includes('Expense account'))).toBe(true);
  });

  it('POST /api/transactions/guardrails returns 200 on valid input and clean 400 on malformed input (zero 500s)', async () => {
    routeCtx = ctx;
    const ok = await guardrailsRoute.POST(
      postJsonReq('/api/transactions/guardrails', JSON.stringify({ kind: 'expense', date: '2026-06-15', amount: '-20.00' })),
    );
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { warnings: Array<{ code: string }>; hasBlocking: boolean };
    expect(okBody.hasBlocking).toBe(false);
    expect(okBody.warnings.some((w) => w.code === 'unusual_sign')).toBe(true);

    for (const badBody of ['{not json', '[]', 'null', JSON.stringify({ kind: 'bogus', date: '2026-06-15', amount: '10' }), JSON.stringify({ kind: 'expense', date: 'bad', amount: '10' })]) {
      const res = await guardrailsRoute.POST(postJsonReq('/api/transactions/guardrails', badBody));
      expect(res.status, badBody).toBe(400);
    }

    // RBAC: sales role without vendors/banking access runs cleanly without erroring or leaking.
    routeCtx = { ...ctx, access: unionRoles(BUILTIN_ROLES.filter((r) => r.key === 'sales')) };
    const salesRes = await guardrailsRoute.POST(
      postJsonReq('/api/transactions/guardrails', JSON.stringify({ kind: 'expense', date: '2026-12-08', amount: '145.50', payeeName: 'Staples Office' })),
    );
    routeCtx = ctx;
    expect(salesRes.status).toBe(200);
    const salesBody = (await salesRes.json()) as { warnings: Array<{ code: string }> };
    expect(salesBody.warnings.some((w) => w.code === 'duplicate')).toBe(false);
  });
});

describe('"Turn This Fix Into a Rule" loop (lib/ruleSuggestion.ts)', () => {
  beforeEach(() => {
    clearRuleSuggestionState();
  });

  it('triggers after 2 single codings or a single batch of >=2, respects dismissal, and ignores control/generic payees', () => {
    // 1st coding -> below threshold
    expect(
      recordPayeeCoding({
        payee: 'CloudHost Inc',
        accountId: '11111111-2222-4333-8444-555555555555',
        accountLabel: '6450 · Software Subscriptions',
      }),
    ).toBeNull();

    // 2nd coding (even with bank boilerplate noise) -> hits threshold!
    const second = recordPayeeCoding({
      payee: 'PURCHASE AUTHORIZED ON 04/12 CLOUDHOST INC 9912',
      accountId: '11111111-2222-4333-8444-555555555555',
      accountLabel: '6450 · Software Subscriptions',
    });
    expect(second).not.toBeNull();
    expect(second?.count).toBe(2);
    expect(second?.normalizedPayee).toBe('CLOUDHOST INC');

    // Dismissing suppresses future prompts for this combo
    dismissRuleSuggestion(second!.normalizedPayee, second!.accountId);
    expect(isRuleSuggestionDismissed(second!.normalizedPayee, second!.accountId)).toBe(true);
    expect(
      recordPayeeCoding({
        payee: 'CloudHost Inc',
        accountId: '11111111-2222-4333-8444-555555555555',
        accountLabel: '6450 · Software Subscriptions',
      }),
    ).toBeNull();

    // Single batch of >=2 triggers immediately
    const batch = recordPayeeCoding({
      payee: 'Figma Design',
      accountId: '11111111-2222-4333-8444-555555555555',
      accountLabel: '6450 · Software Subscriptions',
      count: 3,
      direction: 'out',
    });
    expect(batch?.count).toBe(3);

    // Control accounts and generic movement words never suggest rules
    expect(
      recordPayeeCoding({
        payee: 'Figma Design',
        accountId: '11111111-2222-4333-8444-555555555555',
        accountLabel: '1000 · Checking',
        count: 5,
        isControlAccount: true,
      }),
    ).toBeNull();
    expect(
      recordPayeeCoding({
        payee: 'CHECK 1042',
        accountId: '11111111-2222-4333-8444-555555555555',
        accountLabel: '6250 · Office Supplies',
        count: 5,
      }),
    ).toBeNull();
  });

  it('deduplicates against existing active bank rules', () => {
    const acctId = '11111111-2222-4333-8444-555555555555';
    const otherAcctId = '22222222-3333-4444-8555-666666666666';
    const suggestion: Pick<RuleSuggestionPayload, 'payee' | 'normalizedPayee' | 'accountId' | 'direction'> = {
      payee: 'CloudHost Inc',
      normalizedPayee: 'CLOUDHOST INC',
      accountId: acctId,
      direction: 'out',
    };

    expect(
      hasEquivalentBankRule(
        [
          {
            id: 'r1',
            name: 'CloudHost',
            matchField: 'any',
            matchOperator: 'contains',
            matchValue: 'CLOUDHOST',
            direction: 'out',
            priority: 10,
            enabled: true,
            isActive: true,
            setAccountId: acctId,
          },
        ],
        suggestion,
      ),
    ).toBe(true);

    // Disabled rule or different account -> NOT considered equivalent
    expect(
      hasEquivalentBankRule(
        [
          {
            id: 'r2',
            name: 'Disabled CloudHost',
            matchField: 'any',
            matchOperator: 'contains',
            matchValue: 'CLOUDHOST',
            direction: 'out',
            priority: 10,
            enabled: false,
            isActive: true,
            setAccountId: acctId,
          },
          {
            id: 'r3',
            name: 'Different Account',
            matchField: 'any',
            matchOperator: 'contains',
            matchValue: 'CLOUDHOST',
            direction: 'out',
            priority: 10,
            enabled: true,
            isActive: true,
            setAccountId: otherAcctId,
          },
        ],
        suggestion,
      ),
    ).toBe(false);
    expect(RULE_SUGGESTION_EVENT).toBe('ironbooks:rule-suggestion');
  });
});

describe('Missing-Recurring Radar (service, route, attention, month-end close)', () => {
  it('flags regular 3+ month missing vendor, ignores irregular/paid/2-month vendors, and integrates with attention & month-end close', async () => {
    const landlord = await createVendor(ctx, { displayName: 'Metro Office Landlord' });
    const irregular = await createVendor(ctx, { displayName: 'Random One-Off Co' });
    const alreadyPaid = await createVendor(ctx, { displayName: 'Fiber Internet ISP' });
    const onlyTwoMonths = await createVendor(ctx, { displayName: 'New Janitorial LLC' });

    // 1. Regular vendor: paid around the 5th for Jan, Feb, Mar, Apr (missing in May!).
    for (const dt of ['2026-01-05', '2026-02-06', '2026-03-04', '2026-04-05']) {
      await createExpense(ctx, {
        vendorId: landlord.id,
        date: D(dt),
        method: 'check',
        paymentAccountId: acct['1000'],
        lines: [{ accountId: acct['6100'], amount: '2400.00', description: 'Monthly rent' }],
      });
    }

    // 2. Irregular vendor: scattered days (2nd, 19th, 28th) -> should NOT be flagged!
    for (const dt of ['2026-01-02', '2026-02-19', '2026-03-28']) {
      await createExpense(ctx, {
        vendorId: irregular.id,
        date: D(dt),
        method: 'check',
        paymentAccountId: acct['1000'],
        lines: [{ accountId: acct['6250'], amount: '120.00' }],
      });
    }

    // 3. Regular vendor ALREADY paid in May (via Bill!) -> should NOT be flagged!
    for (const dt of ['2026-01-04', '2026-02-05', '2026-03-04', '2026-04-05']) {
      await createExpense(ctx, {
        vendorId: alreadyPaid.id,
        date: D(dt),
        method: 'check',
        paymentAccountId: acct['1000'],
        lines: [{ accountId: acct['6450'], amount: '199.00' }],
      });
    }
    await createBill(ctx, {
      vendorId: alreadyPaid.id,
      date: D('2026-05-05'),
      lines: [{ accountId: acct['6450'], amount: '199.00' }],
    });

    // 4. Only 2 prior months -> should NOT be flagged!
    for (const dt of ['2026-03-03', '2026-04-03']) {
      await createExpense(ctx, {
        vendorId: onlyTwoMonths.id,
        date: D(dt),
        method: 'check',
        paymentAccountId: acct['1000'],
        lines: [{ accountId: acct['6250'], amount: '350.00' }],
      });
    }

    // 5. Scattered multi-purchase vendor (bought early & late each month, e.g. day 2 + day 20):
    //    must NOT synthesize a phantom mid-month day-11 recurring schedule!
    const scatteredMulti = await createVendor(ctx, { displayName: 'Scattered Supply Depot' });
    for (const dt of ['2026-01-02', '2026-01-20', '2026-02-03', '2026-02-21', '2026-03-04', '2026-03-19']) {
      await createExpense(ctx, {
        vendorId: scatteredMulti.id,
        date: D(dt),
        method: 'check',
        paymentAccountId: acct['1000'],
        lines: [{ accountId: acct['6250'], amount: '75.00' }],
      });
    }

    // Within grace period (May 8 <= typicalDay 5 + 5) -> not overdue yet!
    const earlyMay = await detectMissingRecurring(ctx, { asOf: '2026-05-08' });
    expect(earlyMay.items.some((i) => i.vendorId === landlord.id)).toBe(false);

    // Past grace period (May 15 > 5 + 5) -> landlord flagged; irregular, alreadyPaid, onlyTwoMonths NOT flagged!
    const midMay = await detectMissingRecurring(ctx, { asOf: '2026-05-15' });
    const landlordItem = midMay.items.find((i) => i.vendorId === landlord.id);
    expect(landlordItem).toBeDefined();
    expect(landlordItem?.payeeName).toBe('Metro Office Landlord');
    expect(landlordItem?.typicalAmount).toBe('2400.00');
    expect(landlordItem?.typicalDay).toBe(5);
    expect(landlordItem?.monthsObserved).toBe(4);
    expect(landlordItem?.daysOverdue).toBe(10);
    expect(landlordItem?.lastSeenDate).toBe('2026-04-05');
    expect(landlordItem?.prefillHref).toContain('/expenses?new=1');
    expect(landlordItem?.prefillHref).toContain(`vendorId=${landlord.id}`);
    expect(landlordItem?.prefillHref).toContain(`accountId=${acct['6100']}`);

    expect(midMay.items.some((i) => i.vendorId === irregular.id)).toBe(false);
    expect(midMay.items.some((i) => i.vendorId === alreadyPaid.id)).toBe(false);
    expect(midMay.items.some((i) => i.vendorId === onlyTwoMonths.id)).toBe(false);
    expect(midMay.items.some((i) => i.vendorId === scatteredMulti.id)).toBe(false);

    // Tenant isolation: Isolated Co sees zero items.
    const otherRes = await detectMissingRecurring(ctxOther, { asOf: '2026-05-15' });
    expect(otherRes.items).toEqual([]);

    // API route GET /api/attention/missing-recurring: 200 valid, 400 invalid (never 500).
    routeCtx = ctx;
    const apiOk = await missingRecurringRoute.GET(
      new NextRequest('http://localhost/api/attention/missing-recurring?asOf=2026-05-15'),
    );
    expect(apiOk.status).toBe(200);
    const apiBody = (await apiOk.json()) as { items: Array<{ vendorId: string | null }> };
    expect(apiBody.items.some((i) => i.vendorId === landlord.id)).toBe(true);

    const apiBadDate = await missingRecurringRoute.GET(
      new NextRequest('http://localhost/api/attention/missing-recurring?asOf=2026-02-30'),
    );
    expect(apiBadDate.status).toBe(400);

    const apiBadLookback = await missingRecurringRoute.GET(
      new NextRequest('http://localhost/api/attention/missing-recurring?lookbackMonths=99'),
    );
    expect(apiBadLookback.status).toBe(400);

    // Attention inbox integration: surfaced with valid parseAttentionKey key and snooze/dismiss support!
    const att = await getAttention(ctx, { today: '2026-05-15', now: D('2026-05-15') });
    const radarAtt = att.items.find(
      (i) => i.data.source === 'missing_recurring' && i.data.vendorId === landlord.id,
    );
    expect(radarAtt).toBeDefined();
    expect(parseAttentionKey(radarAtt!.key)).not.toBeNull();
    expect(radarAtt!.amount).toBe('2400.00');
    await setAttentionState(ctx, { key: radarAtt!.key, action: 'dismiss' }, D('2026-05-15'));
    const attAfterDismiss = await getAttention(ctx, { today: '2026-05-15', now: D('2026-05-15') });
    expect(attAfterDismiss.items.some((i) => i.key === radarAtt!.key)).toBe(false);
    await setAttentionState(ctx, { key: radarAtt!.key, action: 'restore' }, D('2026-05-15'));

    // Month-End Close integration: enriches open_items without changing step keys or blocking close!
    const close = await getMonthEndChecklist(ctx, '2026-05-31');
    expect(close.steps.map((s) => s.key)).toEqual(MONTH_END_STEP_KEYS);
    const openStep = close.steps.find((s) => s.key === 'open_items')!;
    expect(openStep.optional).toBe(true);
    expect(openStep.rows.some((r) => r.label.includes('Metro Office Landlord'))).toBe(true);
    expect(openStep.figures.some((f) => f.label === 'Missing recurring items')).toBe(true);
    expect(close.outstanding).not.toContain('open_items');
  });
});

describe('Pillar 3 UI wiring & permission-lockout safety', () => {
  const readSrc = (rel: string) =>
    fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

  it('uses AbortController + fetch without resetting LeaveGuard, chains .catch(() => null), and guards bank-review control accounts', () => {
    const hookSrc = readSrc('lib/useEntryGuardrails.ts');
    expect(hookSrc).toContain('/api/transactions/guardrails');
    expect(hookSrc).toContain('new AbortController()');
    expect(hookSrc).toContain('controller.abort()');
    expect(hookSrc).toContain('.catch(() => null)');
    // Must NOT invoke api.post (which triggers writeHooks.after -> resetPageFormChanges() and clears LeaveGuard).
    expect(hookSrc).not.toMatch(/\bapi\.post\s*[<(]/);
    expect(hookSrc).not.toContain("from '@/lib/client'");

    const toastSrc = readSrc('components/RuleSuggestionToast.tsx');
    expect(toastSrc).toContain("api\n        .get<{ rules?: ExistingBankRuleLike[] }>('/api/bank-rules')\n        .catch(() => null)");
    expect(toastSrc).toContain('/api/bank-rules');

    const bankRevSrc = readSrc('app/bank-review/page.tsx');
    expect(bankRevSrc).toContain('recordPayeeCoding');
    expect(bankRevSrc).toContain('subledgerAccountReason');
    expect(bankRevSrc).toContain('isControlAccount: isControlRuleAccount');
    expect(bankRevSrc).toContain('!res?.ruleOffer');

    expect(readSrc('components/ReclassifyBar.tsx')).toContain('recordPayeeCoding');
    const expSrc = readSrc('app/expenses/page.tsx');
    expect(expSrc).toContain('<EntryGuardrailsBanner');
    expect(expSrc).toContain('amount: runningTotal.toFixed(2)');
    expect(expSrc).toContain('useNewParam((sp)');
    expect(readSrc('app/deposits/page.tsx')).toContain('<EntryGuardrailsBanner');
    expect(readSrc('app/journal/page.tsx')).toContain('<EntryGuardrailsBanner');
  });
});
