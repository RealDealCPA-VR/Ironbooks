/**
 * Gap fix B094.
 *
 * F21-01 / F35-05: the extra points of the agent screens' page help (lib/pageHelp.ts `more`, on
 * Agent requests and on the Agents tab of Users & Roles) were written but nothing showed them.
 * The F1 window lists them (test/pageHelpMore.dom.test.ts checks the screens), and the generated
 * guide (docs/guide/screens.md) and docs/agents/kb.json carry them, checked here.
 *
 * F21-06: the Customers and Items help told people to click "New customer" and "New item"; the
 * buttons say "Add Customer" and "Add Item". (Vendors and Write Checks: payablesLabels.gf-B051.)
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PAGE_HELP, TAB_HELP, pageHelpFor } from '@/lib/pageHelp';
import { KB_SCREENS } from './index';
import { renderKbJson, renderScreens } from './render';

describe('F21-01 / F35-05: the page help points reach the guide', () => {
  const withMore = Object.entries(PAGE_HELP).filter(([, h]) => h.more?.length);

  it('a screen whose help has more points has them in the knowledge base', () => {
    expect(withMore.map(([p]) => p)).toContain('/agent-requests');
    for (const [p, h] of withMore) expect(KB_SCREENS.find((s) => s.path === p)?.more, p).toEqual(h.more);
    // Screens with none carry no empty list.
    expect(KB_SCREENS.filter((s) => s.more && s.more.length === 0).map((s) => s.path)).toEqual([]);
  });

  it("each tab's own help is listed with its page's screen, not as a screen of its own", () => {
    expect(Object.keys(TAB_HELP)).toContain('/users/agents');
    for (const [key, h] of Object.entries(TAB_HELP)) {
      const page = key.slice(0, key.lastIndexOf('/'));
      const screen = KB_SCREENS.find((s) => s.path === page);
      expect(screen, key).toBeTruthy();
      expect(screen!.tabs?.find((t) => t.key === key)).toEqual({ key, title: h.title, what: h.what, first: h.first, ...(h.more?.length ? { more: h.more } : {}) });
      // The tab has no address: nothing may send anyone to it.
      expect(KB_SCREENS.some((s) => s.path === key), key).toBe(false);
    }
  });

  it('the screens guide lists every point, and each tab with its help', () => {
    const md = renderScreens();
    expect(md).toContain('### More about Agent requests');
    for (const [, h] of withMore) for (const m of h.more!) expect(md).toContain(`\n- ${m}\n`);
    expect(md).toContain('### Users & Roles: the Agents tab');
    for (const h of Object.values(TAB_HELP)) {
      expect(md).toContain(`${h.what} **First step:** ${h.first}`);
      for (const m of h.more ?? []) expect(md).toContain(`\n- ${m}\n`);
    }
    // The points sit below their group's table, never inside a row.
    const agentPoint = PAGE_HELP['/agent-requests'].more![0];
    expect(md.split('\n').filter((l) => l.startsWith('|') && l.includes(agentPoint))).toEqual([]);
  });

  it('kb.json carries them for agents and tools', () => {
    const json = JSON.parse(renderKbJson()) as {
      screens: { path: string; more?: string[]; tabs?: { key: string; title: string; more?: string[] }[] }[];
    };
    expect(json.screens.find((s) => s.path === '/agent-requests')?.more).toEqual(PAGE_HELP['/agent-requests'].more);
    expect(json.screens.find((s) => s.path === '/users')?.tabs).toEqual([
      expect.objectContaining({ key: '/users/agents', title: 'Agents', more: TAB_HELP['/users/agents'].more }),
    ]);
    // Only screens that have them get the keys.
    expect(json.screens.find((s) => s.path === '/invoices')).not.toHaveProperty('more');
    expect(json.screens.find((s) => s.path === '/invoices')).not.toHaveProperty('tabs');
  });
});

describe('F21-06: the Customers and Items help name the buttons the screens show', () => {
  const SCREENS: Record<string, string> = { '/customers': 'app/customers/page.tsx', '/items': 'app/items/page.tsx' };
  const source = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
  const quoted = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  /** The label is the text of a <Button> (after its icon), not a comment or a window title. */
  const onScreen = (src: string, label: string) => new RegExp(`>\\s*${escape(label)}\\s*</Button>`).test(src);

  it('every button the first step quotes is on the screen', () => {
    for (const [route, file] of Object.entries(SCREENS)) {
      const labels = quoted(pageHelpFor(route)!.first);
      expect(labels.length, route).toBeGreaterThan(0);
      for (const label of labels) expect(onScreen(source(file), label), `${route} help quotes "${label}"`).toBe(true);
    }
    expect(pageHelpFor('/customers')!.first).toContain('"Add Customer"');
    expect(pageHelpFor('/items')!.first).toContain('"Add Item"');
  });
});
