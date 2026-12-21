// Gap audit F38-11: Transfers and Receipts had no screen test. Driven here in a browser window
// (test/transfersReceipts.dom.test.ts):
//  - Transfers: only balance-sheet accounts are offered, a transfer is recorded and then voided
//    after its question;
//  - Receipts: a photo is added, read, and shown ready to review; Remove asks first.
import * as React from 'react';
import TransfersPage from '@/app/transfers/page';
import ReceiptsPage from '@/app/receipts/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialogTitled = (title: string) => $$('[role="dialog"]').find((d) => textOf(d.querySelector('h2')) === title) ?? null;

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

domTest('Transfers: a transfer between two banks is recorded, then voided after its question', async () => {
  const transfers: Array<Record<string, unknown>> = [];
  const calls = stubFetch({
    'GET /api/transfers': () => transfers.filter((t) => !t.gone),
    'GET /api/accounts': [
      { id: 'chk', code: '1000', name: 'Checking', type: 'asset', subtype: 'bank' },
      { id: 'sav', code: '1010', name: 'Savings', type: 'asset', subtype: 'bank' },
      { id: 'ar', code: '1200', name: 'Accounts Receivable', type: 'asset', subtype: 'accounts_receivable' },
      { id: 'inc', code: '4000', name: 'Sales', type: 'income' },
    ],
    'POST /api/transfers': (call: FetchCall) => {
      const b = call.body as Record<string, unknown>;
      const t = { id: 'tr-1', ...b, date: `${b.date}T00:00:00.000Z`, postedEntryId: 'je-1', voidedAt: null, createdAt: '2026-12-01T00:00:00.000Z', currency: null, toCurrency: null };
      transfers.push(t);
      return t;
    },
    'DELETE /api/transfers/tr-1': () => {
      transfers[0].voidedAt = '2026-12-02T00:00:00.000Z';
      return { ok: true };
    },
  });
  await mount(
    <>
      <Toaster />
      <TransfersPage />
    </>,
  );
  await until(() => textOf().includes('No transfers yet'), 'the empty list');
  await click(button('New Transfer'), 'New Transfer');
  const box = await until(() => dialogTitled('New Transfer'), 'the transfer form');
  const offered = $$<HTMLOptionElement>('#tr-from option', box).map((o) => o.value).filter(Boolean);
  equal(JSON.stringify(offered), JSON.stringify(['chk', 'sav']), 'only the banks are offered, never A/R or income');

  await setValue($<HTMLSelectElement>('#tr-from', box), 'chk', 'From');
  await setValue($<HTMLSelectElement>('#tr-to', box), 'sav', 'To');
  await setValue($<HTMLInputElement>('#tr-amount', box), '500.00', 'Amount');
  await setValue($<HTMLInputElement>('#tr-memo', box), 'Monthly savings', 'Memo');
  await setValue($<HTMLInputElement>('#tr-date', box), '2026-12-01', 'Date');
  await click(button('Record Transfer', box), 'Record Transfer');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/transfers')?.body as Record<string, unknown> | undefined, 'the transfer is sent');
  equal(sent.fromAccountId, 'chk', 'from Checking');
  equal(sent.toAccountId, 'sav', 'to Savings');
  equal(sent.amount, '500.00', 'the amount');
  equal(sent.date, '2026-12-01', 'the date');
  equal(sent.memo, 'Monthly savings', 'the memo');
  check(!('toAmount' in sent) && !('exchangeRate' in sent), 'no currency fields between two home-currency banks');
  await until(() => textOf().includes('Transfer recorded.'), 'the transfer is recorded');
  await until(() => !dialogTitled('New Transfer'), 'the form closes');

  const row = () => $$('table tbody tr').find((r) => textOf(r).includes('Monthly savings')) ?? null;
  await until(() => row() && textOf(row()).includes('1000 — Checking') && textOf(row()).includes('1010 — Savings') && textOf(row()).includes('$500.00'), 'the transfer in the list');
  await click(button(/Void/, row()!), 'Void');
  const asked = await until(() => dialogTitled('Void transfer?'), 'the Void question');
  check(textOf(asked).includes('$500.00'), 'the question names the amount');
  equal(calls.filter((c) => c.method === 'DELETE').length, 0, 'nothing is voided before the answer');
  await click(button('Void', asked), 'confirm Void');
  await until(() => calls.some((c) => c.method === 'DELETE' && c.path === '/api/transfers/tr-1'), 'the transfer is voided');
  await until(() => row() && textOf(row()).includes('Void') && !button(/Edit/, row()!), 'the voided transfer can no longer be edited');
  await unmount();
});

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

domTest('Receipts: a photo is added and read; Remove asks before deleting', async () => {
  const receipt = (id: string, filename: string, status: string, extra: Record<string, unknown> = {}) => ({
    id,
    attachmentId: `att-${id}`,
    filename,
    mimeType: 'image/jpeg',
    source: 'desktop',
    status,
    method: null,
    message: null,
    vendorName: null,
    date: null,
    total: null,
    tax: null,
    txnType: null,
    txnId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  });
  const open: Array<Record<string, unknown>> = [];
  const calls = stubFetch({
    'GET /api/auth/me': null,
    'GET /api/receipts/settings': { visionProviderId: null, preferVision: false, dateOrder: 'mdy', visionModels: [], ocrAvailable: true },
    'GET /api/receipts': (call: FetchCall) => ({ receipts: call.path.includes('status=saved') ? [] : open }),
    'POST /api/receipts': () => {
      const r = receipt('rc-1', 'cafe.jpg', 'pending');
      open.push(r);
      return { receipt: r };
    },
    'POST /api/receipts/rc-1/extract': () => {
      Object.assign(open[0], { status: 'ready', vendorName: 'Corner Cafe', date: '2026-11-30', total: '12.40' });
      return { ok: true };
    },
    'DELETE /api/receipts/rc-1': () => {
      open.splice(0, 1);
      return { ok: true };
    },
  });
  await mount(
    <>
      <Toaster />
      <ReceiptsPage />
    </>,
  );
  await until(() => textOf().includes('No receipts waiting'), 'the empty inbox');

  const input = $<HTMLInputElement>('input[type="file"][aria-label="Choose receipt photos or PDFs"]');
  check(input, 'the file input');
  const dt = new DataTransfer();
  dt.items.add(new File(['jpeg bytes'], 'cafe.jpg', { type: 'image/jpeg' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));

  const upload = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/receipts'), 'the photo is uploaded');
  check(upload.body instanceof FormData && (upload.body.get('file') as File | null)?.name === 'cafe.jpg', 'the photo is sent as a file');
  await until(() => textOf().includes('Receipt added.'), 'the photo is added');
  await until(() => calls.some((c) => c.method === 'POST' && c.path === '/api/receipts/rc-1/extract'), 'the new receipt is read');
  const row = () => $$('table tbody tr').find((r) => textOf(r).includes('cafe.jpg')) ?? null;
  await until(() => row() && textOf(row()).includes('Corner Cafe') && textOf(row()).includes('$12.40') && textOf(row()).includes('Ready to review'), 'the receipt is shown ready to review', 6000);
  check(($('a[href="/receipts/rc-1"]', row()!) as HTMLAnchorElement | null) !== null, 'Review opens the receipt');

  await click($('[aria-label="Remove cafe.jpg"]'), 'Remove cafe.jpg');
  const asked = await until(() => dialogTitled('Remove this receipt?'), 'the Remove question');
  check(textOf(asked).includes('"cafe.jpg" will be deleted'), 'the question names the file');
  equal(calls.filter((c) => c.method === 'DELETE').length, 0, 'nothing is deleted before the answer');
  await click(button('Remove', asked), 'confirm Remove');
  await until(() => calls.some((c) => c.method === 'DELETE' && c.path === '/api/receipts/rc-1'), 'the receipt is removed');
  await until(() => textOf().includes('Receipt removed.') && textOf().includes('No receipts waiting'), 'the inbox is empty again');
  await unmount();
});

runDomTests();
