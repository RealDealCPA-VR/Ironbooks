/**
 * Three routes have no screen caller on purpose (gap audit F37-12): the forms rely on the save-time
 * duplicate-number refusal, and Print Checks records numbers through /api/print-queue/confirm.
 * Each header says so and names the agent operation it is kept for. This keeps the headers honest:
 * a screen that starts calling one of them, or an agent catalog that drops one (leaving a route
 * nothing uses), fails here. GET /api/receiving/po/:id was the fourth until Purchase Orders' Receive
 * & Bill window started calling it (gap audit F28-06, test/poReceiveBillStatus.dom.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BANKING_CLASSES } from './banking';
import { PURCHASES_CLASSES } from './purchases';

const ROOT = path.resolve(__dirname, '../../../..');

const ROUTES = [
  { file: 'app/api/bills/duplicate-number/route.ts', op: 'GET /api/bills/duplicate-number', call: /\/api\/bills\/duplicate-number/ },
  { file: 'app/api/check-numbers/duplicate/route.ts', op: 'GET /api/check-numbers/duplicate', call: /\/api\/check-numbers\/duplicate/ },
  { file: 'app/api/expenses/[id]/print/route.ts', op: 'POST /api/expenses/[id]/print', call: /\/api\/expenses\/\$\{[^}]+\}\/print/ },
] as const;

/** Screen and client code: pages and components, and lib/ outside the route maps and the agent catalog. */
function clientFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      if (fs.statSync(full).isDirectory()) {
        if (rel === 'app/api' || rel === 'lib/agent' || rel === 'lib/permissions' || name === 'node_modules') continue;
        walk(full);
      } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
        out.push(full);
      }
    }
  };
  for (const dir of ['app', 'components', 'lib']) walk(path.join(ROOT, dir));
  return out;
}

describe('routes kept for agents only (F37-12)', () => {
  const sources = clientFiles().map((f) => ({ f, text: fs.readFileSync(f, 'utf8') }));
  const catalog: Record<string, unknown> = { ...PURCHASES_CLASSES, ...BANKING_CLASSES };

  for (const r of ROUTES) {
    it(`${r.op}: no screen calls it, its header says so, and agents still have it`, () => {
      const callers = sources.filter((s) => r.call.test(s.text)).map((s) => path.relative(ROOT, s.f));
      expect(callers).toEqual([]);
      // The header comment as one line of text (its wrapping is free).
      const header = fs.readFileSync(path.join(ROOT, r.file), 'utf8').split('*/')[0].replace(/\s*\n\s*\*\s*/g, ' ');
      expect(header).toContain('No screen calls this.');
      expect(header).toMatch(/stays for agents/);
      expect(catalog[r.op]).toBeTruthy();
    });
  }
});
