/**
 * Drag and drop a bill / invoice file (integration, real PGlite company file; the OCR and the AI
 * are fakes): the form is filled from the heuristics alone when no AI is set up, the company's AI
 * reads the text when it is, the vendor / customer / items are matched, a bill's lines get the
 * suggested account, nothing is saved, and the activity of the form is required.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { unionRoles, type RoleDefinition } from '@/lib/permissions/model';
import type { FetchLike } from '@/lib/ai/providers';
import type { ServiceContext } from './_base';
import { createVendor } from './vendors';
import { createCustomer } from './customers';
import { createItem } from './items';
import { updateSettings } from './aiSettings';
import { documentPrompt, readDocument, type ReadDocumentDeps } from './documentCapture';
import type { ReadResult } from './receipts';
import { makeTestCompany, type TestCompany } from './testkit.prefs';

let t: TestCompany;

const jpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(1)]);

const BILL_TEXT = `ACME OFFICE SUPPLY
42 Industrial Way Suite 3
Invoice No: A-10442
Invoice Date: 10/14/2026
Due Date: 11/13/2026
Terms: Net 30
Bill To: Doc Capture Co
Copy paper, 10 reams  2  45.00  90.00
Toner cartridge  1  120.50  120.50
Subtotal  210.50
Sales Tax  13.16
Total Due  $223.66`;

const INVOICE_TEXT = `Doc Capture Co
INVOICE
Invoice #: 2026-118
Date: 11/02/2026
Bill To:
Harbor Cafe
Terms: Due on receipt
3 Sourdough loaves  6.50  19.50
Catering setup  48.00
Subtotal  67.50
Tax  5.40
Total  72.90`;

/** The OCR stand-in: the text a photo "reads" as. */
const reader = (text: string): ReadDocumentDeps['readText'] =>
  vi.fn(async (): Promise<ReadResult> => ({ text, method: 'ocr', message: null }));

/** A fake Ollama server on this computer answering every chat with `content`. */
function ollama(content: string) {
  const calls: Array<{ url: string; body: any }> = [];
  const fetch: FetchLike = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:14b' }] }), { status: 200 });
    return new Response(JSON.stringify({ model: 'qwen2.5:14b', message: { role: 'assistant', content } }), { status: 200 });
  };
  return { fetch, calls };
}

function restricted(ctx: ServiceContext, permissions: RoleDefinition['permissions']): ServiceContext {
  const role = { key: 'custom-test', name: 'Test', description: '', permissions } as RoleDefinition;
  return { ...ctx, access: unionRoles([role]) };
}

let acmeId: string;
let harborId: string;
let sourdoughId: string;

describe('reading a dropped bill / invoice (integration)', () => {
  beforeAll(async () => {
    t = await makeTestCompany('doccapture');
    acmeId = (await createVendor(t.ctx, { displayName: 'Acme Office Supply', defaultExpenseAccountId: t.acct['6300'] })).id;
    harborId = (await createCustomer(t.ctx, { displayName: 'Harbor Cafe' } as never)).id;
    sourdoughId = (await createItem(t.ctx, { name: 'Sourdough loaves', type: 'non_inventory', salesPrice: '7.00', incomeAccountId: t.acct['4000'] })).id;
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it('with no AI set up, the heuristics fill the bill and match the vendor; nothing is saved', async () => {
    const billsBefore = await t.db.execute(sql`SELECT count(*)::int AS n FROM bills`);
    const r = await readDocument(t.ctx, { kind: 'bill', filename: 'acme.jpg', bytes: jpeg() }, { readText: reader(BILL_TEXT) });
    expect(r).toMatchObject({
      kind: 'bill',
      method: 'ocr',
      partyName: 'Acme Office Supply',
      match: { id: acmeId, name: 'Acme Office Supply' },
      number: 'A-10442',
      date: '2026-10-14',
      dueDate: '2026-11-13',
      terms: 'Net 30',
      total: '223.66',
      accountSource: 'vendor-default',
    });
    expect(r.ai.used).toBe(false);
    expect(r.ai.note).toMatch(/No AI is connected/);
    // The two rows plus a sales tax line: the bill totals what the vendor billed.
    expect(r.lines.map((l) => [l.description, l.amount, l.accountId])).toEqual([
      ['Copy paper, 10 reams', '90.00', t.acct['6300']],
      ['Toner cartridge', '120.50', t.acct['6300']],
      ['Sales tax', '13.16', t.acct['6300']],
    ]);
    const billsAfter = await t.db.execute(sql`SELECT count(*)::int AS n FROM bills`);
    expect((billsAfter as any).rows[0].n).toBe((billsBefore as any).rows[0].n);
  });

  it("with the company's AI set up, the AI reads the TEXT and its checked values win", async () => {
    await updateSettings(t.ctx, { providers: [{ kind: 'ollama', label: 'Here', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:14b', enabled: true }] });
    const m = ollama(
      JSON.stringify({
        partyName: 'Acme Office Supply, Inc.',
        number: 'A-10442',
        date: '2026-10-14',
        dueDate: '2026-11-13',
        terms: 'Net 30',
        subtotal: '210.50',
        tax: '13.16',
        total: '223.66',
        lines: [
          { description: 'Copy paper (10 reams)', quantity: '2', rate: '45.00', amount: '90.00' },
          { description: 'Toner cartridge, black', quantity: '1', rate: '120.50', amount: '120.50' },
        ],
      }),
    );
    try {
      const r = await readDocument(t.ctx, { kind: 'bill', filename: 'acme.jpg', bytes: jpeg() }, { readText: reader(BILL_TEXT), routerOpts: { deps: { fetch: m.fetch } } });
      expect(r.ai).toEqual({ used: true, locality: 'local', note: null });
      expect(r.match?.id).toBe(acmeId);
      expect(r.lines.map((l) => l.description)).toEqual(['Copy paper (10 reams)', 'Toner cartridge, black', 'Sales tax']);
      // Only the text went to the model (no image), with the bill instructions.
      const chat = m.calls.find((c) => c.url.endsWith('/api/chat'))!;
      const msgs = chat.body.messages as Array<{ content: string; images?: unknown }>;
      expect(msgs.some((x) => x.images)).toBe(false);
      expect(msgs.at(-1)!.content).toContain('This is a BILL');
      expect(msgs.at(-1)!.content).toContain('Invoice No: A-10442');
    } finally {
      await updateSettings(t.ctx, { providers: [] });
    }
  });

  it('an AI answer that is not valid JSON falls back to the heuristics', async () => {
    await updateSettings(t.ctx, { providers: [{ kind: 'ollama', label: 'Here', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:14b', enabled: true }] });
    const m = ollama('sorry, I cannot read that');
    try {
      const r = await readDocument(t.ctx, { kind: 'bill', filename: 'acme.jpg', bytes: jpeg() }, { readText: reader(BILL_TEXT), routerOpts: { deps: { fetch: m.fetch }, retries: 0 } });
      expect(r.ai.used).toBe(false);
      expect(r.ai.note).toBeTruthy();
      expect(r).toMatchObject({ number: 'A-10442', total: '223.66', match: { id: acmeId } });
    } finally {
      await updateSettings(t.ctx, { providers: [] });
    }
  });

  it('an invoice document: customer from "Bill to", items matched by name, the tax left to the invoice', async () => {
    const r = await readDocument(t.ctx, { kind: 'invoice', filename: 'order.jpg', bytes: jpeg() }, { readText: reader(INVOICE_TEXT) });
    expect(r).toMatchObject({ kind: 'invoice', partyName: 'Harbor Cafe', match: { id: harborId }, number: '2026-118', date: '2026-11-02', terms: 'Due on receipt' });
    expect(r.lines).toEqual([
      { description: 'Sourdough loaves', quantity: '3', rate: '6.5', amount: '19.50', accountId: null, itemId: sourdoughId, itemName: 'Sourdough loaves' },
      { description: 'Catering setup', quantity: null, rate: null, amount: '48.00', accountId: null, itemId: null, itemName: null },
    ]);
    expect(r.accountSource).toBe('none');
  });

  it('a name not on the list is answered for the person to pick or add', async () => {
    const r = await readDocument(t.ctx, { kind: 'bill', filename: 'x.jpg', bytes: jpeg() }, { readText: reader('ZEPHYR PLUMBING\nInvoice # 77\nTotal 50.00') });
    expect(r.match).toBeNull();
    expect(r.partyName).toBe('Zephyr Plumbing');
    expect(r.notes.join(' ')).toMatch(/not on your vendor list/);
    expect(r.lines).toEqual([{ description: '', quantity: null, rate: null, amount: '50.00', accountId: null, itemId: null, itemName: null }]);
  });

  it('an unreadable photo answers why, with nothing filled', async () => {
    const none: ReadDocumentDeps['readText'] = async () => ({ text: '', method: 'none', message: 'Offline text reading for photos is not installed on this computer. Type the details below.' });
    const r = await readDocument(t.ctx, { kind: 'bill', filename: 'x.jpg', bytes: jpeg() }, { readText: none });
    expect(r).toMatchObject({ method: 'none', partyName: null, total: null, lines: [], ai: { used: false } });
    expect(r.message).toMatch(/not installed/);
  });

  it('checks the file by its bytes and needs the form\'s own activity', async () => {
    await expect(
      readDocument(t.ctx, { kind: 'bill', filename: 'bill.pdf', bytes: new TextEncoder().encode('<html>hi</html>') }, { readText: reader('') }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    const salesOnly = restricted(t.ctx, { customers: ['view', 'create'] });
    await expect(readDocument(salesOnly, { kind: 'bill', bytes: jpeg() }, { readText: reader(BILL_TEXT) })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(readDocument(salesOnly, { kind: 'invoice', bytes: jpeg() }, { readText: reader(INVOICE_TEXT) })).resolves.toMatchObject({ kind: 'invoice' });
    const vendorsView = restricted(t.ctx, { vendors: ['view'] });
    await expect(readDocument(vendorsView, { kind: 'bill', bytes: jpeg() }, { readText: reader(BILL_TEXT) })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('the prompt names the party to read for each kind', () => {
    expect(documentPrompt('bill', 'x', 'Doc Co', 'mdy')).toMatch(/partyName is the VENDOR/);
    expect(documentPrompt('invoice', 'x', null, 'dmy')).toMatch(/partyName is the CUSTOMER[\s\S]*day\/month\/year/);
  });
});
