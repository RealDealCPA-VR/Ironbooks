// Ctrl+M (QuickBooks' Memorize) pressed from inside a form field, as a keyboard would
// (test/keyboardDom.test.ts): it memorizes what is typed in that field, and pressing it again
// while its dialog is open does not start over.
import * as React from 'react';
import { domTest, mount, press, typeText, equal, check, until, runDomTests, $, $$, click, settle, stubFetch, fetchLog } from './kit';
import KeyboardBase from '@/components/KeyboardBase';
import MemorizeButton from '@/components/MemorizeButton';
import { AmountInput, Input } from '@/components/ui';

function Form() {
  const [memo, setMemo] = React.useState('');
  const [amount, setAmount] = React.useState('');
  return (
    <div>
      <KeyboardBase />
      <Input aria-label="Memo" value={memo} onChange={(e) => setMemo(e.target.value)} />
      <AmountInput aria-label="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} onValueCommit={setAmount} />
      <MemorizeButton docType="invoice" defaultName="Rent" getTemplate={() => ({ memo, amount })} />
    </div>
  );
}

const stub = () =>
  stubFetch({
    'GET /api/preferences': { company: {}, my: {} },
    'POST /api/recurring': { id: 'r1' },
  });
const dialog = () => $$('[role="dialog"]').find((d) => /Memorize Transaction/.test(d.textContent ?? '')) ?? null;
const nameField = () => {
  const d = dialog();
  check(d, 'the Memorize dialog');
  const el = $<HTMLInputElement>('input', d);
  check(el, 'the name field');
  return el;
};
const focusOn = async (label: string) => {
  const el = $<HTMLElement>(`[aria-label="${label}"]`);
  check(el, `no field ${label}`);
  el.focus();
  await settle();
};
const saved = () => fetchLog().find((c) => c.method === 'POST' && c.path === '/api/recurring');

domTest('Ctrl+M inside an amount field memorizes the amount as it would be saved', async () => {
  stub();
  await mount(<Form />);
  await focusOn('Amount');
  // QuickMath: worked out when the field is left. Ctrl+M used to take the form before that.
  await typeText('100+50');
  await press('m', { ctrl: true });
  await until(() => !!dialog(), 'the Memorize dialog');
  const memorize = $$<HTMLButtonElement>('button', dialog()!).find((b) => b.textContent?.trim() === 'Memorize');
  await click(memorize ?? null, 'Memorize in the dialog');
  await until(() => !!saved(), 'the memorized transaction saved');
  const sent = saved()!.body as { name: string; template: { amount: string } };
  equal(sent.name, 'Rent', 'name');
  equal(Number(sent.template.amount), 150, 'the amount worked out, not "100+50"');
});

domTest('Ctrl+M again while the Memorize dialog is open does not start over', async () => {
  stub();
  await mount(<Form />);
  await focusOn('Memo');
  await typeText('March');
  await press('m', { ctrl: true });
  await until(() => !!dialog(), 'the Memorize dialog');
  const name = nameField();
  name.focus();
  name.select();
  await settle();
  await typeText('Monthly rent');
  equal(nameField().value, 'Monthly rent', 'name typed');
  await press('m', { ctrl: true });
  await settle();
  equal(nameField().value, 'Monthly rent', 'the name typed is kept');
});

void runDomTests();
