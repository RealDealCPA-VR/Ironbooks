/**
 * Client Questions CSV Round-Trip, A/R Entry Guardrails Parity (`invoice`, `sales_receipt`,
 * `credit_memo`), and Invoices/Deposits Drag-Drop Row Attachment verification suite.
 */
import fs from 'node:fs';
import path from 'node:path';
import Papa from 'papaparse';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { accounts, auditLogs, journalEntryLines, reviewTickmarks } from '@/lib/db/schema';
import type { ServiceContext } from '@/lib/services/_base';
import { makeTestCompany, type TestCompany } from '@/lib/services/testkit.prefs';
import { createAccount } from '@/lib/services/accounts';
import { createBankAccount } from '@/lib/services/bankAccounts';
import { createVendor } from '@/lib/services/vendors';
import { createCustomer } from '@/lib/services/customers';
import { createExpense } from '@/lib/services/expenses';
import { createInvoice, voidInvoice } from '@/lib/services/invoices';
import { createSalesReceipt, voidSalesReceipt } from '@/lib/services/salesReceipts';
import { createCreditMemo, voidCreditMemo } from '@/lib/services/creditMemos';
import {
  exportClientQuestionsCsv,
  importClientQuestionsCsv,
  upsertTickmark,
} from '@/lib/services/accountant/tickmarks';
import { checkEntryGuardrails } from '@/lib/services/entryGuardrails';
import { BUILTIN_ROLES, unionRoles } from '@/lib/permissions/model';
import { accountantCopyAllowsApi } from '@/lib/services/accountantCopy/routeGate';
import { zodToJsonSchema } from '@/lib/agent/jsonSchema';
import { importClientQuestionsCsvSchema } from '@/lib/validation/uxReview';
import { ENTRY_GUARDRAIL_KINDS, entryGuardrailCheckSchema } from '@/lib/validation/uxGuardrails';

let routeCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => routeCtx) }));

import * as clientQuestionsImportRoute from '@/app/api/accountant/client-questions/import/route';
import * as guardrailsRoute from '@/app/api/transactions/guardrails/route';

const D = (iso: string) => new Date(`${iso}T12:00:00.000Z`);

function rawJsonReq(url: string, rawBody: string): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: rawBody,
  });
}

function jsonReq(url: string, body: unknown): NextRequest {
  return rawJsonReq(url, JSON.stringify(body));
}

let t: TestCompany;
let tOther: TestCompany;
let ctx: ServiceContext;
let uncatAcctId: string;
let softwareAcctId: string;
let suppliesAcctId: string;
let vendorId: string;
let customerAId: string;
let customerBId: string;
let line1Id: string;
let line2Id: string;
let line3Id: string;
let line3EntryRef: string;
let tm1Id: string;
let tm2Id: string;
let tm3Id: string;
let otherTmId: string;

beforeAll(async () => {
  t = await makeTestCompany('ux-client-ar');
  tOther = await makeTestCompany('ux-client-ar-other');
  ctx = t.ctx;
  routeCtx = ctx;

  await createBankAccount(ctx, {
    accountId: t.acct['1000'],
    bankName: 'Operating Checking',
    accountNumber: '11223344',
  });

  uncatAcctId = (
    await createAccount(ctx, {
      code: '6999',
      name: 'Uncategorized Expense',
      type: 'expense' as never,
      subtype: 'operating_expenses',
    })
  ).id;
  softwareAcctId = (
    await createAccount(ctx, {
      code: '6450',
      name: 'Software Subscriptions',
      type: 'expense' as never,
      subtype: 'operating_expenses',
    })
  ).id;
  suppliesAcctId = (
    await createAccount(ctx, {
      code: '6255',
      name: 'Stationery & Desk Supplies',
      type: 'expense' as never,
      subtype: 'operating_expenses',
    })
  ).id;

  vendorId = (await createVendor(ctx, { displayName: 'CloudMetrics Vendor' })).id;
  customerAId = (await createCustomer(ctx, { displayName: 'Northwind Traders' })).id;
  customerBId = (await createCustomer(ctx, { displayName: 'Contoso Advisory' })).id;

  // Seed 3 uncategorized expenses and flag them with needs_client tickmarks.
  const e1 = await createExpense(ctx, {
    date: D('2026-03-10'),
    method: 'check',
    reference: 'CHK-501',
    paymentAccountId: t.acct['1000'],
    vendorId,
    memo: 'BI analytics charge',
    lines: [{ accountId: uncatAcctId, amount: '199.00', description: 'Mystery software charge' }],
  });
  const e2 = await createExpense(ctx, {
    date: D('2026-03-11'),
    method: 'check',
    reference: 'CHK-502',
    paymentAccountId: t.acct['1000'],
    vendorId,
    memo: 'Paper & folders',
    lines: [{ accountId: uncatAcctId, amount: '88.50', description: 'Mystery supply run' }],
  });
  line3EntryRef = 'CHK-503';
  const e3 = await createExpense(ctx, {
    date: D('2026-03-12'),
    method: 'check',
    reference: line3EntryRef,
    paymentAccountId: t.acct['1000'],
    vendorId,
    memo: 'Team tooling renewal',
    lines: [{ accountId: uncatAcctId, amount: '310.25', description: 'Mystery renewal' }],
  });

  const getExpLine = async (postedEntryId: string) =>
    (
      await ctx.db
        .select({ id: journalEntryLines.id, accountId: journalEntryLines.accountId })
        .from(journalEntryLines)
        .where(eq(journalEntryLines.journalEntryId, postedEntryId))
    ).find((l) => l.accountId === uncatAcctId)!.id;

  line1Id = await getExpLine(e1.postedEntryId!);
  line2Id = await getExpLine(e2.postedEntryId!);
  line3Id = await getExpLine(e3.postedEntryId!);

  tm1Id = (
    await upsertTickmark(ctx, {
      entityType: 'journal_line',
      entityKey: line1Id,
      status: 'needs_client',
      clientQuestion: 'Is this software or consulting?',
    })
  ).id;
  tm2Id = (
    await upsertTickmark(ctx, {
      entityType: 'journal_line',
      entityKey: line2Id,
      status: 'needs_client',
      clientQuestion: 'What supplies were purchased?',
    })
  ).id;
  tm3Id = (
    await upsertTickmark(ctx, {
      entityType: 'journal_line',
      entityKey: line3Id,
      status: 'needs_client',
      clientQuestion: 'Confirm account for this renewal.',
    })
  ).id;

  // Seed a tickmark in the OTHER company for strict cross-tenant rejection tests.
  otherTmId = (
    await upsertTickmark(tOther.ctx, {
      entityType: 'report_row',
      entityKey: 'profit-loss:pl:net',
      status: 'needs_client',
      clientQuestion: 'Other tenant question',
    })
  ).id;
}, 180_000);

afterAll(async () => {
  await t.cleanup();
  await tOther.cleanup();
});

// ---------------------------------------------------------------------------
// 1. Zod Schemas & .describe() Agent Discovery Compliance
// ---------------------------------------------------------------------------

describe('Validation schemas & .describe() compliance', () => {
  it('describes every field on importClientQuestionsCsvSchema and extended entryGuardrailCheckSchema', () => {
    for (const [name, schema] of [
      ['importClientQuestionsCsvSchema', importClientQuestionsCsvSchema],
      ['entryGuardrailCheckSchema', entryGuardrailCheckSchema],
    ] as const) {
      const json = zodToJsonSchema(schema) as { properties?: Record<string, { description?: string }> };
      const props = json.properties ?? {};
      expect(Object.keys(props).length, name).toBeGreaterThan(0);
      for (const [field, def] of Object.entries(props)) {
        expect(typeof def.description, `${name}.${field}`).toBe('string');
        expect((def.description ?? '').trim().length, `${name}.${field}`).toBeGreaterThan(10);
      }
    }
    expect(ENTRY_GUARDRAIL_KINDS).toEqual(
      expect.arrayContaining(['invoice', 'sales_receipt', 'credit_memo']),
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Ask the Client 1-Click CSV Export -> Re-Import Round-Trip
// ---------------------------------------------------------------------------

describe('Ask the Client CSV export -> import round-trip', () => {
  it('exports Tickmark ID & Suggested Account columns and round-trips by Tickmark ID with account matching & control guard', async () => {
    const exported = await exportClientQuestionsCsv(ctx, { status: 'needs_client' });
    expect(exported.csv.startsWith('\uFEFF')).toBe(true);
    expect(exported.count).toBe(3);

    const parsed = Papa.parse<Record<string, string>>(exported.csv.replace(/^\uFEFF/, ''), {
      header: true,
      skipEmptyLines: true,
    });
    expect(parsed.meta.fields).toEqual(
      expect.arrayContaining([
        'Date',
        'Type',
        'Num',
        'Payee',
        'Memo',
        'Current Account',
        'Amount',
        'Question',
        'Client Answer',
        'Suggested Account',
        'Tickmark ID',
      ]),
    );

    // Simulate the client filling in row 1 (by code + label), row 2 (by exact name),
    // leaving row 3 blank for now, and trying a control account ("1000 · Cash") on a second pass.
    const editedRows = parsed.data.map((r) => {
      if (r['Tickmark ID'] === tm1Id) {
        return {
          ...r,
          'Client Answer': 'Annual BI software subscription for analytics.',
          'Suggested Account': '6450 · Software Subscriptions',
        };
      }
      if (r['Tickmark ID'] === tm2Id) {
        return {
          ...r,
          'Client Answer': 'Printer paper and filing folders.',
          'Suggested Account': 'Stationery & Desk Supplies',
        };
      }
      return { ...r, 'Client Answer': '', 'Suggested Account': '' };
    });

    const editedCsv = Papa.unparse(editedRows);
    const imported = await importClientQuestionsCsv(ctx, { csvText: editedCsv });

    expect(imported.matched).toBe(2);
    expect(imported.updated).toBe(2);
    expect(imported.skipped).toHaveLength(1);
    expect(imported.skipped[0].reason).toMatch(/Blank Client Answer/i);

    const item1 = imported.items.find((i) => i.tickmarkId === tm1Id)!;
    expect(item1).toBeDefined();
    expect(item1.lineId).toBe(line1Id);
    expect(item1.clientAnswer).toBe('Annual BI software subscription for analytics.');
    expect(item1.suggestedAccountId).toBe(softwareAcctId);
    expect(item1.suggestedAccountLabel).toBe('6450 · Software Subscriptions');

    const item2 = imported.items.find((i) => i.tickmarkId === tm2Id)!;
    expect(item2).toBeDefined();
    expect(item2.lineId).toBe(line2Id);
    expect(item2.suggestedAccountId).toBe(suppliesAcctId);
    expect(item2.suggestedAccountLabel).toBe('6255 · Stationery & Desk Supplies');

    // Verify review_tickmarks persisted clientAnswer AND preserved 'needs_client' status!
    const [tm1Row] = await ctx.db
      .select()
      .from(reviewTickmarks)
      .where(and(eq(reviewTickmarks.companyId, ctx.companyId), eq(reviewTickmarks.id, tm1Id)));
    expect(tm1Row.status).toBe('needs_client');
    expect(tm1Row.clientAnswer).toBe('Annual BI software subscription for analytics.');

    // Verify audit_logs entry uses existing 'review_tickmark' entityType.
    const audits = await ctx.db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.companyId, ctx.companyId),
          eq(auditLogs.entityType, 'review_tickmark'),
          eq(auditLogs.entityId, tm1Id),
        ),
      );
    expect(
      audits.some((a) => (a.newValues as Record<string, unknown> | null)?.source === 'csv_import'),
    ).toBe(true);
  });

  it('supports fallback match by Line ID and by (Num + Date + exact Amount), code-only & fuzzy accounts, ignores control accounts, and rejects cross-tenant IDs', async () => {
    // 1. Fallback by Line ID + code-only Suggested Account ("6450") + control account ("1000") ignored.
    const lineIdCsv = [
      'Line ID,Client Answer,Suggested Account',
      `${line1Id},"Updated via Line ID with code only",6450`,
      `${line2Id},"Control account must be ignored",1000`,
    ].join('\r\n');
    const byLine = await importClientQuestionsCsv(ctx, { csvText: lineIdCsv });
    expect(byLine.matched).toBe(2);
    expect(byLine.updated).toBe(2);
    expect(byLine.items.find((i) => i.tickmarkId === tm1Id)?.suggestedAccountId).toBe(softwareAcctId);
    // Bank account 1000 is a control account -> suggestedAccountId MUST be null, while clientAnswer saves!
    const ctrlItem = byLine.items.find((i) => i.tickmarkId === tm2Id)!;
    expect(ctrlItem.clientAnswer).toBe('Control account must be ignored');
    expect(ctrlItem.suggestedAccountId).toBeNull();
    expect(ctrlItem.suggestedAccountLabel).toBeNull();

    // 2. Fallback by (Num + Date + exact Amount) with Excel date format (3/12/2026), $ amount, and fuzzy account name ("Software Sub").
    const fallbackCsv = [
      'Date,Num,Amount,Client Answer,Suggested Account',
      `3/12/2026,${line3EntryRef},$310.25,"Matched by Num + Date + Amount","Software Sub"`,
    ].join('\n');
    const byFallback = await importClientQuestionsCsv(ctx, { csvText: fallbackCsv });
    expect(byFallback.matched).toBe(1);
    expect(byFallback.updated).toBe(1);
    expect(byFallback.skipped).toHaveLength(0);
    expect(byFallback.items[0].tickmarkId).toBe(tm3Id);
    expect(byFallback.items[0].lineId).toBe(line3Id);
    expect(byFallback.items[0].suggestedAccountId).toBe(softwareAcctId);

    // 3. Cross-tenant rejection: attempting to import other company's Tickmark ID is cleanly skipped and never touches tOther!
    const crossTenantCsv = [
      'Tickmark ID,Client Answer,Suggested Account',
      `${otherTmId},"Cross-tenant hijack attempt",6450`,
    ].join('\n');
    const crossRes = await importClientQuestionsCsv(ctx, { csvText: crossTenantCsv });
    expect(crossRes.matched).toBe(0);
    expect(crossRes.updated).toBe(0);
    expect(crossRes.skipped).toHaveLength(1);
    expect(crossRes.skipped[0].reason).toMatch(/not found in this company/i);

    const [otherAfter] = await tOther.ctx.db
      .select()
      .from(reviewTickmarks)
      .where(eq(reviewTickmarks.id, otherTmId));
    expect(otherAfter.clientAnswer).toBeNull();
  });

  it('POST /api/accountant/client-questions/import returns 200 on valid CSV and clean 400 on malformed body/CSV (zero 500s)', async () => {
    routeCtx = ctx;

    const validRes = await clientQuestionsImportRoute.POST(
      jsonReq('/api/accountant/client-questions/import', {
        csvText: `Tickmark ID,Client Answer,Suggested Account\n${tm3Id},"API route round-trip answer",6450`,
      }),
    );
    expect(validRes.status).toBe(200);
    const okBody = (await validRes.json()) as { matched: number; updated: number; items: Array<{ suggestedAccountId: string | null }> };
    expect(okBody.matched).toBe(1);
    expect(okBody.updated).toBe(1);
    expect(okBody.items[0].suggestedAccountId).toBe(softwareAcctId);

    // Clean 400 responses on every malformed payload or CSV shape (test:crawl invariant).
    const badPayloads = [
      '',
      '{not-json',
      '[]',
      'null',
      JSON.stringify({}),
      JSON.stringify({ csvText: '' }),
      JSON.stringify({ csvText: '   \r\n  ' }),
      JSON.stringify({ csvText: 'UnrelatedColA,UnrelatedColB\n1,2' }),
      JSON.stringify({ csvText: 'Tickmark ID,Client Answer\n"unterminated quote,hello' }),
    ];
    for (const raw of badPayloads) {
      const res = await clientQuestionsImportRoute.POST(
        rawJsonReq('/api/accountant/client-questions/import', raw),
      );
      expect(res.status, `payload: ${raw}`).toBe(400);
    }

    // >2000 rows -> clean 400 (safety cap).
    const overLimitLines = ['Tickmark ID,Client Answer'];
    for (let i = 0; i < 2001; i++) overLimitLines.push(`${tm1Id},Row ${i}`);
    const overLimitRes = await clientQuestionsImportRoute.POST(
      jsonReq('/api/accountant/client-questions/import', { csvText: overLimitLines.join('\n') }),
    );
    expect(overLimitRes.status).toBe(400);

    // RBAC 403 for viewer and ap_clerk, and Accountant's Copy route gate blocks import.
    routeCtx = { ...ctx, role: 'viewer' };
    const viewerRes = await clientQuestionsImportRoute.POST(
      jsonReq('/api/accountant/client-questions/import', {
        csvText: `Tickmark ID,Client Answer\n${tm3Id},"Viewer cannot import"`,
      }),
    );
    expect(viewerRes.status).toBe(403);

    routeCtx = { ...ctx, access: unionRoles(BUILTIN_ROLES.filter((r) => r.key === 'ap_clerk')) };
    const apRes = await clientQuestionsImportRoute.POST(
      jsonReq('/api/accountant/client-questions/import', {
        csvText: `Tickmark ID,Client Answer\n${tm3Id},"AP clerk cannot import"`,
      }),
    );
    routeCtx = ctx;
    expect(apRes.status).toBe(403);
    expect(accountantCopyAllowsApi('/api/accountant/client-questions/import')).toBe(false);
  });

  it('guards inactive accounts, >4000 char answers, >300 char account cells, and formula-injection CSV round-trips', async () => {
    // Inactive account named "Software" must NOT fuzzy-match active sibling "Software Subscriptions"!
    const inactiveSoft = await createAccount(ctx, {
      code: '6451',
      name: 'Software',
      type: 'expense' as never,
      subtype: 'operating_expenses',
    });
    await ctx.db
      .update(accounts)
      .set({ isActive: false })
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, inactiveSoft.id)));

    const longAnswer = 'x'.repeat(4001);
    const longAccount = 'Software '.repeat(40); // >300 chars
    const csv = [
      'Tickmark ID,Client Answer,Suggested Account',
      `${tm1Id},"'=SUM(A1:A2) formula-safe client answer","Software"`,
      `${tm2Id},"${longAnswer}","6450"`,
      `${tm3Id},"Long account cell ignored","${longAccount}"`,
    ].join('\n');

    const res = await importClientQuestionsCsv(ctx, { csvText: csv });
    expect(res.matched).toBe(2);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].rowNumber).toBe(3);
    expect(res.skipped[0].reason).toMatch(/4,000/);

    const i1 = res.items.find((i) => i.tickmarkId === tm1Id)!;
    // Formula-escaped leading apostrophe unwraps cleanly and inactive "Software" does NOT match "Software Subscriptions".
    expect(i1.clientAnswer).toBe('=SUM(A1:A2) formula-safe client answer');
    expect(i1.suggestedAccountId).toBeNull();

    const i3 = res.items.find((i) => i.tickmarkId === tm3Id)!;
    expect(i3.suggestedAccountId).toBeNull();

    // Re-exporting that formula-starting answer re-neutralizes it with a leading apostrophe!
    const reExport = await exportClientQuestionsCsv(ctx, { status: 'needs_client', tickmarkIds: [tm1Id] });
    expect(reExport.csv).toContain(`"'=SUM(A1:A2)`);
  });
});

// ---------------------------------------------------------------------------
// 3. A/R Entry Guardrails Parity (`invoice`, `sales_receipt`, `credit_memo`)
// ---------------------------------------------------------------------------

describe('A/R Entry Guardrails parity (invoice, sales_receipt, credit_memo)', () => {
  it('detects duplicate invoices, sales receipts, and credit memos with clickable hrefs, self/void exclusion, and tenant isolation', async () => {
    // --- Invoices ---
    const inv = await createInvoice(ctx, {
      customerId: customerAId,
      date: D('2026-07-10'),
      dueDate: D('2026-08-09'),
      lines: [{ description: 'Advisory phase 1', quantity: 1, rate: '1250.00', accountId: t.acct['4000'] }],
    });

    const invDup = await checkEntryGuardrails(
      ctx,
      { kind: 'invoice', date: '2026-07-12', amount: '1250.00', customerId: customerAId },
      { today: '2026-07-12' },
    );
    expect(invDup.hasBlocking).toBe(false);
    const invWarn = invDup.warnings.find((w) => w.code === 'duplicate');
    expect(invWarn).toBeDefined();
    expect(invWarn?.relatedHref).toBe(`/invoices?open=${inv.id}`);
    expect(invWarn?.relatedEntryId).toBe(inv.postedEntryId);

    // Self-exclusion (excludeDocId & excludeEntryId)
    const invSelfDoc = await checkEntryGuardrails(
      ctx,
      { kind: 'invoice', date: '2026-07-10', amount: '1250.00', customerId: customerAId, excludeDocId: inv.id },
      { today: '2026-07-12' },
    );
    expect(invSelfDoc.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const invSelfEntry = await checkEntryGuardrails(
      ctx,
      { kind: 'invoice', date: '2026-07-10', amount: '1250.00', customerId: customerAId, excludeEntryId: inv.postedEntryId },
      { today: '2026-07-12' },
    );
    expect(invSelfEntry.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    // Different customer, 1 cent off, outside ±3 days, or other company -> no duplicate
    const invDiffCust = await checkEntryGuardrails(
      ctx,
      { kind: 'invoice', date: '2026-07-10', amount: '1250.00', customerId: customerBId },
      { today: '2026-07-12' },
    );
    expect(invDiffCust.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const invOffCent = await checkEntryGuardrails(
      ctx,
      { kind: 'invoice', date: '2026-07-10', amount: '1250.01', customerId: customerAId },
      { today: '2026-07-12' },
    );
    expect(invOffCent.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const invTooFar = await checkEntryGuardrails(
      ctx,
      { kind: 'invoice', date: '2026-07-14', amount: '1250.00', customerId: customerAId },
      { today: '2026-07-14' },
    );
    expect(invTooFar.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const invOtherCo = await checkEntryGuardrails(
      tOther.ctx,
      { kind: 'invoice', date: '2026-07-10', amount: '1250.00', payeeName: 'Northwind Traders' },
      { today: '2026-07-12' },
    );
    expect(invOtherCo.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    // Voided invoice excluded
    const invVoid = await createInvoice(ctx, {
      customerId: customerBId,
      date: D('2026-07-10'),
      lines: [{ description: 'Cancelled work', quantity: 1, rate: '444.44', accountId: t.acct['4000'] }],
    });
    await voidInvoice(ctx, invVoid.id);
    const invAfterVoid = await checkEntryGuardrails(
      ctx,
      { kind: 'invoice', date: '2026-07-10', amount: '444.44', customerId: customerBId },
      { today: '2026-07-12' },
    );
    expect(invAfterVoid.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    // Draft (pending) invoice duplicate emits relatedHref WITHOUT relatedId/relatedEntryId (avoids EntryDetailModal 404).
    const invDraft = await createInvoice(ctx, {
      customerId: customerBId,
      date: D('2026-07-20'),
      status: 'draft',
      lines: [{ description: 'Pending retainer', quantity: 1, rate: '815.00', accountId: t.acct['4000'] }],
    });
    expect(invDraft.postedEntryId).toBeNull();
    const draftDup = await checkEntryGuardrails(
      ctx,
      { kind: 'invoice', date: '2026-07-21', amount: '815.00', customerId: customerBId },
      { today: '2026-07-21' },
    );
    const draftWarn = draftDup.warnings.find((w) => w.code === 'duplicate');
    expect(draftWarn).toBeDefined();
    expect(draftWarn?.relatedHref).toBe(`/invoices?open=${invDraft.id}`);
    expect(draftWarn?.relatedId).toBeUndefined();
    expect(draftWarn?.relatedEntryId).toBeUndefined();

    // --- Sales Receipts ---
    const sr = await createSalesReceipt(ctx, {
      customerId: customerAId,
      date: D('2026-08-05'),
      depositAccountId: t.acct['1000'],
      lines: [{ description: 'Counter consultation', quantity: 1, rate: '325.00', accountId: t.acct['4000'] }],
    });

    const srDup = await checkEntryGuardrails(
      ctx,
      { kind: 'sales_receipt', date: '2026-08-07', amount: '325.00', customerId: customerAId },
      { today: '2026-08-07' },
    );
    const srWarn = srDup.warnings.find((w) => w.code === 'duplicate');
    expect(srWarn).toBeDefined();
    expect(srWarn?.relatedHref).toBe(`/sales-receipts?open=${sr.id}`);

    const srSelf = await checkEntryGuardrails(
      ctx,
      { kind: 'sales_receipt', date: '2026-08-05', amount: '325.00', customerId: customerAId, excludeDocId: sr.id },
      { today: '2026-08-07' },
    );
    expect(srSelf.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const srVoid = await createSalesReceipt(ctx, {
      customerId: customerBId,
      date: D('2026-08-05'),
      depositAccountId: t.acct['1000'],
      lines: [{ description: 'Voided sale', quantity: 1, rate: '212.00', accountId: t.acct['4000'] }],
    });
    await voidSalesReceipt(ctx, srVoid.id);
    const srAfterVoid = await checkEntryGuardrails(
      ctx,
      { kind: 'sales_receipt', date: '2026-08-05', amount: '212.00', customerId: customerBId },
      { today: '2026-08-07' },
    );
    expect(srAfterVoid.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    // --- Credit Memos ---
    const cm = await createCreditMemo(ctx, {
      customerId: customerAId,
      date: D('2026-09-10'),
      lines: [{ description: 'Service adjustment', quantity: 1, rate: '175.00', accountId: t.acct['4000'] }],
    });

    const cmDup = await checkEntryGuardrails(
      ctx,
      { kind: 'credit_memo', date: '2026-09-11', amount: '175.00', customerId: customerAId },
      { today: '2026-09-11' },
    );
    const cmWarn = cmDup.warnings.find((w) => w.code === 'duplicate');
    expect(cmWarn).toBeDefined();
    expect(cmWarn?.relatedHref).toBe(`/credit-memos?open=${cm.id}`);

    const cmSelf = await checkEntryGuardrails(
      ctx,
      { kind: 'credit_memo', date: '2026-09-10', amount: '175.00', customerId: customerAId, excludeDocId: cm.id },
      { today: '2026-09-11' },
    );
    expect(cmSelf.warnings.some((w) => w.code === 'duplicate')).toBe(false);

    const cmVoid = await createCreditMemo(ctx, {
      customerId: customerBId,
      date: D('2026-09-10'),
      lines: [{ description: 'Voided credit', quantity: 1, rate: '95.00', accountId: t.acct['4000'] }],
    });
    await voidCreditMemo(ctx, cmVoid.id);
    const cmAfterVoid = await checkEntryGuardrails(
      ctx,
      { kind: 'credit_memo', date: '2026-09-10', amount: '95.00', customerId: customerBId },
      { today: '2026-09-11' },
    );
    expect(cmAfterVoid.warnings.some((w) => w.code === 'duplicate')).toBe(false);
  });

  it('flags year-boundary typos, negative totals, and expense accounts on A/R forms, and respects RBAC via API route', async () => {
    for (const kind of ['invoice', 'sales_receipt', 'credit_memo'] as const) {
      const res = await checkEntryGuardrails(
        ctx,
        {
          kind,
          date: '2025-01-15',
          amount: '-100.00',
          accountIds: [suppliesAcctId],
        },
        { today: '2026-01-20' },
      );
      expect(res.hasBlocking).toBe(false);
      expect(res.warnings.some((w) => w.code === 'year_boundary'), `${kind} year_boundary`).toBe(true);
      expect(
        res.warnings.some((w) => w.code === 'unusual_sign' && w.message.toLowerCase().includes('negative')),
        `${kind} negative`,
      ).toBe(true);
      expect(
        res.warnings.some((w) => w.code === 'unusual_sign' && w.severity === 'info' && w.message.includes('Expense account')),
        `${kind} expense account hint`,
      ).toBe(true);

      // Normal positive revenue account + current date -> clean!
      const clean = await checkEntryGuardrails(
        ctx,
        {
          kind,
          date: '2026-06-15',
          amount: '100.00',
          accountIds: [t.acct['4000']],
        },
        { today: '2026-06-15' },
      );
      expect(clean.warnings).toEqual([]);
    }

    // API route: accepts invoice/sales_receipt/credit_memo and respects RBAC (ap_clerk cannot see customer duplicates).
    routeCtx = ctx;
    const apiOk = await guardrailsRoute.POST(
      jsonReq('/api/transactions/guardrails', {
        kind: 'invoice',
        date: '2026-07-10',
        amount: '1250.00',
        customerId: customerAId,
      }),
    );
    expect(apiOk.status).toBe(200);
    const okBody = (await apiOk.json()) as { warnings: Array<{ code: string; relatedHref?: string }> };
    expect(okBody.warnings.some((w) => w.code === 'duplicate' && w.relatedHref?.startsWith('/invoices?open='))).toBe(true);

    routeCtx = { ...ctx, access: unionRoles(BUILTIN_ROLES.filter((r) => r.key === 'ap_clerk')) };
    const apRes = await guardrailsRoute.POST(
      jsonReq('/api/transactions/guardrails', {
        kind: 'invoice',
        date: '2026-07-10',
        amount: '1250.00',
        customerId: customerAId,
      }),
    );
    routeCtx = ctx;
    expect(apRes.status).toBe(200);
    const apBody = (await apRes.json()) as { warnings: Array<{ code: string }> };
    expect(apBody.warnings.some((w) => w.code === 'duplicate')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. UI Wiring & Regression Invariant Checks
// ---------------------------------------------------------------------------

describe('UI wiring: CSV re-import, A/R guardrails, and Invoices/Deposits RowDropAttachTr', () => {
  const readSrc = (rel: string) =>
    fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

  it('wires 1-click CSV re-import into app/accountant/client-questions/page.tsx', () => {
    const src = readSrc('app/accountant/client-questions/page.tsx');
    expect(src).toContain('Import Client CSV…');
    expect(src).toContain('accept=".csv,text/csv"');
    expect(src).toContain('/api/accountant/client-questions/import');
    expect(src).toContain('suggestedAccountId');
    expect(src).toContain('selection.selectOnly');
  });

  it('wires A/R guardrails and RowDropAttachTr on invoices while preserving canEditInvoice invariant', () => {
    const invSrc = readSrc('app/invoices/page.tsx');
    expect(invSrc).toContain("kind: 'invoice'");
    expect(invSrc).toContain('<EntryGuardrailsBanner');
    expect(invSrc).toContain('<RowDropAttachTr');
    expect(invSrc).toContain('entityType="invoice"');
    expect(invSrc).toContain('entityId={inv.id}');
    expect(invSrc).toContain('canEditInvoice(inv.status) &&');

    const srSrc = readSrc('app/sales-receipts/page.tsx');
    expect(srSrc).toContain("kind: 'sales_receipt'");
    expect(srSrc).toContain('<EntryGuardrailsBanner');

    const cmSrc = readSrc('app/credit-memos/page.tsx');
    expect(cmSrc).toContain("kind: 'credit_memo'");
    expect(cmSrc).toContain('<EntryGuardrailsBanner');

    const depSrc = readSrc('app/deposits/page.tsx');
    expect(depSrc).toContain('<RowDropAttachTr');
    expect(depSrc).toContain('entityType="deposit"');
    expect(depSrc).toContain('entityId={dep.id}');
    expect(depSrc).toContain('<EntryGuardrailsBanner');
  });
});
