/**
 * Gap audit F51-11: three files in scripts/ were named nowhere but inside themselves.
 *  - press-dialog-button.ps1 pressed buttons in the app's native message boxes, but the desktop
 *    end-to-end scripts never called it: e2e-helpers.mjs has its own clickNativeButton.
 *  - extract-audit.js was a one-off that wrote audit-findings.json, which is long gone.
 *  - icon-from-image.ps1 is still how the app icon and favicon are made, but nothing said so.
 * The first two are gone and the brand kit's README now names the third. This keeps scripts/ to
 * files that something runs or that a document tells people to run.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');

/** Every file under `dir` whose name passes `keep` (no node_modules). */
function walk(dir: string, keep: (name: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(path.join(root, dir))) return out;
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, keep, out);
    else if (keep(e.name)) out.push(rel);
  }
  return out;
}

const isMd = (name: string) => name.endsWith('.md');
// What runs a script or tells a person to run one: the npm scripts, the GitHub workflows, the
// other scripts, and the documents. A test that merely mentions a script does not count.
const places = [
  'package.json',
  ...walk('.github', () => true),
  ...walk('scripts', () => true),
  ...fs.readdirSync(root).filter((f) => isMd(f) && fs.statSync(path.join(root, f)).isFile()),
  ...walk('docs', isMd),
  ...walk('branding', isMd),
];

const scripts = fs
  .readdirSync(path.join(root, 'scripts'), { withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => e.name);

describe('scripts/', () => {
  it('every file in it is run or named by something other than itself', () => {
    expect(scripts.length).toBeGreaterThan(10);
    const orphans = scripts.filter((f) => !places.some((p) => p !== `scripts/${f}` && read(p).includes(f)));
    expect(orphans).toEqual([]);
  });

  it('the two dead helpers are gone, and the brand kit says how the app icon is made', () => {
    expect(scripts).not.toContain('press-dialog-button.ps1');
    expect(scripts).not.toContain('extract-audit.js');
    expect(scripts).toContain('icon-from-image.ps1');
    const branding = read('branding/README.md');
    expect(branding).toContain('scripts/icon-from-image.ps1');
    for (const out of ['build/icon.png', 'build/icon.ico', 'app/icon.png']) expect(branding).toContain(out);
  });
});
