// Gap audit batch B029, in a browser window:
//  - F28-04 / F39-10: a time entry could only be added and deleted (the update route had no screen
//    caller), and time could not be put on a job from the screen. Rows now have Edit (not for
//    invoiced time; paid time keeps its employee, date and hours), and the Customer field is
//    QuickBooks' Customer:Job, so a job can be picked when logging or editing time.
//  - F48-10: the Doc Center's By record offered Paycheck and Other with no way to pick a record,
//    and vendor credits, bill payments and leads (which documents can be filed to) had no picker.
//  - F46-04: a teammate connected over the network was offered "I forgot my password", the reset
//    forms and "Forgot the file password?", which always end in a refusal there. They are told to
//    ask an Admin (or the computer that has the file open) instead.
import * as React from 'react';
import TimeTrackingPage from '@/app/time-tracking/page';
import DocCenterPage from '@/app/attachments/page';
import LoginPage from '@/app/login/page';
import ResetPasswordPage from '@/app/reset-password/page';
import UnlockPage from '@/app/unlock/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialog = () => $('[role="dialog"]');
const optionTexts = (sel: HTMLSelectElement | null) => (sel ? [...sel.options].map((o) => o.textContent?.trim() ?? '') : []);
const calls = (all: FetchCall[], method: string, prefix: string) => all.filter((c) => c.method === method && c.path.startsWith(prefix));

// ---------------------------------------------------------------------------
// Time Tracking: Edit and Customer:Job
// ---------------------------------------------------------------------------

const ENTRY_BASE = {
  employeeId: 'e1',
  serviceItemId: null,
  billable: true,
  rate: '80.00',
  createdAt: '2026-12-01T00:00:00.000Z',
};
const ENTRIES = [
  { ...ENTRY_BASE, id: 't1', customerId: 'c1', jobId: null, date: '2026-12-01T00:00:00.000Z', hours: '2.50', description: 'Fix sink', invoicedInvoiceId: null },
  { ...ENTRY_BASE, id: 't2', customerId: 'c1', jobId: 'j1', date: '2026-12-02T00:00:00.000Z', hours: '4.00', description: 'Cabinets [payroll:pc9]', invoicedInvoiceId: null },
  { ...ENTRY_BASE, id: 't3', customerId: 'c1', jobId: null, date: '2026-12-03T00:00:00.000Z', hours: '1.00', description: 'Billed visit', invoicedInvoiceId: 'inv1' },
];

function timeRoutes() {
  return {
    'GET /api/time-entries': ENTRIES,
    'GET /api/customers': [{ id: 'c1', displayName: 'Acme' }, { id: 'c2', displayName: 'Birch Co' }],
    'GET /api/employees': [{ id: 'e1', firstName: 'Pat', lastName: 'Lee', isActive: true }],
    'GET /api/jobs': [
      { id: 'j1', name: 'Kitchen', customerId: 'c1', isActive: true },
      { id: 'j2', name: 'Old porch', customerId: 'c1', isActive: false },
      { id: 'j3', name: 'Office', customerId: 'c2', isActive: true },
    ],
    'GET /api/items': { items: [] },
    'PATCH /api/time-entries/t1': {},
    'PATCH /api/time-entries/t2': {},
    'POST /api/time-entries': reply(201, {}),
  };
}

async function openTimeTracking() {
  const log = stubFetch(timeRoutes());
  await mount(
    <>
      <Toaster />
      <TimeTrackingPage />
    </>,
  );
  await until(() => textOf().includes('Fix sink') && textOf().includes('Acme:Kitchen'), 'the time entries, with the job of t2');
  return log;
}

const row = (id: string) => $(`tr[data-time-entry="${id}"]`);

domTest('Time Tracking: Edit changes an entry, and a job can be picked (Customer:Job)', async () => {
  const log = await openTimeTracking();
  check(button('Edit', row('t1')!), 'an unbilled entry has Edit');
  check(!button('Edit', row('t3')!), 'invoiced time has no Edit');

  await click(button('Edit', row('t1')!), 'Edit on t1');
  await until(() => dialog() && textOf(dialog()).includes('Edit Time Entry'), 'the Edit Time Entry form');
  equal($<HTMLInputElement>('#time-hours')?.value, '2.50', 'the hours are filled in');
  equal($<HTMLInputElement>('#time-date')?.value, '2026-12-01', 'the date is filled in');
  equal($<HTMLInputElement>('#time-description')?.value, 'Fix sink', 'the description is filled in');
  const picker = $<HTMLSelectElement>('#time-customer');
  equal(picker?.value, 'c1', 'the customer is picked');
  const choices = optionTexts(picker);
  check(choices.includes('Acme:Kitchen') && choices.includes('Birch Co:Office'), `the jobs are offered under their customers: ${choices.join(' | ')}`);
  check(!choices.includes('Acme:Old porch'), 'an inactive job is not offered for new time');

  await setValue(picker, 'job:j1', 'the Customer:Job field');
  await setValue($<HTMLInputElement>('#time-hours'), '3', 'the hours');
  await click(button('Save', dialog()!), 'Save');
  const patch = await until(() => calls(log, 'PATCH', '/api/time-entries/t1')[0], 'the PATCH of t1');
  const body = patch.body as Record<string, unknown>;
  equal(body.customerId, 'c1', 'the job’s customer is sent');
  equal(body.jobId, 'j1', 'the job is sent');
  equal(body.hours, '3', 'the new hours are sent');
  equal(body.date, '2026-12-01', 'the date is sent');
  equal(body.employeeId, 'e1', 'the employee is sent');
  await until(() => !dialog(), 'the form closes after saving');
  check(!calls(log, 'POST', '/api/time-entries').length, 'an edit does not log a new entry');
});

domTest('Time Tracking: paid time is edited without its employee, date and hours', async () => {
  const log = await openTimeTracking();
  check(!button('Delete', row('t2')!), 'paid time still cannot be deleted');
  await click(button('Edit', row('t2')!), 'Edit on the paid entry');
  await until(() => dialog() && textOf(dialog()).includes('paid on a paycheck'), 'the note that the time was paid');
  check($<HTMLInputElement>('#time-hours')?.disabled, 'the hours are locked');
  check($<HTMLInputElement>('#time-date')?.disabled, 'the date is locked');
  check($<HTMLSelectElement>('#time-employee')?.disabled, 'the employee is locked');
  equal($<HTMLInputElement>('#time-description')?.value, 'Cabinets', 'the payroll mark is not shown in the description');
  equal($<HTMLSelectElement>('#time-customer')?.value, 'job:j1', 'the job is picked');
  await setValue($<HTMLInputElement>('#time-description'), 'Cabinet doors', 'the description');
  await click(button('Save', dialog()!), 'Save');
  const patch = await until(() => calls(log, 'PATCH', '/api/time-entries/t2')[0], 'the PATCH of t2');
  const body = patch.body as Record<string, unknown>;
  check(!('hours' in body) && !('date' in body) && !('employeeId' in body), `nothing the paycheck paid is sent: ${JSON.stringify(body)}`);
  equal(body.description, 'Cabinet doors', 'the new description is sent');
  equal(body.jobId, 'j1', 'the job stays');
});

domTest('Time Tracking: Log Time puts new time on a job', async () => {
  const log = await openTimeTracking();
  await click(button('Log Time'), 'Log Time');
  await until(() => dialog() && $('#time-customer'), 'the Log Time form');
  await setValue($<HTMLSelectElement>('#time-customer'), 'job:j3', 'the Customer:Job field');
  await setValue($<HTMLInputElement>('#time-hours'), '1.5', 'the hours');
  await click(button('Log Time', dialog()!), 'Log Time in the form');
  const post = await until(() => calls(log, 'POST', '/api/time-entries')[0], 'the new entry');
  const body = post.body as Record<string, unknown>;
  equal(body.customerId, 'c2', 'the job’s customer');
  equal(body.jobId, 'j3', 'the job');
});

// ---------------------------------------------------------------------------
// Doc Center: every record type can be picked
// ---------------------------------------------------------------------------

function docRoutes() {
  return {
    'GET /api/attachments?unfiled=1': [
      { id: 'a1', entityType: null, entityId: null, filename: 'receipt.pdf', mimeType: 'application/pdf', sizeBytes: 10, storagePath: 'x', createdAt: '2026-12-01T00:00:00.000Z' },
    ],
    'GET /api/invoices': [],
    'GET /api/payroll?includeVoided=true': [
      { id: 'p1', employeeId: 'e1', payDate: '2026-11-30T00:00:00.000Z', checkNumber: '1001', isVoid: false },
      { id: 'p2', employeeId: 'e1', payDate: '2026-11-15T00:00:00.000Z', checkNumber: null, isVoid: true },
    ],
    'GET /api/employees?includeInactive=true': [{ id: 'e1', firstName: 'Pat', lastName: 'Lee' }],
    'GET /api/vendor-credits': [
      { id: 'vc1', vendorId: 'v1', refNumber: 'CR-7', date: '2026-10-02T00:00:00.000Z', status: 'open' },
      { id: 'vc2', vendorId: 'v2', refNumber: 'CR-3', date: '2026-08-01T00:00:00.000Z', status: 'void' },
    ],
    'GET /api/bill-payments?limit=1000': { payments: [{ id: 'bp1', vendorId: 'v1', reference: '2044', date: '2026-10-05T00:00:00.000Z', voidedAt: null }] },
    // Inactive vendors are asked for too (v2 is one): their credits keep the vendor's name.
    'GET /api/vendors?includeInactive=true': [{ id: 'v1', displayName: 'Lumber Yard' }, { id: 'v2', displayName: 'Closed Supply', isActive: false }],
    'GET /api/leads?includeConverted=1': [{ id: 'l1', name: 'Dana Fox', companyName: 'Fox Bakery' }],
    'GET /api/attachments?all=1&entityType=other&limit=1000': [
      { id: 'o1', entityType: 'other', entityId: 'aaaaaaaa-0000-4000-8000-000000000001', filename: 'lease.pdf' },
      { id: 'o2', entityType: 'other', entityId: 'aaaaaaaa-0000-4000-8000-000000000001', filename: 'amendment.pdf' },
    ],
    'GET /api/attachments?entityType=paycheck&entityId=p1': [],
    'GET /api/attachments?entityType=other&entityId=aaaaaaaa-0000-4000-8000-000000000001': [
      { id: 'o1', entityType: 'other', entityId: 'aaaaaaaa-0000-4000-8000-000000000001', filename: 'lease.pdf', mimeType: 'application/pdf', sizeBytes: 2048, storagePath: 'x', createdAt: '2026-09-01T00:00:00.000Z' },
    ],
  };
}

async function pickType(value: string) {
  await setValue($<HTMLSelectElement>('#entityType'), value, 'the record type');
}

async function recordChoices(what: string, expected: number) {
  const sel = await until(() => {
    const s = $<HTMLSelectElement>('#entityRecord');
    return s && s.options.length >= expected + 1 ? s : null;
  }, `the ${what} choices`);
  return optionTexts(sel);
}

domTest('Doc Center: Paycheck, Vendor Credit, Bill Payment, Lead and Other can each be picked in By record', async () => {
  const log = stubFetch(docRoutes());
  await mount(
    <>
      <Toaster />
      <DocCenterPage />
    </>,
  );
  // The inbox files to real records only: Paycheck is offered there, Other is not.
  const fileType = await until(() => $<HTMLSelectElement>('select[aria-label="Record type"]'), 'the inbox File it to picker');
  const fileTypes = optionTexts(fileType);
  check(fileTypes.includes('Paycheck') && fileTypes.includes('Vendor Credit') && fileTypes.includes('Bill Payment') && fileTypes.includes('Lead'), `the inbox offers the new types: ${fileTypes.join(' | ')}`);
  check(!fileTypes.includes('Other'), 'the inbox does not offer Other (nothing can be filed to it)');

  await click(button(/By record/), 'the By record tab');
  await until(() => $('#entityType'), 'the record type picker');
  check(!textOf().includes("Open this page from the record"), 'no record type is a dead end');

  await pickType('paycheck');
  const paychecks = await recordChoices('paycheck', 2);
  check(paychecks.some((t) => t.includes('Paycheck #1001') && t.includes('Pat Lee') && t.includes('2026')), `the paycheck is named: ${paychecks.join(' | ')}`);
  check(paychecks.some((t) => t.includes('(void)')), 'a voided paycheck is listed, marked void');
  await setValue($<HTMLSelectElement>('#entityRecord'), 'p1', 'the paycheck');
  await until(() => textOf().includes('No attachments yet') && textOf().includes('Upload a file to'), 'the paycheck’s documents and the upload panel');
  check(calls(log, 'GET', '/api/attachments?entityType=paycheck&entityId=p1').length === 1, 'its documents were asked for');

  await pickType('vendor_credit');
  const credits = await recordChoices('vendor credit', 2);
  check(credits.some((t) => t.includes('Vendor Credit #CR-7') && t.includes('Lumber Yard') && !t.includes('(void)')), `the vendor credit is named: ${credits.join(' | ')}`);
  check(credits.some((t) => t.includes('Vendor Credit #CR-3') && t.includes('Closed Supply') && t.includes('(void)')), `an inactive vendor's voided credit is named and marked void: ${credits.join(' | ')}`);

  await pickType('bill_payment');
  const payments = await recordChoices('bill payment', 1);
  check(payments.some((t) => t.includes('Bill Payment #2044') && t.includes('Lumber Yard')), `the bill payment is named: ${payments.join(' | ')}`);

  await pickType('lead');
  const leads = await recordChoices('lead', 1);
  check(leads.includes('Dana Fox (Fox Bakery)'), `the lead is named: ${leads.join(' | ')}`);

  await pickType('other');
  const others = await recordChoices('other', 1);
  equal(others.length, 2, 'one choice per Other reference (and the placeholder)');
  check(others[1] === 'lease.pdf, amendment.pdf', `the reference is named by its documents: ${others.join(' | ')}`);
  await setValue($<HTMLSelectElement>('#entityRecord'), 'aaaaaaaa-0000-4000-8000-000000000001', 'the Other reference');
  await until(() => $$('table td').some((td) => textOf(td) === 'lease.pdf'), 'the documents filed as Other');
});

// ---------------------------------------------------------------------------
// Forgotten passwords for a teammate over the network
// ---------------------------------------------------------------------------

const FILE_INFO = { companyName: 'Acme', fileName: 'Acme.ironbooks', location: null, singleFile: true, hasUsers: true, fileId: 'f1', protected: false };

domTest('Sign in: a teammate is told to ask an Admin instead of "I forgot my password"', async () => {
  stubFetch({ 'GET /api/company-file/info': { ...FILE_INFO, remote: true } });
  await mount(<LoginPage />);
  await until(() => $('[data-forgot-password="ask-admin"]'), 'the ask-an-Admin line');
  check(textOf().includes('Ask an Admin of this company file to reset it in Company > Users and Roles'), textOf().slice(-300));
  check(!$('a[href="/reset-password"]'), 'no "I forgot my password" link');
});

domTest('Sign in: on the computer that has the file open, "I forgot my password" stays', async () => {
  stubFetch({ 'GET /api/company-file/info': { ...FILE_INFO, remote: false } });
  await mount(<LoginPage />);
  await until(() => textOf().includes('Acme'), 'the sign-in box');
  await settle(60);
  check($('a[href="/reset-password"]'), 'the "I forgot my password" link');
  check(!$('[data-forgot-password="ask-admin"]'), 'no ask-an-Admin line');
});

domTest('Reset password: a teammate gets the ask-an-Admin message, not forms that are always refused', async () => {
  stubFetch({ 'GET /api/company-file/info': { ...FILE_INFO, remote: true } });
  await mount(<ResetPasswordPage />);
  await until(() => $('[data-reset-remote]'), 'the message for a teammate');
  check(!$('#rp-user') && !$('#rp-key'), 'no user name or recovery key form');
  check(textOf().includes('Ask an Admin of the company file to reset your password'), textOf().slice(0, 400));
  check($('a[href="/login"]'), 'Back to sign in stays');
});

domTest('Reset password: on the computer that has the file open, the form stays', async () => {
  stubFetch({ 'GET /api/company-file/info': { ...FILE_INFO, remote: false } });
  await mount(<ResetPasswordPage />);
  await until(() => $('#rp-user'), 'the user name field');
  await settle(60);
  check(!$('[data-reset-remote]'), 'no teammate message');
});

domTest('Unlock: a teammate is told where a forgotten file password is removed', async () => {
  stubFetch({ 'POST /api/unlock': reply(401, { ok: false, enabled: true, companyName: 'Acme', recovery: 'host' }) });
  await mount(<UnlockPage />);
  await until(() => $('[data-forgot-file-password="host"]'), 'the line for a teammate');
  check(textOf().includes('An Admin can remove it on the computer that has the company file open'), textOf());
  check(!button('Forgot the file password?') && !$('a[href^="/reset-password"]'), 'no form that always ends in a refusal');
});

domTest('Unlock: on the computer that has the file open, "Forgot the file password?" stays', async () => {
  stubFetch({ 'POST /api/unlock': reply(401, { ok: false, enabled: true, companyName: 'Acme', recovery: 'admin' }) });
  await mount(<UnlockPage />);
  await until(() => button('Forgot the file password?'), 'the Forgot the file password? button');
  check(!$('[data-forgot-file-password="host"]'), 'no teammate line');
});

runDomTests();
