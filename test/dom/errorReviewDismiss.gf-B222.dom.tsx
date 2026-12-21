// Gap audit F30-06 (follow-up B222): the Error Review screen can now reject a suggestion and
// dismiss a possible error as not a problem. Before, the server had POST /api/errors/:id/reject and
// /dismiss but the screen had no button for either, so a wrong suggestion or a false finding stayed
// open until applied.
import * as React from 'react';
import ErrorsPage from '@/app/errors/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

interface Det {
  id: string;
  errorType: string;
  severity: string;
  description: string;
  detectedAt: string;
  resolvedAt: string | null;
  journalEntryId: string | null;
}

const det = (id: string, errorType: string, severity: string, description: string): Det => ({
  id,
  errorType,
  severity,
  description,
  detectedAt: '2026-06-01T12:00:00.000Z',
  resolvedAt: null,
  journalEntryId: `je-${id}`,
});

const suggestion = (id: string, detectionId: string, status = 'pending') => ({
  id,
  errorDetectionId: detectionId,
  correctionType: 'void_duplicate',
  correctionData: {
    action: 'void_duplicate',
    changes: { steps: ['Reverse the second copy.'] },
    reasoning: 'Both entries have the same date, description and amount.',
    entry: {
      date: '2026-06-01',
      description: 'Reverse duplicate',
      lines: [
        { accountId: 'a1000', accountCode: '1000', accountName: 'Checking', debit: '120.00', credit: null },
        { accountId: 'a6300', accountCode: '6300', accountName: 'Office Supplies', debit: null, credit: '120.00' },
      ],
    },
  },
  llmReasoning: null,
  status,
  createdAt: '2026-06-01T12:00:00.000Z',
  appliedAt: null,
});

async function setValue(el: HTMLInputElement | null, value: string) {
  check(el, 'the field to fill');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

/** The table row of a finding, found by its description. */
const rowOf = (text: string) => $$('tbody tr').find((tr) => textOf(tr).includes(text)) ?? null;

async function openPanel(text: string) {
  const row = await until(() => rowOf(text), `the row "${text}"`);
  await click(button(/^Analyze$/, row), `Analyze on "${text}"`);
  await until(() => button('Analyze with AI'), 'the AI Insight panel');
}

function setup() {
  const detections: Det[] = [
    det('d1', 'duplicate', 'high', 'Possible duplicate journal entry: Office supplies'),
    det('d2', 'unbalanced', 'critical', 'Unbalanced journal entry: debits 100.00 differ from credits 90.00'),
    det('d3', 'missing_field', 'low', 'Journal entry has no description (blank memo).'),
  ];
  const resolve = (id: string) => {
    const d = detections.find((x) => x.id === id)!;
    d.resolvedAt = '2026-06-02T12:00:00.000Z';
    return d;
  };
  const calls = stubFetch({
    'GET /api/errors': () => ({ detections: detections.map((d) => ({ ...d })) }),
    'POST /api/errors/d1/analyze': { correction: suggestion('c1', 'd1') },
    'POST /api/errors/d2/analyze': { correction: { ...suggestion('c2', 'd2'), correctionType: 'post_correcting_entry' } },
    'POST /api/errors/d1/reject': (call: { body: unknown }) => ({
      correction: suggestion((call.body as { correctionId: string }).correctionId, 'd1', 'rejected'),
    }),
    'POST /api/errors/d1/dismiss': () => ({ detection: resolve('d1'), dismissal: {}, rejected: [] }),
    'POST /api/errors/d3/dismiss': () => ({ detection: resolve('d3'), dismissal: {}, rejected: [] }),
  });
  return { calls, detections };
}

const posts = (calls: Array<{ method: string; path: string; body: unknown }>, path: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === path);

domTest('Error Review: Reject suggestion marks it rejected, then Not a problem dismisses the finding with a reason', async () => {
  const { calls } = setup();
  await mount(
    <>
      <Toaster />
      <ErrorsPage />
    </>,
  );
  await openPanel('Office supplies');
  check(button('Not a problem'), 'Not a problem is offered before Analyze');

  await click(button('Analyze with AI'), 'Analyze with AI');
  await until(() => button('Approve and post entry'), 'the suggestion with its Approve button');
  check(button('Reject suggestion'), 'Reject suggestion is offered while the suggestion is pending');
  equal($('[data-suggestion-status]')?.textContent, 'Pending', 'the suggestion is pending');

  await click(button('Reject suggestion'), 'Reject suggestion');
  await until(() => $('[data-suggestion-status]')?.textContent === 'Rejected', 'the Rejected badge');
  const reject = posts(calls, '/api/errors/d1/reject');
  equal(reject.length, 1, 'one reject call');
  equal(JSON.stringify(reject[0].body), JSON.stringify({ correctionId: 'c1' }), 'the reject call names the suggestion');
  check(!button('Approve and post entry'), 'Approve is hidden once the suggestion is rejected');
  check(!button('Reject suggestion'), 'Reject is hidden once the suggestion is rejected');
  const reanalyze = button('Re-analyze');
  check(reanalyze && !reanalyze.disabled, 'Re-analyze stays available');
  check(textOf().includes('(rejected, not posted)'), 'the correcting entry says it was not posted');

  // Not a problem, after Analyze: the reason form, then the dismissal.
  await click(button('Not a problem'), 'Not a problem');
  const reason = await until(() => $<HTMLInputElement>('[data-dismiss-form] input'), 'the reason field');
  await setValue(reason, '  Two separate orders on the same day ');
  await click(button('Dismiss as not a problem'), 'Dismiss as not a problem');
  await until(() => !$('[data-dismiss-form]'), 'the panel closes');
  const dismiss = posts(calls, '/api/errors/d1/dismiss');
  equal(dismiss.length, 1, 'one dismiss call');
  equal(JSON.stringify(dismiss[0].body), JSON.stringify({ reason: 'Two separate orders on the same day' }), 'the reason is sent, trimmed');
  // The list was loaded again: the finding is resolved and has no Analyze button any more.
  await until(() => rowOf('Office supplies') && textOf(rowOf('Office supplies')).includes('Resolved'), 'the finding shows Resolved');
  check(!button(/^Analyze$/, rowOf('Office supplies')!), 'a resolved finding has no Analyze button');
  check(textOf().includes('Run Checks will not raise it again'), 'the toast says it will not come back');
});

domTest('Error Review: Not a problem before Analyze, with no reason; Cancel closes the form', async () => {
  const { calls } = setup();
  await mount(
    <>
      <Toaster />
      <ErrorsPage />
    </>,
  );
  await openPanel('blank memo');
  await click(button('Not a problem'), 'Not a problem');
  await until(() => $('[data-dismiss-form]'), 'the reason form');
  check(!button('Not a problem'), 'the Not a problem button gives way to the form');
  await click(button('Cancel'), 'Cancel');
  await until(() => !$('[data-dismiss-form]'), 'the form closes');
  equal(posts(calls, '/api/errors/d3/dismiss').length, 0, 'Cancel dismisses nothing');

  await click(await until(() => button('Not a problem'), 'Not a problem again'), 'Not a problem');
  await click(await until(() => button('Dismiss as not a problem'), 'Dismiss as not a problem'), 'Dismiss as not a problem');
  await until(() => posts(calls, '/api/errors/d3/dismiss').length === 1, 'the dismiss call');
  equal(JSON.stringify(posts(calls, '/api/errors/d3/dismiss')[0].body), '{}', 'no reason is sent when none is given');
  await until(() => textOf(rowOf('blank memo')).includes('Resolved'), 'the finding shows Resolved');
});

domTest('Error Review: an unbalanced entry cannot be dismissed as not a problem', async () => {
  setup();
  await mount(
    <>
      <Toaster />
      <ErrorsPage />
    </>,
  );
  await openPanel('Unbalanced journal entry');
  check(!button('Not a problem'), 'no Not a problem before Analyze');
  await click(button('Analyze with AI'), 'Analyze with AI');
  await until(() => button('Approve and post entry'), 'the suggestion');
  check(button('Reject suggestion'), 'its suggestion can still be rejected');
  check(!button('Not a problem'), 'no Not a problem after Analyze');
});

runDomTests();
