// Gap audit F28-01 / F36-03: the Jobs screen could create a job (with no customer) and change its
// job type, nothing else. New Job now has a Customer field; a row has Edit (PATCH with every field
// of the form), Make Inactive (DELETE, after a confirmation) and, under Show inactive, Make Active
// (PATCH { isActive: true }). The buttons do not open the Job P&L the row opens.
import * as React from 'react';
import JobsPage from '@/app/jobs/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until } from './kit';

type Job = {
  id: string;
  name: string;
  status: string;
  customerId: string | null;
  customerName: string | null;
  budget: string | null;
  startDate: string | null;
  endDate: string | null;
  isActive: boolean;
  createdAt: string;
  jobTypeId: string | null;
  revenue: string | null;
  cost: string | null;
  profit: string | null;
};

const job = (id: string, name: string, over: Partial<Job> = {}): Job => ({
  id,
  name,
  status: 'active',
  customerId: null,
  customerName: null,
  budget: null,
  startDate: null,
  endDate: null,
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  jobTypeId: null,
  revenue: '0.00',
  cost: '0.00',
  profit: '0.00',
  ...over,
});

const CUSTOMERS = [
  { id: 'c1', displayName: 'Acme', isActive: true },
  { id: 'c2', displayName: 'Gone Co', isActive: false },
];

async function setValue(el: HTMLInputElement | HTMLSelectElement | null | undefined, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

function stub(jobs: Job[]) {
  const byId = (path: string) => jobs.find((j) => path.endsWith(`/${j.id}`))!;
  return stubFetch({
    'GET /api/jobs?summary=true': () => jobs.filter((j) => j.isActive),
    'GET /api/jobs?includeInactive=true': () => jobs,
    'GET /api/customers': () => CUSTOMERS.filter((c) => c.isActive),
    'GET /api/customers?includeInactive=true': CUSTOMERS,
    'GET /api/lists/job-types?includeInactive=true': { entries: [] },
    'POST /api/jobs': (call: { body: unknown }) => {
      const b = call.body as { name: string; customerId?: string };
      const created = job(`j${jobs.length + 1}`, b.name, { customerId: b.customerId ?? null });
      jobs.push(created);
      return { __status: 201, body: created };
    },
    'PATCH /api/jobs/j1': (call: { path: string; body: unknown }) => Object.assign(byId(call.path), call.body),
    'PATCH /api/jobs/j2': (call: { path: string; body: unknown }) => Object.assign(byId(call.path), call.body),
    'DELETE /api/jobs/j1': (call: { path: string }) => Object.assign(byId(call.path), { isActive: false, status: 'inactive' }),
  });
}

async function mountPage() {
  await mount(
    <>
      <Toaster />
      <JobsPage />
    </>,
  );
}

domTest('Jobs: New Job can be for a customer (inactive customers are not offered)', async () => {
  const jobs = [job('j1', 'Roof')];
  const calls = stub(jobs);
  await mountPage();
  await until(() => textOf().includes('Roof'), 'the job list');
  await click(button(/^New Job$/), 'New Job');
  const picker = await until(() => $<HTMLSelectElement>('#customer'), 'the Customer field of New Job');
  const offered = Array.from(picker.options).map((o) => o.textContent ?? '');
  check(offered.some((t) => t.includes('Acme')), 'an active customer is offered');
  check(!offered.some((t) => t.includes('Gone Co')), 'an inactive customer is not');
  await setValue($<HTMLInputElement>('#name'), 'Porch', 'the job name');
  await setValue(picker, 'c1', 'the customer');
  await click(button('Create Job'), 'Create Job');
  await until(() => calls.some((c) => c.method === 'POST'), 'the POST');
  const sent = calls.find((c) => c.method === 'POST')?.body as Record<string, unknown>;
  equal(sent.name, 'Porch', 'the new job has its name');
  equal(sent.customerId, 'c1', 'and the chosen customer');
  await unmount();
});

domTest('Jobs: Edit Job changes the name, customer and budget, and does not open the Job P&L', async () => {
  const jobs = [job('j1', 'Roof', { budget: '5000.00', startDate: '2026-03-01T00:00:00.000Z' })];
  const calls = stub(jobs);
  await mountPage();
  await until(() => textOf().includes('Roof'), 'the job list');
  await click(button('Edit Roof'), 'Edit on the job');
  await until(() => $('#edit-name'), 'the Edit Job form');
  check(!calls.some((c) => c.path.includes('profitability')) && !textOf().includes('Job P&L'), 'the Job P&L did not open');
  equal($<HTMLInputElement>('#edit-budget')?.value, '5000.00', 'the form starts from the saved budget');
  equal($<HTMLInputElement>('#edit-startDate')?.value, '2026-03-01', 'and the saved start date');
  await setValue($<HTMLInputElement>('#edit-name'), 'Roof replacement', 'the name');
  await setValue($<HTMLSelectElement>('#edit-customer'), 'c1', 'the customer');
  await setValue($<HTMLInputElement>('#edit-budget'), '', 'the budget');
  await click(button('Save'), 'Save');
  await until(() => textOf().includes('Job saved'), 'the confirmation');
  const sent = calls.filter((c) => c.method === 'PATCH' && c.path === '/api/jobs/j1');
  equal(sent.length, 1, 'one PATCH was sent');
  equal(
    JSON.stringify(sent[0].body),
    JSON.stringify({ name: 'Roof replacement', customerId: 'c1', budget: null, startDate: '2026-03-01', endDate: null, jobTypeId: null }),
    'it carries every field of the form, the emptied budget as null',
  );
  await until(() => textOf().includes('Roof replacement'), 'the list shows the new name');
  await unmount();
});

domTest('Jobs: Make Inactive takes a job off the list; Show inactive and Make Active bring it back', async () => {
  const jobs = [job('j1', 'Old job'), job('j2', 'Current job')];
  const calls = stub(jobs);
  await mountPage();
  await until(() => textOf().includes('Old job'), 'the job list');

  await click(button('Make Old job inactive'), 'Make Inactive on the job');
  await until(() => textOf().includes('Make Old job inactive?'), 'the confirmation question');
  await click(button('Make Inactive'), 'the confirm button');
  await until(() => textOf().includes('Old job is now inactive'), 'the confirmation');
  equal(calls.filter((c) => c.method === 'DELETE' && c.path === '/api/jobs/j1').length, 1, 'one DELETE was sent');
  await until(() => !button('Make Old job inactive') && !button('Edit Old job'), 'the inactive job leaves the list');

  const showInactive = $$<HTMLInputElement>('input[type="checkbox"]').find((b) => textOf(b.closest('label')).includes('Show inactive'));
  await click(showInactive ?? null, 'Show inactive');
  await click(await until(() => button('Make Old job active'), 'Make Active on the inactive row'), 'Make Active');
  await until(() => textOf().includes('Old job is active again'), 'the confirmation');
  const sent = calls.filter((c) => c.method === 'PATCH' && c.path === '/api/jobs/j1');
  equal(sent.length, 1, 'one PATCH was sent');
  equal(JSON.stringify(sent[0].body), JSON.stringify({ isActive: true }), 'it only makes the job active');
  await until(() => button('Make Old job inactive'), 'the job can be made inactive again');
  await unmount();
});

runDomTests();
