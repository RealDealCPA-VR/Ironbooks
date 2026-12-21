/**
 * Gap audit F54-08 (gap fix B229): the approval card of a request whose answer is a whole copy of the
 * company file says, before anyone approves, that an agent can be given 50 MB at most and where a
 * copy of any size is made. In a browser window (test/dom/agentRequestLargeCopy.dom.tsx), and the
 * rule it is built on (app/agent-requests/words.ts largeCopyNote), held to the server's own list
 * (lib/agent/files.ts WHOLE_COPY_OPERATIONS).
 */
import { describe, expect, it } from 'vitest';
import { WHOLE_COPY_KINDS, largeCopyNote } from '@/app/agent-requests/words';
import { UPLOAD_MAX_BYTES } from '@/lib/agent/contract';
import { BACKUP_NOW_OPERATION, PERSON_ONLY_FILE_OPERATIONS, SAVE_COPY_OPERATION, WHOLE_COPY_OPERATIONS, answerTooLarge } from '@/lib/agent/files';
import { operationById } from '@/lib/agent/operations/registry';
import { expectAllPassed, runDomFile } from './domHarness';

describe('the card of a whole copy of the company file, in the browser', () => {
  it('says the most an agent can be given before it is approved, and nothing of the kind elsewhere', async () => {
    expectAllPassed(await runDomFile('test/dom/agentRequestLargeCopy.dom.tsx'), [
      'a whole copy of the company file says, before it is approved, that an agent gets 50 MB at most and where a larger copy can be made',
      'once it ran, the card no longer says it: the answer itself is what counts',
    ]);
  }, 180_000);
});

describe('largeCopyNote', () => {
  it('covers exactly the operations whose too-large answer the server refuses as a whole copy', () => {
    expect(Object.keys(WHOLE_COPY_KINDS).sort()).toEqual([...WHOLE_COPY_OPERATIONS].sort());
    for (const id of PERSON_ONLY_FILE_OPERATIONS) expect(WHOLE_COPY_KINDS[id], id).toBeDefined();
    for (const id of Object.keys(WHOLE_COPY_KINDS)) {
      const o = operationById(id);
      expect(o, `${id} is in the registry`).toBeTruthy();
      expect(o?.output, `${id} answers a file`).toBe('file');
    }
  });

  it('a backup names Back up now, a portable copy Save Copy As: the same ways the refusal names', () => {
    const big = UPLOAD_MAX_BYTES + 1;
    for (const [id, kind] of Object.entries(WHOLE_COPY_KINDS)) {
      const note = largeCopyNote({ operation: id, input: {} });
      expect(note, id).toMatch(/^An agent can be given a file of 50 MB at most\. /);
      expect(note, id).toMatch(/the agent gets an error and no file/);
      const refusal = answerTooLarge(big, id).message;
      expect(refusal, id).toContain(SAVE_COPY_OPERATION);
      if (kind === 'backup') {
        expect(note, id).toMatch(/Back up now, on the Back Up & Restore page, saves a backup of any size straight into the backup folder\.$/);
        expect(note, id).toMatch(/still listed in the backup history/);
        expect(refusal, id).toContain(BACKUP_NOW_OPERATION);
      } else {
        expect(note, id).toMatch(/File > Save Copy As saves a copy of any size straight into a folder\.$/);
        expect(note, id).not.toMatch(/backup history/);
        expect(refusal, id).not.toContain(BACKUP_NOW_OPERATION);
      }
    }
    // The size is the server's own limit, never a number of its own.
    expect(UPLOAD_MAX_BYTES).toBe(50 * 1024 * 1024);
  });

  it('says nothing for an automatic backup saved into the backup folder, or for the backup timer: neither answers a file', () => {
    const auto = (query: Record<string, string | string[]>) => largeCopyNote({ operation: 'dashboard.auto-backup', input: { query } });
    expect(auto({ save: '1' })).toBeNull();
    expect(auto({ start: '1' })).toBeNull();
    expect(auto({ save: ['1', '0'] })).toBeNull();
    // The legacy download (no ?save, no ?start) does answer the whole file.
    expect(auto({})).toMatch(/50 MB at most/);
    expect(auto({ save: '0' })).toMatch(/50 MB at most/);
    expect(largeCopyNote({ operation: 'dashboard.auto-backup', input: null })).toMatch(/50 MB at most/);
  });

  it('says nothing for any other request, a one-company backup and a save to a folder included', () => {
    for (const id of ['invoices.create', 'backup.company.download', 'files.save', 'backups.run', SAVE_COPY_OPERATION, 'reports.std.get']) {
      expect(largeCopyNote({ operation: id, input: {} }), id).toBeNull();
    }
  });
});
