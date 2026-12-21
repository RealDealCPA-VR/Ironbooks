// Gap audit F41-10: a scheduled report could not be edited on screen. Changing its name, how often
// it runs, its file type, its sub-folder or its next run meant deleting it and scheduling it again,
// although PATCH /api/report-schedules/:id takes them. The row now has Edit (the pencil), whose
// Save sends those only: the recipients keep their own Save, the one that confirms a schedule an
// agent set up. The sub-folder and the next run are sent only when changed, so a plain rename does
// not move a monthly schedule's day of the month.
import * as React from 'react';
import ScheduledReportsPage from '@/app/reports/schedules/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

type Row = Record<string, unknown>;

/** Local midnight of a calendar day, as the server stores a next run. */
const localDay = (y: number, m: number, d: number) => new Date(y, m - 1, d).toISOString();

function scheduleRow(over: Row = {}): Row {
  return {
    id: 's1',
    name: 'Month-end pack',
    memorizedReportId: 'r1',
    groupId: null,
    frequency: 'monthly',
    nextRunAt: localDay(2027, 1, 31),
    format: 'csv',
    folder: 'Month end',
    isActive: true,
    lastRunAt: null,
    lastStatus: null,
    lastMessage: null,
    emailTo: 'owner@example.com',
    waitingForAPerson: false,
    ...over,
  };
}

function stub(row: () => Row, onPatch: (b: Row) => unknown): FetchCall[] {
  return stubFetch({
    'GET /api/report-schedules': () => ({ schedules: [row()], exportFolder: 'C:\\Reports' }),
    'GET /api/memorized-reports?withGroups=1': { reports: [{ id: 'r1', name: 'Profit & Loss' }], groups: [] },
    'PATCH /api/report-schedules/s1': (c: FetchCall) => onPatch((c.body ?? {}) as Row) ?? row(),
  });
}

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string) {
  check(el, 'the field to fill');
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const editDialog = () => $$('[role="dialog"]').find((d) => !!$('[data-schedule-edit]', d)) ?? null;
const patches = (calls: FetchCall[]) => calls.filter((c) => c.method === 'PATCH').map((c) => c.body as Row);
const rowText = () => textOf($('tbody'));

async function openEdit() {
  await mount(
    <>
      <Toaster />
      <ScheduledReportsPage />
    </>,
  );
  await until(() => button('Edit Month-end pack'), 'the Edit button on the row');
  await click(button('Edit Month-end pack'), 'Edit');
  return until(editDialog, 'the Edit window');
}

domTest('Scheduled Reports: Edit changes the name, how often and the file type', async () => {
  let row = scheduleRow();
  const calls = stub(
    () => row,
    (b) => {
      row = { ...row, ...b };
    },
  );
  const dlg = await openEdit();
  equal($<HTMLInputElement>('#sc-edit-name', dlg)?.value, 'Month-end pack', 'the name is filled in');
  equal($<HTMLSelectElement>('#sc-edit-freq', dlg)?.value, 'monthly', 'how often is filled in');
  equal($<HTMLSelectElement>('#sc-edit-format', dlg)?.value, 'csv', 'the file type is filled in');
  equal($<HTMLInputElement>('#sc-edit-folder', dlg)?.value, 'Month end', 'the sub-folder is filled in');
  equal($<HTMLInputElement>('#sc-edit-next', dlg)?.value, '2027-01-31', 'the next run is filled in, as the local day');
  check(textOf(dlg).includes('Profit & Loss'), `it says what it runs (got "${textOf(dlg)}")`);
  check(!/delete it and schedule it again/i.test(textOf(dlg)), 'it no longer says to delete and reschedule to change the sub-folder or next run');
  check(!$('[data-edit-agent-note]', dlg), 'no agent note on a schedule a person set up');

  // An empty name cannot be saved.
  await setValue($<HTMLInputElement>('#sc-edit-name', dlg), '   ');
  check(button('Save', dlg)?.disabled, 'Save is off without a name');

  await setValue($<HTMLInputElement>('#sc-edit-name', dlg), 'Weekly pack');
  await setValue($<HTMLSelectElement>('#sc-edit-freq', dlg), 'weekly');
  await setValue($<HTMLSelectElement>('#sc-edit-format', dlg), 'xlsx');
  await click(button('Save', dlg), 'Save');
  await until(() => patches(calls).length === 1, 'the edit is saved');
  // The sub-folder and the next run were not touched, so they are not sent: sending the next run
  // as shown would move a monthly schedule's day of the month.
  equal(JSON.stringify(patches(calls)[0]), JSON.stringify({ name: 'Weekly pack', frequency: 'weekly', format: 'xlsx' }), 'it sends the three fields only, never the recipients');
  await until(() => !editDialog(), 'the window closes');
  await until(() => rowText().includes('Weekly pack') && /weekly/i.test(rowText()) && /xlsx/i.test(rowText()), `the row shows the change (got "${rowText()}")`);
});

domTest('Scheduled Reports: Edit moves the sub-folder and the next run, and clears the sub-folder', async () => {
  let row = scheduleRow();
  const calls = stub(
    () => row,
    (b) => {
      const { nextRunDate, ...rest } = b as Row & { nextRunDate?: string };
      row = { ...row, ...rest, ...(nextRunDate ? { nextRunAt: new Date(`${nextRunDate}T00:00:00`).toISOString() } : {}) };
    },
  );
  let dlg = await openEdit();
  await setValue($<HTMLInputElement>('#sc-edit-folder', dlg), ' Board ');
  await setValue($<HTMLInputElement>('#sc-edit-next', dlg), '2027-03-15');
  await click(button('Save', dlg), 'Save');
  await until(() => patches(calls).length === 1, 'the edit is saved');
  equal(
    JSON.stringify(patches(calls)[0]),
    JSON.stringify({ name: 'Month-end pack', frequency: 'monthly', format: 'csv', folder: 'Board', nextRunDate: '2027-03-15' }),
    'it sends the new sub-folder and next run',
  );
  await until(() => !editDialog(), 'the window closes');
  await until(() => rowText().includes('Board') && rowText().includes(new Date(2027, 2, 15).toLocaleDateString()), `the row shows the new folder and next run (got "${rowText()}")`);

  // Clearing the sub-folder sends null: the files go back to the default "Scheduled" folder.
  await click(button('Edit Month-end pack'), 'Edit');
  dlg = await until(editDialog, 'the Edit window again');
  equal($<HTMLInputElement>('#sc-edit-next', dlg)?.value, '2027-03-15', 'the new next run is filled in');
  await setValue($<HTMLInputElement>('#sc-edit-folder', dlg), '');
  await click(button('Save', dlg), 'Save');
  await until(() => patches(calls).length === 2, 'the second edit is saved');
  equal(JSON.stringify(patches(calls)[1]), JSON.stringify({ name: 'Month-end pack', frequency: 'monthly', format: 'csv', folder: null }), 'a cleared sub-folder is sent as null, the next run not at all');

  // A next run cannot be saved empty.
  await click(button('Edit Month-end pack'), 'Edit');
  dlg = await until(editDialog, 'the Edit window a third time');
  await setValue($<HTMLInputElement>('#sc-edit-next', dlg), '');
  check(button('Save', dlg)?.disabled, 'Save is off without a next run');
});

domTest('Scheduled Reports: a refused edit says why and keeps the window open', async () => {
  const row = scheduleRow();
  const calls = stub(
    () => row,
    () => reply(400, { error: 'Folder name may not contain ".."' }),
  );
  const dlg = await openEdit();
  await setValue($<HTMLInputElement>('#sc-edit-folder', dlg), 'a..b');
  await click(button('Save', dlg), 'Save');
  await until(() => patches(calls).length === 1, 'the edit is sent');
  await until(() => textOf().includes('Folder name may not contain'), 'the refusal is shown');
  check(editDialog(), 'the window stays open to fix it');
});

domTest('Scheduled Reports: editing a schedule an agent set up says it does not let it run', async () => {
  const row = scheduleRow({ waitingForAPerson: true });
  const calls = stub(
    () => row,
    () => undefined,
  );
  const dlg = await openEdit();
  const note = $('[data-edit-agent-note]', dlg);
  check(note && textOf(note).includes('Confirm recipients'), 'it points to Confirm recipients');
  await click(button('Save', dlg), 'Save');
  await until(() => patches(calls).length === 1, 'the edit is saved');
  check(!('emailTo' in patches(calls)[0]), 'the edit sends no recipients, so it confirms nothing');
});

runDomTests();
