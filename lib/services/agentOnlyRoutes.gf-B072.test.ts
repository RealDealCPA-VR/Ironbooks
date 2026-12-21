/**
 * Gap audit 2026-12-20, batch B072 (F28-10): routes that a newer route or a direct service call
 * replaced on the screens. Each one is still an agent operation (agent ids are stable: standing
 * permissions and stored requests name them), so none is removed. Instead:
 *   - the ones no screen calls say so in their header and name the agent operation they stay for;
 *   - POST /api/qb-import runs POST /api/import/qb's handler, so it cannot import differently;
 *   - PATCH /api/sales-forms/:kind/:id/flags is called by Print & Send Forms ("Remove from list").
 *
 * This keeps that true: a screen that starts calling an "agent-only" route makes its header wrong,
 * and an agent catalog that drops one leaves a route nothing uses (retire it then).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { operationForRoute } from '@/lib/agent/operations/registry';

const ROOT = process.cwd();

const AGENT_ONLY = [
  // F36-10 (batch B028) wrote these two headers; F28-10 named them again.
  { method: 'GET', route: '/api/estimates/[id]/pdf', operation: 'estimates.pdf', call: /\/api\/estimates\/\$\{[^}]+\}\/pdf/ },
  { method: 'POST', route: '/api/job-type-assign', operation: 'job-type-assign', call: /['"`]\/api\/job-type-assign['"`?]/ },
  // F37-12 (batch B068) wrote this header.
  { method: 'POST', route: '/api/expenses/[id]/print', operation: 'expenses.print', call: /\/api\/expenses\/\$\{[^}]+\}\/print/ },
  // The pages read these services on the server.
  { method: 'GET', route: '/api/accountant/center', operation: 'accountant.center', call: /\/api\/accountant\/center/ },
  { method: 'GET', route: '/api/dashboard', operation: 'dashboard', call: /\/api\/dashboard(?=[`'"?])/ },
  // The Import screen calls POST /api/import/qb.
  { method: 'POST', route: '/api/qb-import', operation: 'qb-import', call: /\/api\/qb-import(?=[`'"?])/ },
] as const;

const routeFile = (route: string) => path.join(ROOT, 'app', ...route.split('/').filter(Boolean), 'route.ts');

/** The leading comment of a route file, as one line. */
function header(route: string): string {
  const src = fs.readFileSync(routeFile(route), 'utf8');
  const m = /^\s*\/\*\*([\s\S]*?)\*\//.exec(src);
  return (m?.[1] ?? '').replace(/^\s*\*\s?/gm, ' ').replace(/\s+/g, ' ');
}

/** Screen and client code: app/ without app/api, components/, and lib/ without the agent catalog and route maps. */
function clientSources(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  const skip = new Set(['app/api', 'lib/agent', 'lib/permissions', 'node_modules']);
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      if (e.isDirectory()) {
        if (!skip.has(rel) && e.name !== 'node_modules') walk(full);
      } else if (/\.(tsx?|jsx?)$/.test(e.name) && !/\.test\.(tsx?|jsx?)$/.test(e.name)) {
        out.push({ file: rel, text: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  for (const dir of ['app', 'components', 'lib']) walk(path.join(ROOT, dir));
  return out;
}

describe('routes the screens replaced (F28-10)', () => {
  const sources = clientSources();

  it('reads the screens', () => {
    expect(sources.length).toBeGreaterThan(300);
  });

  it.each(AGENT_ONLY)('$method $route: no screen calls it, its header says so, and agents still have it', ({ method, route, operation, call }) => {
    const callers = sources.filter((s) => call.test(s.text)).map((s) => s.file);
    expect(callers, `${route} has a caller now: correct its header`).toEqual([]);
    expect(header(route)).toMatch(/no screen calls (this|it)/i);
    expect(header(route)).toContain(operation);
    const op = operationForRoute(method, route);
    expect(op, `${route} is not an agent operation any more: retire the route`).not.toBeNull();
    expect(op!.id).toBe(operation);
  });

  it('POST /api/qb-import is the Import screen\'s handler, not a second importer', () => {
    const src = fs.readFileSync(routeFile('/api/qb-import'), 'utf8');
    expect(src).toMatch(/import \{ POST as \w+ \} from '\.\.\/import\/qb\/route'/);
    // Nothing of its own: no service import, no parsing.
    expect(src).not.toMatch(/@\/lib\/services/);
    expect(sources.some((s) => s.file === 'app/qb-import/ListImport.tsx' && /['"`]\/api\/import\/qb['"`]/.test(s.text))).toBe(true);
  });

  it('PATCH /api/sales-forms/:kind/:id/flags is used by Print & Send Forms', () => {
    const page = sources.find((s) => s.file === 'app/invoices/send-forms/page.tsx');
    expect(page?.text).toMatch(/api\.patch\(`\/api\/sales-forms\/\$\{[^}]+\}\/\$\{[^}]+\}\/flags`/);
    expect(header('/api/sales-forms/[kind]/[id]/flags')).toMatch(/Print & Send Forms calls it/);
    expect(operationForRoute('PATCH', '/api/sales-forms/[kind]/[id]/flags')?.id).toBe('sales-forms.flags.update');
  });
});
