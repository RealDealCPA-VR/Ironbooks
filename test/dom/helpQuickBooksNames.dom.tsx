// Gap fix B064 (F21-12): the how-to "Where is the QuickBooks screen I am used to?" pointed at
// docs/guide/quickbooks-names.md, which the installed app does not have. Help & Glossary now ends
// with "QuickBooks names": every QuickBooks Desktop screen name beside its Ironbooks screen, the
// same list the guide prints, each a link to the screen.
import * as React from 'react';
import HelpPage from '@/app/help/page';
import { menuPath, quickBooksNameScreens } from '@/lib/kb';
import { $, $$, check, click, domTest, equal, mount, runDomTests, textOf, until } from './kit';

domTest('Help & Glossary lists every QuickBooks name beside its Ironbooks screen', async () => {
  await mount(<HelpPage />);
  const section = await until(() => $('section#qb-names'), 'the QuickBooks names section');
  check(textOf(section).includes('QuickBooks names'), 'the section has its heading');

  // The page's own introduction links to it.
  const intro = $$<HTMLAnchorElement>('a[href="#qb-names"]');
  check(intro.length >= 1, 'the introduction links to QuickBooks names');

  // Closed at first (it is long); a click opens it.
  const details = $<HTMLDetailsElement>('details[data-qb-names]', section);
  check(details, 'the list');
  equal(details.open, false, 'the list starts closed');
  const expected = quickBooksNameScreens();
  const summary = $('summary', details);
  check(textOf(summary).includes(`Show all ${expected.length} QuickBooks names`), `the summary counts the names (got "${textOf(summary)}")`);
  await click(summary, 'Show all QuickBooks names');
  await until(() => details.open, 'the list opens');

  const rows = $$<HTMLTableRowElement>('tr[data-qb-name]', details);
  equal(rows.length, expected.length, 'one row for each QuickBooks name');
  const writeChecks = rows.find((r) => r.dataset.qbName === 'Write Checks');
  check(writeChecks, 'Write Checks is listed');
  const link = $<HTMLAnchorElement>('a', writeChecks);
  check(link && link.getAttribute('href') === '/expenses', `Write Checks links to its screen (got ${link?.getAttribute('href')})`);
  const where = menuPath('/expenses');
  check(where && textOf(writeChecks).includes(where), `Write Checks says where it is on the menu, ${where} (got "${textOf(writeChecks)}")`);

  // Nothing on the page names a file the installed app does not have.
  check(!textOf().includes('docs/guide/'), 'the page names no docs file');
});

runDomTests();
