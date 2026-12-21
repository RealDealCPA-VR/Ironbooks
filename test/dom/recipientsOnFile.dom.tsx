// Gap audit F54-05 (plan 11.2): the approval card names each address an agent's email would go to
// that is not on file for anyone in the company's lists (the server marks them in the preview,
// lib/agent/recipientsOnFile.ts), so an outside address the agent typed does not look like any other.
import * as React from 'react';
import { EffectLine } from '@/app/agent-requests/Preview';
import type { EffectPreview } from '@/lib/agent/operations/types';
import { $, $$, check, domTest, equal, mount, runDomTests, textOf } from './kit';

const mail = (detail: Record<string, unknown>): EffectPreview => ({ kind: 'email', summary: 'Email to ap@acme.test: Invoice 1042', detail });
const card = (effect: EffectPreview) => (
  <ul>
    <EffectLine effect={effect} />
  </ul>
);

domTest('an address not on file is named under the recipients, with the warning', async () => {
  await mount(card(mail({ to: ['ap@acme.test'], cc: ['pay-here@outsider.test'], notOnFile: ['pay-here@outsider.test'] })));
  const note = $('[data-not-on-file]');
  check(note, 'the warning about an address not on file');
  check(textOf(note).includes('Not an email address on file'), `its words (got "${textOf(note)}")`);
  equal($$('[data-not-on-file-address]').map((a) => textOf(a)).join(' | '), 'pay-here@outsider.test', 'the address it names, in full');
  // The domains are still shown as before.
  check($$('[data-recipient-domain]').some((d) => textOf(d) === 'outsider.test'), 'the outside domain still stands out');
});

domTest('every recipient on file, or a preview the server did not mark: no warning', async () => {
  await mount(card(mail({ to: ['ap@acme.test'], notOnFile: [] })));
  check(!$('[data-not-on-file]'), 'no warning when every address is on file');
  await mount(card(mail({ to: ['ap@acme.test'] })));
  check(!$('[data-not-on-file]'), 'no warning on a preview made before the check');
  await mount(card({ kind: 'file', summary: 'Save March.pdf', detail: { path: 'C:\\Out\\March.pdf', notOnFile: ['x@y.test'] } }));
  check(!$('[data-not-on-file]'), 'only an email is checked');
});

domTest('many addresses: the first ten, and how many more; odd entries are left out', async () => {
  const many = Array.from({ length: 13 }, (_, i) => `person${i}@outsider.test`);
  await mount(card(mail({ to: many, notOnFile: [...many, 42, '', many[0]] })));
  equal($$('[data-not-on-file-address]').length, 10, 'ten addresses listed');
  check(textOf($('[data-not-on-file]')).includes('and 3 more.'), `the rest counted (got "${textOf($('[data-not-on-file]'))}")`);
});

runDomTests();
