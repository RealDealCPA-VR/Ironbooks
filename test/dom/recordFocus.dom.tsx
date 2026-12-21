// Gap audit (B007): a search hit for an account went to the bare Chart of Accounts. The hit now
// links to /accounts?focus=<id>, and the page opens that account in Edit Account, as the
// Customer, Vendor and Item lists open theirs.
import * as React from 'react';
import AccountsPage from '@/app/accounts/page';
import { DEFAULT_COMPANY_PREFERENCES, DEFAULT_MY_PREFERENCES } from '@/lib/preferences';
import { $, check, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const acct = (id: string, code: string, name: string, children: unknown[] = []) => ({
  id,
  code,
  name,
  type: 'asset',
  subtype: 'checking',
  qbType: 'bank',
  isActive: true,
  balance: '0.00',
  parentId: null,
  children,
});

const TREE = [acct('a-chk', '1000', 'Checking', [acct('a-sub', '1001', 'Petty Cash')]), acct('a-sav', '1010', 'Savings')];

function withUrl(search: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${search}`);
}

function stub() {
  stubFetch({
    'GET /api/preferences': { company: DEFAULT_COMPANY_PREFERENCES, my: DEFAULT_MY_PREFERENCES },
    'GET /api/accounts': TREE,
  });
}

const dialog = () => $('[role="dialog"]');

domTest('Chart of Accounts: ?focus=<id> opens that account in Edit Account', async () => {
  stub();
  withUrl('?focus=a-sav');
  try {
    await mount(<AccountsPage />);
    const d = await until(dialog, 'Edit Account opens');
    check(textOf(d).includes('Edit Account 1010'), `it is the account searched for (got "${textOf(d).slice(0, 80)}")`);
    equal($<HTMLInputElement>('#edit-acc-name')?.value, 'Savings', 'with its name');
  } finally {
    withUrl('');
  }
});

domTest('Chart of Accounts: a sub-account is found too; no ?focus opens nothing', async () => {
  stub();
  withUrl('?focus=a-sub');
  try {
    await mount(<AccountsPage />);
    await until(dialog, 'Edit Account opens');
    equal($<HTMLInputElement>('#edit-acc-name')?.value, 'Petty Cash', 'the sub-account');
  } finally {
    withUrl('');
  }
  stub();
  await mount(<AccountsPage />);
  await until(() => (textOf().includes('Savings') ? true : null), 'the chart');
  await settle(80);
  check(!dialog(), 'no dialog without ?focus');
});

void runDomTests();
