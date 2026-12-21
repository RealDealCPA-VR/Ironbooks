// Gap audit batch B026, in a browser window:
//  - F50-03: the categorized Preferences panes (Checking, General, Reminders, ...) never got told
//    whether the person may change company preferences, so a view-only role saw live fields and a
//    Save button the server refused. They are now read-only for such a person.
//  - F50-05: Preferences > Accounting offered 8 currencies while the setup interview offered 13, so
//    a company set up in NZD, INR, BRL, SGD or HKD showed the wrong currency there. Both screens
//    now share lib/homeCurrencies.ts, and a code on neither list still shows as itself.
//  - F50-08: the help and the Desktop View note send people to My Preferences for light or dark
//    appearance, which had no Appearance category. It has one now.
import * as React from 'react';
import SettingsPage from '@/app/settings/page';
import MyPreferencesPage from '@/app/my-preferences/page';
import { HOME_CURRENCIES } from '@/lib/homeCurrencies';
import { currentTheme, setTheme } from '@/lib/useTheme';
import { $, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchAnswer } from './kit';

/** Signed in with the right to look at company preferences but not to change them. */
const VIEWER_ME = {
  id: 'u4',
  name: 'Val Viewer',
  isAdmin: false,
  permissions: { company: ['view'] },
  activities: { 'company.preferences': ['view'] },
};
/** Signed in with the right to change them. */
const EDITOR_ME = {
  id: 'u2',
  name: 'Sam Manager',
  isAdmin: false,
  permissions: { company: ['view', 'modify'] },
  activities: { 'company.preferences': ['view', 'modify'] },
};

/** Every route the Preferences page loads. */
function settingsRoutes(me: unknown, companySettings: Record<string, unknown> = {}): Record<string, FetchAnswer> {
  return {
    'GET /api/auth/me': me,
    'GET /api/company': { id: 'co1', name: 'Acme Plumbing', settings: companySettings },
    'GET /api/custom-fields': {},
    'GET /api/company/closing-date': { closingDate: null, hasPassword: false },
    'GET /api/users': [],
    'GET /api/accounts': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/doc-numbers?docType=invoice': { nextNumber: 'INV-0001' },
  };
}

async function openSettingsTab(label: string) {
  await mount(<SettingsPage />);
  const tab = await until(() => button(label), 'the Preferences tabs (the page finished loading)', 4000);
  await click(tab, `the ${label} tab`);
}

const field = (id: string) => $<HTMLInputElement>(`#${id}`);

// ---------------------------------------------------------------------------
// F50-03: read-only company side for a view-only role
// ---------------------------------------------------------------------------

domTest('a view-only role sees the company side of a preference pane read-only, and can still change its own', async () => {
  const calls = stubFetch(settingsRoutes(VIEWER_ME));
  await openSettingsTab('Checking');
  await until(() => calls.some((c) => c.path === '/api/auth/me') && field('pref-warnDuplicateCheckNumbers'), 'the Checking pane');
  // The page asks who is signed in; the pane turns read-only once that answer is in.
  const box = await until(
    () => (field('pref-warnDuplicateCheckNumbers')?.disabled ? field('pref-warnDuplicateCheckNumbers') : null),
    'the company checkbox to be read-only for a view-only role',
  );
  check(box.disabled, 'the company field cannot be changed');
  check(field('pref-autofillPayeeAccount')?.disabled, 'no company field can be changed');
  const save = button('Save company preferences');
  check(save?.disabled, 'Save company preferences cannot be pressed');
  check(textOf().includes('Only an administrator can change them.'), 'the pane says why: ' + textOf().slice(0, 300));

  // My Preferences on the same pane is the person's own: still open to them.
  await click(button(/My Preferences/), 'the My Preferences side');
  const mine = await until(() => field('pref-startWithPayee'), 'the My Preferences checkbox');
  check(!mine.disabled, 'their own preference can be changed');
  check(!button('Save my preferences')?.disabled, 'Save my preferences can be pressed');
});

domTest('a role that may change company preferences gets live fields on the same pane', async () => {
  const calls = stubFetch(settingsRoutes(EDITOR_ME));
  await openSettingsTab('Checking');
  await until(() => calls.some((c) => c.path === '/api/auth/me') && field('pref-warnDuplicateCheckNumbers'), 'the Checking pane');
  await settle(100); // the answer about who is signed in has been handled
  check(!field('pref-warnDuplicateCheckNumbers')!.disabled, 'the company field can be changed');
  check(!button('Save company preferences')?.disabled, 'Save company preferences can be pressed');
  check(!textOf().includes('Only an administrator can change them.'), 'no read-only note');
});

domTest('the Multiple Currencies pane is read-only for a view-only role too', async () => {
  const calls = stubFetch({
    ...settingsRoutes(VIEWER_ME),
    'GET /api/company/multi-currency': { enabled: false, hasForeignData: false, locked: false },
  });
  await openSettingsTab('Multiple Currencies');
  // Not locked and loaded: only the person's rights keep the switch off.
  await until(() => calls.some((c) => c.path === '/api/company/multi-currency'), 'the Multiple Currencies status');
  await until(() => textOf().includes('Only an administrator can change it.'), 'the pane to say only an administrator can change it');
  const toggle = field('pref-multiCurrencyEnabled');
  check(toggle?.disabled, 'the switch cannot be turned on by a view-only role');
});

// ---------------------------------------------------------------------------
// F50-05: one currency list
// ---------------------------------------------------------------------------

async function accountingCurrencyBox(): Promise<HTMLSelectElement> {
  await openSettingsTab('Accounting');
  return until(() => $<HTMLSelectElement>('select#currency'), 'the Currency box on the Accounting pane');
}

domTest('a company set up in NZD shows NZD under Preferences > Accounting', async () => {
  stubFetch(settingsRoutes(EDITOR_ME, { currency: 'NZD' }));
  const box = await accountingCurrencyBox();
  await until(() => box.value === 'NZD', `the Currency box to read NZD (it reads ${JSON.stringify(box.value)})`);
  equal(
    Array.from(box.options).map((o) => o.value).join(','),
    HOME_CURRENCIES.map((c) => c.value).join(','),
    'the same choices as the setup interview',
  );
  for (const code of ['INR', 'BRL', 'SGD', 'HKD']) {
    check(Array.from(box.options).some((o) => o.value === code), `${code} can be picked`);
  }
});

domTest('a currency on neither list still shows as itself', async () => {
  stubFetch(settingsRoutes(EDITOR_ME, { currency: 'ZAR' }));
  const box = await accountingCurrencyBox();
  await until(() => box.value === 'ZAR', `the Currency box to read ZAR (it reads ${JSON.stringify(box.value)})`);
});

// ---------------------------------------------------------------------------
// F50-08: Appearance in My Preferences
// ---------------------------------------------------------------------------

domTest('My Preferences has an Appearance category that changes light or dark', async () => {
  const before = currentTheme();
  stubFetch({ 'GET /api/preferences': { company: {}, my: {} } });
  try {
    await mount(<MyPreferencesPage />);
    const nav = await until(() => $('nav[aria-label="My Preferences categories"]'), 'the My Preferences categories');
    const tab = button('Appearance', nav);
    check(tab, 'an Appearance category is listed: ' + textOf(nav));
    await click(tab, 'the Appearance category');
    const dark = await until(() => $('[role="radio"][data-theme-mode="dark"]'), 'the Dark choice');
    await click(dark, 'Dark');
    equal(document.documentElement.getAttribute('data-theme'), 'dark', 'the page turns dark');
    check(dark.getAttribute('aria-checked') === 'true', 'Dark shows as chosen');

    // The Desktop View note that sends people "under Appearance" now has somewhere to send them.
    await click(button('Desktop View', nav), 'the Desktop View category');
    await until(() => textOf().includes('under Appearance'), 'the Desktop View note');
    check(button('Appearance', nav), 'Appearance is beside it in the same list');
  } finally {
    setTheme(before);
  }
});

void runDomTests();
