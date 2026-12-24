// Browser DOM regression suite for Wave 1 Web Connect, Bank Review, and Return-to-Register fixes:
//  - WIP-1: multi-account statement picker switches Bank Account to suggestedBankAccountId; changing
//    Bank Account resets statementIndex on the next preview request.
//  - WIP-7: RecordChangesPrompt, ConfirmDialog, and nested Modals never show "Back to Register",
//    and Modal's Back to Register routes through navigateGuarded (respecting LeaveGuard).
//  - WIP-8: dropping a bank file + receipt together navigates via navigateGuarded (blocked when
//    LeaveGuard prevents default) AND still uploads the receipt + reports extra bank files.
//  - WIP-9: Banking reacts to ?webconnect= changes when already mounted.
//  - WIP-13: Banking and ImportHistoryModal negate credit-card feed balances and use account currency.
//  - S1-1 & WIP-16: Bank Review "Accept selected" and "Accept all high-confidence" forward typed
//    vendorId, memo, and reference.
import * as React from 'react';
import BankingPage from '@/app/banking/page';
import BankReviewPage from '@/app/bank-review/page';
import { ImportHistoryModal } from '@/components/ImportHistory';
import ReceiptDropZone, { WEB_CONNECT_DROP_KEY } from '@/components/ReceiptDropZone';
import { Button, ConfirmDialog, Modal, RecordChangesPrompt, Toaster } from '@/components/ui';
import { NAVIGATE_REQUEST_EVENT } from '@/lib/shortcuts';
import { setTestPathname } from './stubs/next-navigation';
import {
  $,
  $$,
  button,
  check,
  click,
  domTest,
  equal,
  mount,
  runDomTests,
  settle,
  stubFetch,
  textOf,
  unmount,
  until,
  type FetchCall,
} from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const BA_CHK = '11111111-1111-4111-8111-111111111111';
const BA_CC = '22222222-2222-4222-8222-222222222222';
const GL_CHK = '33333333-3333-4333-8333-333333333333';
const GL_CC = '44444444-4444-4444-8444-444444444444';
const GL_FUEL = '55555555-5555-4555-8555-555555555555';
const VENDOR_ID = '66666666-6666-4666-8666-666666666666';
const TXN_1 = '77777777-7777-4777-8777-777777777777';
const TXN_2 = '88888888-8888-4888-8888-888888888888';

domTest('WIP-1 & WIP-13: Banking negates card balances with currency, switches account on statement pick, and resets index on account change', async () => {
  setTestPathname('/banking');
  window.history.replaceState(null, '', '/banking');

  const previewCalls: Array<Record<string, unknown>> = [];
  stubFetch({
    'GET /api/bank-accounts': [
      {
        id: BA_CHK,
        accountId: GL_CHK,
        bankName: 'Chase Checking',
        accountNumber: '••••4444',
        glAccountName: 'Checking',
        glAccountCode: '1000',
        glAccountType: 'asset',
        glAccountSubtype: 'checking',
        currency: 'EUR',
        balance: '1000.00',
        lastFeedBalance: '1200.00',
        lastFeedBalanceDate: '2026-04-30T00:00:00.000Z',
        lastReconciledDate: null,
        lastReconciledBalance: null,
      },
      {
        id: BA_CC,
        accountId: GL_CC,
        bankName: 'Business Visa',
        accountNumber: '••••8888',
        glAccountName: 'Visa Card',
        glAccountCode: '2100',
        glAccountType: 'liability',
        glAccountSubtype: 'credit_card',
        currency: null,
        balance: '1245.67',
        lastFeedBalance: '-1245.67',
        lastFeedBalanceDate: '2026-04-30T00:00:00.000Z',
        lastReconciledDate: null,
        lastReconciledBalance: null,
      },
    ],
    'GET /api/rules': [],
    'GET /api/accounts': [
      { id: GL_CHK, code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', currency: 'EUR' },
      { id: GL_CC, code: '2100', name: 'Visa Card', type: 'liability', subtype: 'credit_card', currency: null },
    ],
    'GET /api/currencies': [
      { code: 'USD', name: 'US Dollar', isBase: true },
      { code: 'EUR', name: 'Euro', isBase: false },
    ],
    'GET /api/preferences': { company: { multiCurrencyEnabled: true }, my: {} },
    'GET /api/bank-transactions': [],
    'POST /api/import/ofx-preview': (call: FetchCall) => {
      const b = (call.body ?? {}) as Record<string, unknown>;
      previewCalls.push(b);
      const selected = typeof b.statementIndex === 'number' ? b.statementIndex : b.bankAccountId === BA_CC ? 1 : 0;
      return {
        fileType: 'qbo',
        statements: [
          {
            index: 0,
            kind: 'bank',
            acctIdMasked: '••••4444',
            acctType: 'CHECKING',
            currency: 'EUR',
            fiOrg: 'CHASE',
            dtStart: '2026-04-01',
            dtEnd: '2026-04-30',
            ledgerBalance: '1200.00',
            ledgerBalanceDate: '2026-04-30',
            availableBalance: null,
            availableBalanceDate: null,
            transactionCount: 1,
            suggestedBankAccountId: BA_CHK,
          },
          {
            index: 1,
            kind: 'credit_card',
            acctIdMasked: '••••8888',
            acctType: 'CREDITCARD',
            currency: 'USD',
            fiOrg: 'CHASE',
            dtStart: '2026-04-01',
            dtEnd: '2026-04-30',
            ledgerBalance: '-1245.67',
            ledgerBalanceDate: '2026-04-30',
            availableBalance: null,
            availableBalanceDate: null,
            transactionCount: 1,
            suggestedBankAccountId: BA_CC,
          },
        ],
        selectedStatementIndex: selected,
        suggestedBankAccountId: selected === 1 ? BA_CC : BA_CHK,
        parsedCount: 1,
        duplicateCount: 0,
        newCount: 1,
        dateMin: '2026-04-01',
        dateMax: '2026-04-30',
        suggestedFlipSign: false,
        warnings: [],
        sampleRows: [{ date: '2026-04-10', description: 'Sample', amount: '-10.00', isDuplicate: false }],
      };
    },
  });

  await mount(
    <>
      <Toaster />
      <BankingPage />
    </>,
  );

  await until(() => textOf().includes('Business Visa'), 'bank accounts load');
  const tableText = textOf($('table'));
  // WIP-13: Checking shows EUR symbol; Business Visa (-1245.67 raw) shows +$1,245.67 (not -$1,245.67).
  check(tableText.includes('€1,200.00'), `EUR feed balance formatted with euro sign (got: ${tableText})`);
  check(tableText.includes('$1,245.67') && !tableText.includes('-$1,245.67'), 'credit card feed balance is negated to positive owed');

  // Paste multi-account QBO content and wait for preview.
  const ta = $<HTMLTextAreaElement>('#import-content');
  check(ta, 'import content textarea');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, '<OFX>multi</OFX>');
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.dispatchEvent(new Event('change', { bubbles: true }));

  const picker = await until(() => $<HTMLSelectElement>('#ofx-statement-picker'), 'multi-account statement picker renders');
  equal($<HTMLSelectElement>('#import-bank-account')?.value, BA_CHK, 'starts on Checking');

  // WIP-1: Picking statement #2 (Credit Card) auto-switches Bank Account to Business Visa.
  await setValue(picker, '1', 'statement picker');
  await until(() => $<HTMLSelectElement>('#import-bank-account')?.value === BA_CC, 'Bank Account auto-switched to Business Visa');
  // Preview card also displays credit card ending balance negated to $1,245.67.
  await until(() => textOf($('[data-webconnect-preview]')).includes('$1,245.67'), 'preview negates CC ledgerBalance');
  check(!textOf($('[data-webconnect-preview]')).includes('-$1,245.67'), 'preview does not show negative owed CC balance');

  // WIP-1: Changing Bank Account back to Checking resets statementIndex (undefined in next preview call).
  const beforeCount = previewCalls.length;
  await setValue($<HTMLSelectElement>('#import-bank-account'), BA_CHK, 'bank account select');
  await until(() => previewCalls.length > beforeCount, 'preview re-runs after account change');
  const lastPreview = previewCalls[previewCalls.length - 1];
  equal(lastPreview.bankAccountId, BA_CHK, 'preview targets Checking');
  check(!('statementIndex' in lastPreview), `statementIndex was reset on account change (got ${JSON.stringify(lastPreview)})`);
  await unmount();
});

domTest('WIP-13 & WIP-6: ImportHistoryModal negates card balances with currency and respects balanceHidden', async () => {
  stubFetch({
    'GET /api/import/history': {
      imports: [
        {
          id: 'imp-cc',
          filename: 'visa-eur.qbo',
          fileType: 'qbo',
          status: 'completed',
          total: 2,
          imported: 2,
          duplicates: 0,
          failed: 0,
          fileError: null,
          errorRows: [],
          importedBy: 'Tester',
          createdAt: '2026-04-30T10:00:00.000Z',
          completedAt: '2026-04-30T10:00:01.000Z',
          ledgerBalance: '-320.50',
          ledgerBalanceDate: '2026-04-30',
          matchedCount: 0,
          unmatchedCount: 2,
          canUndo: true,
          bankAccount: {
            id: BA_CC,
            bankName: 'Euro Visa',
            accountName: 'Euro Card',
            glAccountType: 'liability',
            glAccountSubtype: 'credit_card',
            currency: 'EUR',
          },
        },
        {
          id: 'imp-hidden',
          filename: 'hidden.qbo',
          fileType: 'qbo',
          status: 'completed',
          total: 1,
          imported: 1,
          duplicates: 0,
          failed: 0,
          fileError: null,
          errorRows: [],
          importedBy: 'Tester',
          createdAt: '2026-04-29T10:00:00.000Z',
          completedAt: '2026-04-29T10:00:01.000Z',
          ledgerBalance: null,
          ledgerBalanceDate: '2026-04-29',
          balanceHidden: true,
          matchedCount: 0,
          unmatchedCount: 1,
          canUndo: true,
          bankAccount: { id: BA_CHK, bankName: 'Chase', accountName: 'Checking' },
        },
      ],
    },
  });

  await mount(<ImportHistoryModal open onClose={() => {}} />);
  await until(() => textOf().includes('visa-eur.qbo'), 'history loads');
  const txt = textOf();
  check(txt.includes('Bank balance: €320.50'), `card balance negated with EUR (got: ${txt})`);
  check(txt.includes('Bank balance: Hidden'), 'hidden balance shows Hidden');
  await unmount();
});

domTest('WIP-7: ConfirmDialog, RecordChangesPrompt, and nested Modal hide Back to Register; top Modal uses navigateGuarded', async () => {
  window.__nav.pushes = [];
  setTestPathname('/deposits');
  window.history.replaceState(null, '', `/deposits?back=${encodeURIComponent('/registers/1111')}`);

  let closed = false;
  function Harness() {
    const [open, setOpen] = React.useState(true);
    const [confirmOpen, setConfirmOpen] = React.useState(true);
    const [promptOpen, setPromptOpen] = React.useState(true);
    const [nestedOpen, setNestedOpen] = React.useState(true);
    return (
      <>
        <Modal
          open={open}
          onClose={() => {
            closed = true;
            setOpen(false);
          }}
          title="Outer Edit Modal"
        >
          <p>Outer body</p>
          <Modal open={nestedOpen} onClose={() => setNestedOpen(false)} title="Nested Quick Add">
            <p>Nested body</p>
          </Modal>
        </Modal>
        <ConfirmDialog
          open={confirmOpen}
          title="Confirm Something"
          message="Are you sure?"
          onConfirm={() => setConfirmOpen(false)}
          onClose={() => setConfirmOpen(false)}
        />
        <RecordChangesPrompt
          open={promptOpen}
          what="Edit Deposit"
          onYes={() => setPromptOpen(false)}
          onNo={() => setPromptOpen(false)}
          onCancel={() => setPromptOpen(false)}
        />
      </>
    );
  }

  await mount(<Harness />);
  const dialogs = $$('[role="dialog"]');
  const byTitle = (t: string) => dialogs.find((d) => textOf($('h2', d)) === t)!;
  const outer = byTitle('Outer Edit Modal');
  const nested = byTitle('Nested Quick Add');
  const confirm = byTitle('Confirm Something');
  const prompt = byTitle('Record your changes?');

  check(Boolean(outer && nested && confirm && prompt), 'all four dialogs mounted');
  check(Boolean($('[data-return-link]', outer)), 'top-level Modal shows Back to Register');
  check(!$('[data-return-link]', nested), 'nested Modal never shows Back to Register');
  check(!$('[data-return-link]', confirm), 'ConfirmDialog never shows Back to Register');
  check(!$('[data-return-link]', prompt), 'RecordChangesPrompt never shows Back to Register');

  // Intercept navigateGuarded to prove attemptReturn routes through LeaveGuard instead of raw router.push.
  const navEvents: string[] = [];
  const guardListener = (e: Event) => {
    const detail = (e as CustomEvent<{ href?: string }>).detail;
    if (detail?.href) navEvents.push(detail.href);
    e.preventDefault();
  };
  window.addEventListener(NAVIGATE_REQUEST_EVENT, guardListener);
  try {
    await click($('[data-return-link]', outer), 'Back to Register');
    await until(() => navEvents.includes('/registers/1111'), 'attemptReturn dispatched navigateGuarded');
    check(closed, 'modal closed before guarded navigation');
    equal(window.__nav.pushes.length, 0, 'raw router.push did NOT bypass LeaveGuard when prevented');
  } finally {
    window.removeEventListener(NAVIGATE_REQUEST_EVENT, guardListener);
  }
  await unmount();
});

domTest('WIP-8: ReceiptDropZone uses navigateGuarded on bank-file drop and uploads co-dropped receipts', async () => {
  window.__nav.pushes = [];
  sessionStorage.removeItem(WEB_CONNECT_DROP_KEY);
  const calls = stubFetch({
    'POST /api/receipts': { receipt: { id: 'rcpt-1', filename: 'lunch.png', status: 'ready' } },
  });

  const navRequests: string[] = [];
  const blockNav = (e: Event) => {
    const detail = (e as CustomEvent<{ href?: string }>).detail;
    if (detail?.href) navRequests.push(detail.href);
    e.preventDefault(); // simulates LeaveGuard stopping navigation on an unsaved form
  };
  window.addEventListener(NAVIGATE_REQUEST_EVENT, blockNav);

  try {
    await mount(<ReceiptDropZone enabled />);
    const dt = new DataTransfer();
    dt.items.add(new File(['<OFX></OFX>'], 'march.qbo', { type: 'application/octet-stream' }));
    dt.items.add(new File(['<OFX></OFX>'], 'april.qbo', { type: 'application/octet-stream' }));
    dt.items.add(new File(['img'], 'lunch.png', { type: 'image/png' }));
    window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));

    await until(() => navRequests.some((h) => h.startsWith('/banking?webconnect=')), 'dispatched navigateGuarded to /banking');
    equal(window.__nav.pushes.length, 0, 'blocked by LeaveGuard (did not call raw router.push)');
    // The co-dropped receipt WAS uploaded, and the second QBO was reported rather than silently ignored.
    equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/receipts').length, 1, 'co-dropped receipt uploaded');
    await until(() => textOf().includes('Receipt added to your inbox'), 'receipt upload reported');
    check(textOf().includes('april.qbo'), 'extra bank file reported');
    check(Boolean(sessionStorage.getItem(WEB_CONNECT_DROP_KEY)), 'first bank file stashed in sessionStorage');
  } finally {
    window.removeEventListener(NAVIGATE_REQUEST_EVENT, blockNav);
  }
  await unmount();
});

domTest('S1-1 & WIP-16: Bank Review Accept selected and Accept all high-confidence send typed vendorId, memo, and reference', async () => {
  setTestPathname('/bank-review');
  window.history.replaceState(null, '', '/bank-review');

  const bulkBodies: Array<Record<string, unknown>> = [];
  stubFetch({
    'GET /api/bank-accounts': [
      {
        id: BA_CHK,
        bankName: 'Chase Checking',
        accountNumber: '••••4444',
        glAccountName: 'Checking',
        glAccountCode: '1000',
      },
    ],
    'GET /api/accounts': [
      { id: GL_CHK, code: '1000', name: 'Checking', type: 'asset' },
      { id: GL_FUEL, code: '6200', name: 'Fuel', type: 'expense' },
    ],
    'GET /api/classes': [],
    'GET /api/vendors': [{ id: VENDOR_ID, displayName: 'Acme Contracting', isActive: true }],
    'GET /api/lists/other-names': [],
    'GET /api/preferences': { company: { classTrackingEnabled: false }, my: {} },
    'GET /api/bank-rules/offers': { offers: [] },
    'POST /api/bank-rules/run': { applied: [], skipped: [] },
    'GET /api/bank-transactions': [
      {
        id: TXN_1,
        date: '2026-04-10T00:00:00.000Z',
        description: 'SHELL OIL 123',
        payee: 'SHELL OIL',
        checkNumber: '1055',
        amount: '-60.00',
        matched: false,
        matchedEntryId: null,
        excluded: false,
        suggestedAccountId: GL_FUEL,
      },
      {
        id: TXN_2,
        date: '2026-04-11T00:00:00.000Z',
        description: 'HARDWARE STORE',
        payee: 'HARDWARE STORE',
        checkNumber: null,
        amount: '-40.00',
        matched: false,
        matchedEntryId: null,
        excluded: false,
        suggestedAccountId: GL_FUEL,
      },
    ],
    'GET /api/bank-transactions/suggestions': {
      highConfidence: 90,
      suggestions: [
        {
          bankTransactionId: TXN_1,
          pattern: 'SHELL OIL',
          accountId: GL_FUEL,
          accountName: 'Fuel',
          classId: null,
          payee: 'Shell Oil',
          memo: null,
          splits: null,
          confidence: 95,
          reason: 'Matched rule',
          source: 'rule',
          ruleId: 'r-1',
          ruleName: 'Shell',
        },
        {
          bankTransactionId: TXN_2,
          pattern: 'HARDWARE STORE',
          accountId: GL_FUEL,
          accountName: 'Fuel',
          classId: null,
          payee: null,
          memo: null,
          splits: null,
          confidence: 92,
          reason: 'Matched rule',
          source: 'rule',
          ruleId: 'r-2',
          ruleName: 'Hardware',
        },
      ],
    },
    'GET /api/ai/bank-suggestions': { suggestions: [], threshold: 0.95, autoApplyEnabled: false },
    'GET /api/bank-transactions/matches': { matches: { [TXN_1]: [], [TXN_2]: [] } },
    'POST /api/bank-transactions/bulk-accept': (call: FetchCall) => {
      const b = (call.body ?? {}) as Record<string, unknown>;
      bulkBodies.push(b);
      return { accepted: [], failed: [], offers: [] };
    },
  });

  await mount(
    <>
      <Toaster />
      <BankReviewPage />
    </>,
  );

  await until(() => textOf().includes('SHELL OIL'), 'bank review rows loaded');

  // Fill Vendor, Memo, and Chk/Ref # on row 1.
  await setValue($<HTMLSelectElement>('select[aria-label*="Vendor or Payee for SHELL OIL"]'), `vendor:${VENDOR_ID}`, 'vendor select');
  await setValue($<HTMLInputElement>('input[aria-label*="Memo for SHELL OIL"]'), 'Job 42', 'memo input');
  await setValue($<HTMLInputElement>('input[aria-label*="Check or Ref # for SHELL OIL"]'), '4471', 'ref input');

  // 1. Tick row 1 and click "Accept selected".
  const checkbox = $<HTMLInputElement>('input[aria-label*="Select SHELL OIL"]');
  check(checkbox, 'row 1 checkbox');
  await click(checkbox, 'select row 1');
  await click(button('Accept selected (1)'), 'Accept selected');
  await until(() => bulkBodies.length === 1, 'bulk-accept called for Accept selected');
  const firstItems = (bulkBodies[0].items ?? []) as Array<Record<string, unknown>>;
  equal(firstItems.length, 1, 'one selected item sent');
  equal(firstItems[0].vendorId, VENDOR_ID, 'Accept selected includes vendorId');
  equal(firstItems[0].memo, 'Job 42', 'Accept selected includes typed memo');
  equal(firstItems[0].reference, '4471', 'Accept selected includes typed reference');

  // 2. Click "Accept all high-confidence": row 1's typed edits must STILL be forwarded (not dropped).
  const highBtn = $$('button').find((b) => textOf(b).includes('Accept all high-confidence')) ?? null;
  await click(highBtn, 'Accept all high-confidence');
  await until(() => bulkBodies.length === 2, 'bulk-accept called for Accept all high-confidence');
  const highItems = (bulkBodies[1].items ?? []) as Array<Record<string, unknown>>;
  const row1 = highItems.find((i) => i.bankTransactionId === TXN_1);
  check(row1, 'row 1 sent in items payload');
  equal(row1!.vendorId, VENDOR_ID, 'Accept all high-confidence preserves vendorId');
  equal(row1!.memo, 'Job 42', 'Accept all high-confidence preserves typed memo');
  equal(row1!.reference, '4471', 'Accept all high-confidence preserves typed reference');
  await unmount();
});

domTest('WIP-9: Banking reacts to a second ?webconnect= or ?webconnectToken= query while already open', async () => {
  setTestPathname('/banking');
  sessionStorage.setItem(
    WEB_CONNECT_DROP_KEY,
    JSON.stringify({ filename: 'first.qbo', content: '<OFX>FIRST</OFX>' }),
  );
  window.history.replaceState(null, '', '/banking?webconnect=1001');

  let tokenHandlerCalls: string[] = [];
  const win = window as unknown as {
    bookkeeper?: {
      webConnect?: {
        takePending: (token: string) => Promise<{ filename: string; content?: string; error?: string } | null>;
      };
    };
  };
  const prevBridge = win.bookkeeper;
  win.bookkeeper = {
    webConnect: {
      takePending: async (token: string) => {
        tokenHandlerCalls.push(token);
        return { filename: 'second.qbo', content: '<OFX>SECOND</OFX>' };
      },
    },
  };

  stubFetch({
    'GET /api/bank-accounts': [
      {
        id: BA_CHK,
        accountId: GL_CHK,
        bankName: 'Chase Checking',
        accountNumber: '••••4444',
        glAccountName: 'Checking',
        glAccountCode: '1000',
        lastReconciledDate: null,
        lastReconciledBalance: null,
      },
    ],
    'GET /api/rules': [],
    'GET /api/accounts': [{ id: GL_CHK, code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' }],
    'GET /api/currencies': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': [],
    'POST /api/import/ofx-preview': {
      fileType: 'qbo',
      statements: [],
      selectedStatementIndex: 0,
      suggestedBankAccountId: null,
      parsedCount: 0,
      duplicateCount: 0,
      newCount: 0,
      dateMin: null,
      dateMax: null,
      suggestedFlipSign: false,
      warnings: [],
      sampleRows: [],
    },
  });

  // Trigger a re-render of the already-mounted BankingPage after changing window.location.search,
  // matching Next 15's useSearchParams() re-render on client query navigation.
  let bump!: () => void;
  function Wrapper() {
    const [, setN] = React.useState(0);
    bump = () => setN((n) => n + 1);
    return (
      <>
        <Toaster />
        <BankingPage />
      </>
    );
  }

  try {
    await mount(<Wrapper />);
    await until(() => textOf().includes('Loaded: first.qbo'), 'first webconnect file loaded on mount');
    equal($<HTMLTextAreaElement>('#import-content')?.value, '<OFX>FIRST</OFX>', 'first file content loaded');

    // Now open a second file via ?webconnectToken= while BankingPage remains mounted.
    window.history.replaceState(null, '', '/banking?webconnectToken=tok-second');
    bump();
    await until(() => textOf().includes('Loaded: second.qbo'), 'second webconnectToken file loaded without remount');
    equal($<HTMLTextAreaElement>('#import-content')?.value, '<OFX>SECOND</OFX>', 'second file replaced first');
    equal(tokenHandlerCalls.length, 1, 'takePending called for second token');
    equal(tokenHandlerCalls[0], 'tok-second', 'passed second token');
  } finally {
    win.bookkeeper = prevBridge;
    window.history.replaceState(null, '', '/banking');
  }
  await unmount();
});

runDomTests();
