/**
 * Gap audit F06-08: scripts/refresh-update-info.mjs runs only in the SignPath branch of the release
 * workflow, and that branch has never run. SignPath signs the installers after electron-builder
 * has written the update feed, so their bytes no longer match latest.yml (sha512, size) or the
 * block map; this script rebuilds both from the signed files. A mistake in it would make every
 * installed copy refuse the update, and nothing had ever run it. This runs it the way release.yml
 * does, on a stand-in installer whose bytes changed after the feed was written.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.resolve(__dirname, '..');
const SCRIPT = path.join(root, 'scripts', 'refresh-update-info.mjs');
const VERSION = '9.9.9';
const INSTALLER = `Ironbooks-Setup-${VERSION}.exe`;
const RELEASE_DATE = '2026-12-20T10:00:00.000Z';

let dir = '';

const sha512 = (bytes: Buffer) => crypto.createHash('sha512').update(bytes).digest('base64');

/** The latest.yml electron-builder writes, for a file of `size` bytes with hash `hash`. */
function feed(hash: string, size: number, url = INSTALLER) {
  return [
    `version: ${VERSION}`,
    'files:',
    `  - url: ${url}`,
    `    sha512: ${hash}`,
    `    size: ${size}`,
    `path: ${url}`,
    `sha512: ${hash}`,
    `releaseDate: '${RELEASE_DATE}'`,
    '',
  ].join('\n');
}

/** Run the script as release.yml does (`node scripts/refresh-update-info.mjs release`). */
function refresh() {
  const r = spawnSync(process.execPath, [SCRIPT, dir], { cwd: root, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** latest.yml as plain fields (the script writes it with js-yaml). */
function readFeed() {
  const text = fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8');
  const field = (re: RegExp) => text.match(re)?.[1];
  return {
    text,
    fileSha: field(/^ {4}sha512: (\S+)$/m),
    fileSize: Number(field(/^ {4}size: (\d+)$/m)),
    topSha: field(/^sha512: (\S+)$/m),
    path: field(/^path: (\S+)$/m),
    version: field(/^version: (\S+)$/m),
    releaseDate: field(/^releaseDate: (.+)$/m),
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-gf-B083-feed-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('refresh-update-info.mjs after the installer is signed', () => {
  it('rewrites the sha512 and size of the signed installer, and its block map', () => {
    const unsigned = crypto.randomBytes(200_000);
    // Signing appends a signature and changes the header: the file grows and its hash changes.
    const signed = Buffer.concat([unsigned, crypto.randomBytes(9_000)]);
    const file = path.join(dir, INSTALLER);
    fs.writeFileSync(file, signed);
    fs.writeFileSync(path.join(dir, 'latest.yml'), feed(sha512(unsigned), unsigned.length));

    const r = refresh();
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`${INSTALLER}: sha512/size updated for the signed file (${unsigned.length} -> ${signed.length} bytes)`);
    expect(r.out).toContain('latest.yml refreshed (1 file).');

    // What electron-updater checks the download against: the signed file's own hash and size.
    const after = readFeed();
    expect(after.fileSha).toBe(sha512(signed));
    expect(after.fileSize).toBe(signed.length);
    expect(after.topSha).toBe(sha512(signed));
    // Everything else is kept as electron-builder wrote it.
    expect(after.path).toBe(INSTALLER);
    expect(after.version).toBe(VERSION);
    expect(after.releaseDate).toBe(`'${RELEASE_DATE}'`);

    // The block map for differential updates describes the signed file, byte for byte.
    const map = JSON.parse(zlib.gunzipSync(fs.readFileSync(`${file}.blockmap`)).toString('utf8')) as {
      version: string;
      files: { name: string; offset: number; checksums: string[]; sizes: number[] }[];
    };
    expect(map.version).toBe('2');
    expect(map.files).toHaveLength(1);
    const blocks = map.files[0];
    expect(blocks.sizes.length).toBeGreaterThan(1);
    expect(blocks.checksums).toHaveLength(blocks.sizes.length);
    expect(blocks.sizes.reduce((a, b) => a + b, 0)).toBe(signed.length);
  });

  it('changes nothing when the feed already matches (an unsigned build), and says so', () => {
    const bytes = crypto.randomBytes(50_000);
    fs.writeFileSync(path.join(dir, INSTALLER), bytes);
    const before = feed(sha512(bytes), bytes.length);
    fs.writeFileSync(path.join(dir, 'latest.yml'), before);

    const r = refresh();
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`${INSTALLER}: already up to date`);
    expect(r.out).toContain('latest.yml unchanged.');
    const after = readFeed();
    expect(after.fileSha).toBe(sha512(bytes));
    expect(after.fileSize).toBe(bytes.length);
    expect(after.topSha).toBe(sha512(bytes));
    expect(fs.existsSync(path.join(dir, `${INSTALLER}.blockmap`))).toBe(true);
  });

  it('finds an installer saved with spaces in its name, as older builds did', () => {
    const bytes = crypto.randomBytes(20_000);
    fs.writeFileSync(path.join(dir, INSTALLER.replace(/-/g, ' ')), bytes);
    fs.writeFileSync(path.join(dir, 'latest.yml'), feed(sha512(Buffer.from('old')), 3));

    const r = refresh();
    expect(r.code, r.out).toBe(0);
    expect(readFeed().fileSha).toBe(sha512(bytes));
  });

  it('stops with an error, and leaves the feed alone, when the installer it names is missing', () => {
    const before = feed(sha512(Buffer.from('x')), 1);
    fs.writeFileSync(path.join(dir, 'latest.yml'), before);

    const r = refresh();
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`The installer named in latest.yml is not in ${dir}: ${INSTALLER}`);
    expect(fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8')).toBe(before);
  });
});
