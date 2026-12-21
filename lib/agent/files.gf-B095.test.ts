/**
 * Gap audit F54-08: a file an operation made that is larger than a staged file may be (50 MB) was
 * refused with an upload's words, "Send a smaller file, or split it into several", though the agent
 * had sent nothing. A backup or portable copy of a company file larger than that was made and then
 * lost with no way forward. Now stageAnswerFile refuses it in an answer's words, and for a whole copy
 * of the company file names shell.company.saveCopyAs, which writes the copy straight into a folder
 * agents may use at any size (no staged file in between).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UPLOAD_MAX_BYTES, type FileOwner } from './contract';
import {
  AGENT_FILES_DIR_ENV,
  answerTooLarge,
  BACKUP_NOW_OPERATION,
  PERSON_ONLY_FILE_OPERATIONS,
  SAVE_COPY_OPERATION,
  stageAnswerFile,
  stageFile,
  WHOLE_COPY_OPERATIONS,
} from './files';
import { operationById } from './operations/registry';
import { ServiceError } from '@/lib/services/errors';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-gf-B095-files-'));
const ROOT = path.join(TMP, 'staged');
const me: FileOwner = { companyId: '11111111-1111-4111-8111-111111111111', agentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
const saved = { dir: process.env[AGENT_FILES_DIR_ENV], state: process.env.BKA_COMPANY_STATE, file: process.env.BKA_COMPANY_FILE };

beforeAll(() => {
  process.env[AGENT_FILES_DIR_ENV] = ROOT;
  delete process.env.BKA_COMPANY_STATE;
  delete process.env.BKA_COMPANY_FILE;
});

afterAll(() => {
  for (const [k, v] of [[AGENT_FILES_DIR_ENV, saved.dir], ['BKA_COMPANY_STATE', saved.state], ['BKA_COMPANY_FILE', saved.file]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

/** What is kept in this owner's folder (nothing, before anything is staged). */
const kept = () => {
  const dir = path.join(ROOT, me.companyId, me.agentId);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.startsWith('.')) : [];
};

async function refusal(p: Promise<unknown>): Promise<ServiceError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ServiceError);
    return err as ServiceError;
  }
  throw new Error('It was not refused.');
}

const tooBig = (name: string) => ({ name, type: 'application/octet-stream', bytes: new Uint8Array(UPLOAD_MAX_BYTES + 1) });

describe('a file an operation made over 50 MB (F54-08)', () => {
  it('a whole copy of the company file is refused naming the operation that saves one straight into a folder', async () => {
    const copy =
      'The file this made is 51 MB, more than the 50 MB Ironbooks can keep for an agent, so it was not kept and the agent cannot have it. ' +
      'To have a copy of the whole company file in a folder, ask for shell.company.saveCopyAs instead: it saves the copy there directly, whatever its size.';
    // A backup also names Back up now (gap fix B229), which writes a backup of any size into the backup folder.
    const backup = `${copy} To have the backup itself, ask for backups.run (Back up now): it saves the backup straight into the backup folder, whatever its size, and lists it in the backup history.`;
    const expected: Record<string, string> = { 'backup.download': backup, 'dashboard.auto-backup': backup, portable: copy, 'portable.post': copy };
    expect([...WHOLE_COPY_OPERATIONS].sort()).toEqual(Object.keys(expected).sort());
    for (const id of [...PERSON_ONLY_FILE_OPERATIONS, 'portable.post']) {
      const err = await refusal(stageAnswerFile(me, tooBig('ironbooks-backup-2026-12-20.bka'), id));
      expect(err.code).toBe('VALIDATION');
      expect(err.message, id).toBe(expected[id]);
      expect(err.details).toEqual({ size: UPLOAD_MAX_BYTES + 1, limit: UPLOAD_MAX_BYTES });
    }
    expect(kept()).toEqual([]);
  });

  it('any other file is refused saying to ask for less, never to send a smaller file', async () => {
    const err = await refusal(stageAnswerFile(me, { ...tooBig('Year.pdf'), type: 'application/pdf' }, 'reports.std.get'));
    expect(err.message).toMatch(/^The file this made is 51 MB, more than the 50 MB Ironbooks can keep for an agent/);
    expect(err.message).toMatch(/Ask for less at a time \(a shorter date range, or fewer records\), or ask a person to make it in Ironbooks\.$/);
    expect(err.message).not.toMatch(/saveCopyAs|Send a smaller file/);
    expect(kept()).toEqual([]);
    // An upload over the limit keeps its own words: there the agent did send the file.
    expect((await refusal(stageFile(me, tooBig('big.bin')))).message).toMatch(/Send a smaller file, or split it into several\./);
  });

  it('the size is rounded up, so a file just over the limit never reads as within it', () => {
    expect(answerTooLarge(UPLOAD_MAX_BYTES + 1, 'backup.download').message).toMatch(/is 51 MB, more than the 50 MB/);
    expect(answerTooLarge(3 * UPLOAD_MAX_BYTES, 'backup.download').message).toMatch(/is 150 MB, more than the 50 MB/);
  });

  it('the operation it names is a real one that writes a whole copy to a path, and each whole-copy operation answers a file', () => {
    const save = operationById(SAVE_COPY_OPERATION);
    expect(save, `${SAVE_COPY_OPERATION} is in the registry`).toBeTruthy();
    expect(save?.class).toBe('file');
    // Back up now: the route that writes a backup into the backup folder, with no file answer to stage.
    const now = operationById(BACKUP_NOW_OPERATION);
    expect(now, `${BACKUP_NOW_OPERATION} is in the registry`).toBeTruthy();
    expect(now?.class).toBe('file');
    expect(`${now?.method} ${now?.route}`).toBe('POST /api/backups/run');
    expect(now?.output).not.toBe('file');
    // An agent may ask for both: neither is kept for a person alone.
    expect(now?.availability).toBe('agent');
    expect(save?.availability).toBe('agent');
    for (const id of [...PERSON_ONLY_FILE_OPERATIONS, 'portable.post']) {
      expect(operationById(id), `${id} is in the registry`).toBeTruthy();
    }
  });

  it('a file of exactly 50 MB is still kept', async () => {
    const file = await stageAnswerFile(me, { name: 'Year.pdf', type: 'application/pdf', bytes: new Uint8Array(UPLOAD_MAX_BYTES) }, 'reports.std.get');
    expect(file.size).toBe(UPLOAD_MAX_BYTES);
  });
});
