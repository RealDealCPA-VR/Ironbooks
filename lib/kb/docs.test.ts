/**
 * The published documentation matches its sources.
 *
 * docs/guide/* and docs/agents/kb.json are generated from lib/kb, lib/nav.ts, lib/pageHelp.ts and
 * lib/glossary.ts; docs/agents/code-map.md from the app/ tree. When one of these tests fails,
 * run `npm run docs` and commit the result.
 *
 * The guides must match their sources exactly. The code map only has to be right (every screen
 * listed, nothing listed that is gone), so ordinary code changes do not fail it.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guideFiles } from './render';
import { buildCodeMap, uiApiCalls, type UiApiCall } from './codeMap';
import { KB_ARTICLES } from './index';

const ROOT = process.cwd();
const read = (rel: string) => (fs.existsSync(path.join(ROOT, rel)) ? fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n') : null);

describe('generated docs', () => {
  it('the user guide and kb.json are up to date (run: npm run docs)', () => {
    const stale = Object.entries(guideFiles())
      .filter(([rel, content]) => read(rel) !== content)
      .map(([rel]) => rel);
    expect(stale, 'run `npm run docs`').toEqual([]);
  });

  // The code map is rebuilt from the source by `npm run docs`. It is checked for being RIGHT, not
  // for being byte-identical: adding an API call to a page must not fail the build, but a screen
  // missing from the map, or a file in it that no longer exists, must.
  it('the published code map lists every screen and only files and routes that exist (run: npm run docs)', () => {
    const published = read('docs/agents/code-map.md');
    expect(published, 'docs/agents/code-map.md is missing: run `npm run docs`').not.toBeNull();
    const map = buildCodeMap(ROOT);
    const missingScreens = map.filter((e) => !published!.includes(`\`${e.route}\``) || !published!.includes(`\`${e.page}\``)).map((e) => e.route);
    expect(missingScreens, 'screens not in the code map: run `npm run docs`').toEqual([]);

    const dead: string[] = [];
    for (const m of published!.matchAll(/`((?:app|components|lib|electron)\/[^`\s]+\.(?:tsx?|js))`/g)) {
      if (!fs.existsSync(path.join(ROOT, m[1]))) dead.push(m[1]);
    }
    for (const m of published!.matchAll(/`(\/api\/[^`\s]+)`/g)) {
      if (!fs.existsSync(path.join(ROOT, 'app', ...m[1].split('/').filter(Boolean), 'route.ts'))) dead.push(m[1]);
    }
    expect([...new Set(dead)], 'the code map names files that are gone: run `npm run docs`').toEqual([]);
  });

  it('the code map covers the main screens with their API and services', () => {
    const map = buildCodeMap(ROOT);
    const by = new Map(map.map((e) => [e.route, e]));
    const rec = by.get('/reconcile')!;
    expect(rec.page).toBe('app/reconcile/page.tsx');
    expect(rec.api.map((a) => a.url)).toContain('/api/reconciliations');
    expect(rec.services).toContain('lib/services/reconcile.ts');
    expect(rec.guides).toContain('reconcile-monthly');
    const inv = by.get('/invoices')!;
    expect(inv.api.map((a) => a.url)).toEqual(expect.arrayContaining(['/api/invoices', '/api/invoices/[id]']));
    expect(inv.services).toContain('lib/services/invoices.ts');
    expect(inv.menu).toBe('Sales › Invoices');
    // Every screen an article links to is in the map.
    for (const a of KB_ARTICLES) if (a.go) expect(by.has(a.go.href.split('?')[0]), a.go.href).toBe(true);
  });

  it('hand-written docs link only to files that exist', () => {
    const broken: string[] = [];
    for (const rel of ['docs/README.md', 'docs/START-HERE.md', 'docs/agents/README.md', 'AGENTS.md']) {
      const text = read(rel);
      expect(text, rel).not.toBeNull();
      for (const m of text!.matchAll(/\]\((\.{1,2}\/[^)#\s]+)(#[^)\s]*)?\)/g)) {
        const target = path.join(ROOT, path.dirname(rel), m[1]);
        if (!fs.existsSync(target)) broken.push(`${rel}: ${m[1]}`);
        else if (m[2] && target.endsWith('.md')) {
          // Anchors into generated guides must be real article / term ids.
          const body = fs.readFileSync(target, 'utf8');
          if (!body.includes(`<a id="${m[2].slice(1)}"></a>`) && !/^#[a-z0-9-]+$/.test(m[2])) broken.push(`${rel}: ${m[1]}${m[2]}`);
          if (target.includes(`${path.sep}guide${path.sep}`) && !body.includes(`<a id="${m[2].slice(1)}"></a>`)) broken.push(`${rel}: ${m[1]}${m[2]}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});

// Gap audit F27-05: a screen that calls a route that is gone, or a method its route does not
// export, used to pass every test (the code map simply leaves such a URL out).
describe('UI calls to the API', () => {
  const where = (c: UiApiCall) => `${c.file}:${c.line} ${c.method ?? ''} ${c.text}`.replace(/\s+/g, ' ');

  it('every /api URL the screens use has a route, and the route exports the method the call uses', () => {
    const calls = uiApiCalls(ROOT);
    // About 1,250 URLs and 1,150 of them with a method the call shows (2026-12). A scan that
    // stopped finding them would pass for the wrong reason.
    expect(calls.length).toBeGreaterThan(1000);
    expect(calls.filter((c) => c.method).length).toBeGreaterThan(900);
    expect(calls.filter((c) => !c.route).map(where), 'no app/api route answers these').toEqual([]);
    const wrongMethod = calls.filter((c) => c.route && c.method && !c.route.methods.includes(c.method));
    expect(wrongMethod.map((c) => `${where(c)} -> ${c.route!.file} exports ${c.route!.methods.join(', ')}`), 'the route does not export the method').toEqual([]);
  });

  it('the scan finds a missing route and a method the route does not export', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-B077-uiapi-'));
    const put = (rel: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    };
    try {
      put('app/api/things/route.ts', 'export async function GET() {\n  return null;\n}\n');
      put('app/api/things/[id]/route.ts', 'export async function PATCH() {\n  return null;\n}\nexport { PATCH as PUT };\n');
      put('app/api/things/batch/route.ts', 'export async function POST() {\n  return null;\n}\n');
      put('app/api/first/bulk/route.ts', 'export async function POST() {\n  return null;\n}\n');
      put('app/api/second/bulk/route.ts', 'export async function GET() {\n  return null;\n}\n');
      put(
        'app/things/page.tsx',
        [
          "'use client';",
          "import { api } from '@/lib/client';",
          'export default function Page({ id, qs, list }: { id: string; qs: string; list: string }) {',
          "  void api.get('/api/things');",
          "  void api.post('/api/things', {});",
          '  void api.put(`/api/things/${id}?x=1`, {});',
          "  void api.post('/api/things/batch', {});",
          '  void fetch(`/api/things/${encodeURIComponent(id)}`, { method: \'DELETE\' });',
          "  void fetch('/api/thingz');",
          '  void fetch(`/api/things${qs}`);',
          '  void api.get(`/api/${list}/bulk`);',
          "  // api.get('/api/in-a-comment')",
          "  const url = '/api/things/' + id;",
          "  if (url.startsWith('/api/nothing/')) return null;",
          '  return <a href="/api/things">{url}</a>;',
          '}',
          '',
        ].join('\n'),
      );
      put('lib/thingsClient.ts', "export const load = () => fetch('/api/gone', { method: 'POST' });\n");
      put('lib/helpers.ts', "import { api } from './client';\nexport const drop = () => api.del('/api/things/1');\n");
      put('lib/permissions/map.ts', "export const PREFIXES = ['/api/server-only-prefix'];\n");

      const calls = uiApiCalls(root);
      const short = (c: UiApiCall) => `${c.file}:${c.line} ${c.method ?? '-'} ${c.path} -> ${c.route?.url ?? 'none'}`;
      expect(calls.map(short)).toEqual([
        'app/things/page.tsx:4 GET /api/things -> /api/things',
        'app/things/page.tsx:5 POST /api/things -> /api/things',
        'app/things/page.tsx:6 PUT /api/things/{*} -> /api/things/[id]',
        'app/things/page.tsx:7 POST /api/things/batch -> /api/things/batch',
        'app/things/page.tsx:8 DELETE /api/things/{*} -> /api/things/[id]',
        'app/things/page.tsx:9 GET /api/thingz -> none',
        // `${qs}` glued to the end is read as the query string.
        'app/things/page.tsx:10 GET /api/things -> /api/things',
        // The run-time part picks one of the two bulk routes: the one that answers GET.
        'app/things/page.tsx:11 GET /api/{*}/bulk -> /api/second/bulk',
        'app/things/page.tsx:13 - /api/things/{*} -> /api/things/[id]',
        'app/things/page.tsx:15 GET /api/things -> /api/things',
        'lib/helpers.ts:2 DELETE /api/things/1 -> /api/things/[id]',
        'lib/thingsClient.ts:1 POST /api/gone -> none',
      ]);
      expect(calls.find((c) => c.path === '/api/things/batch')?.route?.file).toBe('app/api/things/batch/route.ts');
      expect(calls.find((c) => c.line === 6)?.route?.methods).toEqual(['PUT', 'PATCH']);
      const wrong = calls.filter((c) => c.route && c.method && !c.route.methods.includes(c.method)).map((c) => `${c.file}:${c.line}`);
      expect(wrong).toEqual(['app/things/page.tsx:5', 'app/things/page.tsx:8', 'lib/helpers.ts:2']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
