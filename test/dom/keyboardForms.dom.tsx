// QuickBooks keys in fields and on forms, pressed as a keyboard would (test/keyboardDom.test.ts):
// date keys on every date field, one Tab stop per date, Ctrl+Z after a QuickBooks key, + / - on
// form numbers, Esc on a changed form asks QuickBooks' "record your changes?", Enter records,
// Ctrl+Alt+Y / Ctrl+Alt+V copy and paste a line, and QuickBooks' Tab order on transaction forms.
import * as React from 'react';
import { domTest, mount, press, typeText, equal, check, until, runDomTests, $, $$, button, click, focus, focusedLabel, settle, textOf } from './kit';
import KeyboardBase from '@/components/KeyboardBase';
import FormShortcuts, { SaveAndNewButton } from '@/components/FormShortcuts';
import LeaveGuard from '@/components/LeaveGuard';
import { TransactionNav, useDiscardGuard } from '@/components/TransactionNav';
import { DateInput, DocNumberInput, Input, Modal, Button, Toaster } from '@/components/ui';
import { TypeaheadSelect } from '@/components/TypeaheadSelect';
import { setDateKeyToday, useGridKeys } from '@/lib/shortcuts';

const val = (label: string) => $<HTMLInputElement>(`[aria-label="${label}"]`)!.value;
const focusOn = async (label: string) => {
  const el = $<HTMLElement>(`[aria-label="${label}"]`) ?? $<HTMLElement>(`#${label}`);
  check(el, `no field ${label}`);
  el.focus();
  await settle();
};

// ---------------------------------------------------------------------------
// Date fields
// ---------------------------------------------------------------------------

domTest('a date field is one Tab stop (not month, day, year and the calendar button)', async () => {
  await mount(
    <div>
      <KeyboardBase />
      <input aria-label="Before" />
      <input type="date" aria-label="Plain date" defaultValue="2026-03-15" />
      <DateInput aria-label="Kit date" defaultValue="2026-03-15" />
      <input aria-label="After" />
    </div>,
  );
  await focusOn('Before');
  const seen: string[] = [];
  for (let i = 0; i < 3; i++) {
    await press('Tab');
    seen.push(focusedLabel());
  }
  equal(seen.join(' > '), 'Plain date > Kit date > After', 'Tab');
  await press('Tab', { shift: true });
  await press('Tab', { shift: true });
  equal(focusedLabel(), 'Plain date', 'Shift+Tab goes back one field at a time');
});

domTest('every QuickBooks date key works in a plain date field and in the kit date field', async () => {
  setDateKeyToday(() => '2026-03-15');
  try {
    await mount(
      <div>
        <KeyboardBase />
        <input type="date" aria-label="Plain date" defaultValue="2026-01-02" />
        <DateInput aria-label="Kit date" defaultValue="2026-01-02" />
      </div>,
    );
    for (const label of ['Plain date', 'Kit date']) {
      await focusOn(label);
      const steps: [string, string][] = [
        ['t', '2026-03-15'],
        ['+', '2026-03-16'],
        ['-', '2026-03-15'],
        ['k', '2026-03-21'],
        ['w', '2026-03-15'],
        ['h', '2026-03-31'],
        ['m', '2026-03-01'],
        [']', '2026-03-08'],
        ['[', '2026-03-01'],
        ["'", '2026-04-01'],
        [';', '2026-03-01'],
        ['r', '2026-12-31'],
        ['y', '2026-01-01'],
      ];
      for (const [key, want] of steps) {
        await press(key);
        equal(val(label), want, `${label}: ${key}`);
      }
    }
  } finally {
    setDateKeyToday(null);
  }
});

domTest('T in an empty date field is the company\'s today, not the computer\'s', async () => {
  setDateKeyToday(() => '2031-07-04');
  try {
    await mount(
      <div>
        <KeyboardBase />
        <input type="date" aria-label="Plain date" />
      </div>,
    );
    await focusOn('Plain date');
    await press('t');
    equal(val('Plain date'), '2031-07-04', 'T');
  } finally {
    setDateKeyToday(null);
  }
});

domTest('Ctrl+Z undoes a date key (a date field has no undo of its own)', async () => {
  await mount(
    <div>
      <KeyboardBase />
      <input type="date" aria-label="Plain date" defaultValue="2026-03-15" />
    </div>,
  );
  await focusOn('Plain date');
  await press('h');
  await press('+');
  equal(val('Plain date'), '2026-04-01', 'after H and +');
  await press('z', { ctrl: true });
  equal(val('Plain date'), '2026-03-31', 'Ctrl+Z once');
  await press('z', { ctrl: true });
  equal(val('Plain date'), '2026-03-15', 'Ctrl+Z twice');
});

domTest('Alt+Down opens the calendar of any date field', async () => {
  const opened: string[] = [];
  const proto = HTMLInputElement.prototype as unknown as { showPicker?: () => void };
  const real = proto.showPicker;
  proto.showPicker = function (this: HTMLInputElement) {
    opened.push(this.getAttribute('aria-label') ?? '');
  };
  try {
    await mount(
      <div>
        <KeyboardBase />
        <input type="date" aria-label="Plain date" defaultValue="2026-03-15" />
        <DateInput aria-label="Kit date" defaultValue="2026-03-15" />
      </div>,
    );
    await focusOn('Plain date');
    await press('ArrowDown', { alt: true });
    await focusOn('Kit date');
    await press('ArrowDown', { alt: true });
    equal(opened.join(','), 'Plain date,Kit date', 'calendars opened');
  } finally {
    proto.showPicker = real;
  }
});

// ---------------------------------------------------------------------------
// Form numbers
// ---------------------------------------------------------------------------

domTest('+ / - step a check or form number; - after letters still types', async () => {
  await mount(
    <div>
      <KeyboardBase />
      <DocNumberInput aria-label="Invoice #" defaultValue="INV-0099" />
      <DocNumberInput aria-label="Check No." defaultValue="" />
    </div>,
  );
  await focusOn('Invoice #');
  await press('+');
  equal(val('Invoice #'), 'INV-0100', '+');
  await press('-');
  await press('-');
  equal(val('Invoice #'), 'INV-0098', '- -');
  await press('z', { ctrl: true });
  equal(val('Invoice #'), 'INV-0099', 'Ctrl+Z undoes the last step');
  await focusOn('Check No.');
  await typeText('CHK-');
  equal(val('Check No.'), 'CHK-', '- after letters types');
  await typeText('1001');
  await press('+');
  equal(val('Check No.'), 'CHK-1002', '+ after the digits steps');
});

// ---------------------------------------------------------------------------
// Esc on a changed form: QuickBooks' "Do you want to record your changes?"
// ---------------------------------------------------------------------------

function DialogForm({ onSave }: { onSave: (memo: string) => void }) {
  const [open, setOpen] = React.useState(true);
  const [memo, setMemo] = React.useState('');
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setMemo('');
          setOpen(true);
        }}
      >
        Open form
      </button>
      <span data-state>{open ? 'open' : 'closed'}</span>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Create Invoices"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                onSave(memo);
                setOpen(false);
              }}
            >
              Save &amp; Close
            </Button>
          </>
        }
      >
        <Input aria-label="Memo" value={memo} onChange={(e) => setMemo(e.target.value)} />
      </Modal>
    </>
  );
}

const state = () => $('[data-state]')?.textContent;
const prompt = () => $$('[role="dialog"] h2').find((h) => /Record your changes/.test(h.textContent ?? '')) ?? null;

domTest('Esc on an unchanged form closes it at once', async () => {
  const saved: string[] = [];
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <DialogForm onSave={(m) => saved.push(m)} />
    </>,
  );
  await focusOn('Memo');
  await press('Escape');
  equal(state(), 'closed', 'closed');
  check(!prompt(), 'no question');
});

domTest('Esc on a changed form asks; No closes without saving, Yes records, Cancel stays', async () => {
  const saved: string[] = [];
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <DialogForm onSave={(m) => saved.push(m)} />
    </>,
  );
  await focusOn('Memo');
  await typeText('Rush job');
  await press('Escape');
  await until(prompt, 'the record-your-changes question');
  equal(state(), 'open', 'the form stays open while asking');
  // Each answer's label is one piece: the button spaces its children apart, so a bare "es" beside
  // the underlined "Y" would show as "Y es".
  for (const label of ['Yes', 'No']) {
    equal(button(label)?.childNodes.length, 1, `the ${label} label is one piece`);
  }
  // Cancel (Esc on the question): back to the form, nothing lost.
  await press('Escape');
  await until(() => !prompt(), 'the question closes');
  equal(state(), 'open', 'Cancel keeps the form');
  equal(val('Memo'), 'Rush job', 'typed work kept');
  // No: closes without recording.
  await press('Escape');
  await until(prompt, 'asked again');
  await press('n');
  await until(() => state() === 'closed', 'No closes the form');
  equal(saved.length, 0, 'No records nothing');
  // Yes: records.
  button('Open form')!.click();
  await settle(80);
  await focusOn('Memo');
  await typeText('Second');
  await press('Escape');
  await until(prompt, 'asked on the reopened form');
  await press('y');
  await until(() => saved.length === 1, 'Yes records the form');
  equal(saved[0], 'Second', 'what was recorded');
});

domTest('Enter in a form field records it (Save & Close)', async () => {
  const saved: string[] = [];
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <DialogForm onSave={(m) => saved.push(m)} />
    </>,
  );
  await focusOn('Memo');
  await typeText('By Enter');
  await press('Enter');
  await until(() => saved.length === 1, 'Enter records');
  equal(saved[0], 'By Enter', 'recorded memo');
});

domTest('Esc on a changed page form (Write Checks) asks before its Cancel', async () => {
  const pressed: string[] = [];
  await mount(
    <main>
      <LeaveGuard />
      <KeyboardBase />
      <FormShortcuts />
      <div data-shortcut-scope>
        <h2>Write Checks</h2>
        <Input aria-label="Pay to the Order of" />
        <Button variant="secondary" onClick={() => pressed.push('cancel')}>
          Cancel
        </Button>
        <Button onClick={() => pressed.push('save')}>Save &amp; Close</Button>
      </div>
    </main>,
  );
  await focusOn('Pay to the Order of');
  await typeText('Acme');
  await press('Escape');
  await until(prompt, 'the question on a page form');
  check(/Write Checks/.test($$('[role="dialog"]').pop()?.textContent ?? ''), 'it names the form');
  await press('n');
  await until(() => pressed.includes('cancel'), 'No presses Cancel');
  equal(pressed.join(','), 'cancel', 'nothing saved');
});

domTest('Home Home / End End go to the first / last field of the form; one Home stays in the field', async () => {
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <Modal open onClose={() => {}} title="Enter Bills" footer={<Button>Save &amp; Close</Button>}>
        <Input aria-label="Vendor" />
        <Input aria-label="Ref. No." />
        <Input aria-label="Memo" />
      </Modal>
    </>,
  );
  await focusOn('Ref. No.');
  await typeText('12345');
  await press('Home');
  equal(focusedLabel(), 'Ref. No.', 'one Home: the start of this field');
  equal($<HTMLInputElement>('[aria-label="Ref. No."]')!.selectionStart, 0, 'the cursor at its start');
  await press('Home');
  equal(focusedLabel(), 'Vendor', 'Home Home: the first field');
  await press('End');
  await press('End');
  equal(focusedLabel(), 'Memo', 'End End: the last field');
});

domTest('the field keys stay with the field: Space ticks a checkbox, Del / Backspace delete, Ctrl+Left / Ctrl+Right move a word', async () => {
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <main>
        <div data-shortcut-scope="">
          <Input aria-label="Memo" />
          <input type="checkbox" aria-label="Pay this bill" />
        </div>
      </main>
    </>,
  );
  await focusOn('Memo');
  await typeText('rent for march');
  const memo = $<HTMLInputElement>('[aria-label="Memo"]')!;
  await press('ArrowLeft', { ctrl: true });
  equal(memo.selectionStart, 9, 'Ctrl+Left: the start of the last word');
  await press('Delete');
  equal(memo.value, 'rent for arch', 'Del deletes forward');
  await press('Backspace');
  equal(memo.value, 'rent forarch', 'Backspace deletes back');
  await press('ArrowRight', { ctrl: true });
  equal(memo.selectionStart, memo.value.length, 'Ctrl+Right: the end of the word');
  await focusOn('Pay this bill');
  await press(' ');
  check($<HTMLInputElement>('[aria-label="Pay this bill"]')!.checked, 'Space ticks it');
  await press(' ');
  check(!$<HTMLInputElement>('[aria-label="Pay this bill"]')!.checked, 'and unticks it');
});

// ---------------------------------------------------------------------------
// Ctrl+Alt+Y / Ctrl+Alt+V: copy and paste a transaction line
// ---------------------------------------------------------------------------

function Lines() {
  const [rows, setRows] = React.useState([
    { item: 'Widget', qty: '2' },
    { item: '', qty: '' },
  ]);
  const grid = useGridKeys({
    addRow: () => setRows((r) => [...r, { item: '', qty: '' }]),
    removeRow: (i) => setRows((r) => r.filter((_, k) => k !== i)),
    insertRow: (i) => setRows((r) => [...r.slice(0, i), { item: '', qty: '' }, ...r.slice(i)]),
  });
  const set = (i: number, k: 'item' | 'qty', v: string) => setRows((r) => r.map((row, j) => (j === i ? { ...row, [k]: v } : row)));
  return (
    <div onKeyDown={grid.onKeyDown}>
      {rows.map((row, i) => (
        <div key={i} data-grid-row>
          <input aria-label={`Item ${i + 1}`} value={row.item} onChange={(e) => set(i, 'item', e.target.value)} />
          <input aria-label={`Qty ${i + 1}`} value={row.qty} onChange={(e) => set(i, 'qty', e.target.value)} />
        </div>
      ))}
    </div>
  );
}

domTest('Ctrl+Alt+Y copies a line; Ctrl+Alt+V pastes it into a blank line, or above a filled one', async () => {
  await mount(<Lines />);
  await focusOn('Item 1');
  await press('y', { ctrl: true, alt: true });
  await focusOn('Item 2');
  await press('v', { ctrl: true, alt: true });
  await until(() => val('Item 2') === 'Widget' && val('Qty 2') === '2', 'pasted into the blank line');
  // On a filled line: a new line above it gets the copy.
  await focusOn('Qty 1');
  await press('v', { ctrl: true, alt: true });
  await until(() => $$('[data-grid-row]').length === 3, 'a line inserted');
  await until(() => val('Item 1') === 'Widget' && val('Qty 1') === '2' && val('Item 2') === 'Widget', 'pasted above');
});

domTest('AltGr characters type in a line and a form (Hungarian AltGr+V "@", Polish AltGr+S "ś"); they never paste a line or Save & New', async () => {
  let saved = 0;
  await mount(
    <>
      <FormShortcuts />
      <Modal open onClose={() => {}} title="Create Invoices" footer={<Button onClick={() => saved++}>Save &amp; New</Button>}>
        <Lines />
      </Modal>
    </>,
  );
  await focusOn('Item 1');
  await press('y', { ctrl: true, alt: true }); // a line on the clipboard: a paste would show
  await focusOn('Item 2');
  await press('@', { ctrl: true, alt: true, code: 'KeyV', text: '@' });
  await press('ś', { ctrl: true, alt: true, code: 'KeyS', text: 'ś' });
  await settle(80);
  equal(val('Item 2'), '@ś', 'AltGr typed its characters');
  equal(val('Qty 2'), '', 'no line pasted');
  equal($$('[data-grid-row]').length, 2, 'no line inserted');
  equal(saved, 0, 'no Save & New');
  // The browser says AltGr is down (AltGraph): a Cyrillic letter typed with it pastes nothing either.
  const ev = new KeyboardEvent('keydown', { key: 'ґ', code: 'KeyV', ctrlKey: true, altKey: true, modifierAltGraph: true, bubbles: true, cancelable: true });
  $<HTMLInputElement>('[aria-label="Item 2"]')!.dispatchEvent(ev);
  await settle(80);
  check(!ev.defaultPrevented, 'AltGr left to type');
  equal(val('Qty 2'), '', 'still no line pasted');
  // Real Ctrl+Alt+V still pastes.
  await focusOn('Qty 2');
  await press('v', { ctrl: true, alt: true });
  await until(() => $$('[data-grid-row]').length === 3, 'Ctrl+Alt+V pastes above the filled line');
});

// ---------------------------------------------------------------------------
// QuickBooks' Tab order on a transaction form
// ---------------------------------------------------------------------------

function InvoiceLike() {
  return (
    <>
      <KeyboardBase />
      <Modal
        open
        onClose={() => {}}
        title="Create Invoices"
        footer={
          <>
            <Button variant="secondary">Memorize</Button>
            <Button variant="secondary">Cancel</Button>
            <Button>Create Invoice</Button>
          </>
        }
      >
        <div data-qb-tab-order="">
          <Button variant="secondary">Previous</Button>
          <label htmlFor="c">Customer</label>
          <select id="c">
            <option>Acme</option>
          </select>
          <label htmlFor="n">Invoice #</label>
          <DocNumberInput id="n" defaultValue="1001" />
          <label htmlFor="d">Invoice Date</label>
          <DateInput id="d" defaultValue="2026-03-15" />
          <label htmlFor="due">Due Date</label>
          <DateInput id="due" defaultValue="2026-04-15" />
          <label htmlFor="po">P.O. No.</label>
          <input id="po" />
          <label htmlFor="cl">
            Class <span>(optional)</span>
          </label>
          <select id="cl">
            <option>East</option>
          </select>
          <div data-grid-row>
            <input aria-label="Item" />
            <input aria-label="Amount" />
          </div>
          <label htmlFor="memo">Memo</label>
          <input id="memo" />
          <label htmlFor="disc">Discount</label>
          <input id="disc" />
        </div>
      </Modal>
    </>
  );
}

const tabLabel = () => {
  const el = document.activeElement as HTMLElement | null;
  return el?.id || el?.getAttribute('aria-label') || el?.textContent?.trim() || '(none)';
};

domTest('Tab follows QuickBooks: name, class, date, number, the rest, lines, memo, Save', async () => {
  await mount(<InvoiceLike />);
  await focusOn('c');
  const seen = [tabLabel()];
  for (let i = 0; i < 13; i++) {
    await press('Tab');
    seen.push(tabLabel());
  }
  equal(
    seen.join(' > '),
    'c > cl > d > n > due > po > Item > Amount > disc > memo > Create Invoice > Memorize > Cancel > Close',
    'Tab order',
  );
  await press('Tab');
  equal(tabLabel(), 'Previous', 'from the close button on to the toolbar');
  await press('Tab');
  equal(tabLabel(), 'c', 'and round to the name');
  const back = [tabLabel()];
  for (let i = 0; i < 4; i++) {
    await press('Tab', { shift: true });
    back.push(tabLabel());
  }
  equal(back.join(' < '), 'c < Previous < Close < Cancel < Memorize', 'Shift+Tab goes the same way back, wrapping in the dialog');
});

domTest('a Class drawn under the lines still comes right after the name (Enter Sales Receipts)', async () => {
  await mount(
    <>
      <KeyboardBase />
      <Modal open onClose={() => {}} title="Enter Sales Receipts" footer={<Button>Save Sale</Button>}>
        <div data-qb-tab-order="">
          <label htmlFor="cust">Customer (optional)</label>
          <input id="cust" />
          <label htmlFor="sd">Sale Date</label>
          <DateInput id="sd" defaultValue="2026-03-15" />
          <label htmlFor="sno">Sale No.</label>
          <DocNumberInput id="sno" defaultValue="SR-7" />
          <div data-grid-row>
            <input aria-label="Item" />
          </div>
          <label htmlFor="memo">Memo</label>
          <input id="memo" />
          <label htmlFor="cls">Class (optional)</label>
          <select id="cls">
            <option>East</option>
          </select>
        </div>
      </Modal>
    </>,
  );
  await focusOn('cust');
  const seen = [tabLabel()];
  for (let i = 0; i < 6; i++) {
    await press('Tab');
    seen.push(tabLabel());
  }
  equal(seen.join(' > '), 'cust > cls > sd > sno > Item > memo > Save Sale', 'sales receipt order');
});

domTest('a form can give its own QuickBooks header order (Write Checks: account, number, date, payee)', async () => {
  await mount(
    <main>
      <KeyboardBase />
      <div data-shortcut-scope data-qb-tab-order="acct no date payee">
        <label htmlFor="payee">Pay to the Order of</label>
        <input id="payee" />
        <label htmlFor="acct">Bank Account</label>
        <select id="acct">
          <option>Checking</option>
        </select>
        <label htmlFor="date">Date</label>
        <DateInput id="date" defaultValue="2026-03-15" />
        <label htmlFor="no">Check No.</label>
        <DocNumberInput id="no" defaultValue="1001" />
        <label htmlFor="memo">Memo</label>
        <input id="memo" />
        <div data-grid-row>
          <input aria-label="Account" />
        </div>
        <Button>Save &amp; Close</Button>
      </div>
    </main>,
  );
  await focusOn('acct');
  const seen = [tabLabel()];
  for (let i = 0; i < 6; i++) {
    await press('Tab');
    seen.push(tabLabel());
  }
  equal(seen.join(' > '), 'acct > no > date > payee > memo > Account > Save & Close', 'check order');
});

// ---------------------------------------------------------------------------
// Save & New
// ---------------------------------------------------------------------------

/** A form with Save & New. `save` decides what a save does: 'fail', 'ok' or 'ask' (a question first). */
function SaveNewForm({ save }: { save: 'fail' | 'ok' | 'ask' }) {
  const [open, setOpen] = React.useState(true);
  const [opened, setOpened] = React.useState(0);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [asking, setAsking] = React.useState(false);
  const finish = () => {
    setSaving(true);
    window.setTimeout(() => {
      setSaving(false);
      if (save === 'fail') setError('The date is in a closed period.');
      else setOpen(false);
    }, 150);
  };
  return (
    <>
      <main>
        <button
          type="button"
          data-shortcut="new"
          onClick={() => {
            setOpened((n) => n + 1);
            setError('');
            setOpen(true);
          }}
        >
          New Invoice
        </button>
        <span data-opened>{opened}</span>
        <span data-state>{open ? 'open' : 'closed'}</span>
      </main>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Create Invoices"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <SaveAndNewButton />
            <Button loading={saving} onClick={() => (save === 'ask' ? setAsking(true) : finish())}>
              Save &amp; Close
            </Button>
          </>
        }
      >
        <Input aria-label="Memo" defaultValue="" />
        {error && <p role="alert">{error}</p>}
      </Modal>
      <Modal
        open={asking}
        onClose={() => setAsking(false)}
        title="This customer is over the credit limit"
        footer={
          <Button
            onClick={() => {
              setAsking(false);
              finish();
            }}
          >
            Yes
          </Button>
        }
      >
        <p>Save anyway?</p>
      </Modal>
    </>
  );
}

const openedForms = () => $('[data-opened]')?.textContent;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

domTest('Save & New: after a save that worked, a blank form opens', async () => {
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <SaveNewForm save="ok" />
    </>,
  );
  await click(button('Save & New'));
  await until(() => openedForms() === '1', 'a new form after the save');
  equal(state(), 'open', 'the new form is open');
});

domTest('Save & New: a save that asks a question first still opens the blank form afterwards', async () => {
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <SaveNewForm save="ask" />
    </>,
  );
  await click(button('Save & New'));
  await until(() => !!button('Yes'), 'the question');
  await click(button('Yes'));
  await until(() => openedForms() === '1', 'a new form after answering Yes');
});

domTest('Save & New: after a save that failed, closing the form does not open a blank one', async () => {
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <SaveNewForm save="fail" />
    </>,
  );
  await click(button('Save & New'));
  await until(() => !!$('[role="alert"]'), 'the error');
  equal(state(), 'open', 'the form stays open on the error');
  // The user gives up on this form. Save & New was waiting, for up to 15 seconds, for it to close.
  await click(button('Cancel'));
  equal(state(), 'closed', 'closed by Cancel');
  await wait(500);
  equal(openedForms(), '0', 'no blank form');
  equal(state(), 'closed', 'still closed');
});

domTest('Save & New: after a save that failed, Esc on the form does not open a blank one either', async () => {
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <SaveNewForm save="fail" />
    </>,
  );
  await click(button('Save & New'));
  await until(() => !!$('[role="alert"]'), 'the error');
  await press('Escape');
  await until(() => state() === 'closed', 'closed by Esc');
  await wait(500);
  equal(openedForms(), '0', 'no blank form');
});

// ---------------------------------------------------------------------------
// A page's own Edit / Cancel edit on a form that was changed (Write Checks)
// ---------------------------------------------------------------------------

function PageFormWithList() {
  const [loaded, setLoaded] = React.useState('new');
  const [payee, setPayee] = React.useState('');
  const scope = React.useRef<HTMLDivElement>(null);
  const discard = useDiscardGuard();
  const load = (what: string) => {
    setLoaded(what);
    setPayee(what === 'new' ? '' : 'Saved payee');
  };
  return (
    <main>
      <div ref={scope} data-shortcut-scope>
        <TransactionNav sourceRef={loaded === 'new' ? null : `expense:${loaded}`} onPrevious={null} onNext={null} onRevert={() => load(loaded)} loadKey={loaded} />
        <Input aria-label="Payee" value={payee} onChange={(e) => setPayee(e.target.value)} />
        <button type="button" onClick={() => discard.askFirst(scope.current, () => load('new'))}>
          Cancel edit
        </button>
      </div>
      <button type="button" onClick={() => discard.askFirst(scope.current, () => load('check-7'))}>
        Edit check 7
      </button>
      <span data-loaded>{loaded}</span>
      {discard.dialog}
    </main>
  );
}

const loadedNow = () => $('[data-loaded]')?.textContent;
const discardQuestion = () => $$('[role="dialog"], [role="alertdialog"]').find((d) => /Discard your changes/.test(d.textContent ?? '')) ?? null;

domTest('Edit in the list on an untouched form opens the transaction at once', async () => {
  await mount(<PageFormWithList />);
  await click(button('Edit check 7'));
  equal(loadedNow(), 'check-7', 'loaded');
  check(!discardQuestion(), 'no question on an unchanged form');
});

domTest('Edit in the list, and Cancel edit, ask before discarding a check that was typed', async () => {
  await mount(<PageFormWithList />);
  await focusOn('Payee');
  await typeText('Shell');
  await click(button('Edit check 7'));
  check(!!discardQuestion(), 'asks first');
  equal(loadedNow(), 'new', 'nothing loaded yet');
  equal(val('Payee'), 'Shell', 'the typed check is still there');
  // No: stay on the typed check.
  await click(button('Cancel', discardQuestion()!));
  equal(val('Payee'), 'Shell', 'kept after Cancel');
  // Yes: discard it and open the saved one.
  await click(button('Edit check 7'));
  await click(button('Discard changes'));
  equal(loadedNow(), 'check-7', 'loaded after Discard changes');
  // The saved check, changed, then "Cancel edit".
  await focusOn('Payee');
  await typeText('x');
  await click(button('Cancel edit'));
  check(!!discardQuestion(), 'Cancel edit asks too');
  equal(loadedNow(), 'check-7', 'still on the check');
});

// A picker with no Quick Add (Class, Customer:Job, a report filter): text that is not on its list.
function PickerForm({ quickAdd }: { quickAdd?: boolean }) {
  const [id, setId] = React.useState('c1');
  const [asked, setAsked] = React.useState('');
  return (
    <>
      <TypeaheadSelect
        aria-label="Class"
        value={id}
        onChange={setId}
        choices={[
          { id: 'c1', label: 'East' },
          { id: 'c2', label: 'West' },
        ]}
        onUnknown={quickAdd ? setAsked : undefined}
      />
      <input aria-label="Memo" />
      <output data-chosen>{id || 'none'}</output>
      <output data-asked>{asked}</output>
      <Toaster />
    </>
  );
}

domTest('a picker without Quick Add says so when the text typed is not on its list', async () => {
  await mount(<PickerForm />);
  const picker = $<HTMLInputElement>('[aria-label="Class"]');
  await focus(picker, 'the Class picker');
  picker!.select();
  await typeText('Nrth');
  await press('Escape'); // closes only the list
  await focus($('[aria-label="Memo"]'), 'the next field');
  // The choice is cleared (never the entry that was there before), and the person is told why
  // the field is suddenly empty. It used to clear without a word.
  equal($('[data-chosen]')!.textContent, 'none', 'nothing is chosen');
  equal(picker!.value, '', 'the field is empty');
  await until(() => textOf().includes('"Nrth" is not on the list'), 'a message names the text that was not found');
});

domTest('a picker with Quick Add hands the text over instead, without that message', async () => {
  await mount(<PickerForm quickAdd />);
  const picker = $<HTMLInputElement>('[aria-label="Class"]');
  await focus(picker, 'the Class picker');
  picker!.select();
  await typeText('Nrth');
  await press('Escape');
  await focus($('[aria-label="Memo"]'), 'the next field');
  equal($('[data-asked]')!.textContent, 'Nrth', 'the form is asked about the name');
  await settle(100);
  check(!textOf().includes('is not on the list'), 'no message: the form offers to add it');
});

void runDomTests();
