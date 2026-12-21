// Gap audit batch B015, in a browser window:
//  - F27-01: "Save as my template" (Letters & Labels) and the Doc Center inbox's description asked
//    through window.prompt, which the desktop app (Electron) does not show, so neither ever reached
//    the server. Both now ask in the app's own dialog.
//  - F27-02 / F28-03 / F48-09: a letter template you saved could not be changed or deleted from any
//    screen (PATCH / DELETE /api/letters/templates/:id had no caller). Your own templates now have
//    Update my template, Rename and Delete template on the Letters screen; built-in letters do not.
import * as React from 'react';
import LettersPage from '@/app/letters/page';
import DocCenterPage from '@/app/attachments/page';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialog = () => $('[role="dialog"]');
const calls = (all: FetchCall[], method: string, path: string) => all.filter((c) => c.method === method && c.path === path);

/**
 * window.prompt as the desktop app has it: nothing is shown and nothing comes back. Records every
 * call so a test can say the page never relied on it.
 */
function noPromptWindow(): { asked: string[]; restore: () => void } {
  const real = window.prompt;
  const asked: string[] = [];
  window.prompt = ((message?: string) => {
    asked.push(String(message ?? ''));
    return null;
  }) as typeof window.prompt;
  return { asked, restore: () => (window.prompt = real) };
}

// ---------------------------------------------------------------------------
// Letters & Labels
// ---------------------------------------------------------------------------

interface Tpl {
  id: string;
  category: string;
  name: string;
  body: string;
  builtIn: boolean;
}

const BUILTINS: Tpl[] = [
  { id: 'builtin:collection-friendly', category: 'collection', name: 'Friendly reminder', body: 'Dear {{recipient.name}}, a friendly reminder.', builtIn: true },
  { id: 'builtin:customer-thanks', category: 'customer', name: 'Thank you for your business', body: 'Thank you, {{recipient.name}}.', builtIn: true },
];

/** The letters API over an in-memory list of templates (built-in ones refuse changes, as on the server). */
function lettersApi(own: Tpl[]) {
  let templates = [...BUILTINS, ...own];
  let next = 1;
  const byId = (call: FetchCall) => decodeURIComponent(call.path.split('/').pop() ?? '');
  return {
    'GET /api/letters/recipients': [],
    'GET /api/letters/templates': () => templates,
    'POST /api/letters/templates': (call: FetchCall) => {
      const b = call.body as { category: string; name: string; body: string };
      const row: Tpl = { id: `tpl-new-${next++}`, category: b.category, name: b.name, body: b.body, builtIn: false };
      templates = [...templates, row];
      return row;
    },
    'PATCH /api/letters/templates/tpl-mine': (call: FetchCall) => {
      const id = byId(call);
      templates = templates.map((t) => (t.id === id ? { ...t, ...(call.body as Partial<Tpl>) } : t));
      return templates.find((t) => t.id === id);
    },
    'DELETE /api/letters/templates/tpl-mine': (call: FetchCall) => {
      const id = byId(call);
      templates = templates.filter((t) => t.id !== id);
      return { __status: 204 };
    },
  };
}

const letterSelect = () => $<HTMLSelectElement>('#ltr-template');
const letterText = () => $<HTMLTextAreaElement>('textarea[aria-label="Letter text"]');
const optionText = (id: string) => textOf(letterSelect()?.querySelector(`option[value="${CSS.escape(id)}"]`) ?? null);

domTest('Letters: Save as my template asks for the name in the app, not window.prompt', async () => {
  const prompt = noPromptWindow();
  try {
    const all = stubFetch(lettersApi([]));
    await mount(
      <>
        <Toaster />
        <LettersPage />
      </>,
    );
    await until(() => letterSelect()?.value === 'builtin:collection-friendly', 'the first collection letter picked');
    await setValue(letterText(), 'Hello {{recipient.name}}, our new hours start Monday.', 'the letter text');

    // Cancel sends nothing.
    await click(button('Save as my template'), 'Save as my template');
    await until(() => dialog(), 'the name dialog');
    equal(prompt.asked.length, 0, 'window.prompt was not used');
    await click(button('Cancel', dialog()!), 'Cancel');
    await until(() => !dialog(), 'the dialog closed');
    equal(calls(all, 'POST', '/api/letters/templates').length, 0, 'Cancel saved nothing');

    // A blank name cannot be saved; a name saves the letter as typed under the letter's category.
    await click(button('Save as my template'), 'Save as my template');
    const field = await until(() => $<HTMLInputElement>('#ltr-template-name'), 'the name field');
    check(button('Save', dialog()!)?.disabled, 'Save is off while the name is blank');
    await setValue(field, '  New hours  ', 'the name field');
    await click(button('Save', dialog()!), 'Save');
    const post = await until(() => calls(all, 'POST', '/api/letters/templates')[0], 'the template was saved');
    equal(
      JSON.stringify(post.body),
      JSON.stringify({ category: 'collection', name: 'New hours', body: 'Hello {{recipient.name}}, our new hours start Monday.' }),
      'what was saved',
    );
    await until(() => !dialog(), 'the dialog closed after saving');
    await until(() => letterSelect()?.value === 'tpl-new-1', 'the new template is picked');
    check(optionText('tpl-new-1').includes('New hours (yours)'), `the new template is in the list as yours (got "${optionText('tpl-new-1')}")`);
    equal(prompt.asked.length, 0, 'window.prompt was never used');
  } finally {
    prompt.restore();
  }
});

domTest('Letters: your own template can be updated, renamed and deleted; built-in letters cannot', async () => {
  const prompt = noPromptWindow();
  try {
    const mine: Tpl = { id: 'tpl-mine', category: 'customer', name: 'Holiday hours', body: 'We close Dec 24.', builtIn: false };
    const all = stubFetch(lettersApi([mine]));
    await mount(
      <>
        <Toaster />
        <LettersPage />
      </>,
    );
    await until(() => letterSelect()?.value === 'builtin:collection-friendly', 'a built-in letter picked first');
    check(!button('Rename') && !button('Delete template') && !button('Update my template'), 'a built-in letter has no Rename / Delete / Update');

    await setValue(letterSelect(), 'tpl-mine', 'the Letter list');
    await until(() => letterText()?.value === 'We close Dec 24.', 'your template is loaded');
    check(button('Update my template')?.disabled, 'Update is off until the text changes');

    // Update: the edited text is saved into the template.
    await setValue(letterText(), 'We close Dec 24-26.', 'the letter text');
    await click(button('Update my template'), 'Update my template');
    const patch = await until(() => calls(all, 'PATCH', '/api/letters/templates/tpl-mine')[0], 'the template was updated');
    equal(JSON.stringify(patch.body), JSON.stringify({ body: 'We close Dec 24-26.' }), 'what was updated');
    await until(() => button('Update my template')?.disabled, 'Update is off again once saved');

    // Rename, in the app's dialog with the current name filled in.
    await click(button('Rename'), 'Rename');
    const field = await until(() => $<HTMLInputElement>('#ltr-template-name'), 'the name field');
    equal(field.value, 'Holiday hours', 'the current name is filled in');
    await setValue(field, 'Holiday closing', 'the name field');
    await click(button('Save', dialog()!), 'Save');
    await until(() => calls(all, 'PATCH', '/api/letters/templates/tpl-mine').length === 2, 'the rename was sent');
    equal(JSON.stringify(calls(all, 'PATCH', '/api/letters/templates/tpl-mine')[1].body), JSON.stringify({ name: 'Holiday closing' }), 'the rename');
    await until(() => !dialog() && optionText('tpl-mine').includes('Holiday closing (yours)'), 'the new name in the list');
    equal(letterText()?.value, 'We close Dec 24-26.', 'renaming keeps the text');

    // Delete asks first; Cancel keeps it.
    await click(button('Delete template'), 'Delete template');
    await until(() => dialog() && textOf(dialog()).includes('Holiday closing'), 'the delete question names the template');
    await click(button('Cancel', dialog()!), 'Cancel');
    await until(() => !dialog(), 'the question closed');
    equal(calls(all, 'DELETE', '/api/letters/templates/tpl-mine').length, 0, 'Cancel deleted nothing');

    await click(button('Delete template'), 'Delete template');
    await until(() => dialog(), 'the delete question');
    await click(button('Delete', dialog()!), 'Delete');
    await until(() => calls(all, 'DELETE', '/api/letters/templates/tpl-mine').length === 1, 'the template was deleted');
    await until(() => !letterSelect()?.querySelector('option[value="tpl-mine"]'), 'the template left the list');
    await until(() => letterSelect()?.value === 'builtin:collection-friendly', 'a built-in letter is picked instead');
    equal(prompt.asked.length, 0, 'window.prompt was never used');
  } finally {
    prompt.restore();
  }
});

// ---------------------------------------------------------------------------
// Doc Center inbox: description
// ---------------------------------------------------------------------------

domTest('Doc Center: a document description is typed in the app, not window.prompt', async () => {
  const prompt = noPromptWindow();
  try {
    let doc = {
      id: 'doc-1',
      entityType: null,
      entityId: null,
      description: null as string | null,
      filename: 'receipt-0412.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 2048,
      storagePath: 'x',
      createdAt: '2026-12-01T10:00:00.000Z',
    };
    const all = stubFetch({
      'GET /api/attachments': () => [doc],
      'GET /api/invoices': [],
      'PATCH /api/attachments/doc-1': (call: FetchCall) => {
        const d = (call.body as { description?: string | null }).description;
        doc = { ...doc, description: d?.trim() || null };
        return doc;
      },
    });
    await mount(
      <>
        <Toaster />
        <DocCenterPage />
      </>,
    );
    const name = await until(() => button('receipt-0412.pdf'), 'the inbox document');

    // Cancel sends nothing.
    await click(name, 'the document name');
    await until(() => dialog(), 'the description dialog');
    equal(prompt.asked.length, 0, 'window.prompt was not used');
    check(textOf(dialog()).includes('receipt-0412.pdf'), 'the dialog names the document');
    await click(button('Cancel', dialog()!), 'Cancel');
    await until(() => !dialog(), 'the dialog closed');
    equal(calls(all, 'PATCH', '/api/attachments/doc-1').length, 0, 'Cancel saved nothing');

    // Save sends the description and the inbox shows it.
    await click(button('receipt-0412.pdf'), 'the document name');
    const field = await until(() => $<HTMLInputElement>('#doc-description'), 'the description field');
    equal(field.value, '', 'no description yet');
    await setValue(field, 'Office chair, April', 'the description field');
    await click(button('Save', dialog()!), 'Save');
    const patch = await until(() => calls(all, 'PATCH', '/api/attachments/doc-1')[0], 'the description was saved');
    equal(JSON.stringify(patch.body), JSON.stringify({ description: 'Office chair, April' }), 'what was saved');
    await until(() => !dialog() && textOf().includes('Office chair, April'), 'the inbox shows the description');

    // Editing again starts from the saved description.
    await click(button('receipt-0412.pdf'), 'the document name');
    const again = await until(() => $<HTMLInputElement>('#doc-description'), 'the description field again');
    equal(again.value, 'Office chair, April', 'the saved description is filled in');
    equal(prompt.asked.length, 0, 'window.prompt was never used');
  } finally {
    prompt.restore();
  }
});

runDomTests();
