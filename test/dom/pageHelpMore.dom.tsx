/**
 * Gap fix B094 (F21-01 / F35-05): the agent screens' page help has a few more points than a bubble
 * holds (lib/pageHelp.ts `more`), and nothing showed them. The F1 window lists them on "This page",
 * and a bubble whose help has them offers "More about …", which opens the window on that help: the
 * only way to the Agents tab's own points, as the tab has no address F1 knows.
 * test/pageHelpMore.dom.test.ts runs this.
 */
import * as React from 'react';
import { domTest, mount, runDomTests, $, $$, button, check, click, equal, press, stubFetch, textOf, until } from './kit';
import { setTestPathname } from './stubs/next-navigation';
import ShortcutsHelp from '@/components/ShortcutsHelp';
import { Help } from '@/components/Help';
import AgentsTab from '@/app/users/AgentsTab';
import { PAGE_HELP, TAB_HELP } from '@/lib/pageHelp';

const panel = () => $('[data-help-page]');
const points = () => $$('[data-help-more] li', panel() ?? document).map((li) => textOf(li));

/** F1 opens Help; the test page's own address is a file, so it may open on the shortcuts first. */
async function openThisPageWithF1() {
  (document.activeElement as HTMLElement | null)?.blur?.();
  await press('F1');
  await until(() => $('[data-help-page], [data-help-shortcuts]'), 'F1 opens Help');
  if (!panel()) await click($$('[role="tab"]').find((t) => textOf(t) === 'This page') ?? null, 'the "This page" tab');
  return until(panel, 'the page’s help');
}

domTest('F1 on Agent requests lists the help’s more points under the first step', async () => {
  try {
    setTestPathname('/agent-requests');
    await mount(
      <main>
        <ShortcutsHelp />
        <p>Page</p>
      </main>,
    );
    const shown = await openThisPageWithF1();
    const h = PAGE_HELP['/agent-requests'];
    check(textOf(shown).startsWith(h.title), `it is the approval center’s help (got "${textOf(shown)}")`);
    equal(JSON.stringify(points()), JSON.stringify(h.more), 'every point, in order');
    check(textOf(shown).indexOf(h.first) < textOf(shown).indexOf(h.more![0]), 'the points come after the first step');
    await press('Escape');
    await until(() => !panel(), 'Esc closes it');
  } finally {
    setTestPathname('/');
  }
});

domTest('a page with no more points lists none', async () => {
  try {
    setTestPathname('/invoices');
    await mount(<ShortcutsHelp />);
    const shown = await openThisPageWithF1();
    check(textOf(shown).startsWith(PAGE_HELP['/invoices'].title), `the Invoices help (got "${textOf(shown)}")`);
    check(!$('[data-help-more]'), 'no list of points');
    await press('Escape');
  } finally {
    setTestPathname('/');
  }
});

domTest('the Agents tab’s bubble: "More about Agents" opens Help on the tab’s own help with its points', async () => {
  try {
    setTestPathname('/users');
    stubFetch({
      'GET /api/preferences': { company: {}, my: {} },
      'GET /api/agent-requests/count': { pending: 0, newest: null, agents: 0, allPaused: false, canPauseAll: false },
      'GET /api/agents': { agents: [], allPaused: false, hostOnly: false, unattendedPossible: true },
    });
    await mount(
      <>
        <ShortcutsHelp />
        <AgentsTab roles={[]} viewerIsAdmin={false} viewerMayManage={true} />
      </>,
    );
    const trigger = await until(() => $<HTMLButtonElement>('[data-tab-help] button[aria-label="What is the Agents page?"]'), 'the help button in the tab header');
    await click(trigger, 'What is this tab?');
    const bubble = await until(() => $('[data-tab-help] [role="tooltip"]'), 'the bubble opens');
    const h = TAB_HELP['/users/agents'];
    check(textOf(bubble).includes(h.what) && textOf(bubble).includes(h.first), `the bubble keeps the essentials (got "${textOf(bubble)}")`);
    check(!h.more!.some((m) => textOf(bubble).includes(m)), 'the bubble itself does not hold the points');
    await click(button('More about Agents', bubble), 'More about Agents');

    const shown = await until(panel, 'the Help window opens on "This page"');
    check(textOf(shown).startsWith(h.title), `on the tab’s own help, not Users & Roles (got "${textOf(shown)}")`);
    check(textOf(shown).includes(h.what) && textOf(shown).includes(h.first), 'with what and the first step');
    equal(JSON.stringify(points()), JSON.stringify(h.more), 'and every point, in order');
    check(!$('[data-tab-help] [role="tooltip"]'), 'the bubble closed');
    await press('Escape');
    await until(() => !panel(), 'Esc closes it');

    // That was for that one opening: F1 afterwards shows the address's own help.
    const again = await openThisPageWithF1();
    check(textOf(again).startsWith(PAGE_HELP['/users'].title), `F1 shows Users & Roles (got "${textOf(again)}")`);
    check(!$('[data-help-more]'), 'with no points of the tab');
    await press('Escape');
  } finally {
    setTestPathname('/');
  }
});

domTest('a bubble whose help has no more points offers no "More about"', async () => {
  await mount(
    <p>
      <Help page="/invoices" side="bottom">
        What is this page?
      </Help>
    </p>,
  );
  await click($('button[aria-label="What is the Invoices page?"]'), 'What is this page?');
  const bubble = await until(() => $('[role="tooltip"]'), 'the bubble opens');
  check(textOf(bubble).includes(PAGE_HELP['/invoices'].first), 'the Invoices help');
  check(!$('[data-help-more-open]', bubble), 'no "More about" button');
  check($('a[href="/help"]', bubble), 'the Help link is still there');
  await press('Escape');
});

runDomTests();
