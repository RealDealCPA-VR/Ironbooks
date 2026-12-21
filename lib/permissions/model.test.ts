/**
 * Pure permission-model tests: normalization, role union, built-in role sanity, per-role
 * request authorization against the route map, sensitive-field masking, and (gap audit F31-09)
 * whether each built-in role may make the lookups of the screens it may open: the page files are
 * read with the TypeScript parser for the `api.get` calls they make as they open.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, it, expect } from 'vitest';
import {
  AREA_KEYS,
  BUILTIN_ROLES,
  LEGACY_ROLE_MAP,
  builtinRole,
  can,
  isSubset,
  legacyRoleFor,
  normalizeGrant,
  unionRoles,
} from './model';
import { authorizeRequest } from './enforce';
import { maskSensitive } from './mask';

const ROOT = path.resolve(__dirname, '..', '..');
const SAMPLE_ID = '11111111-2222-4333-8444-555555555555';

/** A lookup a page makes as it opens, and whether the page still loads when it is refused. */
interface PageGet {
  path: string;
  soft: boolean;
}

function walkPages(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'api' && dir === path.join(ROOT, 'app')) continue;
      walkPages(p, out);
    } else if (e.name === 'page.tsx') out.push(p);
  }
  return out;
}

/** A page route with its dynamic segments ([id]) filled in. */
function concretePage(route: string): string {
  return route.replace(/\[[^\]]+\]/g, SAMPLE_ID);
}

/**
 * The path a literal api.get argument asks for: an interpolation that is a whole path segment is
 * an id, one glued to the text before it is a query suffix (dropped). Null when the path itself
 * is chosen at run time (`/api/${list}/bulk`).
 */
function literalPath(arg: ts.Expression): string | null {
  let text: string;
  if (ts.isStringLiteralLike(arg)) text = arg.text;
  else if (ts.isTemplateExpression(arg)) {
    text = arg.head.text;
    for (const span of arg.templateSpans) {
      text += text.endsWith('/') ? SAMPLE_ID : '';
      text += span.literal.text;
    }
  } else return null;
  text = text.split('?')[0];
  if (!text.startsWith('/api/') || text.startsWith(`/api/${SAMPLE_ID}`)) return null;
  return text;
}

/** The names of the functions a node sits in, innermost first ('useEffect' for an effect). */
function enclosingNames(node: ts.Node): string[] {
  const names: string[] = [];
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && /^use(Layout)?Effect$/.test(n.expression.text)) names.push('useEffect');
    else if (ts.isFunctionDeclaration(n) && n.name) names.push(n.name.text);
    else if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) names.push(n.parent.name.text);
    else if (
      (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
      ts.isCallExpression(n.parent) &&
      ts.isIdentifier(n.parent.expression) &&
      /^use(Callback|Memo)$/.test(n.parent.expression.text) &&
      ts.isVariableDeclaration(n.parent.parent) &&
      ts.isIdentifier(n.parent.parent.name)
    ) {
      names.push(n.parent.parent.name.text);
    }
  }
  return names;
}

/**
 * A lookup the page can do without: `.catch(...)` (or a two-argument `.then`) on the call, a local
 * wrapper that adds one (`soft(api.get(...), [])`), Promise.allSettled, or a try whose catch says
 * nothing (no toast, no error, no throw) around this call alone.
 */
function softCall(call: ts.CallExpression, catchingHelpers: Set<string>): boolean {
  if (ts.isCallExpression(call.parent) && call.parent.arguments.includes(call) && ts.isIdentifier(call.parent.expression) && catchingHelpers.has(call.parent.expression.text)) {
    return true;
  }
  let n: ts.Node = call;
  for (;;) {
    const p = n.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === n && ts.isCallExpression(p.parent) && p.parent.expression === p) {
      if (p.name.text === 'catch') return true;
      if (p.name.text === 'then' && p.parent.arguments.length >= 2) return true;
      n = p.parent;
      continue;
    }
    if (ts.isParenthesizedExpression(p)) {
      n = p;
      continue;
    }
    break;
  }
  // With others in a Promise.all, one refusal loses them all: only a lone call counts as soft.
  let inArray = false;
  for (let prev: ts.Node = call, a: ts.Node | undefined = call.parent; a; prev = a, a = a.parent) {
    if (ts.isCallExpression(a) && a.expression.getText() === 'Promise.allSettled') return true;
    if (ts.isArrayLiteralExpression(a)) inArray = true;
    if (ts.isTryStatement(a) && a.tryBlock === prev && a.catchClause && !inArray) {
      return !/\btoast\w*\(|\balert\(|\bthrow\b|\bset\w*Error\(/.test(a.catchClause.block.getText());
    }
    if (ts.isFunctionLike(a)) break;
  }
  return false;
}

/** Every identifier used inside a node. */
function identifiersIn(node: ts.Node, out: Set<string>): Set<string> {
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n)) out.add(n.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

/**
 * The lookups each page makes as it opens: the literal `api.get` calls in its page file that run
 * from an effect, directly or through the functions the effect calls (fetchAll, load, init...).
 * A call made only from a button is not a lookup of the page opening, so it is left out.
 */
function scanPages(): Array<{ file: string; route: string; gets: PageGet[] }> {
  return walkPages(path.join(ROOT, 'app')).map((file) => {
    const rel = path.relative(path.join(ROOT, 'app'), path.dirname(file)).split(path.sep).filter((s) => !/^\(.*\)$/.test(s));
    const route = concretePage('/' + rel.join('/'));
    const src = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    // Named functions of the file, and what the effects use.
    const bodies = new Map<string, ts.Node>();
    const onOpen = new Set<string>();
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body) bodies.set(node.name.text, node.body);
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) bodies.set(node.name.text, node.initializer);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^use(Layout)?Effect$/.test(node.expression.text) && node.arguments[0]) {
        identifiersIn(node.arguments[0], onOpen);
      }
      if (ts.isCallExpression(node) && node.expression.getText() === 'api.get' && node.arguments.length) calls.push(node);
      ts.forEachChild(node, visit);
    };
    visit(src);
    // Local wrappers that catch (`const soft = (p, fb) => p.catch(() => fb)`).
    const catchingHelpers = new Set([...bodies].filter(([, body]) => (ts.isFunctionLike(body) || ts.isBlock(body)) && /\.catch\(/.test(body.getText())).map(([name]) => name));
    for (let grew = true; grew; ) {
      grew = false;
      for (const name of [...onOpen]) {
        const body = bodies.get(name);
        if (!body) continue;
        bodies.delete(name);
        const before = onOpen.size;
        identifiersIn(body, onOpen);
        grew ||= onOpen.size > before;
      }
    }
    const gets: PageGet[] = [];
    for (const call of calls) {
      const p = literalPath(call.arguments[0]);
      if (!p) continue;
      const names = enclosingNames(call);
      if (!names.some((n) => n === 'useEffect' || onOpen.has(n))) continue;
      gets.push({ path: p, soft: softCall(call, catchingHelpers) });
    }
    return { file: path.relative(ROOT, file).split(path.sep).join('/'), route, gets };
  });
}

const access = (...keys: string[]) => unionRoles(keys.map((k) => builtinRole(k)!));
const allowed = (keys: string[], method: string, path: string) => {
  try {
    authorizeRequest({ path, method }, access(...keys));
    return true;
  } catch {
    return false;
  }
};

describe('permission model', () => {
  it('expands full and implies view', () => {
    const n = normalizeGrant({ banking: ['full'], customers: ['create'] });
    expect(n.banking).toEqual(['view', 'create', 'modify', 'delete', 'print']);
    expect(n.customers).toEqual(['view', 'create']);
    expect(n.payroll).toEqual([]);
  });

  it('ignores unknown areas/actions', () => {
    const n = normalizeGrant({ bogus: ['full'], banking: ['explode', 'view'] } as never);
    expect(n.banking).toEqual(['view']);
    expect(Object.keys(n).sort()).toEqual([...AREA_KEYS].sort());
  });

  it('has the QB Enterprise predefined roles with unique keys', () => {
    const keys = BUILTIN_ROLES.map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of [
      'admin', 'full_access', 'accountant', 'bookkeeper', 'ar_clerk', 'ap_clerk', 'banking',
      'payroll_processor', 'sales', 'purchasing', 'inventory', 'time_tracking', 'view_only',
      'reports_only', 'external_accountant',
    ]) {
      expect(keys).toContain(k);
    }
    for (const legacy of Object.values(LEGACY_ROLE_MAP)) expect(keys).toContain(legacy);
  });

  it('gives Admin everything, and only Admin manages users', () => {
    const admin = access('admin');
    for (const a of AREA_KEYS) expect(admin.permissions[a]).toHaveLength(5);
    expect(admin.flags).toEqual({ sensitivePayroll: true, fullAccountNumbers: true, closedPeriod: true });
    for (const r of BUILTIN_ROLES.filter((x) => x.key !== 'admin')) {
      expect(can(access(r.key), 'users', 'modify'), r.key).toBe(false);
    }
  });

  it('unions multiple roles (permissions and flags)', () => {
    const u = access('ar_clerk', 'payroll_processor');
    expect(can(u, 'customers', 'delete')).toBe(true);
    expect(can(u, 'payroll', 'create')).toBe(true);
    expect(can(u, 'vendors', 'view')).toBe(false);
    expect(u.flags.sensitivePayroll).toBe(true);
    expect(u.roleKeys).toEqual(['ar_clerk', 'payroll_processor']);
    expect(isSubset(access('ar_clerk'), u)).toBe(true);
    expect(isSubset(u, access('ar_clerk'))).toBe(false);
  });

  it('collapses to legacy levels', () => {
    expect(legacyRoleFor(access('admin'), true)).toBe('owner');
    expect(legacyRoleFor(access('admin'), false)).toBe('admin');
    expect(legacyRoleFor(access('view_only'), false)).toBe('viewer');
    expect(legacyRoleFor(access('reports_only'), false)).toBe('viewer');
    expect(legacyRoleFor(access('ar_clerk'), false)).toBe('accountant');
  });
});

describe('request authorization per role', () => {
  it('A/R clerk: customers yes, vendors/journal/financial reports no', () => {
    const k = ['ar_clerk'];
    expect(allowed(k, 'GET', '/api/invoices')).toBe(true);
    expect(allowed(k, 'POST', '/api/invoices')).toBe(true);
    expect(allowed(k, 'GET', '/api/invoices/abc/pdf')).toBe(true);
    expect(allowed(k, 'GET', '/api/reports/ar-aging')).toBe(true);
    expect(allowed(k, 'POST', '/api/bills')).toBe(false);
    expect(allowed(k, 'GET', '/api/bills')).toBe(false);
    expect(allowed(k, 'POST', '/api/journal-entries')).toBe(false);
    expect(allowed(k, 'GET', '/api/reports/profit-loss')).toBe(false);
    expect(allowed(k, 'GET', '/api/reports/general-ledger')).toBe(false);
    expect(allowed(k, 'GET', '/api/users')).toBe(false);
  });

  it('A/P clerk is the mirror image', () => {
    const k = ['ap_clerk'];
    expect(allowed(k, 'POST', '/api/bills')).toBe(true);
    expect(allowed(k, 'DELETE', '/api/bills/abc')).toBe(true);
    expect(allowed(k, 'GET', '/api/reports/ap-aging')).toBe(true);
    expect(allowed(k, 'POST', '/api/invoices')).toBe(false);
  });

  it('union of A/R + A/P clerk can do both', () => {
    const k = ['ar_clerk', 'ap_clerk'];
    expect(allowed(k, 'POST', '/api/bills')).toBe(true);
    expect(allowed(k, 'POST', '/api/invoices')).toBe(true);
    expect(allowed(k, 'GET', '/api/reports/trial-balance')).toBe(false);
  });

  it('View-Only can read but not write', () => {
    const k = ['view_only'];
    expect(allowed(k, 'GET', '/api/invoices')).toBe(true);
    expect(allowed(k, 'GET', '/api/reports/balance-sheet')).toBe(true);
    expect(allowed(k, 'POST', '/api/invoices')).toBe(false);
    expect(allowed(k, 'PATCH', '/api/customers/abc')).toBe(false);
    expect(allowed(k, 'GET', '/api/users')).toBe(false);
  });

  it('Reports Only sees reports, not transactions', () => {
    const k = ['reports_only'];
    expect(allowed(k, 'GET', '/api/reports/profit-loss')).toBe(true);
    expect(allowed(k, 'GET', '/api/payroll/w2')).toBe(true);
    expect(allowed(k, 'GET', '/api/invoices')).toBe(false);
  });

  it('sensitive accounting and file utilities are restricted', () => {
    expect(allowed(['bookkeeper'], 'POST', '/api/journal-entries')).toBe(true);
    expect(allowed(['bookkeeper'], 'DELETE', '/api/journal-entries/abc')).toBe(false);
    expect(allowed(['bookkeeper'], 'POST', '/api/condense')).toBe(false);
    expect(allowed(['accountant'], 'GET', '/api/backup')).toBe(true);
    expect(allowed(['accountant'], 'POST', '/api/backup')).toBe(false); // restore
    expect(allowed(['full_access'], 'POST', '/api/backup')).toBe(true);
    expect(allowed(['full_access'], 'PATCH', '/api/company/closing-date')).toBe(false);
    expect(allowed(['admin'], 'PATCH', '/api/company/closing-date')).toBe(true);
  });

  it('report pages respect report permissions', () => {
    expect(allowed(['ar_clerk'], 'GET', '/reports/profit-loss')).toBe(false);
    expect(allowed(['ar_clerk'], 'GET', '/reports/ar-aging')).toBe(true);
    expect(allowed(['ar_clerk'], 'GET', '/reports')).toBe(true);
    expect(allowed(['time_tracking'], 'GET', '/reports')).toBe(false);
    expect(allowed(['time_tracking'], 'GET', '/dashboard')).toBe(true);
  });

  it('denies unmapped API routes for everyone, Admin included', () => {
    expect(allowed(['admin'], 'GET', '/api/not-a-route')).toBe(false);
    expect(allowed(['admin'], 'DELETE', '/api/customers')).toBe(false);
  });

  it('a request missing the middleware stamp passes only for Admin', () => {
    expect(() => authorizeRequest({ path: null, method: 'GET' }, access('admin'))).not.toThrow();
    expect(() => authorizeRequest({ path: null, method: 'GET' }, access('bookkeeper'))).toThrow();
  });
});

/**
 * Screens a built-in role may open whose first load still asks for something the role may not read
 * (found by the test below on 2026-12-20, gap audit F31-09). Each is a screen that opens and then
 * fails to load, wholly or in part, for these roles. Fix one by making the lookup optional on the
 * page (as Write Checks does with the vendor list) or by changing what the role or the route
 * allows, then take its entry off this list: the test fails while a listed lockout is gone.
 */
const KNOWN_LOCKOUTS: Record<string, string[]> = {
  'app/advanced-pricing/page.tsx GET /api/customers': ['ap_clerk', 'payroll_processor', 'purchasing', 'inventory', 'time_tracking'],
  'app/advanced-pricing/page.tsx GET /api/pricing/settings': ['ar_clerk', 'ap_clerk', 'banking', 'payroll_processor', 'sales', 'purchasing', 'inventory', 'time_tracking'],
  'app/inventory-ops/page.tsx GET /api/inventory/stock-status': ['ar_clerk', 'ap_clerk', 'sales'],
  'app/inventory-sites/page.tsx GET /api/inventory-sites/reports': ['ar_clerk', 'ap_clerk', 'sales'],
  'app/invoices/page.tsx GET /api/tax-rates': ['banking'],
  'app/invoices/send-forms/page.tsx GET /api/sales-forms/queue': ['banking', 'view_only'],
  'app/item-receipts/page.tsx GET /api/purchase-orders': ['ar_clerk', 'sales'],
  'app/item-receipts/page.tsx GET /api/vendors': ['ar_clerk', 'sales'],
  'app/landed-cost/page.tsx GET /api/vendors': ['ar_clerk', 'sales'],
  'app/loans/page.tsx GET /api/vendors': ['ar_clerk', 'payroll_processor'],
  'app/merge/page.tsx GET /api/customers': ['ap_clerk', 'payroll_processor', 'purchasing', 'inventory', 'time_tracking'],
  'app/merge/page.tsx GET /api/vendors': ['ar_clerk', 'payroll_processor', 'sales', 'time_tracking'],
  'app/payroll-forms/page.tsx GET /api/employees': ['reports_only'],
  'app/sales-receipts/page.tsx GET /api/tax-rates': ['banking'],
};

describe('built-in roles can load the screens they may open (gap audit F31-09)', () => {
  const pages = scanPages();
  /** 'role page GET path' for every lookup a page makes on opening that the role is refused. */
  const lockouts = () => {
    const out = new Set<string>();
    for (const page of pages) {
      for (const role of BUILTIN_ROLES) {
        if (!allowed([role.key], 'GET', page.route)) continue;
        for (const g of page.gets) {
          if (!g.soft && !allowed([role.key], 'GET', g.path)) out.add(`${role.key} ${page.file} GET ${g.path}`);
        }
      }
    }
    return out;
  };
  const known = new Set(Object.entries(KNOWN_LOCKOUTS).flatMap(([what, roles]) => roles.map((r) => `${r} ${what}`)));

  it('reads the lookups each page makes as it opens, and which of them it can do without', () => {
    expect(pages.length).toBeGreaterThan(150);
    const writeChecks = pages.find((p) => p.file === 'app/expenses/page.tsx')!;
    const lookup = (p: string) => writeChecks.gets.find((g) => g.path === p);
    expect(lookup('/api/expenses')?.soft).toBe(false);
    expect(lookup('/api/accounts')?.soft).toBe(false);
    // Optional on Write Checks: .catch on the call.
    expect(lookup('/api/classes')?.soft).toBe(true);
    expect(lookup('/api/vendors')?.soft).toBe(true);
    // Optional through a local wrapper (`soft(api.get(...), [])`), and a lookup made by a button only is left out.
    const pricing = pages.find((p) => p.file === 'app/advanced-pricing/page.tsx')!;
    expect(pricing.gets.find((g) => g.path === '/api/vendors')?.soft).toBe(true);
    expect(pricing.gets.find((g) => g.path === '/api/customers')?.soft).toBe(false);
  });

  it('every lookup a screen makes as it opens is allowed to each built-in role that may open it', () => {
    // A refused lookup fails the screen's first load (the Sales, Time Tracking and Write Checks
    // lockouts of the gap audit). Make the lookup optional on the page, or give the role the right.
    const fresh = [...lockouts()].filter((k) => !known.has(k)).sort();
    expect(fresh).toEqual([]);
  });

  it('the known lockouts are still there (take an entry off KNOWN_LOCKOUTS once its screen is fixed)', () => {
    const now = lockouts();
    expect([...known].filter((k) => !now.has(k)).sort()).toEqual([]);
  });
});

describe('sensitive field masking', () => {
  const body = {
    employees: [{ id: 'e1', ssn: '123-45-6789', payRate: '20.00' }],
    bank: { accountNumber: '000123456789', bankName: 'First' },
  };

  it('masks SSNs and account numbers without the flags', () => {
    const m = maskSensitive(body, access('bookkeeper'));
    expect(m.employees[0].ssn).toBe('***-**-6789');
    expect(m.bank.accountNumber).toBe('••••6789');
    expect(m.bank.bankName).toBe('First');
    expect(body.employees[0].ssn).toBe('123-45-6789'); // input untouched
  });

  it('shows full values with the flags', () => {
    const payroll = maskSensitive(body, access('payroll_processor'));
    expect(payroll.employees[0].ssn).toBe('123-45-6789');
    expect(payroll.bank.accountNumber).toBe('••••6789');
    expect(maskSensitive(body, access('admin'))).toBe(body);
  });

  it('leaves class instances (Date) intact', () => {
    const d = new Date('2026-01-01');
    const m = maskSensitive({ when: d, ssn: '111223333' }, access('sales'));
    expect(m.when).toBe(d);
    expect(m.ssn).toBe('***-**-3333');
  });
});
