/**
 * Gap audit 2026-12-20, batch B049 (F28-09): seven report-data routes have no screen behind them
 * since the screens moved to the standard report engine (/reports/std/...). They are not retired:
 * each one is an agent read (agent access reaches it), so removing it would take away something
 * agents use. Each route now says in its header that it is agent-only, which operation reads it and
 * which standard report the screens show instead.
 *
 * This test keeps that true: if the agent operation goes, the route is dead and should be retired;
 * if a screen starts calling it, its header no longer tells the truth.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { operationForRoute } from '@/lib/agent/operations/registry';
import { isStandardReport } from './reportRegistry';

const ROOT = process.cwd();

const ROUTES = [
  { route: '/api/accountant/voided-deleted', operation: 'accountant.voided-deleted', reports: ['voided-deleted-summary', 'voided-deleted-detail'] },
  { route: '/api/accountant/closing-date-exceptions', operation: 'accountant.closing-date-exceptions', reports: ['closing-date-exceptions'] },
  { route: '/api/accountant/sales-tax/liability', operation: 'accountant.sales-tax.liability', reports: ['sales-tax-liability'] },
  { route: '/api/accountant/sales-tax/revenue-summary', operation: 'accountant.sales-tax.revenue-summary', reports: ['sales-tax-revenue-summary'] },
  { route: '/api/journal-entries/adjusting', operation: 'journal-entries.adjusting', reports: ['adjusting-journal-entries'] },
  { route: '/api/sales-orders/backorders', operation: 'sales-orders.backorders', reports: ['open-sales-orders-by-item', 'open-sales-orders-by-customer'] },
  { route: '/api/pay-liabilities/sales-tax', operation: 'pay-liabilities.sales-tax', reports: ['sales-tax-liability'] },
] as const;

const routeFile = (route: string) => path.join(ROOT, 'app', ...route.split('/').filter(Boolean), 'route.ts');

/** The leading comment of a route file. */
function header(route: string): string {
  const src = fs.readFileSync(routeFile(route), 'utf8');
  const m = /^\s*\/\*\*([\s\S]*?)\*\//.exec(src);
  return (m?.[1] ?? '').replace(/^\s*\*\s?/gm, ' ').replace(/\s+/g, ' ');
}

/** Every screen source file (app/ without app/api, and components/). */
function screenFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (p === path.join(ROOT, 'app', 'api') || e.name === 'node_modules') continue;
        walk(p);
      } else if (/\.(tsx?|jsx?)$/.test(e.name) && !/\.test\.(tsx?|jsx?)$/.test(e.name)) {
        out.push(p);
      }
    }
  };
  walk(path.join(ROOT, 'app'));
  walk(path.join(ROOT, 'components'));
  return out;
}

describe('report-data routes the screens no longer call are agent reads', () => {
  it.each(ROUTES)('$route is the agent read $operation', ({ route, operation }) => {
    const op = operationForRoute('GET', route);
    expect(op, `${route} is not an agent operation: retire the route`).not.toBeNull();
    expect(op!.id).toBe(operation);
    expect(op!.class).toBe('read');
  });

  it.each(ROUTES)('$route says in its header that it is agent-only', ({ route, operation }) => {
    const text = header(route);
    expect(text.toLowerCase()).toContain('no screen calls this route');
    expect(text).toContain(operation);
  });

  it.each(ROUTES)('the screens show $reports instead of $route', ({ reports }) => {
    for (const key of reports) expect(isStandardReport(key), key).toBe(true);
  });

  it('no screen calls any of them', () => {
    const files = screenFiles();
    expect(files.length).toBeGreaterThan(100);
    const callers: string[] = [];
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      for (const { route } of ROUTES) {
        // The path followed by a quote, a query or a template end: '/api/sales-tax/liability' must
        // not match '/api/accountant/sales-tax/liability-something'.
        if (new RegExp(`${route.replace(/[/.-]/g, '\\$&')}(?=[\`'"?$])`).test(src)) callers.push(`${path.relative(ROOT, f)} -> ${route}`);
      }
    }
    expect(callers).toEqual([]);
  });
});
