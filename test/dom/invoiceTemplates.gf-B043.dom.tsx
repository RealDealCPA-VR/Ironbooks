// Gap audit B043 (F36-06, F55-05) on the invoice list:
//  - F36-06: PDF and Email on an invoice row offer the company's invoice form templates, as the
//    other sales forms do, and send the one picked (the routes already took templateId). With no
//    templates to choose from, PDF opens the invoice at once with the default template.
//  - F55-05: when the mail server is set up in the file but its password was typed on another
//    computer, the Email window says to type the password once here, not "Email is not set up yet".
//  - F55-05, the same on the Needs attention reminder panel, Print & Send Forms and a report's Email.
import * as React from 'react';
import InvoicesPage from '@/app/invoices/page';
import SendFormsPage from '@/app/invoices/send-forms/page';
import ReportToolbar, { type ExportTable } from '@/app/reports/_components/ReportToolbar';
import AttentionInbox from '@/components/AttentionInbox';
import type { AttentionResult } from '@/lib/services/attention';
import { Toaster } from '@/components/ui';
import { setTestPathname } from './stubs/next-navigation';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CUST = id(1);
const INV = id(10);
const MODERN = id(21);
const PACKING = id(22);
const RETIRED = id(23);

const invoice = {
  id: INV,
  invoiceNumber: 1001,
  refNumber: '1001',
  customerId: CUST,
  date: '2026-12-01T00:00:00.000Z',
  dueDate: '2026-12-31T00:00:00.000Z',
  total: '150.00',
  balanceDue: '150.00',
  status: 'open',
};

function routes(extra: Record<string, unknown>) {
  return {
    'GET /api/invoices': [invoice],
    'GET /api/customers': [{ id: CUST, displayName: 'Acme Builders', isActive: true }],
    'GET /api/email/status': { configured: true },
    'GET /api/items': { items: [] },
    'GET /api/tax-rates': [],
    'GET /api/classes': [],
    'GET /api/jobs': [],
    'GET /api/preferences': { company: {}, my: {} },
    ...extra,
  };
}

/** Run `fn` with window.open noting the URLs it was asked to open (PDFs open in a new window). */
async function withWindowOpen(fn: (opened: string[]) => Promise<void>) {
  const opened: string[] = [];
  const realOpen = window.open;
  window.open = ((url?: string | URL) => {
    opened.push(String(url));
    return {} as Window;
  }) as typeof window.open;
  try {
    await fn(opened);
  } finally {
    window.open = realOpen;
  }
}

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const invoiceRow = () => $$('table tbody tr').find((r) => textOf(r).includes('1001')) ?? null;
const dialogTitled = (title: string) => $$('[role="dialog"]').find((d) => textOf(d.querySelector('h2')).startsWith(title)) ?? null;
const sent = (calls: FetchCall[], method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

// First, while nothing has filled the page's template list: a role that cannot read the list (or a
// company with none) prints at once, with the invoice default template.
domTest('Invoice list: with no templates to choose from, PDF opens the invoice at once', async () => {
  const calls = stubFetch(routes({ 'GET /api/form-templates': reply(403, { error: 'Not allowed', code: 'FORBIDDEN' }) }));
  await withWindowOpen(async (opened) => {
    await mount(
      <>
        <InvoicesPage />
        <Toaster />
      </>,
    );
    await until(() => invoiceRow(), 'the invoice row');
    await until(() => calls.some((c) => c.path === '/api/form-templates?formType=invoice'), 'the invoice templates are asked for');
    await settle(60);
    await click(button(/PDF/, invoiceRow()!), 'PDF');
    await until(() => opened.length === 1, 'the PDF opens');
    equal(opened[0], `/api/invoices/${INV}/pdf`, 'the invoice default template');
    check(!dialogTitled('Print Invoice'), 'nothing to choose, so no picker');
  });
  await unmount();
});

domTest('Invoice list: PDF and Email offer the invoice templates and use the one picked', async () => {
  const calls = stubFetch(
    routes({
      'GET /api/form-templates': [
        { id: MODERN, name: 'Modern', isDefault: true, isActive: true },
        { id: PACKING, name: 'Contractor', isDefault: false, isActive: true },
        { id: RETIRED, name: 'Old layout', isDefault: false, isActive: false },
      ],
      [`POST /api/invoices/${INV}/email`]: { ok: true },
    }),
  );
  await withWindowOpen(async (opened) => {
    await mount(
      <>
        <InvoicesPage />
        <Toaster />
      </>,
    );
    await until(() => invoiceRow(), 'the invoice row');
    await until(() => calls.some((c) => c.path === '/api/form-templates?formType=invoice'), 'the invoice templates are asked for');
    await settle(60);

    // Print: pick a template, then open.
    await click(button(/PDF/, invoiceRow()!), 'PDF');
    const box = await until(() => dialogTitled('Print Invoice #1001'), 'the print window');
    const pick = await until(() => $<HTMLSelectElement>('#inv-print-tpl', box), 'the template picker');
    const options = $$<HTMLOptionElement>('option', pick).map((o) => textOf(o));
    equal(JSON.stringify(options), JSON.stringify(['Default (Modern)', 'Modern', 'Contractor']), 'the active templates, the default first');
    equal(opened.length, 0, 'nothing opens before the choice');
    await setValue(pick, PACKING, 'the template');
    await click(button('Open to print', box), 'Open to print');
    await until(() => opened.length === 1, 'the PDF opens');
    equal(opened[0], `/api/invoices/${INV}/pdf?templateId=${PACKING}`, 'with the template picked');
    await until(() => !dialogTitled('Print Invoice'), 'the print window closes');

    // Print again with the default: no templateId, so the invoice default template is used.
    await click(button(/PDF/, invoiceRow()!), 'PDF again');
    const again = await until(() => dialogTitled('Print Invoice #1001'), 'the print window');
    equal($<HTMLSelectElement>('#inv-print-tpl', again)?.value, '', 'it starts on the default');
    await click(button('Open to print', again), 'Open to print');
    await until(() => opened.length === 2, 'the PDF opens');
    equal(opened[1], `/api/invoices/${INV}/pdf`, 'the default template');

    // Email: the same picker; the template is sent with the address.
    await click(button(/Email/, invoiceRow()!), 'Email');
    const mail = await until(() => dialogTitled('Email Invoice #1001'), 'the email window');
    const mailPick = await until(() => $<HTMLSelectElement>('#inv-email-tpl', mail), 'the template picker');
    await setValue(mailPick, PACKING, 'the template');
    await setValue($<HTMLInputElement>('#email-to', mail), 'ap@acme.example', 'Recipient Email');
    await click(button('Send Email', mail), 'Send Email');
    const post = await until(() => sent(calls, 'POST', `/api/invoices/${INV}/email`)[0], 'the invoice is emailed');
    equal(JSON.stringify(post.body), JSON.stringify({ to: 'ap@acme.example', templateId: PACKING }), 'the address and the template');
    await until(() => textOf().includes('Invoice #1001 emailed successfully.'), 'it says so');
  });
  await unmount();
});

domTest('Invoice list: set up on another computer, Email says to type the password here', async () => {
  const calls = stubFetch(routes({ 'GET /api/email/status': { configured: false, source: 'file', passwordNotHere: true } }));
  await mount(
    <>
      <InvoicesPage />
      <Toaster />
    </>,
  );
  await until(() => invoiceRow(), 'the invoice row');
  const emailButton = button(/Email/, invoiceRow()!);
  equal(emailButton?.title, 'Type the mail password on this computer first', 'the button says why it cannot send');
  await click(emailButton, 'Email');
  const mail = await until(() => dialogTitled('Email Invoice #1001'), 'the email window');
  const text = textOf(mail);
  check(text.includes('Type the mail password on this computer.'), `the password is asked for (got "${text}")`);
  check(text.includes('kept on the computer where it was typed'), 'and why');
  check(!text.includes('Email is not set up yet'), 'it does not say email is not set up');
  check($('a[href="/settings?tab=sendForms"]', mail), 'a link to Preferences > Send Forms');
  check(button('Send Email', mail)?.disabled, 'Send Email is off');
  equal(sent(calls, 'POST', `/api/invoices/${INV}/email`).length, 0, 'nothing was sent');
  await unmount();
});

function attention(passwordNotHere: boolean): AttentionResult {
  return {
    asOf: '2026-12-20',
    items: [
      {
        key: `overdue_invoice:${INV}`,
        kind: 'overdue_invoice',
        title: 'Acme Builders is 19 days late paying invoice 1001',
        detail: 'It was due Dec 1.',
        amount: '150.00',
        date: '2026-12-01',
        urgency: 19,
        severity: 'urgent',
        href: `/invoices?focus=${INV}`,
        action: { type: 'email_reminder' },
        data: {
          invoiceId: INV,
          invoiceNumber: '1001',
          customerId: CUST,
          customerName: 'Acme Builders',
          customerEmail: 'ap@acme.example',
          daysOverdue: 19,
          reminder: { subject: 'Invoice 1001 is overdue', body: 'Please pay.' },
        },
      },
    ],
    counts: { overdue_invoice: 1 } as AttentionResult['counts'],
    total: 1,
    hiddenCount: 0,
    accountOptions: [],
    emailConfigured: false,
    emailPasswordNotHere: passwordNotHere,
    homeCurrency: 'USD',
  };
}

domTest('Needs attention: the reminder panel says to type the mail password, or that email is not set up', async () => {
  stubFetch({});
  for (const passwordNotHere of [true, false]) {
    await mount(<AttentionInbox initial={attention(passwordNotHere)} />);
    await click(await until(() => button(/Send reminder/), 'Send reminder'), 'Send reminder');
    const note = await until(() => $('[role="note"]'), 'the email note');
    const text = textOf(note);
    if (passwordNotHere) {
      check(text.includes('Type the mail password on this computer.'), `the password is asked for (got "${text}")`);
      check(!text.includes("Email isn't set up yet"), 'it does not say email is not set up');
    } else {
      check(text.includes("Email isn't set up yet"), `not set up (got "${text}")`);
    }
    check($('a[href="/settings?tab=sendForms"]', note), 'a link to Preferences > Send Forms');
    check(!button(/Email reminder with invoice attached/), 'it cannot send from here');
    await unmount();
  }
});

// The other two screens that read GET /api/email/status (added by the check of B043).
const PASSWORD_ELSEWHERE = { configured: false, source: 'file', fromEmail: 'billing@acme.test', useSenderAddress: true, passwordNotHere: true };

domTest('Print & Send Forms: set up on another computer, says to type the password here', async () => {
  const calls = stubFetch({
    'GET /api/sales-forms/queue': { items: [] },
    'GET /api/email/status': PASSWORD_ELSEWHERE,
    'GET /api/customers': [],
  });
  await mount(
    <>
      <Toaster />
      <SendFormsPage />
    </>,
  );
  const note = await until(() => $('.bg-amber-50'), 'the email note');
  const text = textOf(note);
  check(text.includes('kept on the computer where it was typed'), `the password is asked for (got "${text}")`);
  check(!text.includes('Email is not set up yet'), 'it does not say email is not set up');
  check($('a[href="/settings?tab=sendForms"]', note), 'a link to Preferences > Send Forms');
  check(button('Send selected')?.disabled, 'Send selected is off');
  equal(calls.filter((c) => c.method === 'POST').length, 0, 'nothing was sent');
  await unmount();
});

const TABLE: ExportTable = {
  filename: 'ar-aging-summary',
  title: 'A/R Aging Summary',
  columns: [{ header: 'Customer' }, { header: 'Total', numeric: true }],
  rows: [['Globex LLC', 120.5]],
};

domTest("A report's Email: set up on another computer, says to type the password here", async () => {
  setTestPathname('/reports/ar-aging');
  const calls = stubFetch({ 'GET /api/email/status': PASSWORD_ELSEWHERE });
  await mount(<ReportToolbar table={TABLE} reportKey="ar-aging-summary" />);
  await click(button('Email'), 'Email');
  const note = await until(() => $('[data-report-email-setup]'), 'the password note');
  const text = textOf(note);
  check(text.includes('kept on the computer where it was typed'), `the password is asked for (got "${text}")`);
  check(!text.includes('not set up'), 'it does not say email is not set up');
  equal(note.querySelector('a')?.getAttribute('href'), '/settings?tab=sendForms', 'the note links to Preferences > Send Forms');
  const dialog = $('[role="dialog"]')!;
  await setValue($<HTMLInputElement>('#report-email-to'), 'ap@globex.test', 'the address');
  check(button('Send', dialog)?.disabled, 'Send stays off');
  equal(calls.filter((c) => c.method === 'POST').length, 0, 'nothing was posted');
  await unmount();
});

void runDomTests();
