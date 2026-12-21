/**
 * Gap audit 2026-12-20, F29-09: with payroll or multiple currencies off, the desktop app's own
 * menus still offered Employees > Pay Employees and Lists > Currency List (which open the "turned
 * off" page), while the help says a feature that is off is hidden from the menus. Only the sidebar
 * left them out. The page now reports the pages it hides (components/AppShell.tsx) and the shell
 * builds the Company … Lists menus without them (electron/menuRoutes.js buildSectionMenus).
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  DEFAULT_COMPANY_PREFERENCES,
  FEATURE_GATES,
  featureHiddenPaths,
  multiCurrencyHiddenPaths,
  type FeatureKey,
} from '../lib/preferences';

const require = createRequire(import.meta.url);
const { MENU_SECTIONS, buildSectionMenus } = require('../electron/menuRoutes.js');

const root = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');

type NativeItem = { label?: string; type?: string; enabled?: boolean; click?: () => void };
type NativeMenu = { label: string; submenu: NativeItem[] };

/** Every feature off, and Multiple Currencies off: the most a sidebar can hide. */
function allOff(): Set<string> {
  const prefs = { ...DEFAULT_COMPANY_PREFERENCES } as Record<string, unknown>;
  for (const g of FEATURE_GATES) prefs[g.key] = false;
  return new Set([
    ...featureHiddenPaths(prefs as Record<FeatureKey, boolean>),
    ...multiCurrencyHiddenPaths({ multiCurrencyEnabled: false }),
  ]);
}

const underPage = (route: string, page: string) => {
  const base = route.split('?')[0];
  return base === page || base.startsWith(`${page}/`);
};

describe('F29-09: the desktop menus leave off what the sidebar hides', () => {
  it('drops Pay Employees with payroll off and Currency List with Multiple Currencies off', () => {
    const hidden = new Set([...featureHiddenPaths({ ...DEFAULT_COMPANY_PREFERENCES, payrollEnabled: false }), '/currencies']);
    const menus: NativeMenu[] = buildSectionMenus(vi.fn(), 'win32', vi.fn(), hidden);
    const labels = (section: string) => menus.find((m) => m.label === section)!.submenu.map((i) => i.label);
    expect(labels('Employees')).not.toContain('Pay Employees');
    expect(labels('Employees')).not.toContain('Pay Payroll Liabilities');
    expect(labels('Employees')).not.toContain('Payroll Tax Forms');
    expect(labels('Reports')).not.toContain('Payroll Summary');
    expect(labels('Lists')).not.toContain('Currency List');
    // QuickBooks keeps the Employee Center with "No payroll"; the sidebar does too.
    expect(labels('Employees')).toContain('Employee Center');
    expect(labels('Employees')).toContain('Enter Time');
  });

  it('with every feature off, no item opens a hidden page, and each gate drops exactly its own pages', () => {
    const hidden = allOff();
    for (const gate of FEATURE_GATES) {
      const off = new Set(gate.pages);
      const navigate = vi.fn();
      const menus: NativeMenu[] = buildSectionMenus(navigate, 'win32', vi.fn(), off);
      for (const m of menus) for (const i of m.submenu) i.click?.();
      const opened = navigate.mock.calls.map((c) => String(c[0]));
      for (const route of opened) {
        for (const page of gate.pages) expect(underPage(route, page), `${gate.key}: ${route}`).toBe(false);
      }
      // Everything not under the gate's pages is still offered.
      const all = MENU_SECTIONS.flatMap((s: { items: Array<{ route?: string }> }) => s.items)
        .map((i: { route?: string }) => i.route)
        .filter((r: string | undefined): r is string => Boolean(r));
      for (const route of all) {
        if (gate.pages.some((p) => underPage(route, p))) continue;
        expect(opened, `${gate.key} keeps ${route}`).toContain(route);
      }
    }
    const navigate = vi.fn();
    const menus: NativeMenu[] = buildSectionMenus(navigate, 'win32', vi.fn(), hidden);
    for (const m of menus) for (const i of m.submenu) i.click?.();
    for (const c of navigate.mock.calls) {
      for (const page of hidden) expect(underPage(String(c[0]), page), String(c[0])).toBe(false);
    }
  });

  it('keeps every section in its place, with no separator at an end or two in a row', () => {
    const plain: NativeMenu[] = buildSectionMenus(vi.fn(), 'win32', vi.fn());
    const gated: NativeMenu[] = buildSectionMenus(vi.fn(), 'win32', vi.fn(), allOff());
    expect(gated.map((m) => m.label)).toEqual(plain.map((m) => m.label));
    for (const m of gated) {
      const sep = m.submenu.map((i) => i.type === 'separator');
      expect(m.submenu.length, m.label).toBeGreaterThan(0);
      expect(sep[0], m.label).toBe(false);
      expect(sep[sep.length - 1], m.label).toBe(false);
      for (let k = 1; k < sep.length; k++) expect(sep[k] && sep[k - 1], `${m.label} #${k}`).toBe(false);
    }
  });

  it('nothing hidden: the menus are as before', () => {
    const plain: NativeMenu[] = buildSectionMenus(vi.fn(), 'win32', vi.fn());
    const none: NativeMenu[] = buildSectionMenus(vi.fn(), 'win32', vi.fn(), new Set());
    expect(none.map((m) => m.submenu.map((i) => i.label ?? '-'))).toEqual(plain.map((m) => m.submenu.map((i) => i.label ?? '-')));
    for (const s of MENU_SECTIONS as Array<{ label: string; items: unknown[] }>) {
      expect(plain.find((m) => m.label === s.label)!.submenu).toHaveLength(s.items.length);
    }
  });

  it('the page tells the shell what it hides, and the shell builds the menus with it', () => {
    const main = read('electron/main.js');
    expect(main).toContain('buildSectionMenus(navigate, process.platform, sendMenuAction, menuHiddenPaths)');
    const at = main.indexOf("ipcMain.handle('chrome:setHiddenMenuPaths'");
    expect(at).toBeGreaterThan(0);
    const handler = main.slice(at, main.indexOf('\n});', at));
    expect(handler).toMatch(/if \(!fromAppOrigin\(e\) \|\| !Array\.isArray\(paths\)\) return false;/);
    expect(handler).toMatch(/if \(!startScreenMode\) buildMenu\(\);/);
    // A closed company's list does not carry over to the next one.
    const release = main.slice(main.indexOf('async function releaseClosedCompany'), main.indexOf('async function releaseClosedCompany') + 2500);
    expect(release).toContain('menuHiddenPaths = [];');

    const preload = read('electron/preload.js');
    expect(preload).toMatch(/setHiddenMenuPaths: \(paths\) =>\s*ipcRenderer\.invoke\('chrome:setHiddenMenuPaths'/);

    const shell = read('components/AppShell.tsx');
    expect(shell).toMatch(/const hiddenKey = \[\.\.\.hiddenPaths\]\.sort\(\)\.join\('\|'\);/);
    expect(shell).toMatch(/chromeMenuBridge\(\)\?\.setHiddenMenuPaths\?\.\(hiddenKey \? hiddenKey\.split\('\|'\) : \[\]\)/);
  });
});
