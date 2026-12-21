/**
 * Record locking for bank feed lines and reconciliations (drizzle/0101, gap F54-06).
 *
 *  - The bank-feed routes (categorize, match, unmatch, exclude) and the reconciliation routes
 *    (PATCH and DELETE /api/reconciliations/[id]) take the version the caller last read as the
 *    x-expected-updated-at header: a stale one is a 409 and changes nothing, the current one works
 *    and answers the new version. Without the header everything works as before.
 *  - The agent's banking actions carry the version to the door (OperationInput.expectedUpdatedAt),
 *    never in the body the routes check.
 *  - The connector's banking tools take expected_updated_at, and their reads give updated_at.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  headers: new Map<string, string>(),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (n: string) => (h.cookies.has(n) ? { name: n, value: h.cookies.get(n)! } : undefined),
  }),
  headers: async () => new Headers([...h.headers.entries()]),
}));

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B301-bank-versions');
process.env.BKA_DATA_DIR = TEST_DIR;
process.env.BKA_AUTH_SECRET = 'gf-b301-bank-versions-secret';

import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, bankAccounts, bankTransactions, journalEntries, journalEntryLines, reconciliations, users } from '@/lib/db/schema';
import { createSessionToken, hashPassword, SESSION_COOKIE } from '@/lib/auth';
import { COMPANY_COOKIE } from '@/lib/context';
import { ROUTE_METHOD_HEADER, ROUTE_PATH_HEADER } from '@/lib/permissions/routes';
import { EXPECTED_VERSION_HEADER } from './concurrency';
import { createCompany } from './company';
import { POST as reconPOST } from '@/app/api/reconciliations/route';
import { DELETE as reconDELETE, GET as reconGET, PATCH as reconPATCH } from '@/app/api/reconciliations/[id]/route';
import { POST as categorizePOST } from '@/app/api/bank-transactions/categorize/route';
import { POST as excludePOST } from '@/app/api/bank-transactions/exclude/route';
import { POST as unmatchPOST } from '@/app/api/bank-transactions/unmatch/route';
import { actionRequest } from '@/lib/agent/actions';
import { AGENT_BANKING_ACTIONS } from '@/lib/agent/banking';
import { BANKING_READ_TOOLS, BANKING_WRITE_TOOLS } from '../../mcp/banking-tools.mjs';
import { IronbooksError } from '../../mcp/client.mjs';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

let db: DB;
let owner: string;
let companyId: string;
const acct: Record<string, string> = {};
let checking: string;

function as(method: string, routePath: string) {
  h.headers.clear();
  h.headers.set(ROUTE_PATH_HEADER, routePath);
  h.headers.set(ROUTE_METHOD_HEADER, method);
  h.cookies.clear();
  h.cookies.set(SESSION_COOKIE, createSessionToken(owner));
  h.cookies.set(COMPANY_COOKIE, companyId);
}
function req(method: string, url: string, body?: unknown, version?: string) {
  return new NextRequest(`http://127.0.0.1${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...(version ? { [EXPECTED_VERSION_HEADER]: version } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function feedLine(description: string, amount: string): Promise<{ id: string; version: string }> {
  const [row] = await db
    .insert(bankTransactions)
    .values({ companyId, bankAccountId: checking, date: new Date('2026-03-05T00:00:00Z'), description, amount })
    .returning();
  return { id: row.id, version: row.updatedAt.toISOString() };
}
async function lineNow(id: string) {
  const [row] = await db.select().from(bankTransactions).where(eq(bankTransactions.id, id));
  return row;
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@gf-b301.local', name: 'Owner', passwordHash: await hashPassword('pass12345') }).returning();
  owner = u.id;
  companyId = (await createCompany(db, { name: 'Bank Versions Co', ownerId: owner })).id;
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, companyId))) acct[r.code] = r.id;
  checking = (await db.insert(bankAccounts).values({ companyId, accountId: acct['1000'], bankName: 'First', accountNumber: '1111' }).returning())[0].id;
}, 120000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('bank feed lines carry a version the routes check', () => {
  it('a stale version is refused with 409 and changes nothing; the current one works and answers the next version', async () => {
    const line = await feedLine('COFFEE SHOP', '-12.50');
    // Someone sets the line aside, so the version the agent read is stale.
    as('POST', '/api/bank-transactions/exclude');
    const first = await excludePOST(req('POST', '/api/bank-transactions/exclude', { bankTransactionId: line.id }));
    expect(first.status).toBe(200);
    const excluded = await first.json();
    expect(excluded.excluded).toBe(true);
    expect(new Date(excluded.updatedAt).getTime()).toBeGreaterThan(new Date(line.version).getTime());

    // Putting it back with the version read before that is refused, and the line stays aside.
    const stale = await excludePOST(req('POST', '/api/bank-transactions/exclude', { bankTransactionId: line.id, restore: true }, line.version));
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe('CONFLICT');
    expect((await lineNow(line.id)).excluded).toBe(true);

    // With the version the first answer gave, it works.
    const ok = await excludePOST(req('POST', '/api/bank-transactions/exclude', { bankTransactionId: line.id, restore: true }, excluded.updatedAt));
    expect(ok.status).toBe(200);
    const restored = await ok.json();
    expect(restored.excluded).toBe(false);
    expect(new Date(restored.updatedAt).getTime()).toBeGreaterThan(new Date(excluded.updatedAt).getTime());
    expect((await lineNow(line.id)).updatedAt.toISOString()).toBe(new Date(restored.updatedAt).toISOString());
  });

  it('categorize with a stale version posts nothing; with the current one it posts, and unmatch checks the version too', async () => {
    const line = await feedLine('OFFICE DEPOT', '-40.00');
    const entriesBefore = (await db.select().from(journalEntries).where(eq(journalEntries.companyId, companyId))).length;
    // The line changes after it was read (someone set it aside and put it back).
    await db.update(bankTransactions).set({ payee: 'Office Depot' }).where(eq(bankTransactions.id, line.id));
    as('POST', '/api/bank-transactions/categorize');
    const stale = await categorizePOST(
      req('POST', '/api/bank-transactions/categorize', { bankTransactionId: line.id, accountId: acct['6100'] ?? acct['6000'] }, line.version),
    );
    expect(stale.status).toBe(409);
    expect((await lineNow(line.id)).matched).toBe(false);
    expect((await db.select().from(journalEntries).where(eq(journalEntries.companyId, companyId))).length).toBe(entriesBefore);

    const current = (await lineNow(line.id)).updatedAt.toISOString();
    const ok = await categorizePOST(
      req('POST', '/api/bank-transactions/categorize', { bankTransactionId: line.id, accountId: acct['6100'] ?? acct['6000'] }, current),
    );
    expect(ok.status).toBe(200);
    const posted = await ok.json();
    expect(posted.transaction.matched).toBe(true);
    expect(posted.entry.id).toBeTruthy();
    expect(new Date(posted.transaction.updatedAt).getTime()).toBeGreaterThan(new Date(current).getTime());

    // Undoing it with the version from before the categorize is refused; the entry stays posted.
    as('POST', '/api/bank-transactions/unmatch');
    const staleUndo = await unmatchPOST(req('POST', '/api/bank-transactions/unmatch', { bankTransactionId: line.id }, current));
    expect(staleUndo.status).toBe(409);
    const [entry] = await db.select().from(journalEntries).where(and(eq(journalEntries.id, posted.entry.id), eq(journalEntries.companyId, companyId)));
    expect(entry.status).toBe('posted');
    const undo = await unmatchPOST(req('POST', '/api/bank-transactions/unmatch', { bankTransactionId: line.id }, posted.transaction.updatedAt));
    expect(undo.status).toBe(200);
    expect((await undo.json()).matched).toBe(false);
  });

  it('without a version the routes work as before', async () => {
    const line = await feedLine('DUPLICATE', '-1.00');
    as('POST', '/api/bank-transactions/exclude');
    const res = await excludePOST(req('POST', '/api/bank-transactions/exclude', { bankTransactionId: line.id }));
    expect(res.status).toBe(200);
    expect((await lineNow(line.id)).excluded).toBe(true);
  });
});

describe('reconciliations carry a version the routes check', () => {
  it('GET answers the version; PATCH and DELETE with a stale one are refused and change nothing', async () => {
    as('POST', '/api/reconciliations');
    const started = await reconPOST(req('POST', '/api/reconciliations', { bankAccountId: checking, statementDate: '2026-03-31', statementBalance: '100.00' }));
    expect(started.status).toBe(201);
    const recon = await started.json();

    as('GET', '/api/reconciliations/[id]');
    const read = await (await reconGET(req('GET', `/api/reconciliations/${recon.id}`), params(recon.id))).json();
    expect(typeof read.updatedAt).toBe('string');
    const v1 = read.updatedAt as string;

    // A person corrects the balance (no version sent: their window sends none).
    as('PATCH', '/api/reconciliations/[id]');
    const fix = await reconPATCH(req('PATCH', `/api/reconciliations/${recon.id}`, { action: 'updateStatement', statementBalance: '120.00' }), params(recon.id));
    expect(fix.status).toBe(200);
    const afterFix = await fix.json();
    expect(afterFix.statementBalance).toBe('120.00');
    expect(new Date(afterFix.updatedAt).getTime()).toBeGreaterThan(new Date(v1).getTime());

    // The agent, working from what it read before, is refused, and the balance stays.
    const stale = await reconPATCH(req('PATCH', `/api/reconciliations/${recon.id}`, { action: 'updateStatement', statementBalance: '90.00' }, v1), params(recon.id));
    expect(stale.status).toBe(409);
    const [row] = await db.select().from(reconciliations).where(eq(reconciliations.id, recon.id));
    expect(row.statementBalance).toBe('120.00');

    // With the current version it works, and the answer carries the next version.
    const ok = await reconPATCH(req('PATCH', `/api/reconciliations/${recon.id}`, { action: 'updateStatement', statementBalance: '90.00' }, afterFix.updatedAt), params(recon.id));
    expect(ok.status).toBe(200);
    const afterOk = await ok.json();
    expect(afterOk.statementBalance).toBe('90.00');
    expect(new Date(afterOk.updatedAt).getTime()).toBeGreaterThan(new Date(afterFix.updatedAt).getTime());

    // Cancelling with a stale version keeps the reconciliation; with the current one it goes.
    as('DELETE', '/api/reconciliations/[id]');
    const staleCancel = await reconDELETE(req('DELETE', `/api/reconciliations/${recon.id}`, undefined, afterFix.updatedAt), params(recon.id));
    expect(staleCancel.status).toBe(409);
    expect((await db.select().from(reconciliations).where(eq(reconciliations.id, recon.id))).length).toBe(1);
    const cancel = await reconDELETE(req('DELETE', `/api/reconciliations/${recon.id}`, undefined, afterOk.updatedAt), params(recon.id));
    expect(cancel.status).toBe(200);
    expect((await db.select().from(reconciliations).where(eq(reconciliations.id, recon.id))).length).toBe(0);
  });

  it('a person ticking items (no version sent) moves the version, so a cancel from an older read is refused', async () => {
    // A check on the account, entered from the feed, gives a line to tick.
    const line = await feedLine('HARDWARE STORE', '-15.00');
    as('POST', '/api/bank-transactions/categorize');
    const posted = await (await categorizePOST(req('POST', '/api/bank-transactions/categorize', { bankTransactionId: line.id, accountId: acct['6100'] ?? acct['6000'] }))).json();
    const [bankSide] = await db
      .select({ id: journalEntryLines.id })
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, posted.entry.id), eq(journalEntryLines.accountId, acct['1000'])));

    as('POST', '/api/reconciliations');
    const recon = await (await reconPOST(req('POST', '/api/reconciliations', { bankAccountId: checking, statementDate: '2026-03-31', statementBalance: '100.00' }))).json();
    as('GET', '/api/reconciliations/[id]');
    const v1 = (await (await reconGET(req('GET', `/api/reconciliations/${recon.id}`), params(recon.id))).json()).updatedAt as string;

    // The person ticks the line in the Reconcile window, which sends no version.
    as('PATCH', '/api/reconciliations/[id]');
    const ticked = await reconPATCH(req('PATCH', `/api/reconciliations/${recon.id}`, { action: 'setClearedMany', journalEntryLineIds: [bankSide.id], isCleared: true }), params(recon.id));
    expect(ticked.status).toBe(200);
    const afterTick = await ticked.json();
    expect(new Date(afterTick.updatedAt).getTime()).toBeGreaterThan(new Date(v1).getTime());
    // One tick at a time moves it too.
    const untick = await reconPATCH(req('PATCH', `/api/reconciliations/${recon.id}`, { action: 'toggleCleared', journalEntryLineId: bankSide.id, isCleared: false }), params(recon.id));
    const afterUntick = await untick.json();
    expect(new Date(afterUntick.updatedAt).getTime()).toBeGreaterThan(new Date(afterTick.updatedAt).getTime());

    // The agent, cancelling from what it read before the ticks, is refused and the session stays.
    as('DELETE', '/api/reconciliations/[id]');
    const stale = await reconDELETE(req('DELETE', `/api/reconciliations/${recon.id}`, undefined, v1), params(recon.id));
    expect(stale.status).toBe(409);
    expect((await db.select().from(reconciliations).where(eq(reconciliations.id, recon.id))).length).toBe(1);
    const cancel = await reconDELETE(req('DELETE', `/api/reconciliations/${recon.id}`, undefined, afterUntick.updatedAt), params(recon.id));
    expect(cancel.status).toBe(200);
  });
});

describe('the agent side sends the version', () => {
  const V = '2026-03-08T14:05:09.123Z';
  const ID = '11111111-1111-4111-8111-111111111111';
  const action = (name: string) => AGENT_BANKING_ACTIONS.find((a) => a.name === name)!;

  it('each banking action that changes one line or reconciliation takes expectedUpdatedAt and sends it to the door, not in the body', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['categorize_bank_line', { bankTransactionId: ID, accountId: ID }],
      ['match_bank_line', { bankTransactionId: ID, journalEntryId: ID }],
      ['unmatch_bank_line', { bankTransactionId: ID }],
      ['exclude_bank_line', { bankTransactionId: ID }],
      ['set_cleared', { reconciliationId: ID, journalEntryLineIds: [ID], isCleared: true }],
      ['update_reconciliation_statement', { reconciliationId: ID, statementBalance: '1.00' }],
      ['add_statement_adjustments', { reconciliationId: ID, serviceCharge: { amount: '5.00', accountId: ID } }],
      ['finish_reconciliation', { reconciliationId: ID }],
      ['cancel_reconciliation', { reconciliationId: ID }],
    ];
    for (const [name, input] of cases) {
      const a = action(name);
      const parsed = a.schema.parse({ ...input, expectedUpdatedAt: V });
      const request = actionRequest(a, parsed) as Any;
      expect(request.expectedUpdatedAt, name).toBe(V);
      expect(JSON.stringify(request.body ?? {}), name).not.toContain('expectedUpdatedAt');
      // Without one, nothing is sent.
      expect((actionRequest(a, a.schema.parse(input)) as Any).expectedUpdatedAt, name).toBeUndefined();
      // A version that is not a time is refused before anything is sent.
      expect(a.schema.safeParse({ ...input, expectedUpdatedAt: 'yesterday' }).success, name).toBe(false);
    }
  });

  it('the connector tools take expected_updated_at, pass it on, and explain a 409', async () => {
    const sent: Any[] = [];
    const client = { async act(r: Any) { sent.push(r); return { action: r.action, outcome: 'dry_run' }; }, async get() { throw new Error('no read here'); } };
    const tool = (name: string) => (BANKING_WRITE_TOOLS as Any[]).find((t) => t.name === name);
    const args: Record<string, Record<string, unknown>> = {
      categorize_bank_line: { bank_transaction_id: ID, account_id: ID },
      match_bank_line: { bank_transaction_id: ID, journal_entry_id: ID },
      unmatch_bank_line: { bank_transaction_id: ID },
      exclude_bank_line: { bank_transaction_id: ID },
      mark_cleared: { reconciliation_id: ID, line_ids: [ID] },
      update_reconciliation_statement: { reconciliation_id: ID, statement_balance: '1.00' },
      add_statement_adjustments: { reconciliation_id: ID, service_charge: '5.00', service_charge_account_id: ID },
      finish_reconciliation: { reconciliation_id: ID },
      cancel_reconciliation: { reconciliation_id: ID },
    };
    for (const [name, a] of Object.entries(args)) {
      const t = tool(name);
      expect(t.inputSchema.properties.expected_updated_at, name).toBeDefined();
      await t.handler({ ...a, expected_updated_at: V, dry_run: true }, client);
      const last = sent[sent.length - 1];
      expect(last.input.expectedUpdatedAt, name).toBe(V);
      // The action accepts what the tool sends.
      expect(action(last.action).schema.safeParse(last.input).success, name).toBe(true);
    }
    const conflict = { async act() { throw new IronbooksError('This record was changed by Dana at Mar 8, 2026. Reload to see the latest.', { status: 409, code: 'CONFLICT' }); } };
    await expect(tool('finish_reconciliation').handler({ reconciliation_id: ID, expected_updated_at: V, request_id: 'finish-1' }, conflict)).rejects.toThrow(/get_reconciliation/);
  });

  it('the reads give the version to send back', async () => {
    const read = (name: string) => (BANKING_READ_TOOLS as Any[]).find((t) => t.name === name);
    const feed = await read('get_bank_feed').handler({ bank_account_id: ID, show: 'excluded' }, {
      async get() { return [{ id: ID, date: '2026-03-05', description: 'X', amount: '-1.00', excluded: true, matched: false, updatedAt: V }]; },
    });
    expect(feed.lines[0].updated_at).toBe(V);
    const recon = await read('get_reconciliation').handler({ reconciliation_id: ID }, {
      async get(p: string) { return p.endsWith('/clearable') ? [] : { statementBalance: '1.00', clearedBalance: '1.00', difference: '0.00', updatedAt: V }; },
    });
    expect(recon.updated_at).toBe(V);
  });
});
