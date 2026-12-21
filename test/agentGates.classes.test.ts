/**
 * Agent access: a classification's hostOnly and fileAdmin say what the handler itself refuses.
 *
 * Every route operation is classified by hand (lib/agent/operations/classes/*.ts), and two of its
 * flags copy a gate of the handler (ARCHITECTURE.md section 15, the checklist's step 3):
 *  - `hostOnly`: the route refuses a request that did not come from the Ironbooks window on the
 *    computer that holds the company file (lib/net/hostOnly.ts hostOnlyResponse / isRemoteRequest,
 *    or the same originFromHeaders(...).remote test written out);
 *  - `fileAdmin`: the route, or a service it calls, needs an Admin of every company in the file
 *    (lib/services/access.ts requireFileAdmin).
 * The approval card reads the flags: hostOnly lets a person approve only at the host's own window,
 * fileAdmin only a file Admin. A flag the handler does not match gives a wrong card: one approved
 * from another computer, or by the Admin of one company, that the handler then refuses; or one that
 * asks for more than the route needs.
 *
 * This test reads source text only (the reader of test/agentBridge.purity.test.ts). For every route
 * operation open to agents it takes the method's exported handler from the route file and follows
 * the top-level functions and constants it names: in the route file, in the route's own helpers
 * under app/, and in lib/services up to SERVICE_DEPTH modules away. It follows them one declaration
 * at a time, not whole files, so a gate in a function the route never reaches is not counted. It
 * finds:
 *  - a host-only gate: a call of hostOnlyResponse(, or an `if` whose condition reads `.remote` or
 *    isRemoteRequest( (not negated) and whose branch answers 403 / FORBIDDEN;
 *  - a file-Admin gate: a call of requireFileAdmin( that refuses. A call that only asks whether
 *    someone is a file Admin is not a gate: its answer taken with .then( / .catch(, or the call in a
 *    `try` whose `catch` throws no new error (it goes on without the file Admin's part, or rethrows
 *    only other errors).
 * Then it compares them with the operation's flags. Anything that differs fails, unless it is on
 * STRICTER (the flag is set on purpose although the handler has no such gate) or CONDITIONAL (the
 * handler has the gate on one path only, and the flag is left off on purpose), each entry with its
 * reason. The test fails as well once an entry is no longer needed, so the lists only shrink.
 * Fix a failure by copying the handler's gate into the classification, or by putting the operation
 * on a list with the reason.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { allOperations, operationById } from '@/lib/agent/operations/registry';
import type { Operation } from '@/lib/agent/operations/types';

const ROOT = process.cwd();
const SERVICES = path.join(ROOT, 'lib', 'services');
const APP = path.join(ROOT, 'app');
/** Levels of lib/services followed from a route: the modules it calls (1), and the ones those call (2). */
const SERVICE_DEPTH = 2;

type Gate = 'hostOnly' | 'fileAdmin';

/** Why every restore's approval asks more than its route (lib/agent/operations/classes/admin.ts header). */
const EVERY_RESTORE =
  "A restore: the approval asks for the file Admin at the computer that holds the company file, as for every restore (classes/admin.ts header and this entry's why), although the route itself asks less.";

/** "<operation id> <gate>": the flag is set on purpose although the handler has no such gate. */
const STRICTER: Record<string, string> = {
  'accountant-copy.open hostOnly': EVERY_RESTORE,
  'accountant-copy.open fileAdmin': `${EVERY_RESTORE} The route needs the owner or an Admin of this company.`,
  'backup.company.restore hostOnly': EVERY_RESTORE,
  'backup.company.restore fileAdmin': `${EVERY_RESTORE} The route needs the Restore right.`,
  'portable.restore hostOnly': EVERY_RESTORE,
  'portable.restore fileAdmin': `${EVERY_RESTORE} The route needs the owner or an Admin of this company.`,
  'backup.restore hostOnly': `${EVERY_RESTORE} The route needs the file Admin (requireFileAdmin) from any computer.`,
  'backups.restore hostOnly': `${EVERY_RESTORE} The route needs the file Admin (requireFileAdmin) from any computer.`,
  'condense.archives.post hostOnly': `${EVERY_RESTORE} Restoring a Condense archive replaces the company file; the route needs the file Admin (requireFileAdmin) from any computer.`,
};

/** "<operation id> <gate>": the handler has the gate on one path only, and the flag is off on purpose. */
const CONDITIONAL: Record<string, string> = {};

// ---------------------------------------------------------------------------
// Reading source text (the same reader as test/agentBridge.purity.test.ts)
// ---------------------------------------------------------------------------

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'throw', 'else', 'yield', 'await', 'instanceof']);

/** Whether a "/" after this code starts a regular expression (not a division). */
function regexCanStart(before: string): boolean {
  const code = before.trimEnd();
  if (!code) return true;
  if ('(,=:[!&|?{};+-*%<>~^'.includes(code[code.length - 1])) return true;
  const word = /([A-Za-z_$][\w$]*)$/.exec(code)?.[1];
  return word !== undefined && REGEX_AFTER_WORD.has(word);
}

/** The code without its comments (strings, template text and regular expressions are kept as they are). */
function withoutComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      out += ' ';
      continue;
    }
    if (c === '/' && regexCanStart(out)) {
      const start = i;
      let inClass = false;
      i++;
      while (i < src.length && src[i] !== '\n') {
        const ch = src[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        i++;
        if (inClass) {
          if (ch === ']') inClass = false;
        } else if (ch === '[') {
          inClass = true;
        } else if (ch === '/') {
          break;
        }
      }
      while (i < src.length && /[a-z]/i.test(src[i])) i++;
      out += src.slice(start, i);
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const start = i;
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') i++;
        i++;
      }
      i++;
      out += src.slice(start, i);
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function rel(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

/** Index just past the bracket that closes the one at `open` (strings skipped); -1 when unbalanced. */
function closing(src: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  const stack: string[] = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === ')' || c === '}' || c === ']') {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return i + 1;
    }
  }
  return -1;
}

interface Module {
  /** Top-level declarations (function, const, let) by name: the text of the whole statement. */
  decls: Map<string, string>;
  /** Run-time imports: local name -> { specifier, name there } ('*' for a namespace import). */
  imports: Map<string, { spec: string; name: string }>;
  /** `export { a as b } from '...'`: exported name -> { specifier, name there }. */
  reexports: Map<string, { spec: string; name: string }>;
  /** `export { PUT as PATCH }`: exported name -> local name. */
  aliases: Map<string, string>;
}

/** Names in `{ a, b as c, type d }` as [name there, name here], without the type-only ones. */
function braceNames(list: string): Array<[string, string]> {
  return list
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !/^type\s/.test(s))
    .map((s) => {
      const [a, b] = s.split(/\s+as\s+/).map((x) => x.trim());
      return [a, b ?? a];
    });
}

/**
 * A module read once. A top-level statement starts on a line with no indent and runs to the next
 * such line (lines that start with a closing bracket belong to it): the code is formatted that way,
 * so this needs no parser.
 */
function parse(src: string): Module {
  const decls = new Map<string, string>();
  const lines = src.split('\n');
  let start = -1;
  const flush = (end: number) => {
    if (start < 0) return;
    const text = lines.slice(start, end).join('\n');
    const m =
      /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(text) ??
      /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(text);
    if (m && !decls.has(m[1])) decls.set(m[1], text);
  };
  lines.forEach((line, i) => {
    if (/^[^\s})\]]/.test(line)) {
      flush(i);
      start = i;
    }
  });
  flush(lines.length);
  const imports = new Map<string, { spec: string; name: string }>();
  for (const m of src.matchAll(/\bimport\s+(type\s+)?([^'"`;]*?)\s*from\s*['"]([^'"]+)['"]/g)) {
    if (m[1]) continue;
    const brace = /\{([^}]*)\}/.exec(m[2]);
    if (brace) for (const [there, here] of braceNames(brace[1])) imports.set(here, { spec: m[3], name: there });
    const ns = /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(m[2]);
    if (ns) imports.set(ns[1], { spec: m[3], name: '*' });
  }
  const reexports = new Map<string, { spec: string; name: string }>();
  for (const m of src.matchAll(/\bexport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    for (const [there, here] of braceNames(m[1])) reexports.set(here, { spec: m[2], name: there });
  }
  const aliases = new Map<string, string>();
  for (const m of src.matchAll(/\bexport\s*\{([^}]*)\}\s*;/g)) {
    for (const [there, here] of braceNames(m[1])) aliases.set(here, there);
  }
  return { decls, imports, reexports, aliases };
}

const modules = new Map<string, Module>();
function moduleOf(file: string): Module {
  let m = modules.get(file);
  if (!m) {
    m = parse(withoutComments(fs.readFileSync(file, 'utf8')));
    modules.set(file, m);
  }
  return m;
}

type Place = 'service' | 'app';

/** The lib/services or app/ file a specifier names, with where it is; null for anything else. */
function followed(spec: string, from: string): { file: string; place: Place } | null {
  let base: string;
  if (spec.startsWith('@/')) base = path.join(ROOT, spec.slice(2));
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(from), spec);
  else return null;
  const place: Place | null = base.startsWith(SERVICES + path.sep) ? 'service' : base.startsWith(APP + path.sep) ? 'app' : null;
  if (!place) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile() && /\.tsx?$/.test(candidate)) {
      return /\.(test|fixture)\.tsx?$|testkit/.test(candidate) ? null : { file: candidate, place };
    }
  }
  return null;
}

/** The text of one method's handler: its own declaration, or the one `export { PUT as PATCH }` / `export const PATCH = PUT` names. */
function handlerText(file: string, method: string): { name: string; text: string } | null {
  const mod = moduleOf(file);
  const own = mod.decls.get(method);
  const alias = own ? /^export\s+const\s+[A-Z]+\s*=\s*([A-Z]+)\s*;?\s*$/.exec(own.trim())?.[1] : mod.aliases.get(method);
  const name = alias ?? (own ? method : null);
  const text = name ? mod.decls.get(name) : undefined;
  return name && text !== undefined ? { name, text } : null;
}

interface Reached {
  /** "<file>#<declaration>" -> the declarations that lead to it, the handler first. */
  chains: Map<string, string[]>;
  /** "<file>#<declaration>" -> its text. */
  texts: Map<string, string>;
}

/** The handler and every declaration it reaches (see the header). */
function reach(routeFile: string, method: string): Reached | null {
  const handler = handlerText(routeFile, method);
  if (!handler) return null;
  const chains = new Map<string, string[]>();
  const texts = new Map<string, string>();
  const depths = new Map<string, number>();
  const todo: Array<{ key: string; file: string }> = [];
  const visit = (file: string, name: string, depth: number, chain: string[]) => {
    let mod = moduleOf(file);
    let text = mod.decls.get(name);
    if (text === undefined) {
      // Re-exported from another module of the same kind.
      const re = mod.reexports.get(name);
      const target = re ? followed(re.spec, file) : null;
      if (!target) return;
      file = target.file;
      name = re!.name;
      mod = moduleOf(file);
      text = mod.decls.get(name);
      if (text === undefined) return;
    }
    const key = `${rel(file)}#${name}`;
    const seen = depths.get(key);
    if (seen !== undefined && seen <= depth) return;
    chains.set(key, [...chain, key]);
    texts.set(key, text);
    depths.set(key, depth);
    todo.push({ key, file });
  };
  visit(routeFile, handler.name, 0, []);
  while (todo.length) {
    const { key, file } = todo.shift()!;
    const depth = depths.get(key)!;
    const chain = chains.get(key)!;
    const own = key.slice(key.lastIndexOf('#') + 1);
    const mod = moduleOf(file);
    // Every name the text uses that is not a property (after "."), and ns.name for a namespace import.
    for (const m of texts.get(key)!.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/g)) {
      const word = m[1];
      if (word === own) continue;
      const imp = mod.imports.get(word);
      if (imp) {
        const target = followed(imp.spec, file);
        if (!target) continue;
        // A step into another lib/services module spends a level; the route's own helpers do not.
        const next = depth + (target.place === 'service' && target.file !== file ? 1 : 0);
        const name = imp.name === '*' ? m[2] : imp.name;
        if (next <= SERVICE_DEPTH && name) visit(target.file, name, next, chain);
        continue;
      }
      if (mod.decls.has(word)) visit(file, word, depth, chain);
    }
  }
  return { chains, texts };
}

// ---------------------------------------------------------------------------
// The gates
// ---------------------------------------------------------------------------

const REMOTE_TEST = /\.remote\b|\bisRemoteRequest\s*\(/;
const REFUSAL = /\b403\b|'FORBIDDEN'|"FORBIDDEN"|\bhostOnlyResponse\s*\(/;

/** Whether the text refuses a request from another computer (see the header). */
function hasHostOnlyGate(text: string): boolean {
  if (/(?<!function\s+)\bhostOnlyResponse\s*\(/.test(text)) return true;
  for (const m of text.matchAll(/\bif\s*\(/g)) {
    const open = m.index! + m[0].length - 1;
    const end = closing(text, open);
    if (end < 0) continue;
    const condition = text.slice(open, end);
    if (!REMOTE_TEST.test(condition) || /^\(\s*!/.test(condition)) continue;
    const rest = text.slice(end).trimStart();
    const branch = rest.startsWith('{') ? rest.slice(0, Math.max(0, closing(rest, 0))) : rest.slice(0, rest.indexOf(';') + 1);
    if (REFUSAL.test(branch)) return true;
  }
  return false;
}

/** The innermost `try { }` around `at`: its `catch` block and the name the catch gives the error (null when none). */
function enclosingCatch(text: string, at: number): { block: string; param: string | null } | null {
  let best: { open: number; end: number } | null = null;
  for (const t of text.matchAll(/\btry\s*\{/g)) {
    const open = t.index! + t[0].length - 1;
    const end = closing(text, open);
    if (end > 0 && open < at && at < end && (!best || open > best.open)) best = { open, end };
  }
  if (!best) return null;
  const c = /^\s*catch\s*(?:\(\s*([A-Za-z_$][\w$]*)[^)]*\))?\s*\{/.exec(text.slice(best.end));
  // try / finally: the refusal goes on.
  if (!c) return null;
  const open = best.end + c[0].length - 1;
  return { block: text.slice(open, Math.max(open, closing(text, open))), param: c[1] ?? null };
}

/**
 * Whether a catch passes the refusal on: it throws (its own refusal or the error it caught), or
 * hands the error to something that answers it (routeError(err, ...)). It does not when it
 * rethrows every error but the refusal (`err.code !== 'FORBIDDEN'`), or drops the error and goes on.
 */
function catchRefuses(c: { block: string; param: string | null }): boolean {
  if (/!==?\s*['"]FORBIDDEN['"]|['"]FORBIDDEN['"]\s*!==?/.test(c.block)) return false;
  if (/\bthrow\b/.test(c.block)) return true;
  return c.param !== null && new RegExp(`(?<![.\\w$])${c.param}(?![\\w$])`).test(c.block);
}

/** Whether the text refuses a caller who is not an Admin of every company (see the header). */
function hasFileAdminGate(text: string): boolean {
  for (const m of text.matchAll(/(?<!function\s+)\brequireFileAdmin\s*\(/g)) {
    const end = closing(text, m.index! + m[0].length - 1);
    if (end > 0 && /^\s*\.\s*(?:then|catch)\s*\(/.test(text.slice(end))) continue;
    const c = enclosingCatch(text, m.index!);
    if (c && !catchRefuses(c)) continue;
    return true;
  }
  return false;
}

function routeFileOf(route: string): string | null {
  const dir = path.join(APP, ...route.split('/').filter(Boolean));
  for (const name of ['route.ts', 'route.tsx']) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

interface Difference {
  key: string;
  /** 'missing': the handler has the gate and the flag is off. 'extra': the flag is on and no gate was found. */
  kind: 'missing' | 'extra';
  /** Where the gate is (for 'missing'): the declarations from the handler to it. */
  where: string[];
}

/** The gates one operation's handler has, with the declarations that lead to each. */
function gatesOf(op: Operation): Record<Gate, string[]> | null {
  const file = routeFileOf(op.route);
  const r = file ? reach(file, op.method) : null;
  if (!r) return null;
  const found: Record<Gate, string[]> = { hostOnly: [], fileAdmin: [] };
  for (const [k, text] of r.texts) {
    if (hasHostOnlyGate(text)) found.hostOnly.push(r.chains.get(k)!.join(' -> '));
    if (hasFileAdminGate(text)) found.fileAdmin.push(r.chains.get(k)!.join(' -> '));
  }
  return found;
}

function differences(op: Operation, found: Record<Gate, string[]>): Difference[] {
  const out: Difference[] = [];
  for (const gate of ['hostOnly', 'fileAdmin'] as const) {
    const has = found[gate].length > 0;
    if (has && !op[gate]) out.push({ key: `${op.id} ${gate}`, kind: 'missing', where: found[gate] });
    if (!has && op[gate]) out.push({ key: `${op.id} ${gate}`, kind: 'extra', where: [] });
  }
  return out;
}

function compare() {
  const found: Difference[] = [];
  const unread: string[] = [];
  const withGate: Record<Gate, string[]> = { hostOnly: [], fileAdmin: [] };
  // Only what an agent can ask for: the flags shape the approval card of a request, and a
  // person-only or hard-floor operation never has one.
  const ops = allOperations().filter((o) => o.kind === 'route' && o.availability === 'agent');
  for (const op of ops) {
    const gates = gatesOf(op);
    if (!gates) {
      unread.push(`${op.id} (${op.method} ${op.route})`);
      continue;
    }
    for (const g of ['hostOnly', 'fileAdmin'] as const) if (gates[g].length) withGate[g].push(op.id);
    found.push(...differences(op, gates));
  }
  return { found, unread, checked: ops.length, withGate };
}

function op(id: string): Operation {
  const o = operationById(id);
  if (!o) throw new Error(`No operation ${id}`);
  return o;
}

describe("agent classifications: hostOnly and fileAdmin match the handler's own gates", () => {
  const result = compare();

  it('reads the handler of every route operation open to agents and finds gates of both kinds', () => {
    expect(result.unread).toEqual([]);
    expect(result.checked).toBeGreaterThan(500);
    // Gates the reader must see, each written a different way.
    for (const id of ['network-policy.replace', 'email.settings.update', 'ai.pull']) {
      expect(result.withGate.hostOnly, id).toContain(id);
    }
    for (const id of ['file-lock.change', 'backup.restore', 'users.password-policy.update']) {
      expect(result.withGate.fileAdmin, id).toContain(id);
    }
  });

  it("every operation's hostOnly and fileAdmin match its handler, beyond the two lists", () => {
    const unexpected = result.found.filter((d) => !(d.kind === 'extra' ? STRICTER[d.key] : CONDITIONAL[d.key]));
    expect(
      unexpected.map((d) =>
        d.kind === 'missing'
          ? `${d.key}: the handler has this gate but the classification does not say so\n    via ${d.where[0]}`
          : `${d.key}: the classification says so but no such gate was found in the handler`,
      ),
      'Copy the handler\'s gate into lib/agent/operations/classes (hostOnly / fileAdmin), or list the operation in STRICTER or CONDITIONAL with the reason.',
    ).toEqual([]);
  });

  it('every STRICTER and CONDITIONAL entry is still needed, is of the right kind and says why', () => {
    const extra = new Set(result.found.filter((d) => d.kind === 'extra').map((d) => d.key));
    const missing = new Set(result.found.filter((d) => d.kind === 'missing').map((d) => d.key));
    expect(Object.keys(STRICTER).filter((k) => !extra.has(k)), 'No longer stricter than the handler: remove it from STRICTER').toEqual([]);
    expect(Object.keys(CONDITIONAL).filter((k) => !missing.has(k)), 'The flags now match: remove it from CONDITIONAL').toEqual([]);
    for (const [k, why] of [...Object.entries(STRICTER), ...Object.entries(CONDITIONAL)]) expect(why.trim().length, k).toBeGreaterThan(40);
  });

  it('a classification that drops a gate its handler has, or claims one it lacks, is caught', () => {
    // The real operations, with one flag changed.
    const fileLock = op('file-lock.change');
    expect(differences({ ...fileLock, fileAdmin: false }, gatesOf(fileLock)!).map((d) => d.key)).toEqual(['file-lock.change fileAdmin']);
    const policy = op('network-policy.replace');
    expect(differences({ ...policy, hostOnly: false }, gatesOf(policy)!).map((d) => `${d.kind} ${d.key}`)).toEqual([
      'missing network-policy.replace hostOnly',
    ]);
    const list = allOperations().find((o) => o.kind === 'route' && o.availability === 'agent' && o.method === 'GET' && o.route === '/api/customers')!;
    expect(differences({ ...list, hostOnly: true, fileAdmin: true }, gatesOf(list)!).map((d) => `${d.kind} ${d.key}`)).toEqual([
      `extra ${list.id} hostOnly`,
      `extra ${list.id} fileAdmin`,
    ]);
  });

  it('tells a gate from a question: only a refusal counts', () => {
    expect(hasFileAdminGate('async function f(ctx) { await requireFileAdmin(ctx); return 1; }')).toBe(true);
    // A refusal of its own after the check fails, or the route's answer to the refusal.
    expect(hasFileAdminGate("try { await requireFileAdmin(ctx); } catch { throw new ServiceError('FORBIDDEN', 'No'); }")).toBe(true);
    expect(hasFileAdminGate("try { await requireFileAdmin(ctx); return go(); } catch (err) { return routeError(err, '/api/x'); }")).toBe(true);
    expect(hasFileAdminGate('try { await requireFileAdmin(ctx); } finally { done(); }')).toBe(true);
    // Questions: the answer is used, nothing is refused.
    expect(hasFileAdminGate('const ok = await requireFileAdmin({ db, userId }).then(() => true, () => false);')).toBe(false);
    expect(hasFileAdminGate('try { await requireFileAdmin(ctx); } catch { return { items: [] }; }')).toBe(false);
    expect(hasFileAdminGate("try { await requireFileAdmin(ctx); } catch (err) { if (err.code !== 'FORBIDDEN') throw err; canManage = false; }")).toBe(false);
    expect(hasFileAdminGate('export async function requireFileAdmin(ctx) { return; }')).toBe(false);

    expect(hasHostOnlyGate('if (isRemoteRequest(req)) return hostOnlyResponse(HOST_ONLY_ACTION_MESSAGE);')).toBe(true);
    expect(hasHostOnlyGate("const origin = originFromHeaders(req.headers);\nif (origin.remote) {\n  return NextResponse.json({ error: 'x', code: 'FORBIDDEN' }, { status: 403 });\n}")).toBe(true);
    // Reading where the request came from is not refusing it.
    expect(hasHostOnlyGate('return NextResponse.json({ ...settings, hostOnly: isRemoteRequest(req) });')).toBe(false);
    expect(hasHostOnlyGate('if (originFromHeaders(req.headers).remote) return false;')).toBe(false);
    expect(hasHostOnlyGate('await approveQuietFileHere(ctx, { remote: isRemoteRequest(req) });')).toBe(false);
  });

  it('follows declarations, not whole files: a gate in a function the handler never reaches does not count', () => {
    const mod = parse(
      [
        "import { requireFileAdmin } from './access';",
        'export async function POST(req) {',
        '  return helper(req);',
        '}',
        'function helper(req) {',
        '  return 1;',
        '}',
        'export async function DELETE() {',
        '  await requireFileAdmin(ctx);',
        '}',
      ].join('\n'),
    );
    expect([...mod.decls.keys()]).toEqual(['POST', 'helper', 'DELETE']);
    expect(mod.decls.get('POST')).toContain('helper(req)');
    expect(mod.decls.get('POST')).not.toContain('requireFileAdmin');
    expect(mod.imports.get('requireFileAdmin')).toEqual({ spec: './access', name: 'requireFileAdmin' });
  });
});
