/**
 * Gap audit F15-10 / F51-10 / F15-04: DESKTOP.md said the desktop end-to-end scripts never type
 * through the Windows keyboard while e2e-desktop.mjs did (SendKeys into whatever window was in
 * front), its table left out half of the scripts, and no script drove the asking workstation's
 * side of Hand It Over. These pin what DESKTOP.md now says against the scripts themselves.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const desktopMd = read('DESKTOP.md');
const testing = desktopMd.slice(desktopMd.indexOf('## Testing the desktop app'), desktopMd.indexOf('## Data & backups'));
const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;

describe('the end-to-end scripts and DESKTOP.md', () => {
  it("DESKTOP.md's table names every end-to-end script", () => {
    const names = Object.keys(scripts).filter((k) => k.startsWith('test:e2e') || k === 'test:crawl');
    expect(names.length).toBeGreaterThanOrEqual(9);
    for (const k of names) expect(testing, k).toContain(`\`npm run ${k}\``);
  });

  it('only e2e-desktop types with the Windows keyboard, and only when E2E_REAL_KEYS=1 asks for it', () => {
    const files = fs.readdirSync(path.join(root, 'scripts')).filter((f) => /^(e2e|crawl).*\.mjs$/.test(f));
    expect(files).toContain('e2e-desktop.mjs');
    for (const f of files) {
      if (f === 'e2e-desktop.mjs') continue;
      expect(read(`scripts/${f}`), f).not.toMatch(/SendKeys|keybd_event|SendInput/);
    }
    const desktop = read('scripts/e2e-desktop.mjs');
    const gate = desktop.indexOf("process.env.E2E_REAL_KEYS === '1'");
    expect(gate, 'the real keyboard is opt-in').toBeGreaterThan(0);
    const realBranch = desktop.slice(desktop.indexOf('if (realKeys) {'), desktop.indexOf('} else {', desktop.indexOf('if (realKeys) {')));
    // Every SendKeys of the script is in the opted-in branch, after the check that the test's own
    // window is the one in front (never another program's).
    const sendKeys = [...desktop.matchAll(/SendKeys/g)].length;
    expect(sendKeys).toBeGreaterThan(0);
    expect([...realBranch.matchAll(/SendKeys/g)].length).toBe(sendKeys);
    expect(realBranch.indexOf('GetForegroundWindow()')).toBeGreaterThan(0);
    expect(realBranch.indexOf("'notinfront'")).toBeLessThan(realBranch.indexOf('SendWait'));
    // The default branch presses keys through DevTools input.
    const defaultBranch = desktop.slice(desktop.indexOf('} else {', desktop.indexOf('if (realKeys) {')));
    expect(defaultBranch.slice(0, 600)).toContain("'Input.dispatchKeyEvent'");
    // And DESKTOP.md says so.
    expect(testing).toContain('never the Windows keyboard');
    expect(testing).toContain('E2E_REAL_KEYS=1');
  });

  it("e2e-multiuser drives Hand It Over from the asking workstation's side", () => {
    const mu = read('scripts/e2e-multiuser.mjs');
    const ask = mu.lastIndexOf("clickNativeButton(EXE, 'Ask to Come In'");
    const hand = mu.indexOf("clickNativeButton(EXE, 'Hand It Over'");
    const signIn = mu.indexOf("signInOnScreen(pageC, 'bob'");
    expect(hand, 'A hands the file over').toBeGreaterThan(0);
    expect(ask, 'C asks first').toBeLessThan(hand);
    // The asker is never clicked again between Hand It Over and its own sign-in screen.
    const between = mu.slice(mu.indexOf('\n', hand), signIn);
    expect(signIn).toBeGreaterThan(hand);
    expect(between).toContain("location.pathname === '/login'");
    expect(between).not.toMatch(/clickNativeButton|pageC\.eval\(`document\.getElementById\('open'\)/);
    expect(testing).toContain('Hand It Over, and the asking workstation opens the file by itself');
  });
});
