// Resize report columns by dragging a heading's edge (app/reports/_components/ReportColumnSizer),
// in a real browser window (test/reportColumns.dom.test.ts): the edge shows the resize cursor, a
// drag changes that column only, a heading that sorts does not sort, the width is remembered for
// the report, and a double-click on the edge goes back to automatic widths.
import * as React from 'react';
import { ReportColumnSizer } from '@/app/reports/_components/ReportColumnSizer';
import { REPORT_COLUMNS_KEY } from '@/lib/reportColumns';
import { setTestPathname } from './stubs/next-navigation';
import { $, $$, check, domTest, equal, mount, runDomTests, settle, until } from './kit';

let sorts = 0;

function Report() {
  return (
    <div style={{ width: 900 }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th onClick={() => sorts++}>Name</th>
            <th>Memo</th>
            <th>Amount</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Acme Office Supply</td>
            <td>Copy paper and toner for the front office</td>
            <td>150.00</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

const ths = () => $$<HTMLTableCellElement>('thead th');
const width = (i: number) => Math.round(ths()[i].getBoundingClientRect().width);
const fire = (el: Element, type: string, x: number, y: number) =>
  el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0, clientX: x, clientY: y }));

async function start() {
  setTestPathname('/reports/std/test-report');
  await mount(
    <>
      <ReportColumnSizer />
      <Report />
    </>,
  );
}

/** Drag the right edge of heading `i` by `dx` pixels. */
async function dragEdge(i: number, dx: number) {
  const th = ths()[i];
  const r = th.getBoundingClientRect();
  const x = r.right - 2;
  const y = r.top + r.height / 2;
  fire(th, 'mousemove', x, y);
  await settle();
  equal(document.documentElement.dataset.colResize, 'hover', 'the resize cursor shows on the edge');
  fire(th, 'mousedown', x, y);
  fire(th, 'mousemove', x + dx / 2, y);
  fire(th, 'mousemove', x + dx, y);
  fire(th, 'mouseup', x + dx, y);
  fire(th, 'click', x + dx, y);
  await settle(50);
}

domTest('Dragging a heading edge resizes that column, without sorting, and is remembered', async () => {
  window.localStorage.removeItem(REPORT_COLUMNS_KEY);
  sorts = 0;
  await start();
  const before = [width(0), width(1), width(2)];
  await dragEdge(0, 120);
  check(Math.abs(width(0) - (before[0] + 120)) <= 2, `Name is 120px wider (was ${before[0]}, now ${width(0)})`);
  check(Math.abs(width(1) - before[1]) <= 2, 'Memo kept its width');
  equal(sorts, 0, 'the heading did not sort');
  const saved = JSON.parse(window.localStorage.getItem(REPORT_COLUMNS_KEY) ?? '{}') as Record<string, number[]>;
  check(saved['/reports/std/test-report#0']?.length === 3, 'the widths are remembered for this report');

  // Open the report again: the width comes back.
  await start();
  await until(() => $('table[data-colsizer]'), 'the remembered widths to apply');
  check(Math.abs(width(0) - (before[0] + 120)) <= 2, 'the remembered width is back');
});

domTest('A column can be made narrower; double-clicking the edge resets the widths', async () => {
  window.localStorage.removeItem(REPORT_COLUMNS_KEY);
  await start();
  const auto = width(1);
  await dragEdge(1, -150);
  check(width(1) < auto - 100, `Memo is narrower (was ${auto}, now ${width(1)})`);
  const th = ths()[1];
  const r = th.getBoundingClientRect();
  fire(th, 'mousemove', r.right - 2, r.top + 5);
  fire(th, 'dblclick', r.right - 2, r.top + 5);
  await settle(50);
  check(!$('table[data-colsizer]'), 'the table is back to automatic widths');
  check(Math.abs(width(1) - auto) <= 2, 'Memo has its automatic width again');
  const saved = JSON.parse(window.localStorage.getItem(REPORT_COLUMNS_KEY) ?? '{}') as Record<string, number[]>;
  check(!saved['/reports/std/test-report#0'], 'nothing is remembered for it any more');
});

void runDomTests();
