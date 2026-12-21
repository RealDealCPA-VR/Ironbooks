// Gap audit F35-02 (batch B059): "Warn if transactions are N days in the past / future" and "Beep
// when recording a transaction" never fired on Pay Sales Tax, Pay Liabilities, inventory
// adjustments and counts, Transfer Inventory or Build Assemblies, because their APIs were missing
// from lib/prefBehaviors.ts TRANSACTION_APIS. These run the real PreferenceBehaviors (the write
// hooks every screen's save goes through) and, for Pay Sales Tax, the real screen. Registered in
// test/gapfixB059.dom.test.ts.
import * as React from 'react';
import PreferenceBehaviors from '@/components/PreferenceBehaviors';
import PaySalesTaxPage from '@/app/sales-tax/page';
import { Toaster } from '@/components/ui';
import { api, ApiError, CANCELLED_CODE } from '@/lib/client';
import { todayISO } from '@/lib/dates';
import { refreshPreferences } from '@/lib/usePreferences';
import { $, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, unmount, until } from './kit';

const DATA_CHANGED_KEY = 'bka:dataChangedAt';
const LONG_AGO = '2015-03-02';

/** Answer window.confirm with `answer.value` (recording each question) until `restore` runs. */
function answerConfirm(initial: boolean) {
  const asked: string[] = [];
  const answer = { value: initial };
  const real = window.confirm;
  window.confirm = (message?: string) => {
    asked.push(String(message ?? ''));
    return answer.value;
  };
  return { asked, answer, restore: () => (window.confirm = real) };
}

/** Count the beeps: PreferenceBehaviors makes its tone with a new AudioContext each time. */
function countBeeps() {
  const w = window as unknown as { AudioContext: unknown };
  const real = w.AudioContext;
  const beeps = { count: 0 };
  w.AudioContext = class {
    currentTime = 0;
    destination = {};
    constructor() {
      beeps.count += 1;
    }
    createOscillator() {
      return { frequency: { value: 0 }, connect() {}, start() {}, stop() {}, onended: null };
    }
    createGain() {
      return { gain: { value: 0 }, connect() {} };
    }
    close() {
      return Promise.resolve();
    }
  };
  return { beeps, restore: () => (w.AudioContext = real) };
}

/** Set a controlled date input the way typing does (React hears the input event). */
function setDate(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

domTest('Pay Sales Tax: a check dated years ago asks first; No writes nothing, OK writes it and beeps', async () => {
  const calls = stubFetch({
    'GET /api/preferences': { company: {}, my: { beepOnRecord: true } },
    'GET /api/sales-tax/pay': {
      basis: 'accrual',
      frequency: 'quarterly',
      defaultDueThrough: '2026-09-30',
      dueThrough: '2026-09-30',
      rows: [
        { agencyId: 'ag1', agencyName: 'State Board of Equalization', payee: 'State Board of Equalization', owedThrough: '125.00', settledLater: '0.00', amountDue: '125.00' },
      ],
      totalDue: '125.00',
    },
    'GET /api/accounts': [{ id: 'b1', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' }],
    'GET /api/sales-tax/payments': { items: [] },
    'GET /api/check-numbers/next': { next: '1001' },
    'POST /api/sales-tax/pay': reply(201, {
      checks: [{ id: 'k1', date: LONG_AGO, payeeName: 'State Board of Equalization', amount: '125.00', reference: '1001', toPrint: false, memo: null, paymentAccountName: 'Checking', isVoid: false }],
      total: '125.00',
    }),
  });
  await refreshPreferences();
  localStorage.removeItem(DATA_CHANGED_KEY);
  const confirmStub = answerConfirm(false);
  const beepStub = countBeeps();
  try {
    await mount(
      <>
        <PreferenceBehaviors />
        <PaySalesTaxPage />
        <Toaster />
      </>,
    );
    const date = await until(() => $<HTMLInputElement>('#st-date'), 'the check date');
    setDate(date, LONG_AGO);
    await settle(50);
    await click(await until(() => $('input[aria-label="Pay State Board of Equalization"]'), 'the agency tick box'), 'tick the agency');
    const write = await until(() => button(/Write 1 check/), 'the Write button');
    const posts = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/sales-tax/pay');

    // No: nothing is written.
    await click(write, 'Write 1 check');
    await until(() => confirmStub.asked.length > 0, 'the date warning');
    check(/more than 90 days in the past/.test(confirmStub.asked[0]), `the question is about the date: ${confirmStub.asked[0]}`);
    await settle(100);
    equal(posts().length, 0, 'no check is written after No');
    equal(beepStub.beeps.count, 0, 'and nothing beeps');

    // OK: the check is written with that date, the save beeps and open reports hear about it.
    confirmStub.answer.value = true;
    await click(button(/Write 1 check/), 'Write 1 check again');
    await until(() => posts().length === 1, 'the check is written');
    check(String((posts()[0].body as { date?: string }).date).startsWith(LONG_AGO), 'with the date that was asked about');
    await until(() => beepStub.beeps.count === 1, 'the save beeps');
    check(localStorage.getItem(DATA_CHANGED_KEY), 'open reports are told the data changed');
  } finally {
    confirmStub.restore();
    beepStub.restore();
    await unmount();
  }
});

domTest('liability payments, inventory adjustments, counts, transfers and builds ask about the date and beep', async () => {
  const SAVES: Array<[string, Record<string, unknown>]> = [
    ['/api/pay-liabilities', { type: 'payroll', amount: '120.00', paymentAccountId: 'b1' }],
    ['/api/pay-liabilities/by-item', { paymentAccountId: 'b1', items: [{ name: 'Federal Withholding', amount: '50.00' }] }],
    ['/api/inventory-sites/adjust', { itemId: 'i1', quantityChange: '-2', unitCost: null }],
    ['/api/inventory', { action: 'adjust', itemId: 'i1', quantityChange: '-2' }],
    ['/api/inventory/value-adjust', { itemId: 'i1', newUnitCost: '4.00' }],
    ['/api/inventory/physical-count', { itemId: 'i1', countedQty: '7' }],
    ['/api/inventory/batch-count', { counts: [{ itemId: 'i1', countedQty: '7' }] }],
    ['/api/inventory-transfers', { fromSiteId: 's1', toSiteId: 's2', lines: [{ itemId: 'i1', quantity: '1' }] }],
    ['/api/assemblies/build', { assemblyItemId: 'a1', quantity: '1', action: 'build' }],
    ['/api/assemblies/pending', { assemblyItemId: 'a1', quantity: '1' }],
  ];
  const routes: Record<string, unknown> = { 'GET /api/preferences': { company: {}, my: { beepOnRecord: true } } };
  for (const [path] of SAVES) routes[`POST ${path}`] = reply(201, { ok: true });
  const calls = stubFetch(routes as Parameters<typeof stubFetch>[0]);
  await refreshPreferences();
  const confirmStub = answerConfirm(false);
  const beepStub = countBeeps();
  try {
    await mount(<PreferenceBehaviors />);
    await settle(100);
    for (const [path, body] of SAVES) {
      const sent = () => calls.filter((c) => c.method === 'POST' && c.path === path).length;
      // Dated years ago, answered No: the save is cancelled before anything is sent.
      confirmStub.asked.length = 0;
      confirmStub.answer.value = false;
      const err = await api.post(path, { ...body, date: LONG_AGO }).then(() => null, (e: unknown) => e);
      check(err instanceof ApiError && err.code === CANCELLED_CODE, `${path}: the save is cancelled`);
      equal(confirmStub.asked.length, 1, `${path}: one question`);
      check(/more than 90 days in the past/.test(confirmStub.asked[0]), `${path}: about the date`);
      equal(sent(), 0, `${path}: nothing sent after No`);

      // Dated today: no question, it saves, and it beeps.
      const before = beepStub.beeps.count;
      confirmStub.asked.length = 0;
      await api.post(path, { ...body, date: todayISO() });
      equal(confirmStub.asked.length, 0, `${path}: no question for today`);
      equal(sent(), 1, `${path}: sent`);
      equal(beepStub.beeps.count, before + 1, `${path}: the save beeps`);
    }
  } finally {
    confirmStub.restore();
    beepStub.restore();
    await unmount();
  }
});

void runDomTests();
