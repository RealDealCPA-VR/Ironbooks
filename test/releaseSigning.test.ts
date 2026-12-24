/**
 * The release workflow never publishes an unsigned release by accident: with no signing secret
 * it stops before the build, unless the repository says unsigned is intended. And before the
 * draft is published, the installer and the portable file themselves are checked: signed,
 * timestamped, by the publisher installed copies accept (gap audit F06-12).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const yml = fs.readFileSync(path.resolve(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');
const signingCheckYml = fs.readFileSync(path.resolve(__dirname, '..', '.github', 'workflows', 'signing-check.yml'), 'utf8').replace(/\r\n/g, '\n');

/** Return the raw YAML block for each step under `steps:`. */
function workflowSteps(doc: string): string[] {
  const idx = doc.indexOf('\n    steps:\n');
  expect(idx).toBeGreaterThan(0);
  const body = doc.slice(idx + '\n    steps:\n'.length);
  return body.split(/\n(?=      - )/).map((s) => s.trimEnd());
}

/** Return the job-level header before `steps:`. */
function jobHeader(doc: string): string {
  const idx = doc.indexOf('\n    steps:\n');
  expect(idx).toBeGreaterThan(0);
  return doc.slice(0, idx);
}

describe('release workflow signing', () => {
  it('stops first, before anything is installed, built or published, when nothing would sign', () => {
    const guard = yml.indexOf('- name: Refuse to publish an unsigned release');
    expect(guard).toBeGreaterThan(0);
    for (const later of ['actions/checkout@', 'npm ci', '- name: Create the draft release', 'npm run build', 'electron-builder --publish always']) {
      expect(yml.indexOf(later), later).toBeGreaterThan(guard);
    }
    const step = yml.slice(guard, yml.indexOf('- uses: actions/checkout@'));
    // Every way of signing the workflow knows is checked, and the step fails the job.
    for (const secret of ['SIGNPATH_API_TOKEN', 'AZURE_CLIENT_ID', 'CSC_LINK']) {
      expect(step, secret).toContain(secret);
    }
    expect(step).toContain('"$ALLOW_UNSIGNED_RELEASE" = "true"');
    expect(step).toMatch(/exit 1/);
  });

  it('unsigned is a repository variable someone sets on purpose, never a default', () => {
    expect(yml).toContain('ALLOW_UNSIGNED_RELEASE: ${{ vars.ALLOW_UNSIGNED_RELEASE }}');
    expect(yml).not.toMatch(/ALLOW_UNSIGNED_RELEASE:\s*'?true/);
  });

  it('H2b-4: keeps signing secrets and contents:write tokens out of job-level env, checkout, npm ci, and npm run build', () => {
    const forbidden = ['GH_TOKEN:', 'AZURE_TENANT_ID:', 'AZURE_CLIENT_ID:', 'AZURE_CLIENT_SECRET:', 'CSC_LINK:', 'CSC_KEY_PASSWORD:', 'SIGNPATH_API_TOKEN:'];
    for (const [label, doc] of [
      ['release.yml', yml],
      ['signing-check.yml', signingCheckYml],
    ] as const) {
      const header = jobHeader(doc);
      // Strip YAML comment lines so documentation comments may name variables while actual env keys cannot.
      const headerCode = header
        .split('\n')
        .filter((l) => !/^\s*#/.test(l))
        .join('\n');
      for (const key of forbidden) {
        expect(headerCode, `${label} job header exposes ${key}`).not.toContain(key);
      }
      const steps = workflowSteps(doc);
      const checkout = steps.find((s) => s.includes('actions/checkout@'));
      expect(checkout, `${label} checkout step`).toBeDefined();
      expect(checkout, `${label} checkout must set persist-credentials: false`).toContain('persist-credentials: false');

      const npmSteps = steps.filter((s) => /\bnpm\s+(ci|run build)\b/.test(s));
      expect(npmSteps.length, `${label} npm ci / npm run build steps`).toBeGreaterThanOrEqual(2);
      for (const s of npmSteps) {
        for (const key of forbidden) {
          expect(s, `${label} npm step exposes ${key}:\n${s}`).not.toContain(key);
        }
        expect(s, `${label} npm step should not reference secrets.*`).not.toContain('secrets.');
      }
      // `npm run desktop:publish` runs `npm run build && electron-builder`, which would expose signing/publish secrets to Next.js build scripts.
      expect(doc, `${label} must separate npm run build from electron-builder`).not.toContain('desktop:publish');
    }
  });
});

const CHECK = '- name: Check the installer and the portable file are signed by the publisher';

/** The `run: |` script of the signature check, as the runner is given it. */
function checkScript(): string {
  const lines = yml.slice(yml.indexOf(CHECK)).split('\n');
  const runAt = lines.findIndex((l) => /^\s+run: \|$/.test(l));
  const indent = lines[runAt].indexOf('run:') + 2;
  const body: string[] = [];
  for (const l of lines.slice(runAt + 1)) {
    if (l.trim() && l.length - l.trimStart().length < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n').trimEnd();
}

describe('release workflow: the files people download are checked before the draft is published', () => {
  it('checks both files after every upload into the draft and before it is published, whenever anything signs', () => {
    const check = yml.indexOf(CHECK);
    expect(check).toBeGreaterThan(0);
    for (const earlier of ['npm run build', 'electron-builder --publish always', 'gh release upload']) {
      expect(yml.indexOf(earlier), earlier).toBeLessThan(check);
    }
    const publish = yml.indexOf('- name: Publish the release');
    expect(publish).toBeGreaterThan(check);
    expect(yml.indexOf('--draft=false')).toBeGreaterThan(publish);
    const step = yml.slice(check, publish);
    // Skipped only when nothing signs, which the first step allows only on purpose.
    expect(step).toContain("if: steps.signing.outputs.mode != 'unsigned'");
    expect(step).toContain('SIGNING_MODE: ${{ steps.signing.outputs.mode }}');
    expect(step).toContain('AZURE_PUBLISHER_NAME: ${{ vars.AZURE_PUBLISHER_NAME }}');
    expect(step).toContain('SIGNPATH_PUBLISHER_NAME: ${{ vars.SIGNPATH_PUBLISHER_NAME }}');
    const script = checkScript();
    expect(script).toContain('Get-AuthenticodeSignature');
    expect(script).toContain('"Ironbooks-Setup-$v.exe", "Ironbooks-$v.exe"');
    expect(script).toMatch(/exit 1/);
  });

  // The script itself, run by PowerShell as the Windows runner runs it, on copies of this Node's
  // own signed node.exe, with `gh` standing in for the draft's list of files.
  const canRun = process.platform === 'win32' && spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;
  describe.runIf(canRun)('the check', () => {
    let root = '';
    let signer = '';
    let n = 0;

    const run = (env: Record<string, string>, files: { portable?: 'signed' | 'unsigned' } = {}, draftSize?: number) => {
      const dir = path.join(root, `case-${++n}`);
      fs.mkdirSync(path.join(dir, 'release'), { recursive: true });
      const setup = path.join(dir, 'release', 'Ironbooks-Setup-9.9.9.exe');
      const portable = path.join(dir, 'release', 'Ironbooks-9.9.9.exe');
      fs.linkSync(path.join(root, 'signed.exe'), setup);
      if (files.portable === 'unsigned') fs.writeFileSync(portable, 'MZ not a signed program');
      else fs.linkSync(path.join(root, 'signed.exe'), portable);
      const assets = [setup, portable].map((f) => ({ name: path.basename(f), size: fs.statSync(f).size }));
      if (draftSize !== undefined) assets[0].size = draftSize;
      const ps1 = path.join(dir, 'check.ps1');
      // GitHub's pwsh shell starts every step with this preference.
      fs.writeFileSync(ps1, ["$ErrorActionPreference = 'stop'", 'function gh { $env:FAKE_RELEASE_ASSETS }', checkScript()].join('\n'));
      const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', ps1], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_REF_NAME: 'v9.9.9',
          SIGNING_MODE: '',
          AZURE_PUBLISHER_NAME: '',
          SIGNPATH_PUBLISHER_NAME: '',
          ...env,
          FAKE_RELEASE_ASSETS: JSON.stringify({ assets }),
        },
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };

    beforeAll(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-B067-signcheck-'));
      fs.copyFileSync(process.execPath, path.join(root, 'signed.exe'));
      const r = spawnSync(
        'pwsh',
        ['-NoProfile', '-Command', `$s = Get-AuthenticodeSignature '${path.join(root, 'signed.exe')}'; if ($s.Status -eq 'Valid' -and $s.TimeStamperCertificate) { $s.SignerCertificate.GetNameInfo('SimpleName', $false) }`],
        { encoding: 'utf8' },
      );
      signer = r.stdout.trim();
    });
    afterAll(() => {
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    it('passes files signed and timestamped by the publisher the run signs as', (ctx) => {
      if (!signer) ctx.skip(); // this Node is not a signed build
      const r = run({ SIGNING_MODE: 'azure', AZURE_PUBLISHER_NAME: signer });
      expect(r.out).toContain(`Ironbooks-Setup-9.9.9.exe: Valid, publisher '${signer}', timestamped True`);
      expect(r.out).toContain(`Ironbooks-9.9.9.exe: Valid, publisher '${signer}', timestamped True`);
      expect(r.status, r.out).toBe(0);
    }, 60_000);

    it('stops for another publisher than the one installed copies accept', (ctx) => {
      if (!signer) ctx.skip();
      const r = run({ SIGNING_MODE: 'azure', AZURE_PUBLISHER_NAME: 'RealDealCPA.Ai LLC' });
      expect(r.status).toBe(1);
      expect(r.out).toContain(`Ironbooks-Setup-9.9.9.exe is signed by '${signer}', but installed copies accept only updates signed by 'RealDealCPA.Ai LLC'`);
      expect(r.out).toContain('Nothing was published: v9.9.9 is still a draft.');
    }, 60_000);

    it('takes the SignPath publisher when SignPath signed, as the build steps do', (ctx) => {
      if (!signer) ctx.skip();
      expect(run({ SIGNING_MODE: 'signpath', SIGNPATH_PUBLISHER_NAME: signer, AZURE_PUBLISHER_NAME: 'Someone Else' }).status).toBe(0);
      expect(run({ SIGNING_MODE: 'signpath', SIGNPATH_PUBLISHER_NAME: 'Someone Else', AZURE_PUBLISHER_NAME: signer }).status).toBe(1);
    }, 60_000);

    it('stops for an unsigned portable file, and for a draft holding another file than the one checked', (ctx) => {
      if (!signer) ctx.skip();
      const unsigned = run({ SIGNING_MODE: 'azure', AZURE_PUBLISHER_NAME: signer }, { portable: 'unsigned' });
      expect(unsigned.status).toBe(1);
      expect(unsigned.out).toContain('::error::Ironbooks-9.9.9.exe is not validly signed');
      const other = run({ SIGNING_MODE: 'azure', AZURE_PUBLISHER_NAME: signer }, {}, 12345);
      expect(other.status).toBe(1);
      expect(other.out).toContain('::error::Ironbooks-Setup-9.9.9.exe on the draft release is not the file built and checked here');
    }, 60_000);

    it('with a certificate (no publisher variable) checks the signature and its timestamp only', (ctx) => {
      if (!signer) ctx.skip();
      expect(run({ SIGNING_MODE: 'csc' }).status).toBe(0);
      expect(run({ SIGNING_MODE: 'csc' }, { portable: 'unsigned' }).status).toBe(1);
    }, 60_000);
  });
});
