// Gap audit B087 in a real browser window (test/gapfixB087.dom.test.ts):
//  - F11-08 / F14-05 / F35-04 / F46-09 / F50-04: My Preferences > Spelling offered three
//    "Ignore words ..." switches that were saved and never read. The tab now offers only the
//    spell-check switch and explains in a note that the computer's spell checker decides those
//    words; saving sends only the switch.
import * as React from 'react';
import PreferencePane from '@/app/settings/PreferencePane';
import { Toaster } from '@/components/ui';
import { setTestPathname } from './stubs/next-navigation';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, stubFetch, textOf, until, type FetchCall } from './kit';

domTest('My Preferences > Spelling offers only what works and explains the rest', async () => {
  setTestPathname('/my-preferences');
  const calls = stubFetch({
    'GET /api/preferences': { company: {}, my: {} },
    'PATCH /api/preferences/my': (c: FetchCall) => c.body,
  });
  await mount(
    <>
      <Toaster />
      <PreferencePane categoryId="spelling" accounts={[]} myOnly />
    </>,
  );
  const spell = await until(() => $<HTMLInputElement>('#pref-spellCheckEnabled'), 'the spell-check switch', 5000);
  check(spell.checked && !spell.disabled, 'spell check is on and can be changed');

  for (const k of ['spellIgnoreUppercase', 'spellIgnoreWithNumbers', 'spellIgnoreInternetAddresses']) {
    check(!$(`#pref-${k}`), `no ${k} switch is offered`);
  }
  equal($$('input[type="checkbox"]').length, 1, 'the tab has one switch');

  const note = $('[role="note"]');
  check(note, 'the tab has a note');
  const said = textOf(note);
  for (const phrase of ['Ignore words in UPPERCASE', 'Ignore words with numbers', 'Ignore internet addresses', 'spell checker built into your computer']) {
    check(said.includes(phrase), `the note says "${phrase}" (got "${said}")`);
  }

  await click(button('Save my preferences'), 'Save my preferences');
  const body = await until(
    () => calls.find((c) => c.method === 'PATCH' && c.path === '/api/preferences/my')?.body as Record<string, unknown> | undefined,
    'the preferences are saved',
  );
  equal(JSON.stringify(Object.keys(body)), JSON.stringify(['spellCheckEnabled']), 'only the spell-check switch is saved');
});

void runDomTests();
