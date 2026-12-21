/**
 * Gap audit F54-10: Home called aiActivity(ctx) with no options, so its AI card always counted
 * agents' requests as if it were shown at the computer that holds the company file. In a
 * teammate's window it then counted host-only requests that the title bar badge leaves out and that
 * the teammate cannot approve there. Home now passes `atHost`, worked out from the page's own
 * request by the same test the badge's route uses (app/api/agent-requests/_guards.ts atHostWindow).
 * What the count does with `atHost` is tested in aiActivity.test.ts ("a teammate's window leaves
 * out host-only work").
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The page render's request headers (next/headers), set per test. */
const page = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('next/headers', () => ({
  headers: async () => page.headers,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

import { getRequestOrigin, REMOTE_ADDR_HEADER } from '@/lib/net/requestInfo';
import { LAUNCH_PASS_COOKIE, LAUNCH_PASS_ENV } from '@/lib/net/launchPass';
import { atHostWindow } from '@/app/api/agent-requests/_guards';

const ROOT = path.resolve(__dirname, '..', '..');
const PASS = 'p'.repeat(43);

/** The window on the host computer, a teammate through the multi-user proxy, and another program here. */
const WINDOWS: Array<{ name: string; headers: Record<string, string>; atHost: boolean }> = [
  { name: 'the Ironbooks window at the host', headers: { cookie: `${LAUNCH_PASS_COOKIE}=${PASS}` }, atHost: true },
  { name: "a teammate's window", headers: { cookie: `${LAUNCH_PASS_COOKIE}=${PASS}`, [REMOTE_ADDR_HEADER]: '192.168.1.20' }, atHost: false },
  { name: 'a program on this computer outside Ironbooks', headers: {}, atHost: false },
];

let savedPass: string | undefined;
beforeEach(() => {
  savedPass = process.env[LAUNCH_PASS_ENV];
  process.env[LAUNCH_PASS_ENV] = PASS;
});
afterEach(() => {
  if (savedPass === undefined) delete process.env[LAUNCH_PASS_ENV];
  else process.env[LAUNCH_PASS_ENV] = savedPass;
});

describe("Home's AI card counts agents' requests where it is shown (F54-10)", () => {
  it('passes atHost to aiActivity, from the origin of the page request', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app', 'dashboard', 'page.tsx'), 'utf8');
    expect(src).toMatch(/import \{ getRequestOrigin \} from '@\/lib\/net\/requestInfo';/);
    expect(src).toMatch(/const \{ remote \} = await getRequestOrigin\(\);/);
    expect(src).toMatch(/aiActivity\(ctx, new Date\(\), \{ atHost: !remote \}\)/);
    // No call left that counts as the host's window whatever window it is.
    expect(src).not.toMatch(/aiActivity\(ctx\)/);
  });

  it.each(WINDOWS)("the page's test agrees with the title bar badge's for $name", async ({ headers, atHost }) => {
    page.headers = new Headers(headers);
    const { remote } = await getRequestOrigin();
    expect(!remote).toBe(atHost);
    // The badge's route (app/api/agent-requests/count/route.ts) asks atHostWindow of its request.
    expect(atHostWindow({ headers: new Headers(headers) })).toBe(atHost);
  });
});
