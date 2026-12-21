// Gap audit F36-08: Estimate Follow-up (help: "lists quotes that are still waiting for an answer")
// showed only estimates expiring within 30 days, as plain text. A quote with no expiration date, or
// one further out, appeared nowhere, and no row could be opened. Each number now opens the estimate,
// and a third list holds the other draft and open estimates.
import * as React from 'react';
import EstimatesFollowupPage from '@/app/estimates-followup/page';
import { Toaster } from '@/components/ui';
import { $$, check, domTest, equal, mount, runDomTests, stubFetch, textOf, until } from './kit';

/** A calendar day `days` from today, as the API sends it (UTC midnight). */
function inDays(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T00:00:00.000Z`;
}

const est = (id: string, n: number, status: string, expirationDate: string | null) => ({
  id,
  estimateNumber: n,
  refNumber: null,
  status,
  total: '100.00',
  expirationDate,
  customerId: 'c1',
  companyId: 'co',
});

const section = (title: string) => {
  const heading = $$('h2').find((h) => textOf(h).startsWith(title));
  return heading?.closest('[class*="p-6"]') ?? null;
};
const numbersIn = (el: Element | null) => (el ? $$('tbody tr', el).map((r) => textOf(r.querySelector('td'))) : []);

domTest('Estimate Follow-up: quotes with no or a far expiration date are listed, and every number opens its estimate', async () => {
  stubFetch({
    'GET /api/estimates': [
      est('e-soon', 101, 'open', inDays(3)),
      est('e-none', 102, 'open', null),
      est('e-far', 103, 'draft', inDays(60)),
      // Answered: accepted with no date, rejected, closed (converted) are not waiting.
      est('e-acc', 104, 'accepted', null),
      est('e-rej', 105, 'rejected', null),
      est('e-closed', 106, 'closed', inDays(90)),
    ],
    'GET /api/customers': [{ id: 'c1', displayName: 'Acme' }],
  });
  await mount(
    <>
      <EstimatesFollowupPage />
      <Toaster />
    </>,
  );
  const waiting = await until(() => (numbersIn(section('Other Estimates Waiting')).length ? section('Other Estimates Waiting') : null), 'the waiting list', 5000);
  equal(JSON.stringify(numbersIn(section('Expiring Within 30 Days'))), JSON.stringify(['101']), 'the 30-day list as before');
  equal(JSON.stringify(numbersIn(waiting)), JSON.stringify(['102', '103']), 'no date first, then the far one');
  check(textOf(waiting).includes('No expiration date'), 'says the quote has no expiration date');
  for (const [n, id] of [
    ['101', 'e-soon'],
    ['102', 'e-none'],
    ['103', 'e-far'],
  ]) {
    const link = $$<HTMLAnchorElement>('a').find((a) => textOf(a) === n);
    check(link, `estimate ${n} is a link`);
    equal(link.getAttribute('href'), `/estimates?focus=${id}`, `estimate ${n} opens on the Estimates screen`);
  }
});

runDomTests();
