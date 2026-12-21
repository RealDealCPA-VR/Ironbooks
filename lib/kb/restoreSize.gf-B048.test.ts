/**
 * Gap audit F19-05: a backup larger than one request may carry (MAX_REQUEST_BODY_MB) cannot be
 * restored from the Back Up & Restore page, and one over 2 GB only as a new company file from the
 * desktop app, but no help said so. The restore how-to now states the limits and where a larger
 * backup opens; this keeps its numbers equal to the code's.
 */
import { describe, expect, it } from 'vitest';
import { KB_ARTICLES } from './articles';
import { MAX_REQUEST_BODY_MB } from '@/lib/net/requestBody';
import { MAX_LOCAL_FILE_BYTES } from '@/lib/net/localFile';

describe('restore how-to: backup size limits', () => {
  const article = KB_ARTICLES.find((a) => a.id === 'restore-backup');
  const note = (article?.notes ?? []).find((n) => /size limit/i.test(n)) ?? '';

  it('the restore article has a note on size limits', () => {
    expect(article).toBeTruthy();
    expect(note).not.toBe('');
  });

  it('it names the upload limit the server applies', () => {
    expect(note).toContain(`${MAX_REQUEST_BODY_MB} MB`);
  });

  it('it names the 2 GB limit of a file read from disk, and the way to restore a larger one', () => {
    expect(Math.round(MAX_LOCAL_FILE_BYTES / 1024 ** 3)).toBe(2);
    expect(note).toContain('2 GB');
    expect(note).toContain('File > Open or Restore Company');
    expect(note).toMatch(/any size "As a New Company File"/);
  });
});
