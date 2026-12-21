// Gap audit F11-01 (batch B001): the Units of Measure screen said "a quantity entered in another
// unit is converted (2 cases of 12 = 24 each)", but no sales or purchase line takes a unit and
// nothing converts. Someone who believed it would type 2 for two cases and move stock by 2 each.
// Until lines carry a unit, the screen says to enter quantities in the base unit.
import * as React from 'react';
import UomPage from '@/app/lists/uom/page';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, mount, runDomTests, stubFetch, textOf, until } from './kit';

const SET = {
  id: 'set1',
  name: 'Count by the case',
  kind: 'count',
  baseUnitName: 'Each',
  baseUnitAbbrev: 'ea',
  defaultPurchaseUnit: 'Case',
  defaultSalesUnit: 'Each',
  defaultShippingUnit: null,
  isActive: true,
  units: [{ name: 'Case', abbrev: 'cs', factor: '12.000000' }],
};

domTest('Units of Measure: the screen does not promise a conversion the forms do not make', async () => {
  stubFetch({ 'GET /api/uom-sets': { sets: [SET] } });
  await mount(
    <>
      <Toaster />
      <UomPage />
    </>,
  );
  await until(() => textOf().includes('Count by the case'), 'the set in the list');

  const note = textOf($('[data-uom-note]'));
  check(note, 'the note above the list');
  check(!/is converted/i.test(note), `the note no longer says a quantity is converted (got "${note}")`);
  check(/do not take a unit yet/.test(note), `the note says forms take no unit (got "${note}")`);
  check(/enter every quantity in the base unit/.test(note), `the note says to enter the base unit (got "${note}")`);
  check(/2 cases of 12 are entered as 24 each/.test(note), `the note gives the worked example (got "${note}")`);

  // The Buy in / Sell in / Ship in defaults are saved, but say plainly that forms do not use them.
  await click(button(/New set/), 'New set');
  const defaults = await until(() => $('[data-uom-defaults-note]'), 'the note under Buy in / Sell in / Ship in');
  check(/Forms do not use them yet/.test(textOf(defaults)), `the defaults note (got "${textOf(defaults)}")`);
});

runDomTests();
