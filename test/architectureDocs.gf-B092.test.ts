/**
 * Gap audit F42-11, F45-09, F46-07, F52-11 and F57-06 (batch B092): ARCHITECTURE.md and PARITY.md
 * still listed as open gaps that the code had closed.
 *  - Section 11 said a stale-lock takeover was not atomic, that pre-op safety copies were never
 *    pruned, that office hosting listened on 0.0.0.0 and that work through a second path to the
 *    same file only surfaced when opened through that path again.
 *  - Section 12's auth row left out /api/auth/recover.
 *  - Section 6 said local (city / county) taxes were not calculated.
 *  - Section 7 said a foreign payment refund never takes a refund-day rate.
 *  - Section 1 and PARITY rows I6, J14 and the memorize gap (fixed by other batches; kept here so
 *    they do not drift back).
 *
 * The documents are read as text; the facts they state are checked against the code they name.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { FEDERAL_TAX_YEARS } from '@/lib/services/payrollTax';
import { OTHER_LOCAL, calculateLocalWithholding } from '@/lib/services/localPayrollTax';
import { LOCAL_RATES_THROUGH_YEAR_BY_STATE, LOCAL_UNCONFIRMED_BY_STATE } from '@/lib/services/localPayrollTaxData';
import { stateInfo } from '@/lib/services/statePayrollTax';
import { recurringDocTypeSchema } from '@/lib/validation/recurring';
import { BATCH_TXN_TYPES } from '@/lib/services/accountant/batchVoid';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const hosting = require('../electron/hostingCore.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const menus = require('../electron/menuRoutes.js');

const ROOT = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const doc = read('ARCHITECTURE.md');
const parity = read('PARITY.md');

/** One numbered section of ARCHITECTURE.md, heading to the next heading of its level. */
function section(n: number): string {
  const start = doc.indexOf(`\n## ${n}. `);
  expect(start, `section ${n}`).toBeGreaterThan(0);
  const end = doc.indexOf('\n## ', start + 4);
  return doc.slice(start, end < 0 ? undefined : end);
}

/** The text under a section's "### <title>" heading. */
function list(n: number, title: string): string {
  const s = section(n);
  const start = s.indexOf(`### ${title}`);
  expect(start, `section ${n} ${title}`).toBeGreaterThan(0);
  const end = s.indexOf('\n### ', start + 4);
  return s.slice(start, end < 0 ? undefined : end);
}

/** The text of section n before its first "###" heading. */
function body(n: number): string {
  const s = section(n);
  return s.slice(0, s.indexOf('\n### '));
}

describe('F45-09: section 11 (the desktop app and the company file)', () => {
  const limits = list(11, 'Known limits');
  const rules = list(11, 'Rules that always hold');

  it('no longer calls a stale-lock takeover non-atomic: the lock is renamed aside and verified', () => {
    expect(limits).not.toMatch(/not atomic|rm-then-mkdir/);
    expect(rules).toMatch(/moved aside with one atomic rename and verified/);
    const lock = read('electron/companyLock.js');
    expect(lock).toMatch(/fs\.renameSync\(dir, aside\)/);
    // The race itself is tested in test/companyLock.test.ts, which the rule names.
    expect(read('test/companyLock.test.ts')).toMatch(/two computers taking over the same stale lock at the same instant: only one gets it/);
    expect(rules).toContain('test/companyLock.test.ts');
  });

  it('says how work through a second path to the same file is kept, and what still is not', () => {
    expect(limits).not.toMatch(/only surfaces \(as a conflict copy\) when opened through that path again/);
    expect(limits).toMatch(/keepWorkThroughOtherPaths/);
    expect(limits).toMatch(/noteWorkThroughOtherPaths/);
    const session = read('electron/companySession.js');
    expect(session).toMatch(/async function keepWorkThroughOtherPaths\(/);
    expect(session).toMatch(/const others = await keepWorkThroughOtherPaths\(/);
    // Books protected with passwords are reported, not written out: that part stays a limit.
    expect(session).toMatch(/if \(isProtectedData\(dataDirOf\(w\.workDir\)\)\) \{\s*protectedLeft\.push/);
    expect(limits).toMatch(/protected with passwords is never written out/);
    expect(read('electron/main.js')).toMatch(/function noteWorkThroughOtherPaths\(/);
  });

  it('says pre-op safety copies are rotated, not that they are never pruned', () => {
    expect(limits).not.toMatch(/never pruned/);
    const keep = /export const PRE_OP_BACKUP_KEEP = (\d+);/.exec(read('lib/services/backup.ts'));
    expect(keep).not.toBeNull();
    expect(limits).toContain(`PRE_OP_BACKUP_KEEP = ${keep![1]}`);
    // Still true and still listed: they stay on the PC that made them.
    expect(limits).toMatch(/stay on the PC that made them/);
  });

  it('says hosting listens on 0.0.0.0 only with hosting.bindAll', () => {
    expect(limits).not.toMatch(/listens on 0\.0\.0\.0$/m);
    expect(body(11)).not.toMatch(/in office LAN mode it listens on 0\.0\.0\.0/);
    expect(body(11)).toMatch(/0\.0\.0\.0 only with hosting\.bindAll/);
    expect(limits).toMatch(/0\.0\.0\.0 \(every address\) only with hosting\.bindAll/);
    const ifaces = {
      Ethernet: [{ address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
      Cgnat: [{ address: '100.70.1.2', netmask: '255.192.0.0', family: 'IPv4', internal: false }],
    };
    const office = hosting.planListeners({ lan: true, ifaces });
    expect(office.listeners.map((l: { host: string }) => l.host)).toEqual(['192.168.1.20']);
    expect(hosting.planListeners({ lan: true, bindAll: true, ifaces }).listeners).toEqual([{ host: '0.0.0.0', kind: 'all' }]);
    // The part that is still a limit: a peer in 100.64.0.0/10 counts as a tailnet device.
    expect(hosting.classifyAddress('100.70.1.2')).toBe('tailnet');
    expect(limits).toMatch(/100\.64\.0\.0\/10 as a tailnet device/);
  });

  it('keeps the limits that are still open', () => {
    expect(limits).toMatch(/256 MB/);
    expect(limits).toMatch(/up to 2 GB/);
    expect(limits).toMatch(/snapshotDir reads every database file into memory/);
  });
});

describe('F46-07: section 12 names every sign-in route', () => {
  const row = section(12)
    .split('\n')
    .find((l) => l.startsWith('| `app/api/auth/**'));

  it('the auth row lists every folder under app/api/auth, recover included', () => {
    expect(row).toBeDefined();
    const names = row!.slice(row!.indexOf('(') + 1, row!.indexOf(')')).split(',').map((s) => s.trim());
    const folders = fs
      .readdirSync(path.join(ROOT, 'app/api/auth'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    expect(folders).toContain('recover');
    expect([...names].sort()).toEqual([...folders].sort());
  });

  it('says what recover and the 2fa routes do', () => {
    expect(row).toMatch(/recover takes the company file's recovery key/);
    expect(read('app/api/auth/recover/route.ts')).toMatch(/requireFileAdmin\(\{ db, userId: user\.id \}\)/);
    for (const sub of fs.readdirSync(path.join(ROOT, 'app/api/auth/2fa'))) {
      expect(row, sub).toContain(sub === 'recovery-codes' ? 'recovery codes' : sub);
    }
  });
});

describe('F52-11: section 6 (payroll) years and local taxes', () => {
  it('names the federal table years the code has', () => {
    const years = FEDERAL_TAX_YEARS.map((t) => t.year);
    expect(body(6)).toContain(`federal tables ${Math.min(...years)}-${Math.max(...years)}`);
  });

  it('no longer says local taxes are not calculated, and names the module that calculates them', () => {
    const s6 = section(6);
    expect(s6).not.toMatch(/local taxes \([^)]*\) are not calculated/);
    expect(s6).toContain('lib/services/localPayrollTax.ts');
    expect(body(6)).toMatch(/local withholding \(localPayrollTax\.ts/);
    expect(read('lib/services/payroll.ts')).toMatch(/calculateLocalWithholding\(\{/);
    const limits = list(6, 'Known limits');
    expect(limits).toMatch(/LOCAL_RATES_THROUGH_YEAR_BY_STATE/);
    expect(limits).toMatch(/LOCAL_UNCONFIRMED_BY_STATE/);
    expect(Object.keys(LOCAL_RATES_THROUGH_YEAR_BY_STATE).length).toBeGreaterThan(0);
    expect(Object.keys(LOCAL_UNCONFIRMED_BY_STATE).length).toBeGreaterThan(0);
    // Every state whose places were checked for a later year is named in the limit.
    for (const code of Object.keys(LOCAL_RATES_THROUGH_YEAR_BY_STATE)) {
      const name = stateInfo(code)?.name;
      expect(name, code).toBeTruthy();
      expect(limits, code).toContain(`${name}'s`);
    }
  });

  it('a listed place is calculated, an unlisted one withholds nothing and says so (as the limit states)', () => {
    const base = {
      payDate: new Date('2026-06-15T00:00:00Z'),
      incomeTaxWagesPerPeriod: '2000.00',
      ficaWagesPerPeriod: '2000.00',
      grossPerPeriod: '2000.00',
      periodsPerYear: 26,
    };
    const philly = calculateLocalWithholding({ ...base, setup: { state: 'PA', jurisdiction: 'PA-PHILADELPHIA', name: 'Philadelphia', resident: true } });
    expect(philly.method).toBe('rate');
    expect(Number(philly.amount)).toBeGreaterThan(0);
    const other = calculateLocalWithholding({ ...base, setup: { state: 'PA', jurisdiction: OTHER_LOCAL, name: 'Somewhere', resident: true } });
    expect(other.amount).toBe('0.00');
    expect(other.method).toBe('not_set_up');
    expect(other.notes.join(' ')).toMatch(/not calculated by the app/);
  });
});

describe('F57-06: section 7 (multiple currencies) limits', () => {
  const limits = list(7, 'Known limits');

  it('sends nobody to handoff notes and no longer lists the reports that now convert', () => {
    expect(doc).not.toMatch(/see handoffs/i);
    expect(limits).not.toMatch(/sum document line amounts without the rate/);
  });

  it('says a foreign payment refund takes the refund-day rate when one is typed', () => {
    expect(limits).not.toMatch(/no refund-day rate, no realized gain\/loss/);
    expect(limits).toMatch(/With a rate typed, the bank pays at that rate and the difference is a realized gain\/loss \(payments\.ts refundPayment\)/);
    expect(read('lib/services/payments.ts')).toMatch(/const bankHome = fx\?\.currency && !fx\.rate\.equals\(rate\) \? toHome\(amount, fx\.rate\) : baseAmount;/);
    expect(read('app/payments/page.tsx')).toMatch(/Exchange rate on the refund date/);
    expect(limits).toMatch(/"Exchange rate on the refund date"/);
  });
});

describe('F42-11: section 1 and PARITY rows I6, J14 and the memorize gap (fixed by B090 and B088)', () => {
  it('section 1 says Rebuild skips orphaned audit references in a condensed file, not that it deletes them', () => {
    const limits = list(1, 'Known limits');
    expect(limits).not.toMatch(/deletes the audit history of journal entries removed by Condense/);
    expect(read('lib/services/integrity.ts')).toMatch(/if \(rows\.some\(\(r\) => r\.entityType === 'condense'\)\) return \[\];/);
  });

  it('PARITY I6 (Batch Delete/Void) is done and the types it names are batch types', () => {
    const row = /^\| I6 \| P\d \| (\w+) \|.*$/m.exec(parity);
    expect(row?.[1]).toBe('done');
    for (const t of ['transfer', 'item_receipt', 'inventory_adjustment', 'estimate', 'sales_order', 'purchase_order'] as const) {
      expect(BATCH_TXN_TYPES as readonly string[], t).toContain(t);
    }
    expect(fs.existsSync(path.join(ROOT, 'app/api/accountant/batch-void/restore/route.ts'))).toBe(true);
  });

  it('PARITY J14 (Electron menus) is done and the Accountant menu has Set Closing Date', () => {
    const row = /^\| J14 \| P\d \| (\w+) \|.*$/m.exec(parity);
    expect(row?.[1]).toBe('done');
    const accountant = menus.MENU_SECTIONS.find((s: { label: string }) => s.label === 'Accountant');
    expect(accountant).toBeDefined();
    expect(accountant.items.some((i: { label?: string; action?: string }) => i.label === 'Set Closing Date…' && i.action === 'set-closing-date')).toBe(true);
  });

  it('the memorize gap for estimates, sales orders and vendor credits is tagged fixed', () => {
    const gap = /^- \*\*P\d\*\* · _(\w+)_[^\n]*Memorized transactions cannot be created for estimates/m.exec(parity);
    expect(gap?.[1]).toBe('fixed');
    for (const t of ['estimate', 'sales_order', 'vendor_credit'] as const) expect(recurringDocTypeSchema.options, t).toContain(t);
    for (const page of ['app/estimates/page.tsx', 'app/sales-orders/page.tsx', 'app/vendor-credits/page.tsx']) {
      expect(read(page), page).toMatch(/MemorizeButton/);
    }
  });
});
