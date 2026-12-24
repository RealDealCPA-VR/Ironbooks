/**
 * The release documents follow the release workflow and the version (gap audit F06-09, F06-10,
 * F06-11, F06-07 / F58-08).
 *
 * - A version commit changes package.json and package-lock.json with `npm version`, and
 *   INSTALL.md and FIELD-TEST.md by hand. Nothing checked the last two, so a release could send
 *   people to a download name that does not exist.
 * - The release workflow stops before building when no code signing is set up, unless the
 *   repository variable ALLOW_UNSIGNED_RELEASE is 'true'. Its comments and RELEASING.md say so.
 * - The winget manifests in packaging/winget agree with their folder and only declare file types
 *   the installer registers.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const pkg = JSON.parse(read('package.json')) as { version: string; build: { fileAssociations: Array<{ ext: string }> } };
const releasing = read('RELEASING.md');
const yml = read('.github/workflows/release.yml');

/** One `## ` section of a Markdown document, from its heading to the next. */
function section(doc: string, heading: string): string {
  const start = doc.indexOf(`${heading}\n`);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const next = doc.indexOf('\n## ', start + heading.length);
  return doc.slice(start, next < 0 ? undefined : next);
}

const versionsIn = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m[1]);

describe('the documents that name the version', () => {
  it("INSTALL.md names the download files of package.json's version", () => {
    const found = versionsIn(read('INSTALL.md'), /Ironbooks(?:-Setup)?-(\d+\.\d+\.\d+)\.exe/g);
    expect(found.length).toBeGreaterThanOrEqual(2);
    expect([...new Set(found)]).toEqual([pkg.version]);
  });

  it("FIELD-TEST.md tests package.json's version", () => {
    const sheet = read('FIELD-TEST.md');
    const found = [
      ...versionsIn(sheet, /Ironbooks (\d+\.\d+\.\d+) (?:handles|is installed)/g),
      ...versionsIn(sheet, /About shows (\d+\.\d+\.\d+)/g),
      ...versionsIn(sheet, /Ironbooks(?:-Setup)?-(\d+\.\d+\.\d+)\.exe/g),
    ];
    expect(found.length).toBeGreaterThanOrEqual(4);
    expect([...new Set(found)]).toEqual([pkg.version]);
  });

  it('RELEASING.md says to change both in the version commit', () => {
    const cut = section(releasing, '## Cut a release');
    expect(cut).toContain('INSTALL.md');
    expect(cut).toContain('FIELD-TEST.md');
  });
});

describe('a release run with no code signing', () => {
  it('the workflow comments say it stops unless ALLOW_UNSIGNED_RELEASE is true', () => {
    const header = yml.slice(yml.indexOf('# Code signing'), yml.indexOf('ALLOW_UNSIGNED_RELEASE:'));
    expect(header).toContain('ALLOW_UNSIGNED_RELEASE');
    expect(header).not.toMatch(/exactly as before, unsigned/);
    // The comment over the unsigned package/publish step.
    const build = yml.indexOf('- name: Package & publish NSIS installer + portable + latest.yml (unsigned)');
    const comment = yml.slice(yml.lastIndexOf('# ---', build), build);
    expect(comment).toContain('ALLOW_UNSIGNED_RELEASE');
  });

  it('RELEASING.md says the run stops before the draft is made, and how to allow it on purpose', () => {
    const how = section(releasing, '## How a release is made');
    const stop = how.indexOf('ALLOW_UNSIGNED_RELEASE');
    expect(stop).toBeGreaterThan(0);
    expect(stop).toBeLessThan(how.indexOf('creates a **draft**'));
    // What to do when a run stops there: no draft exists yet.
    expect(section(releasing, '## Cut a release')).toContain('Refuse to publish an unsigned release');
  });
});

describe('winget manifests', () => {
  const dir = path.join(root, 'packaging', 'winget');
  const versions = fs.readdirSync(dir).filter((v) => /^\d+\.\d+\.\d+$/.test(v));
  const registered = pkg.build.fileAssociations.map((f) => f.ext);

  it('there is at least one', () => expect(versions.length).toBeGreaterThan(0));

  it.each(versions)('%s: the three manifests agree with their folder', (v) => {
    const base = `packaging/winget/${v}/RealDealCPA-VR.Ironbooks`;
    const installer = read(`${base}.installer.yaml`);
    const locale = read(`${base}.locale.en-US.yaml`);
    const version = read(`${base}.yaml`);
    for (const m of [installer, locale, version]) {
      expect(m).toContain('PackageIdentifier: RealDealCPA-VR.Ironbooks\n');
      expect(m).toContain(`PackageVersion: ${v}\n`);
    }
    expect(installer).toContain(`InstallerUrl: https://github.com/RealDealCPA-VR/Ironbooks/releases/download/v${v}/Ironbooks-Setup-${v}.exe\n`);
    expect(installer).toMatch(/InstallerSha256: [0-9A-F]{64}\n/);
    expect(installer).toContain(`DisplayName: Ironbooks ${v}\n`);
    expect(locale).toContain(`ReleaseNotesUrl: https://github.com/RealDealCPA-VR/Ironbooks/releases/tag/v${v}\n`);
    // Every file type the manifest declares is one the installer registers.
    const list = installer.match(/FileExtensions:\n((?:- .+\n)+)/);
    expect(list).not.toBeNull();
    const exts = list![1].trim().split('\n').map((l) => l.replace(/^- /, '').trim());
    for (const e of exts) expect(registered, e).toContain(e);
    // The folder for the current version declares every one of them (1.6.0's lacked ibac and ibcx).
    if (v === pkg.version) expect([...exts].sort()).toEqual([...registered].sort());
  });
});
