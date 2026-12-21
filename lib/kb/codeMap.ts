/**
 * The code map: for every screen, the files that make it work — its page, the API routes the
 * page calls and the service modules those routes use. It is what lets a person or a coding
 * agent go from "the Reconcile screen" to the right files without reading the whole codebase.
 *
 * Built by reading the source (Node only: used by scripts/gen-docs.ts and the docs test, never
 * by the app). It is a map of static references, so it can miss a call built at run time; it
 * never lists a file that does not exist.
 */
import fs from 'node:fs';
import path from 'node:path';
import { KB_ARTICLES, KB_SCREENS, basePath, linksOf, menuPath } from './index';
import { GENERATED_NOTE } from './render';

export interface CodeMapEntry {
  /** The page route, e.g. '/invoices' or '/registers/[accountId]'. */
  route: string;
  label: string;
  group: string;
  menu: string | null;
  qb?: string;
  page: string;
  /** Components the page imports (not the shared shell and UI kit). */
  components: string[];
  /** API routes called from the page or those components: URL pattern and route file. */
  api: { url: string; file: string }[];
  /** Service modules the API routes import (lib/services). */
  services: string[];
  /** How-to articles that send people here. */
  guides: string[];
}

const SHARED_COMPONENTS = new Set(['ui', 'AppShell', 'Help', 'FieldError', 'LoadFailed', 'PageRefresh']);

function walk(dir: string, name: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, name, out);
    else if (e.name === name) out.push(full);
  }
  return out;
}

const posix = (p: string) => p.split(path.sep).join('/');

function resolveSource(root: string, spec: string): string | null {
  const rel = spec.replace(/^@\//, '');
  for (const ext of ['.tsx', '.ts', '/index.tsx', '/index.ts']) {
    if (fs.existsSync(path.join(root, rel + ext))) return rel + ext;
  }
  return null;
}

/** '/api/invoices/${id}/pdf' → ['api','invoices','*','pdf'] */
function urlSegments(url: string): string[] {
  return url
    .replace(/\$\{[^}]*\}/g, '*')
    .replace(/[.?].*$/, '')
    .split('/')
    .filter(Boolean)
    .map((s) => (s.includes('*') ? '*' : s));
}

interface ApiRouteFile {
  rel: string;
  segs: string[];
  url: string;
}

/** Every app/api route file, and the one that answers a URL given as segments ('*' = filled in at run time). */
function apiRouteTable(root: string) {
  const routeFiles: ApiRouteFile[] = walk(path.join(root, 'app', 'api'), 'route.ts').map((f) => {
    const rel = posix(path.relative(root, f));
    const segs = rel.replace(/^app\//, '').replace(/\/route\.ts$/, '').split('/');
    return { rel, segs, url: '/' + segs.join('/') };
  });
  /** Every route that can answer the URL, best first. */
  const fits = (want: string[]): ApiRouteFile[] => {
    // Exact segments beat dynamic ones ('/api/invoices/batch' before '/api/invoices/[id]').
    const all = routeFiles.filter(
      (r) => r.segs.length === want.length && r.segs.every((s, i) => s === want[i] || /^\[.*\]$/.test(s) || want[i] === '*'),
    );
    // A value filled in at run time ('${id}') means the dynamic segment, not a sibling like 'batch'.
    const exactness = (r: ApiRouteFile) => r.segs.filter((s, i) => s === want[i] || (want[i] === '*' && /^\[.*\]$/.test(s))).length;
    return all.sort((a, b) => exactness(b) - exactness(a));
  };
  const match = (want: string[]): ApiRouteFile | null => fits(want)[0] ?? null;
  return { routeFiles, fits, match };
}

export function buildCodeMap(root: string = process.cwd()): CodeMapEntry[] {
  const { match } = apiRouteTable(root);
  const matchRoute = (url: string) => match(urlSegments(url));

  const servicesOf = new Map<string, string[]>();
  const servicesFor = (routeRel: string): string[] => {
    const hit = servicesOf.get(routeRel);
    if (hit) return hit;
    const src = fs.readFileSync(path.join(root, routeRel), 'utf8');
    const found = new Set<string>();
    for (const m of src.matchAll(/from\s+['"](@\/lib\/services\/[A-Za-z0-9_./-]+)['"]/g)) {
      const file = resolveSource(root, m[1]);
      if (file && !/\/_base\.ts$/.test(file)) found.add(file);
    }
    const list = [...found].sort();
    servicesOf.set(routeRel, list);
    return list;
  };

  const guidesByPath = new Map<string, string[]>();
  for (const a of KB_ARTICLES) {
    for (const l of linksOf(a)) {
      const p = basePath(l.href);
      guidesByPath.set(p, [...new Set([...(guidesByPath.get(p) ?? []), a.id])]);
    }
  }
  const screenByPath = new Map(KB_SCREENS.map((s) => [s.path, s]));

  const entries: CodeMapEntry[] = [];
  for (const pageFile of walk(path.join(root, 'app'), 'page.tsx')) {
    const rel = posix(path.relative(root, pageFile));
    if (rel.startsWith('app/api/')) continue;
    const route = '/' + rel.replace(/^app\//, '').replace(/\/?page\.tsx$/, '');
    const src = fs.readFileSync(pageFile, 'utf8');

    const components: string[] = [];
    const sources = [src];
    for (const m of src.matchAll(/from\s+['"](@\/components\/[A-Za-z0-9_./-]+)['"]/g)) {
      const name = m[1].split('/').pop()!;
      if (SHARED_COMPONENTS.has(name)) continue;
      const file = resolveSource(root, m[1]);
      if (!file || components.includes(file)) continue;
      components.push(file);
      sources.push(fs.readFileSync(path.join(root, file), 'utf8'));
    }
    // Client helpers the page imports (lib/*Client.ts) call the API on its behalf.
    for (const m of src.matchAll(/from\s+['"](@\/lib\/[A-Za-z0-9_./-]*Client)['"]/g)) {
      const file = resolveSource(root, m[1]);
      if (file) sources.push(fs.readFileSync(path.join(root, file), 'utf8'));
    }

    const api = new Map<string, string>();
    for (const text of sources) {
      for (const m of text.matchAll(/\/api\/[A-Za-z0-9_/${}.[\]-]+/g)) {
        const r = matchRoute(m[0]);
        if (r) api.set(r.url, r.rel);
      }
    }
    const apiList = [...api.entries()].map(([url, file]) => ({ url, file })).sort((a, b) => a.url.localeCompare(b.url, 'en'));
    const services = [...new Set(apiList.flatMap((a) => servicesFor(a.file)))].sort();

    const screen = screenByPath.get(route);
    entries.push({
      route: route === '/' ? '/' : route,
      label: screen?.label ?? route,
      group: screen?.group ?? 'Other',
      menu: menuPath(route),
      qb: screen?.qb,
      page: rel,
      components: components.sort(),
      api: apiList,
      services,
      guides: guidesByPath.get(route) ?? [],
    });
  }
  return entries.sort((a, b) => a.route.localeCompare(b.route, 'en'));
}

const GROUP_ORDER = ['Home', 'Sales', 'Customers', 'Purchases', 'Vendors', 'Banking', 'Accounting', 'Employees', 'Reports', 'Admin', 'Operations', 'Setup', 'Company', 'Other'];

export function renderCodeMap(entries: CodeMapEntry[]): string {
  const out: string[] = [
    '# Code map: screen → files',
    '',
    GENERATED_NOTE,
    '',
    'For every screen: the page file, the components it uses, the API routes it calls and the service modules behind them. Search this file for a screen’s name, its QuickBooks name or its path (for example `/reconcile`), then open only the files listed.',
    '',
    'How to read an entry: **UI** is what renders; **API** lists the routes it calls (the handler for `/api/invoices/[id]` is `app/api/invoices/[id]/route.ts`); **Logic** is where the accounting rules live (`lib/services`). The map is built from static references in the source, so a call assembled at run time can be missing; nothing listed is made up. The product side of each screen (what it is for, how people use it) is in [`../guide/screens.md`](../guide/screens.md) and [`kb.json`](./kb.json).',
    '',
  ];
  const groups = new Map<string, CodeMapEntry[]>();
  for (const e of entries) groups.set(e.group, [...(groups.get(e.group) ?? []), e]);
  const ordered = [...groups.entries()].sort((a, b) => {
    const ia = GROUP_ORDER.indexOf(a[0]);
    const ib = GROUP_ORDER.indexOf(b[0]);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  out.push('**Areas:** ' + ordered.map(([g]) => `[${g}](#${g.toLowerCase().replace(/[^a-z0-9]+/g, '-')})`).join(' · '), '');
  for (const [group, list] of ordered) {
    out.push(`## ${group}`, '');
    for (const e of list) {
      out.push(`### ${e.label === e.route ? `\`${e.route}\`` : `${e.label} · \`${e.route}\``}`, '');
      const facts = [e.qb ? `QuickBooks: ${e.qb}` : '', e.menu ? `Menu: ${e.menu}` : '', e.guides.length ? `Guides: ${e.guides.map((g) => `\`${g}\``).join(', ')}` : ''].filter(Boolean);
      if (facts.length) out.push(facts.join(' · '), '');
      out.push(`- **UI:** \`${e.page}\`${e.components.length ? ' + ' + e.components.map((c) => `\`${c}\``).join(', ') : ''}`);
      if (e.api.length) out.push(`- **API:** ${e.api.map((a) => `\`${a.url}\``).join(', ')}`);
      if (e.services.length) out.push(`- **Logic:** ${e.services.map((s) => `\`${s}\``).join(', ')}`);
      out.push('');
    }
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Every /api URL the UI calls, and the route that answers it (gap audit F27-05). The code map
// above only lists the URLs that match a route; this keeps the ones that do not, so the docs test
// can fail on a call to a route that is gone or a method the route does not export.
// ---------------------------------------------------------------------------

/** One place in the UI's source that names an /api URL. */
export interface UiApiCall {
  /** Repo-relative file and 1-based line. */
  file: string;
  line: number;
  /** The URL as written (one line at most). */
  text: string;
  /** Its path with the query left off, each part filled in at run time shown as {*}: '/api/invoices/{*}/pdf'. */
  path: string;
  /** The HTTP method, when the call itself shows it; null for a URL kept in a variable or passed to another helper. */
  method: string | null;
  /** The route file that answers the URL and the methods it exports; null when no route does. */
  route: { url: string; file: string; methods: string[] } | null;
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

/** The methods a route file exports: `export async function GET`, `export const PATCH = PUT`, `export { PUT as PATCH }`. */
function exportedMethods(src: string): string[] {
  const found = new Set<string>();
  for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function|const|let)\s+([A-Z]+)\b/gm)) found.add(m[1]);
  for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) found.add((part.split(/\s+as\s+/).pop() ?? '').trim());
  }
  return HTTP_METHODS.filter((x) => found.has(x));
}

function walkSources(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') walkSources(full, out);
    } else if (/\.tsx?$/.test(e.name) && !/\.d\.ts$|\.(test|spec)\.tsx?$|\.dom\.tsx$/.test(e.name)) out.push(full);
  }
  return out;
}

type LiteralPart = { text: string } | { expr: string };

/** The string literal that opens at text[at] (a quote or a backtick): its text and `${…}` parts, and where it ends. */
function readLiteral(text: string, at: number): { end: number; parts: LiteralPart[] } {
  const quote = text[at];
  const parts: LiteralPart[] = [];
  let cur = '';
  let i = at + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      cur += text[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === quote) {
      parts.push({ text: cur });
      return { end: i + 1, parts };
    }
    if (quote !== '`' && c === '\n') break;
    if (quote === '`' && c === '$' && text[i + 1] === '{') {
      parts.push({ text: cur });
      cur = '';
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const d = text[j];
        if (d === "'" || d === '"' || d === '`') {
          j = readLiteral(text, j).end;
          continue;
        }
        if (d === '{') depth++;
        else if (d === '}') depth--;
        j++;
      }
      parts.push({ expr: text.slice(i + 2, j - 1) });
      i = j;
      continue;
    }
    cur += c;
    i++;
  }
  parts.push({ text: cur });
  return { end: i, parts };
}

/** Stands for a `${…}` part while the path is split (a private-use character no URL contains). */
const HOLE = '\uE000';

/**
 * The path a literal names, as segments: a part filled in at run time is '*', and the query and
 * hash are left off. A run-time part glued to the end of the last segment (`/api/x${qs}`) is most
 * often the query string, so `alt` is the same path with that part dropped.
 */
function literalSegments(parts: LiteralPart[]): { segs: string[]; alt: string[] | null } {
  let s = '';
  for (const p of parts) {
    if ('expr' in p) {
      s += HOLE;
      continue;
    }
    const cut = p.text.search(/[?#]/);
    if (cut >= 0) {
      s += p.text.slice(0, cut);
      break;
    }
    s += p.text;
  }
  const raw = s.split('/').filter(Boolean);
  const segs = raw.map((x) => (x.includes(HOLE) || /^\[.*\]$/.test(x) ? '*' : x));
  const last = raw[raw.length - 1] ?? '';
  const hole = last.indexOf(HOLE);
  const glued = hole > 0 && [...last.slice(hole)].every((ch) => ch === HOLE) ? last.slice(0, hole) : null;
  return { segs, alt: glued ? [...segs.slice(0, -1), glued] : null };
}

/** The function a literal is an argument of ('api.post', 'fetch'), or null when it is not one. */
function enclosingCall(text: string, at: number): string | null {
  let depth = 0;
  for (let i = at - 1; i >= 0 && i >= at - 400; i--) {
    const c = text[i];
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '(' || c === '[' || c === '{') {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (c !== '(') return null;
      const m = /([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\s*(?:<[^()]*>)?\s*$/.exec(text.slice(Math.max(0, i - 160), i));
      return m ? m[1].replace(/\?\./g, '.') : null;
    } else if (c === ';' && depth === 0) return null;
  }
  return null;
}

/** The method of a fetch() whose URL ends at `from`: its init's `method`, GET without one, null when the code does not say. */
function fetchMethod(text: string, from: number): string | null {
  let depth = 0;
  let comma = -1;
  let i = from;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      i = readLiteral(text, i).end - 1;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) break;
      depth--;
    } else if (c === ',' && depth === 0 && comma < 0) comma = i;
  }
  const init = comma < 0 ? '' : text.slice(comma + 1, i).trim();
  if (!init) return 'GET';
  if (!init.startsWith('{')) return null; // an init kept in a variable
  const m = /\bmethod\s*:\s*(['"`])([A-Za-z]+)\1/.exec(init);
  if (m) return m[2].toUpperCase();
  return /\bmethod\b|\.\.\./.test(init) ? null : 'GET';
}

/** The method a call uses, from the function it is passed to (lib/client.ts `api.get/post/patch/put/del`, fetch, window.open). */
function callMethod(callee: string | null, text: string, end: number): string | null {
  if (!callee) return null;
  const parts = callee.split('.');
  const name = parts[parts.length - 1];
  if (name === 'fetch') return fetchMethod(text, end);
  if (callee === 'window.open') return 'GET';
  // `api.post(…)`, or a local helper named for its method (`post(…)`, `postJson(…)`).
  if (parts.length === 1 || (parts.length === 2 && parts[0] === 'api')) {
    if (name === 'get') return 'GET';
    if (name === 'post' || /^post[A-Z]/.test(name)) return 'POST';
    if (name === 'patch') return 'PATCH';
    if (name === 'put') return 'PUT';
    if (name === 'del') return 'DELETE';
  }
  return null;
}

/** Calls that test a path rather than request it: `path.startsWith('/api/x/')`. */
const PATH_TESTS = /(^|\.)(startsWith|endsWith|includes|indexOf|has|test|match|replace)$/;

/**
 * Every place the UI names an /api URL, with the route that answers it. Read from the source, as
 * the code map is: app/ (not app/api) and components/ in full; in lib/, the client helpers
 * (`*Client.ts`, `use*.ts` hooks, 'use client' modules) in full and any other module only where
 * it hands the URL to a request (fetch, api.get…), because lib also holds the server's own route
 * lists, whose prefixes and patterns are not calls. A path test (`p.startsWith('/api/x/')`), a
 * bare '/api' and a URL inside a comment are not calls and are left out.
 */
export function uiApiCalls(root: string = process.cwd()): UiApiCall[] {
  const { fits } = apiRouteTable(root);
  const methodsOf = new Map<string, string[]>();
  const methods = (rel: string) => {
    let hit = methodsOf.get(rel);
    if (!hit) {
      hit = exportedMethods(fs.readFileSync(path.join(root, rel), 'utf8'));
      methodsOf.set(rel, hit);
    }
    return hit;
  };
  // The route a call reaches. A run-time part normally fills a dynamic segment ('${id}' → [id]),
  // and only those routes count when there are any. When none fits that way (`/api/${list}/bulk`),
  // the value picks one of the sibling routes that fit best, and any of them that answers the
  // method will do.
  const routeFor = (want: string[], method: string | null): ApiRouteFile | null => {
    const all = fits(want);
    const strong = all.filter((r) => want.every((w, i) => w !== '*' || /^\[.*\]$/.test(r.segs[i])));
    const pool = strong.length ? strong : all;
    const score = (r: ApiRouteFile) => r.segs.filter((s, i) => s === want[i] || (want[i] === '*' && /^\[.*\]$/.test(s))).length;
    const best = pool.filter((r) => score(r) === score(pool[0]));
    return (method ? best.find((r) => methods(r.rel).includes(method)) : undefined) ?? best[0] ?? null;
  };

  const files = ['app', 'components', 'lib']
    .flatMap((d) => walkSources(path.join(root, d)))
    .map((f) => posix(path.relative(root, f)))
    .filter((rel) => !rel.startsWith('app/api/'))
    .sort();

  const calls: UiApiCall[] = [];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    if (!text.includes('/api')) continue;
    const inLib = rel.startsWith('lib/');
    const clientHelper = /(^|\/)(\w*Client|use[A-Z]\w*)\.tsx?$/.test(rel) || /^['"]use client['"];?\s*$/m.test(text);
    let line = 1;
    let counted = 0;
    for (const m of text.matchAll(/['"`]\/api(?=[/?'"`$])/g)) {
      const at = m.index ?? 0;
      for (let k = counted; k < at; k++) if (text.charCodeAt(k) === 10) line++;
      counted = at;
      const lineStart = text.lastIndexOf('\n', at - 1) + 1;
      const before = text.slice(lineStart, at);
      if (/^\s*(\/\/|\/?\*)/.test(before) || /\s\/\/\s/.test(before)) continue; // a comment
      const lit = readLiteral(text, at);
      let { segs, alt } = literalSegments(lit.parts);
      if (segs.length < 2) continue; // '/api' or '/api/': a prefix, not a route
      const callee = enclosingCall(text, at);
      if (callee && PATH_TESTS.test(callee)) continue;
      if (/[!=]==?\s*$/.test(before)) continue; // compared with, not called
      // A link or an image (`href="/api/…"`, `src={`/api/…`}`) is a GET.
      const method = callMethod(callee, text, lit.end) ?? (!callee && /\b(href|src)=\{?\s*$/.test(before) ? 'GET' : null);
      const isRequest = method !== null || (callee !== null && /(^|\.)(fetch|open)$/.test(callee));
      if (inLib && !clientHelper && !isRequest) continue;
      // '/api/x/' + id: the part added after the slash is a segment of its own.
      const last = lit.parts[lit.parts.length - 1];
      if ('text' in last && last.text.endsWith('/') && /^\s*\+/.test(text.slice(lit.end))) {
        segs = [...segs, '*'];
        alt = null;
      }
      // `/api/x${qs}`: the glued part is most often the query string, so that reading goes first.
      const viaAlt = alt ? routeFor(alt, method) : null;
      if (viaAlt && alt) segs = alt;
      const r = viaAlt ?? routeFor(segs, method);
      calls.push({
        file: rel,
        line,
        text: text.slice(at, lit.end).split('\n')[0].slice(0, 160),
        path: '/' + segs.map((s) => (s === '*' ? '{*}' : s)).join('/'),
        method,
        route: r ? { url: r.url, file: r.rel, methods: methods(r.rel) } : null,
      });
    }
  }
  return calls;
}
