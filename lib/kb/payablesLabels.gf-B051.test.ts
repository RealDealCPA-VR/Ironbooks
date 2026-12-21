/**
 * Gap audit F37-11: the page help and the how-to steps of the payables screens named buttons the
 * screens do not have ("New vendor" for Add Vendor, "New purchase order" for New PO, "New check"
 * on Write Checks, whose form is always on the page), and the vendor form called a 1099 vendor a
 * "1099-MISC contractor" while the 1099 report puts their payments in 1099-NEC Box 1 by default.
 * Every button the help or a step quotes for these screens must be one the screen shows.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { pageHelpFor } from '@/lib/pageHelp';
import { KB_ARTICLES } from './articles';

const SCREENS: Record<string, string> = {
  '/bills': 'app/bills/page.tsx',
  '/vendors': 'app/vendors/page.tsx',
  '/purchase-orders': 'app/purchase-orders/page.tsx',
  '/expenses': 'app/expenses/page.tsx',
  '/vendor-credits': 'app/vendor-credits/page.tsx',
};

const source = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const quoted = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The label is the text of a <Button> (after its icon), not a comment or a window title. The
 * Write Checks save button is built from the entry type: `Save ${ENTRY_LABEL[entryType]}`.
 */
function onScreen(src: string, label: string): boolean {
  if (label === 'Save Check') return src.includes('`Save ${ENTRY_LABEL[entryType]}`') && src.includes("check: 'Check'");
  return new RegExp(`>\\s*${escape(label)}\\s*</Button>`).test(src);
}

describe('payables help names the buttons the screens show', () => {
  it('page help', () => {
    for (const [route, file] of Object.entries(SCREENS)) {
      const help = pageHelpFor(route);
      expect(help, route).toBeTruthy();
      const src = source(file);
      for (const label of quoted(help!.first)) expect(onScreen(src, label), `${route} help quotes "${label}"`).toBe(true);
    }
    expect(pageHelpFor('/vendors')!.first).toContain('"Add Vendor"');
    expect(pageHelpFor('/purchase-orders')!.first).toContain('"New PO"');
    expect(pageHelpFor('/expenses')!.first).not.toMatch(/New check/i);
  });

  it('how-to steps that open these screens', () => {
    let checked = 0;
    for (const a of KB_ARTICLES) {
      for (const step of a.steps) {
        const route = step.link?.href.split('?')[0];
        if (!route || !(route in SCREENS)) continue;
        const src = source(SCREENS[route]);
        for (const label of quoted(step.text)) {
          expect(onScreen(src, label), `${a.id} quotes "${label}" for ${route}`).toBe(true);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(4);
  });

  it('the vendor form does not call a 1099 vendor a 1099-MISC contractor', () => {
    const src = source('app/vendors/page.tsx');
    expect(src).not.toContain('1099-MISC contractor');
    expect(src).toContain('1099-NEC Box 1');
  });
});
