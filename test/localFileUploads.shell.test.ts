/**
 * A backup, portable company file (.bkp) or Accountant's Copy (.ibac) over 256 MB could be made but
 * never opened: the desktop shell read the whole file and posted it (or handed it to the Back Up
 * and Restore page to post), and Next.js cuts every request body off at MAX_REQUEST_BODY_MB. The
 * shell now names the file with a signed ticket and the server reads it from disk
 * (electron/localFileTicket.js, lib/net/localFile.ts; behaviour in lib/net/localFile.test.ts and
 * lib/services/backupLocalFile.test.ts).
 *
 * main.js starts the app when it is loaded, so its wiring is checked by reading it, the way the
 * other shell tests do (test/agentService.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const main = read('electron/main.js');
/** The body of a top-level function in main.js (up to the next top-level declaration). */
const fnBody = (signature: string) => {
  const at = main.indexOf(signature);
  expect(at, signature).toBeGreaterThan(-1);
  const rest = main.slice(at + signature.length);
  const end = rest.search(/\n(?:async function |function |const |let |ipcMain\.|app\.on\(|app\.whenReady\()/);
  return main.slice(at, at + signature.length + (end < 0 ? rest.length : end));
};
/* eslint-disable @typescript-eslint/no-require-imports */
const fileCrypto = require('../electron/fileCrypto.js');
/* eslint-enable @typescript-eslint/no-require-imports */

describe('the shell names the file instead of sending it', () => {
  for (const [flow, route] of [
    ['async function openPortableFlow(filePath)', '/api/portable/restore'],
    ['async function openAccountantCopyFlow(filePath)', '/api/accountant-copy/open'],
  ] as const) {
    it(`${route}: only the start is read here, and the request carries a ticket, no body`, () => {
      const body = fnBody(flow);
      expect(body).not.toMatch(/fs\.readFileSync\(filePath\)/);
      expect(body).toContain('localFileTicket.readHead(filePath)');
      expect(body).toContain('fileCrypto.isPasswordSealed(head)');
      expect(body).toContain('[localFileTicket.LOCAL_FILE_HEADER]: fileTicket(filePath)');
      const call = body.slice(body.indexOf(`shellFetch(baseUrl, \`${route}`));
      expect(call.slice(0, call.indexOf('});'))).not.toMatch(/\bbody:/);
    });
  }

  it('the start of a file is enough to tell one protected with a password', () => {
    const sealed = Buffer.concat([Buffer.from('IRONBOOKS-PROTECTED\n', 'utf8'), Buffer.alloc(40, 7)]);
    expect(fileCrypto.isPasswordSealed(sealed.subarray(0, 64))).toBe(true);
    expect(fileCrypto.isPasswordSealed(Buffer.from('PK\u0003\u0004 a zip file, not protected'))).toBe(false);
  });

  it('tickets are signed with their own per-launch key, given to every server the shell starts', () => {
    expect(fnBody('function fileTicket(filePath)')).toContain('return localFileTicket.makeTicket(fileTicketSecret, filePath);');
    expect(main).toMatch(/^let fileTicketSecret = crypto\.randomBytes\(32\)\.toString\('hex'\);$/m);
    expect(fnBody('function renewLaunchSecrets()')).toContain("fileTicketSecret = crypto.randomBytes(32).toString('hex');");
    // The company server and the scratch servers: both are told the key.
    expect(main.match(/BKA_FILE_TICKET_SECRET: fileTicketSecret,/g)?.length).toBe(2);
    expect(main.match(/BKA_INTERNAL_TOKEN: internalToken,/g)?.length).toBe(2);
    // Never on a command line.
    expect(main).not.toMatch(/\[[^\]\n]*fileTicketSecret[^\]\n]*\]/);
  });

  it('a backup for the open company goes to the Back Up and Restore page as a ticket (bytes only for next dev)', () => {
    const take = main.slice(main.indexOf("ipcMain.handle('backup:takePending'"), main.indexOf('pendingBkaPath = extractBkaPath(process.argv);'));
    expect(take).toMatch(/if \(isDev\) \{\s*const buf = fs\.readFileSync\(filePath\);/);
    expect(take).toContain('return { name: path.basename(filePath), ticket: fileTicket(filePath) };');
    const page = read('app/backup/page.tsx');
    expect(page).toContain('return { headers: { [LOCAL_FILE_HEADER]: source.ticket } };');
    // Preview and restore both send what backupRequestParts gives.
    expect(page.match(/await backupRequestParts\(/g)?.length).toBe(2);
  });

  it('the four routes read a named file from disk', () => {
    for (const route of ['app/api/backup/route.ts', 'app/api/backups/preview/route.ts', 'app/api/portable/restore/route.ts', 'app/api/accountant-copy/open/route.ts']) {
      const src = read(route);
      expect(src, route).toContain("import { readUploadOrLocalFile } from '@/lib/net/localFile';");
      expect(src, route).not.toMatch(/\breadUpload\(/);
    }
    // The agent registry still reads these bodies as bytes.
    expect(read('scripts/agent-registry.mjs')).toMatch(/readUploadOrLocalFile: 'bytes'/);
  });
});

describe('a file picked on the Back Up and Restore page that is too large to send', () => {
  it('says how to open it instead of sending it cut off', () => {
    const page = read('app/backup/page.tsx');
    expect(page).toMatch(/if \(source instanceof File && source\.size > MAX_REQUEST_BODY_BYTES\) \{[\s\S]{0,200}setPreviewError\(tooLargeToSendText\('backup'\)\);\s*return;/);
    expect(page).toMatch(/pendingFile instanceof File && pendingFile\.size > MAX_REQUEST_BODY_BYTES\) \{\s*toast\(tooLargeToSendText\('backup'\), 'danger'\);\s*return;/);
  });
});
