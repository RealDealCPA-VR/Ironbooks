/**
 * Pillar 2 (Accountant Review Tickmarks, Ask the Client Packet, Variance Diff Drilldown,
 * Pinned KPI Watch Strip) + Pillar 6 (One-Click Executive Month-End PDF Pack) verification suite.
 */
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PDFDocument } from 'pdf-lib';
import { and, eq } from 'drizzle-orm';
import { auditLogs, journalEntryLines, reviewTickmarks } from '@/lib/db/schema';
import type { ServiceContext } from '@/lib/services/_base';
import { makeTestCompany, type TestCompany } from '@/lib/services/testkit.prefs';
import { createAccount } from '@/lib/services/accounts';
import { createBankAccount } from '@/lib/services/bankAccounts';
import { createVendor } from '@/lib/services/vendors';
import { createCustomer } from '@/lib/services/customers';
import { createExpense } from '@/lib/services/expenses';
import { createInvoice } from '@/lib/services/invoices';
import { postJournalEntry } from '@/lib/services/posting';
import { setClosingDate } from '@/lib/services/company';
import { zodToJsonSchema } from '@/lib/agent/jsonSchema';
import { zDate, zDecimal, zDecimalPositive, zLines, zMoney, zMoneyPositive, zUuid } from '@/lib/validation/helpers';
import {
  applyClientQuestionsSchema,
  bulkUpsertTickmarksSchema,
  deleteTickmarkSchema,
  exportClientQuestionsSchema,
  monthEndPackSchema,
  upsertTickmarkSchema,
} from '@/lib/validation/uxReview';
import {
  applyClientQuestionAnswers,
  bulkUpsertTickmarks,
  deleteTickmark,
  exportClientQuestionsCsv,
  exportClientQuestionsPdf,
  listClientQuestions,
  listTickmarks,
  upsertTickmark,
} from '@/lib/services/accountant/tickmarks';
import { computeVarianceDiff } from '@/lib/services/varianceDiff';
import { buildExecutiveMonthEndPack } from '@/lib/services/monthEndPack';
import {
  MAX_PINNED_WATCHERS,
  PINNED_WATCH_STORAGE_KEY,
  computeWatchDelta,
  extractRowCellValue,
  loadPinnedWatchers,
  makePinnedWatchId,
  pinReportWatcher,
  unpinReportWatcher,
  updatePinnedWatcherValue,
} from '@/lib/pinnedWatch';
import type { StdReport } from '@/lib/reports/types';
import { z } from 'zod';

let routeCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => routeCtx) }));

import * as tickmarksRoute from '@/app/api/accountant/tickmarks/route';
import * as tickmarksBulkRoute from '@/app/api/accountant/tickmarks/bulk/route';
import * as clientQuestionsExportRoute from '@/app/api/accountant/client-questions/export/route';
import * as clientQuestionsApplyRoute from '@/app/api/accountant/client-questions/apply/route';
import * as varianceDiffRoute from '@/app/api/reports/variance-diff/route';
import * as monthEndPackRoute from '@/app/api/reports/month-end-pack/route';

function jsonReq(url: string, method: string, body: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function rawReq(url: string, method: string, rawBody: string) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: rawBody,
  });
}

/** Extract drawn text strings from a pdf-lib generated PDF. */
function extractPdfText(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes).toString('latin1');
  const out: string[] = [];
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content: string;
    try {
      content = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      content = m[1];
    }
    for (const x of content.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
      out.push(Buffer.from(x[1], 'hex').toString('latin1'));
    }
    for (const x of content.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)) {
      out.push(x[1]);
    }
  }
  return out.join('\n');
}

const d = (s: string) => new Date(`${s}T12:00:00.000Z`);

let t: TestCompany;
let tOther: TestCompany;
let ctx: ServiceContext;
let uncatAcctId: string;
let softwareAcctId: string;
let opsAcctId: string;
let rentVendorId: string;
let utilityVendorId: string;
let newSoftwareVendorId: string;
let flaggedLineId: string;
let bankControlLineId: string;

beforeAll(async () => {
  t = await makeTestCompany('uxreview');
  tOther = await makeTestCompany('uxreview-other');
  ctx = t.ctx;
  routeCtx = ctx;

  // Seed bank account + opening cash
  await createBankAccount(ctx, { accountId: t.acct['1000'], bankName: 'Operating Bank', accountNumber: '987654321' });
  await postJournalEntry(ctx, {
    date: d('2026-01-15'),
    description: 'Opening capital contribution',
    lines: [
      { accountId: t.acct['1000'], debit: '25000.00' },
      { accountId: t.acct['3000'], credit: '25000.00' },
    ],
  });

  // Expense accounts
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
      code: '6410',
      name: 'Software Subscriptions',
      type: 'expense' as never,
      subtype: 'operating_expenses',
    })
  ).id;
  opsAcctId = (
    await createAccount(ctx, {
      code: '6420',
      name: 'Operating Facilities',
      type: 'expense' as never,
      subtype: 'operating_expenses',
    })
  ).id;

  // Vendors & Customer
  rentVendorId = (await createVendor(ctx, { displayName: 'Main Street Landlord' })).id;
  utilityVendorId = (await createVendor(ctx, { displayName: 'Metro Power & Light' })).id;
  newSoftwareVendorId = (await createVendor(ctx, { displayName: 'CloudAnalytics SaaS' })).id;
  const cust = await createCustomer(ctx, { displayName: 'Acme Client LLC' });

  // Revenue invoice in March 2026
  await createInvoice(ctx, {
    customerId: cust.id,
    date: d('2026-03-05'),
    dueDate: d('2026-04-04'),
    lines: [{ description: 'Advisory retainer', quantity: 1, rate: '6000.00', accountId: t.acct['4000'] }],
  });

  // Uncategorized charge in March 2026 (to flag & reclassify via Ask the Client)
  const exp = await createExpense(ctx, {
    date: d('2026-03-12'),
    method: 'check',
    paymentAccountId: t.acct['1000'],
    vendorId: newSoftwareVendorId,
    memo: 'Annual analytics subscription',
    lines: [{ accountId: uncatAcctId, amount: '420.00', description: 'Mystery card charge' }],
  });

  const expLines = await ctx.db
    .select({ id: journalEntryLines.id, accountId: journalEntryLines.accountId })
    .from(journalEntryLines)
    .where(eq(journalEntryLines.journalEntryId, exp.postedEntryId!));
  flaggedLineId = expLines.find((l) => l.accountId === uncatAcctId)!.id;
  bankControlLineId = expLines.find((l) => l.accountId === t.acct['1000'])!.id;

  // Variance Diff seed on opsAcctId:
  // Prior period (Feb 2026): Rent $2,000 (missing in Mar!) + Utilities $300
  await createExpense(ctx, {
    date: d('2026-02-01'),
    method: 'check',
    paymentAccountId: t.acct['1000'],
    vendorId: rentVendorId,
    memo: 'Feb office rent',
    lines: [{ accountId: opsAcctId, amount: '2000.00', description: 'Feb Rent' }],
  });
  await createExpense(ctx, {
    date: d('2026-02-14'),
    method: 'check',
    paymentAccountId: t.acct['1000'],
    vendorId: utilityVendorId,
    memo: 'Feb electricity',
    lines: [{ accountId: opsAcctId, amount: '300.00', description: 'Feb Electric' }],
  });

  // Current period (Mar 2026): Utilities $500 (+$200) + New Vendor CloudAnalytics $850 split across two lines ($500 + $350 to verify no split double-counting), Rent missing ($0)
  await createExpense(ctx, {
    date: d('2026-03-14'),
    method: 'check',
    paymentAccountId: t.acct['1000'],
    vendorId: utilityVendorId,
    memo: 'Mar electricity',
    lines: [{ accountId: opsAcctId, amount: '500.00', description: 'Mar Electric' }],
  });
  await createExpense(ctx, {
    date: d('2026-03-20'),
    method: 'check',
    paymentAccountId: t.acct['1000'],
    vendorId: newSoftwareVendorId,
    memo: 'Mar ops tool split',
    lines: [
      { accountId: opsAcctId, amount: '500.00', description: 'New Vendor Tool Part 1' },
      { accountId: opsAcctId, amount: '350.00', description: 'New Vendor Tool Part 2' },
    ],
  });
});

afterAll(async () => {
  await t.cleanup();
  await tOther.cleanup();
});

// ---------------------------------------------------------------------------
// 1. Zod Schema Descriptions (agentSchemas.described invariant)
// ---------------------------------------------------------------------------

describe('lib/validation/uxReview.ts: every top-level field has a domain-specific .describe()', () => {
  const GENERIC_TEXTS = new Set(
    [zUuid, zDate, zMoney, zMoneyPositive, zDecimal, zDecimalPositive, zLines(z.object({}))]
      .map((s) => s.description?.trim())
      .filter((x): x is string => Boolean(x)),
  );

  it.each([
    ['upsertTickmarkSchema', upsertTickmarkSchema],
    ['deleteTickmarkSchema', deleteTickmarkSchema],
    ['bulkUpsertTickmarksSchema', bulkUpsertTickmarksSchema],
    ['exportClientQuestionsSchema', exportClientQuestionsSchema],
    ['applyClientQuestionsSchema', applyClientQuestionsSchema],
    ['monthEndPackSchema', monthEndPackSchema],
  ] as const)('%s describes all top-level properties', (_name, schema) => {
    const json = zodToJsonSchema(schema) as { properties?: Record<string, { description?: string }> };
    const props = json.properties ?? {};
    const names = Object.keys(props);
    expect(names.length).toBeGreaterThan(0);
    for (const field of names) {
      const desc = props[field]?.description?.trim() ?? '';
      expect(desc, `missing description on ${field}`).not.toBe('');
      expect(GENERIC_TEXTS.has(desc), `generic helper text on ${field}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Pillar 2A: Tickmarks CRUD, Bulk, Ask the Client Export & Apply
// ---------------------------------------------------------------------------

describe('Pillar 2A: review tickmarks & Ask the Client workflow', () => {
  it('supports upsert, update, list, audit logging, multi-company isolation, and delete', async () => {
    const created = await upsertTickmark(ctx, {
      entityType: 'journal_line',
      entityKey: flaggedLineId,
      status: 'needs_client',
      note: 'Check receipt before close',
      clientQuestion: 'Is this a software subscription or consulting?',
    });
    expect(created.status).toBe('needs_client');
    expect(created.clientQuestion).toContain('software subscription');

    // Update same (companyId, entityType, entityKey) in place (unique index)
    const updated = await upsertTickmark(ctx, {
      entityType: 'journal_line',
      entityKey: flaggedLineId,
      status: 'needs_client',
      clientQuestion: '=HYPERLINK("http://evil","Click") What was this $420 charge for?',
    });
    expect(updated.id).toBe(created.id);
    expect(updated.note).toBe('Check receipt before close'); // omitted note preserved

    // Multi-tenant isolation: other company sees zero tickmarks and cannot delete ours
    const otherList = await listTickmarks(tOther.ctx);
    expect(otherList.tickmarks).toHaveLength(0);
    await expect(deleteTickmark(tOther.ctx, { id: created.id })).rejects.toThrow(/not found/i);

    // Audit row recorded
    const audits = await ctx.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, 'review_tickmark')));
    expect(audits.length).toBeGreaterThanOrEqual(2);

    // Bulk upsert adds a second tickmark + updates in one transaction
    const bulk = await bulkUpsertTickmarks(ctx, [
      {
        entityType: 'journal_line',
        entityKey: bankControlLineId,
        status: 'needs_client',
        clientQuestion: 'Confirm bank posting',
      },
      {
        entityType: 'report_row',
        entityKey: 'profit-loss:pl:net',
        status: 'reviewed',
        note: 'Net income tied out',
      },
    ]);
    expect(bulk.updatedCount).toBe(2);

    const listed = await listTickmarks(ctx);
    expect(listed.counts.needsClient).toBe(2);
    expect(listed.counts.reviewed).toBe(1);
    expect(listed.counts.total).toBe(3);

    // Delete the report_row tickmark by (entityType, entityKey)
    const del = await deleteTickmark(ctx, {
      entityType: 'report_row',
      entityKey: 'profit-loss:pl:net',
    });
    expect(del.deleted).toBe(true);
  });

  it('lists enriched client questions and exports formula-safe CSV and valid PDF packets', async () => {
    const qList = await listClientQuestions(ctx, { status: 'needs_client' });
    const item = qList.items.find((i) => i.lineId === flaggedLineId)!;
    expect(item).toBeDefined();
    expect(item.payee).toBe('CloudAnalytics SaaS');
    expect(item.accountCode).toBe('6999');
    expect(item.accountName).toBe('Uncategorized Expense');
    expect(item.amount).toBe('420.00');
    expect(item.date).toBe('2026-03-12');
    expect(item.canReclassifyAccount).toBe(true);

    // CSV export: UTF-8 BOM + formula injection neutralized with leading apostrophe
    const csvRes = await exportClientQuestionsCsv(ctx, { status: 'needs_client' });
    expect(csvRes.count).toBeGreaterThanOrEqual(1);
    expect(csvRes.csv.startsWith('\uFEFF')).toBe(true);
    expect(csvRes.csv).toContain('CloudAnalytics SaaS');
    expect(csvRes.csv).toContain(`"'=HYPERLINK`);

    // PDF export: valid %PDF- header + loadable by pdf-lib
    const pdfRes = await exportClientQuestionsPdf(ctx, { status: 'needs_client' });
    expect(pdfRes.count).toBeGreaterThanOrEqual(1);
    expect(Buffer.from(pdfRes.bytes.slice(0, 5)).toString('latin1')).toBe('%PDF-');
    const doc = await PDFDocument.load(pdfRes.bytes);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
    const text = extractPdfText(pdfRes.bytes);
    expect(text).toContain('Client Questions Packet');
    expect(text).toContain('CloudAnalytics SaaS');
  });

  it('applies client answers: reclassifies eligible line -> adjusted and skips control line while saving answer', async () => {
    const res = await applyClientQuestionAnswers(ctx, {
      items: [
        {
          lineId: flaggedLineId,
          newAccountId: softwareAcctId,
          clientAnswer: 'Yes, annual BI software subscription.',
        },
        {
          // Control account line cannot change account; must be cleanly skipped while preserving answer
          lineId: bankControlLineId,
          newAccountId: softwareAcctId,
          clientAnswer: 'Checked bank statement.',
        },
      ],
    });

    expect(res.linesReclassified).toBe(1);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].lineId).toBe(bankControlLineId);
    expect(res.tickmarksUpdated).toBe(2);

    // Verify ledger line moved to Software Subscriptions
    const [movedLine] = await ctx.db
      .select({ accountId: journalEntryLines.accountId })
      .from(journalEntryLines)
      .where(eq(journalEntryLines.id, flaggedLineId));
    expect(movedLine.accountId).toBe(softwareAcctId);

    // Verify tickmarks updated accurately
    const [adjTm] = await ctx.db
      .select()
      .from(reviewTickmarks)
      .where(and(eq(reviewTickmarks.companyId, ctx.companyId), eq(reviewTickmarks.entityKey, flaggedLineId)));
    expect(adjTm.status).toBe('adjusted');
    expect(adjTm.clientAnswer).toBe('Yes, annual BI software subscription.');

    const [skippedTm] = await ctx.db
      .select()
      .from(reviewTickmarks)
      .where(and(eq(reviewTickmarks.companyId, ctx.companyId), eq(reviewTickmarks.entityKey, bankControlLineId)));
    expect(skippedTm.status).toBe('needs_client');
    expect(skippedTm.clientAnswer).toBe('Checked bank statement.');
  });

  it('tickmark & client-questions API routes return clean 400/404 on invalid params (never 500)', async () => {
    routeCtx = ctx;

    // Invalid GET query params -> 400
    const badGet = await tickmarksRoute.GET(new NextRequest('http://localhost/api/accountant/tickmarks?status=bogus'));
    expect(badGet.status).toBe(400);

    const badView = await tickmarksRoute.GET(
      new NextRequest('http://localhost/api/accountant/tickmarks?view=client-questions&status=invalid'),
    );
    expect(badView.status).toBe(400);

    // Malformed JSON POST -> 400
    const badJson = await tickmarksRoute.POST(rawReq('/api/accountant/tickmarks', 'POST', '{not-json'));
    expect(badJson.status).toBe(400);

    // Invalid status enum POST -> 400
    const badPost = await tickmarksRoute.POST(
      jsonReq('/api/accountant/tickmarks', 'POST', {
        entityType: 'journal_line',
        entityKey: flaggedLineId,
        status: 'not_valid',
      }),
    );
    expect(badPost.status).toBe(400);

    // DELETE missing params -> 400; nonexistent uuid -> 404
    const badDel = await tickmarksRoute.DELETE(new NextRequest('http://localhost/api/accountant/tickmarks'));
    expect(badDel.status).toBe(400);
    const missingDel = await tickmarksRoute.DELETE(
      new NextRequest('http://localhost/api/accountant/tickmarks?id=11111111-2222-4333-8444-555555555555'),
    );
    expect(missingDel.status).toBe(404);

    // Bulk empty array -> 400
    const badBulk = await tickmarksBulkRoute.POST(jsonReq('/api/accountant/tickmarks/bulk', 'POST', { items: [] }));
    expect(badBulk.status).toBe(400);

    // Export invalid format -> 400; valid PDF -> 200 application/pdf
    const badExport = await clientQuestionsExportRoute.POST(
      jsonReq('/api/accountant/client-questions/export', 'POST', { format: 'docx' }),
    );
    expect(badExport.status).toBe(400);
    const okExport = await clientQuestionsExportRoute.POST(
      jsonReq('/api/accountant/client-questions/export', 'POST', { format: 'pdf', status: 'all' }),
    );
    expect(okExport.status).toBe(200);
    expect(okExport.headers.get('content-type')).toBe('application/pdf');

    // Apply invalid lineId -> 400
    const badApply = await clientQuestionsApplyRoute.POST(
      jsonReq('/api/accountant/client-questions/apply', 'POST', { items: [{ lineId: 'not-a-uuid' }] }),
    );
    expect(badApply.status).toBe(400);
  });

  it('pre-validates all multi-group targets before any write (no partial commit on invalid/control target)', async () => {
    // Seed two fresh expenses on uncatAcctId
    const e1 = await createExpense(ctx, {
      date: d('2026-03-22'),
      method: 'check',
      paymentAccountId: t.acct['1000'],
      vendorId: newSoftwareVendorId,
      memo: 'Preval group 1',
      lines: [{ accountId: uncatAcctId, amount: '55.00', description: 'Group 1 line' }],
    });
    const e2 = await createExpense(ctx, {
      date: d('2026-03-23'),
      method: 'check',
      paymentAccountId: t.acct['1000'],
      vendorId: newSoftwareVendorId,
      memo: 'Preval group 2',
      lines: [{ accountId: uncatAcctId, amount: '65.00', description: 'Group 2 line' }],
    });
    const l1 = (
      await ctx.db
        .select({ id: journalEntryLines.id, accountId: journalEntryLines.accountId })
        .from(journalEntryLines)
        .where(eq(journalEntryLines.journalEntryId, e1.postedEntryId!))
    ).find((l) => l.accountId === uncatAcctId)!.id;
    const l2 = (
      await ctx.db
        .select({ id: journalEntryLines.id, accountId: journalEntryLines.accountId })
        .from(journalEntryLines)
        .where(eq(journalEntryLines.journalEntryId, e2.postedEntryId!))
    ).find((l) => l.accountId === uncatAcctId)!.id;

    // Group 1 targets valid softwareAcctId, Group 2 targets control bank account t.acct['1000'].
    // Must fail up front before Group 1 mutates the ledger!
    await expect(
      applyClientQuestionAnswers(ctx, {
        items: [
          { lineId: l1, newAccountId: softwareAcctId, clientAnswer: 'Should roll back' },
          { lineId: l2, newAccountId: t.acct['1000'], clientAnswer: 'Invalid control target' },
        ],
      }),
    ).rejects.toThrow(/sub-ledger|cannot be a reclassify target/i);

    const [l1After] = await ctx.db
      .select({ accountId: journalEntryLines.accountId })
      .from(journalEntryLines)
      .where(eq(journalEntryLines.id, l1));
    expect(l1After.accountId).toBe(uncatAcctId);
  });

  it('handles mixed open-period + closed-period multi-account apply cleanly without desyncing tickmarks', async () => {
    const closedExp = await createExpense(ctx, {
      date: d('2026-01-20'),
      method: 'check',
      paymentAccountId: t.acct['1000'],
      vendorId: newSoftwareVendorId,
      memo: 'Jan closed charge',
      lines: [{ accountId: uncatAcctId, amount: '75.00', description: 'Closed period line' }],
    });
    const openExp = await createExpense(ctx, {
      date: d('2026-03-25'),
      method: 'check',
      paymentAccountId: t.acct['1000'],
      vendorId: newSoftwareVendorId,
      memo: 'Mar open charge',
      lines: [{ accountId: uncatAcctId, amount: '85.00', description: 'Open period line' }],
    });

    const closedLineId = (
      await ctx.db
        .select({ id: journalEntryLines.id, accountId: journalEntryLines.accountId })
        .from(journalEntryLines)
        .where(eq(journalEntryLines.journalEntryId, closedExp.postedEntryId!))
    ).find((l) => l.accountId === uncatAcctId)!.id;
    const openLineId = (
      await ctx.db
        .select({ id: journalEntryLines.id, accountId: journalEntryLines.accountId })
        .from(journalEntryLines)
        .where(eq(journalEntryLines.journalEntryId, openExp.postedEntryId!))
    ).find((l) => l.accountId === uncatAcctId)!.id;

    // Close books through 2026-01-31 (locks Jan, keeps Feb/Mar open)
    await setClosingDate(ctx, { closingDate: '2026-01-31' });
    try {
      // Mixed batch: Group 1 = open line -> softwareAcctId, Group 2 = closed line -> opsAcctId
      const mixed = await applyClientQuestionAnswers(ctx, {
        items: [
          { lineId: openLineId, newAccountId: softwareAcctId, clientAnswer: 'Open software charge' },
          { lineId: closedLineId, newAccountId: opsAcctId, clientAnswer: 'Closed Jan facilities' },
        ],
      });

      expect(mixed.linesReclassified).toBe(1);
      expect(mixed.skipped).toHaveLength(1);
      expect(mixed.skipped[0].lineId).toBe(closedLineId);
      expect(mixed.skipped[0].code).toBe('PERIOD_CLOSED');
      expect(mixed.tickmarksUpdated).toBe(2);

      const [openAfter] = await ctx.db
        .select({ accountId: journalEntryLines.accountId })
        .from(journalEntryLines)
        .where(eq(journalEntryLines.id, openLineId));
      expect(openAfter.accountId).toBe(softwareAcctId);

      const [closedAfter] = await ctx.db
        .select({ accountId: journalEntryLines.accountId })
        .from(journalEntryLines)
        .where(eq(journalEntryLines.id, closedLineId));
      expect(closedAfter.accountId).toBe(uncatAcctId);

      const [openTm] = await ctx.db
        .select()
        .from(reviewTickmarks)
        .where(and(eq(reviewTickmarks.companyId, ctx.companyId), eq(reviewTickmarks.entityKey, openLineId)));
      expect(openTm.status).toBe('adjusted');
      expect(openTm.clientAnswer).toBe('Open software charge');

      const [closedTm] = await ctx.db
        .select()
        .from(reviewTickmarks)
        .where(and(eq(reviewTickmarks.companyId, ctx.companyId), eq(reviewTickmarks.entityKey, closedLineId)));
      expect(closedTm.status).toBe('needs_client');
      expect(closedTm.clientAnswer).toBe('Closed Jan facilities');

      // Closed-only batch re-throws PERIOD_CLOSED so UI can trigger closing-date password prompt
      await expect(
        applyClientQuestionAnswers(ctx, {
          items: [{ lineId: closedLineId, newAccountId: opsAcctId }],
        }),
      ).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    } finally {
      await setClosingDate(ctx, { closingDate: null });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Pillar 2B: Comparative P&L Variance Diff Drilldown
// ---------------------------------------------------------------------------

describe('Pillar 2B: Comparative P&L Variance Diff Drilldown', () => {
  it('identifies new vendors, missing recurring vendors, and top vendor deltas sorted by |dollarChange|', async () => {
    const diff = await computeVarianceDiff(ctx, {
      report: 'profit-loss',
      accountId: opsAcctId,
      rowLabel: 'Operating Facilities',
      from: '2026-03-01',
      to: '2026-03-31',
      compareFrom: '2026-02-01',
      compareTo: '2026-02-28',
      basis: 'accrual',
    });

    expect(diff.periodA.total).toBe('1350.00');
    expect(diff.periodB.total).toBe('2300.00');
    expect(diff.dollarChange).toBe('-950.00');
    expect(diff.percentChange).toBe('-41.30');

    // New Vendors: CloudAnalytics SaaS ($850 in Mar, $0 in Feb)
    expect(diff.newVendors).toHaveLength(1);
    expect(diff.newVendors[0].payeeName).toBe('CloudAnalytics SaaS');
    expect(diff.newVendors[0].periodAAmount).toBe('850.00');
    expect(diff.newVendors[0].periodBAmount).toBe('0.00');
    expect(diff.newVendors[0].transactions[0].href).toMatch(/^\/reports\/open\?entry=/);

    // Missing Recurring Vendors: Main Street Landlord ($0 in Mar, $2,000 in Feb)
    expect(diff.missingRecurringVendors).toHaveLength(1);
    expect(diff.missingRecurringVendors[0].payeeName).toBe('Main Street Landlord');
    expect(diff.missingRecurringVendors[0].periodAAmount).toBe('0.00');
    expect(diff.missingRecurringVendors[0].periodBAmount).toBe('2000.00');

    // Top Deltas sorted by |dollarChange| desc: Landlord (-2000), CloudAnalytics (+850), Metro Power (+200)
    expect(diff.topDeltas.map((d) => d.payeeName)).toEqual([
      'Main Street Landlord',
      'CloudAnalytics SaaS',
      'Metro Power & Light',
    ]);
    expect(diff.topDeltas.map((d) => d.dollarChange)).toEqual(['-2000.00', '850.00', '200.00']);
  });

  it('derives comparison period automatically for pl:net with compare=prev_period', async () => {
    const diff = await computeVarianceDiff(ctx, {
      report: 'profit-loss',
      rowId: 'pl:net',
      from: '2026-03-01',
      to: '2026-03-31',
      compare: 'prev_period',
      basis: 'accrual',
    });
    expect(diff.rowLabel).toBe('Net Income');
    expect(diff.periodB.from).toBe('2026-02-01');
    expect(diff.periodB.to).toBe('2026-02-28');
    expect(diff.topDeltas.length).toBeGreaterThan(0);
  });

  it('GET /api/reports/variance-diff returns 200 on valid query and clean 400 on invalid params', async () => {
    routeCtx = ctx;

    const ok = await varianceDiffRoute.GET(
      new NextRequest(
        `http://localhost/api/reports/variance-diff?report=profit-loss&accountId=${opsAcctId}&from=2026-03-01&to=2026-03-31&compareFrom=2026-02-01&compareTo=2026-02-28`,
      ),
    );
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.dollarChange).toBe('-950.00');

    const badDate = await varianceDiffRoute.GET(
      new NextRequest(`http://localhost/api/reports/variance-diff?accountId=${opsAcctId}&from=2026-02-30&to=2026-03-31`),
    );
    expect(badDate.status).toBe(400);

    const missingScope = await varianceDiffRoute.GET(
      new NextRequest('http://localhost/api/reports/variance-diff?from=2026-03-01&to=2026-03-31'),
    );
    expect(missingScope.status).toBe(400);

    const badAcct = await varianceDiffRoute.GET(
      new NextRequest('http://localhost/api/reports/variance-diff?accountId=not-a-uuid'),
    );
    expect(badAcct.status).toBe(400);

    // Out-of-range year 0000-01-01 must return 400 (never 500 in Postgres)
    const zeroYear = await varianceDiffRoute.GET(
      new NextRequest(`http://localhost/api/reports/variance-diff?accountId=${opsAcctId}&from=0000-01-01&to=2026-03-31`),
    );
    expect(zeroYear.status).toBe(400);
  });

  it('rolls up sub-accounts when queried by parent accountId and honors :other for parent-only postings', async () => {
    const parentAcct = await createAccount(ctx, {
      code: '6750',
      name: 'Marketing Parent',
      type: 'expense' as never,
      subtype: 'operating_expenses',
    });
    const childAcct = await createAccount(ctx, {
      code: '6751',
      name: 'Digital Ads Sub',
      type: 'expense' as never,
      subtype: 'operating_expenses',
      parentId: parentAcct.id,
    });

    await createExpense(ctx, {
      date: d('2026-03-10'),
      method: 'check',
      paymentAccountId: t.acct['1000'],
      vendorId: newSoftwareVendorId,
      memo: 'Direct parent spend',
      lines: [{ accountId: parentAcct.id, amount: '100.00', description: 'Parent direct' }],
    });
    await createExpense(ctx, {
      date: d('2026-03-11'),
      method: 'check',
      paymentAccountId: t.acct['1000'],
      vendorId: newSoftwareVendorId,
      memo: 'Sub-account ad spend',
      lines: [{ accountId: childAcct.id, amount: '250.00', description: 'Child ad spend' }],
    });

    const rolled = await computeVarianceDiff(ctx, {
      report: 'profit-loss',
      accountId: parentAcct.id,
      from: '2026-03-01',
      to: '2026-03-31',
      compareFrom: '2026-02-01',
      compareTo: '2026-02-28',
    });
    expect(rolled.periodA.total).toBe('350.00');

    const ownOnly = await computeVarianceDiff(ctx, {
      report: 'profit-loss',
      accountId: parentAcct.id,
      rowId: `pl:a:${parentAcct.id}:other`,
      from: '2026-03-01',
      to: '2026-03-31',
      compareFrom: '2026-02-01',
      compareTo: '2026-02-28',
    });
    expect(ownOnly.periodA.total).toBe('100.00');
  });
});

// ---------------------------------------------------------------------------
// 4. Pillar 2C: Pinned KPI Watch Strip Helpers
// ---------------------------------------------------------------------------

describe('Pillar 2C: Pinned KPI Watch Strip helpers', () => {
  it('pins up to MAX_PINNED_WATCHERS, deduplicates, computes exact deltas, and extracts row values', () => {
    // Provide minimal in-memory window/localStorage shim for Node Vitest environment.
    const store = new Map<string, string>();
    const fakeWindow = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
        key: () => null,
        length: 0,
      },
      dispatchEvent: () => true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const origWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = fakeWindow;

    try {
      expect(MAX_PINNED_WATCHERS).toBe(4);
      store.delete(PINNED_WATCH_STORAGE_KEY);

      for (let i = 1; i <= 5; i++) {
        const res = pinReportWatcher({
          companyId: 'co-1',
          label: `Metric ${i}`,
          reportKey: 'profit-loss',
          reportTitle: 'Profit & Loss',
          rowId: `pl:row:${i}`,
          rowLabel: `Metric ${i}`,
          columnKey: 'total',
          params: { from: '2026-03-01', to: '2026-03-31' },
          lastValue: `${i * 100}.00`,
          href: '/reports/profit-loss',
        });
        if (i === 5) expect(res.evicted?.label).toBe('Metric 1');
      }

      const loaded = loadPinnedWatchers('co-1');
      expect(loaded).toHaveLength(4);
      expect(loaded.map((x) => x.label)).toEqual(['Metric 2', 'Metric 3', 'Metric 4', 'Metric 5']);

      const id2 = makePinnedWatchId({
        companyId: 'co-1',
        reportKey: 'profit-loss',
        rowId: 'pl:row:2',
        columnKey: 'total',
        params: { to: '2026-03-31', from: '2026-03-01' }, // key-order independent
      });
      expect(loaded[0].id).toBe(id2);

      // Update live value and compute exact delta since pinned
      const updated = updatePinnedWatcherValue(id2, '350.50', undefined, 'co-1');
      const m2 = updated.find((x) => x.id === id2)!;
      expect(computeWatchDelta(m2.pinnedValue, m2.lastValue)).toEqual({ delta: '150.50', direction: 'up' });
      expect(computeWatchDelta('200.00', '175.25')).toEqual({ delta: '-24.75', direction: 'down' });
      expect(computeWatchDelta('200.00', '200.00')).toEqual({ delta: '0.00', direction: 'flat' });

      // Unpin removes item cleanly
      const afterUnpin = unpinReportWatcher(id2, 'co-1');
      expect(afterUnpin).toHaveLength(3);

      // Extract value from StdReport payload
      const fakeReport: StdReport = {
        key: 'profit-loss',
        title: 'Profit & Loss',
        columns: [
          { key: 'label', header: '' },
          { key: 'total', header: 'Total', type: 'money' },
        ],
        rows: [
          { id: 'pl:net', depth: 0, kind: 'grand', cells: { label: 'Net Income', total: '4230.00' } },
        ],
      };
      expect(extractRowCellValue(fakeReport, 'pl:net', 'Net Income', 'total')).toBe('4230.00');
    } finally {
      if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = origWindow;
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Pillar 6: One-Click Executive Month-End PDF Pack
// ---------------------------------------------------------------------------

describe('Pillar 6: Executive Month-End PDF Pack', () => {
  it('generates a valid multi-page branded PDF with Cover, Executive Summary, financial statements, and unified Page X of Y footers', async () => {
    const pack = await buildExecutiveMonthEndPack(ctx, { periodEnd: '2026-03-31' });

    expect(Buffer.from(pack.bytes.slice(0, 5)).toString('latin1')).toBe('%PDF-');
    expect(pack.bytes.byteLength).toBeGreaterThan(3000);
    expect(pack.pageCount).toBeGreaterThanOrEqual(7); // Cover + Exec Summary + P&L + BS + CF + AR + AP + Recon
    expect(pack.sections).toEqual(
      expect.arrayContaining([
        'Cover Page',
        'Executive Summary',
        'Profit & Loss',
        'Balance Sheet',
        'Statement of Cash Flows',
        'A/R Aging Summary',
        'A/P Aging Summary',
        'Reconciliation Summary',
      ]),
    );

    const doc = await PDFDocument.load(pack.bytes);
    expect(doc.getPageCount()).toBe(pack.pageCount);

    const text = extractPdfText(pack.bytes);
    expect(text).toContain('Executive Month-End');
    expect(text).toContain('Executive Summary Highlights');
    expect(text).toContain('TOTAL REVENUE');
    expect(text).toContain('NET INCOME');
    expect(text).toContain('CASH ON HAND');
    expect(text).toContain(`Page 1 of ${pack.pageCount}`);
    expect(text).toContain(`Page ${pack.pageCount} of ${pack.pageCount}`);

    // Verify executive summary KPIs reflect seeded March activity (initial $6,000 revenue + all March expenses)
    expect(pack.summary.revenue).toBe('6000.00');
    expect(pack.summary.expenses).toBe('2325.00');
    expect(pack.summary.netIncome).toBe('3675.00');
    expect(pack.summary.accountsReceivable).toBe('6000.00');
  });

  it('handles an empty/sparse company cleanly without crashing', async () => {
    const emptyPack = await buildExecutiveMonthEndPack(tOther.ctx, { periodEnd: '2026-03-31' });
    expect(Buffer.from(emptyPack.bytes.slice(0, 5)).toString('latin1')).toBe('%PDF-');
    expect(emptyPack.pageCount).toBeGreaterThanOrEqual(4);
    expect(emptyPack.summary.revenue).toBe('0.00');
    expect(emptyPack.summary.netIncome).toBe('0.00');
    const doc = await PDFDocument.load(emptyPack.bytes);
    expect(doc.getPageCount()).toBe(emptyPack.pageCount);
  });

  it('POST /api/reports/month-end-pack returns application/pdf on valid body and 400 on bad params', async () => {
    routeCtx = ctx;

    const ok = await monthEndPackRoute.POST(
      jsonReq('/api/reports/month-end-pack', 'POST', { periodEnd: '2026-03-31' }),
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('application/pdf');
    expect(ok.headers.get('content-disposition')).toContain('executive-month-end-pack-2026-03-31.pdf');
    const ab = await ok.arrayBuffer();
    expect(Buffer.from(new Uint8Array(ab).slice(0, 5)).toString('latin1')).toBe('%PDF-');

    // Invalid calendar date -> 400
    const badDate = await monthEndPackRoute.POST(
      jsonReq('/api/reports/month-end-pack', 'POST', { periodEnd: '2026-02-30' }),
    );
    expect(badDate.status).toBe(400);

    // Invalid email address -> 400
    const badEmail = await monthEndPackRoute.POST(
      jsonReq('/api/reports/month-end-pack', 'POST', { periodEnd: '2026-03-31', emailTo: 'not-an-email' }),
    );
    expect(badEmail.status).toBe(400);

    // Valid email address with no SMTP configured -> clean 400 VALIDATION (never 500!)
    const unconfiguredEmail = await monthEndPackRoute.POST(
      jsonReq('/api/reports/month-end-pack', 'POST', { periodEnd: '2026-03-31', emailTo: 'cfo@example.com' }),
    );
    expect(unconfiguredEmail.status).toBe(400);

    // Malformed JSON -> 400
    const badJson = await monthEndPackRoute.POST(rawReq('/api/reports/month-end-pack', 'POST', '{bad'));
    expect(badJson.status).toBe(400);
  });
});
