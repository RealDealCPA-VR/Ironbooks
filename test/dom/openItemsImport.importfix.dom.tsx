// Open invoices and bills (app/qb-import/OpenItemsImport.tsx) in a real browser window
// (test/openItemsImport.importfix.dom.test.ts), against a stubbed /api/qb-import/open-items:
// "Create" brings in what the preview showed and nothing else, and "Check the balances" does not
// undo the person's own choice of "already in my General Ledger".
import * as React from 'react';
import { OpenItemsImport } from '@/app/qb-import/OpenItemsImport';
import { $, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

interface Body {
  action: 'preview' | 'import';
  side?: string;
  alreadyInGl: boolean;
  file?: { name: string; data: string } | null;
  items?: Array<{ kind: string; name: string; date: string; number: string | null; openBalance: string }>;
}

const REC = { control: '0.00', aging: '0.00', difference: '0.00', inBalance: true };
const HELD_ELSEWHERE = 'Bills post to 2000 Accounts Payable, and the balance brought over from QuickBooks stays in 20000 A/P - Trade.';

/** The server's answers: a preview of the rows sent, and an import that creates them. */
function stub(opts: { suggested: boolean; heldElsewhere?: string | null; hold?: Promise<void> }): FetchCall[] {
  return stubFetch({
    'GET /api/qb-import/open-items': { ar: REC, ap: REC },
    'POST /api/qb-import/open-items': async (call: FetchCall) => {
      const b = call.body as Body;
      // A check that takes its time: answered when the test lets it go.
      if (b.action === 'preview' && opts.hold) await opts.hold;
      const items = b.items ?? [];
      if (b.action === 'import') {
        return { invoices: items.length, bills: 0, credits: 0, skipped: 0, issues: [], reconciliation: { ar: REC, ap: REC } };
      }
      return {
        side: b.side ?? 'ar',
        items: items.map((i) => ({ ...i, exists: false, nameFound: true, changedFrom: null })),
        totals: { documents: '0.00', credits: '0.00', net: '0.00' },
        missingNames: [],
        warnings: [],
        changed: [],
        controlAccount: null,
        controlAccounts: [],
        alreadyInGlSuggested: opts.suggested,
        heldElsewhere: opts.heldElsewhere ?? null,
      };
    },
  });
}

const posts = (calls: FetchCall[], action: Body['action']) =>
  calls.filter((c) => c.method === 'POST').map((c) => c.body as Body).filter((b) => b.action === action);

/** Type into a controlled field, or choose in a list, the way React hears it. */
async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string) {
  check(el, 'the field to fill');
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const field = (label: string) => $<HTMLInputElement>(`input[aria-label="${label}"]`);
const glBox = () => $<HTMLInputElement>('input[type="checkbox"]');
const createButton = () => button(/^Create \d+ documents?$/);

/** The screen with one typed balance: Acme, 31 December 2025, the amount given. */
async function typedBalance(amount: string) {
  await mount(<OpenItemsImport />);
  await click(button('Type balances in'), 'Type balances in');
  await setValue(field('Name'), 'Acme');
  await setValue(field('Date'), '2025-12-31');
  await setValue(field('Amount'), amount);
}

async function checkBalances() {
  await click(button('Check the balances'), 'Check the balances');
  await until(createButton, 'the preview with its Create button');
  await settle();
}

domTest('A typed row changed after the check: the preview goes, and Create brings in what was checked again', async () => {
  const calls = stub({ suggested: false });
  await typedBalance('500');
  await checkBalances();
  equal(createButton()?.textContent?.trim(), 'Create 1 document', 'the checked balance is ready to create');

  await setValue(field('Amount'), '900');
  check(!createButton(), 'the Create button is gone: 900 has not been checked');
  check(!textOf().includes('Open invoices and credits found'), 'the preview of 500 is gone');
  equal(posts(calls, 'import').length, 0, 'nothing was imported');

  await checkBalances();
  await click(createButton(), 'Create');
  await until(() => (posts(calls, 'import').length === 1 ? true : null), 'the import');
  const checked = posts(calls, 'preview');
  equal(checked[checked.length - 1].items?.[0].openBalance, '900', 'the last check was of 900');
  equal(posts(calls, 'import')[0].items?.[0].openBalance, '900', 'and 900 is what was imported');
});

domTest('Choosing vendors instead of customers after the check takes the preview away', async () => {
  stub({ suggested: false });
  await typedBalance('500');
  await checkBalances();
  const who = $<HTMLSelectElement>('select');
  check(who, 'the "Balances for" list');
  await setValue(who, 'ap');
  check(!createButton(), 'the Create button is gone: the balance is now a bill, which was not checked');
});

domTest('"Check the balances" leaves the General Ledger box as the person set it', async () => {
  // The books have a General Ledger import, so the box would be ticked for them.
  const calls = stub({ suggested: true });
  await typedBalance('500');
  await click(glBox(), 'the General Ledger box');
  equal(glBox()?.checked, false, 'the person unticked it');

  await checkBalances();
  equal(glBox()?.checked, false, 'still unticked after the check');
  await click(createButton(), 'Create');
  await until(() => (posts(calls, 'import').length === 1 ? true : null), 'the import');
  equal(posts(calls, 'import')[0].alreadyInGl, false, 'the import is sent as the person chose');
});

domTest('A box the person did not touch follows what the books say', async () => {
  stub({ suggested: false });
  await typedBalance('500');
  equal(glBox()?.checked, true, 'ticked to begin with');
  await checkBalances();
  equal(glBox()?.checked, false, 'no General Ledger import in the books: unticked');
});

domTest('The line about another account shows only for an import that is already in the General Ledger', async () => {
  stub({ suggested: true, heldElsewhere: HELD_ELSEWHERE });
  await typedBalance('500');
  await checkBalances();
  check(textOf().includes(HELD_ELSEWHERE), 'shown while the box is ticked');
  await click(glBox(), 'the General Ledger box');
  check(!textOf().includes(HELD_ELSEWHERE), 'gone once it is unticked');
  check(createButton(), 'the preview itself stays: the box does not change what was read');
});

domTest('A tick made while a check is on its way is kept when the check comes back', async () => {
  let release!: () => void;
  const calls = stub({ suggested: true, hold: new Promise<void>((resolve) => (release = resolve)) });
  await typedBalance('500');
  await click(button('Check the balances'), 'Check the balances');
  await until(() => (posts(calls, 'preview').length === 1 ? true : null), 'the check to be sent');
  await click(glBox(), 'the General Ledger box');
  equal(glBox()?.checked, false, 'unticked while the check is on its way');
  release();
  await until(createButton, 'the preview');
  await settle();
  equal(glBox()?.checked, false, 'still unticked: the check did not put the tick back');
});

domTest('Choosing another report takes the preview away at once, not only when the file has been read', async () => {
  const calls = stub({ suggested: false });
  await mount(<OpenItemsImport />);
  const choose = (name: string) => {
    const input = $<HTMLInputElement>('input[type="file"]');
    check(input, 'the report file field');
    const dt = new DataTransfer();
    dt.items.add(new File(['Type,Date,Open Balance'], name, { type: 'text/csv' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  choose('a.csv');
  await settle(300);
  await checkBalances();
  equal(posts(calls, 'preview')[0].file?.name, 'a.csv', 'report A was checked');

  // Report B is slow to read: its reader answers only when the test says so.
  const RealReader = window.FileReader;
  let finish: (() => void) | null = null;
  class SlowReader {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    result: string | null = null;
    readAsDataURL() {
      finish = () => {
        this.result = 'data:text/csv;base64,VHlwZQ==';
        this.onload?.();
      };
    }
  }
  window.FileReader = SlowReader as unknown as typeof FileReader;
  try {
    choose('b.csv');
    await settle(100);
    check(finish, 'report B is being read');
    check(!createButton(), 'the preview of report A is gone while report B is still being read');
    (finish as () => void)();
    await settle(100);
  } finally {
    window.FileReader = RealReader;
  }
  await checkBalances();
  const sent = posts(calls, 'preview');
  equal(sent[sent.length - 1].file?.name, 'b.csv', 'the next check is of report B');
});

runDomTests();
