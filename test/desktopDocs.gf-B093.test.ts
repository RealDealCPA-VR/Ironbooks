/**
 * DESKTOP.md and README.md say where a desktop build goes and which systems are released (gap
 * audit F20-03, F20-11, F47-11, F51-09).
 *
 * - DESKTOP.md said `npm run desktop:pack` leaves the unpacked app in dist/, while package.json
 *   sends electron-builder's output to release/ (release/win-unpacked on Windows).
 * - DESKTOP.md opened with "(Windows/macOS/Linux)" and README.md's `desktop:dist` line promised
 *   installers for all three, while CI and the release workflow run on Windows only and no macOS
 *   or Linux file is published. Until a workflow builds them, the documents say Windows is the
 *   released and tested platform and send Mac and Linux users to INSTALL.md's build steps.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const pkg = JSON.parse(read('package.json')) as {
  scripts: Record<string, string>;
  build: { directories: { output: string } };
};
const desktopMd = read('DESKTOP.md');
const readme = read('README.md');

/** The `runs-on` systems of every job in the workflows that test and release the app. */
function runners(): string[] {
  const out: string[] = [];
  for (const f of ['ci.yml', 'release.yml', 'signing-check.yml']) {
    for (const m of read(`.github/workflows/${f}`).matchAll(/runs-on:\s*(\S+)/g)) out.push(m[1]);
  }
  return out;
}

/** The comment on a line of a ```bash block that runs `npm run <script>`. */
function commentFor(doc: string, script: string): string {
  const line = doc.split('\n').find((l) => l.startsWith(`npm run ${script} `));
  expect(line, `${script} line`).toBeDefined();
  return line!.slice(line!.indexOf('#'));
}

describe('where a desktop build goes', () => {
  it('desktop:pack and desktop:dist run electron-builder, whose output folder is release/', () => {
    expect(pkg.build.directories.output).toBe('release');
    expect(pkg.scripts['desktop:pack']).toContain('electron-builder --dir');
    expect(pkg.scripts['desktop:dist']).toContain('electron-builder');
  });

  it('DESKTOP.md names that folder for both', () => {
    const out = pkg.build.directories.output;
    const pack = commentFor(desktopMd, 'desktop:pack');
    expect(pack).toContain(`${out}/win-unpacked`);
    expect(pack).not.toMatch(/\bdist\//);
    expect(commentFor(desktopMd, 'desktop:dist')).toContain(`${out}/`);
    // No other line of DESKTOP.md sends anyone to dist/ either.
    expect(desktopMd).not.toMatch(/(^|[\s`(])dist\//m);
  });
});

describe('which systems are released and tested', () => {
  const windowsOnly = runners().every((r) => r.startsWith('windows-'));

  it('the workflows that test and release the app run on Windows only', () => {
    // When a macOS or Linux job is added, change the documents below with it, then this test.
    expect(runners().length).toBeGreaterThan(0);
    expect(windowsOnly).toBe(true);
  });

  it('DESKTOP.md does not open with three platforms, and says only Windows is released and tested', () => {
    const intro = desktopMd.slice(0, desktopMd.indexOf('## Architecture'));
    expect(intro).not.toMatch(/Windows\/macOS\/Linux/);
    expect(intro).toMatch(/Windows is the platform that is released, signed and tested/);
    expect(intro).toMatch(/no macOS or Linux build is published or tested/);
    expect(intro).toContain('INSTALL.md#macos-and-linux-build-it-yourself');
  });

  it("README.md's build steps do not promise installers for all three, and say Mac and Linux builds are untested", () => {
    expect(commentFor(readme, 'desktop:dist')).not.toMatch(/macOS|Linux/);
    const build = readme.slice(readme.indexOf('**Build it yourself**'), readme.indexOf('npm install', readme.indexOf('**Build it yourself**')));
    expect(build).toMatch(/only Windows builds are released\s+and tested/);
    expect(build).toContain('INSTALL.md#macos-and-linux-build-it-yourself');
  });

  it('INSTALL.md has the macOS and Linux steps that START-HERE.md and these documents link to', () => {
    expect(read('INSTALL.md')).toContain('\n## macOS and Linux (build it yourself)\n');
    expect(read('docs/START-HERE.md')).toContain('INSTALL.md#macos-and-linux-build-it-yourself');
    expect(read('RELEASING.md')).toMatch(/macOS and Linux builds are not\s+published/);
  });
});
