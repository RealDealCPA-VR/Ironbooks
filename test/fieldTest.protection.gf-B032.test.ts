/**
 * FIELD-TEST.md follows what the app does with a protected company file (gap audit F15-08). A new
 * company file is protected with passwords by default (app/signup/page.tsx); its challenge answer
 * opens the encrypted file only when it is at least MIN_CHALLENGE_SLOT_ANSWER characters, and only
 * on a computer that has saved the file (lib/challengeQuestions.ts, lib/services/fileProtection.ts);
 * the recovery key is shown once. Section 1 of the sheet said none of this and section 6 promised
 * the challenge question resets the password of a copy, so a tester could fail step 6 as written.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIN_CHALLENGE_SLOT_ANSWER } from '@/lib/challengeQuestions';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const flat = (s: string) => s.replace(/\s+/g, ' ');

describe('FIELD-TEST.md: a protected company file', () => {
  const sheet = read('FIELD-TEST.md');
  const section = (from: string, to: string) => flat(sheet.slice(sheet.indexOf(from), sheet.indexOf(to)));

  it('section 1 keeps protection on, asks for a strong answer and keeps the recovery key', () => {
    const one = section('## 1. Before you start', '## 2.');
    const signup = flat(read('app/signup/page.tsx'));
    expect(signup).toContain('Protect this company file with passwords');
    expect(signup).toContain('useState(true)');
    expect(one).toContain('**Protect this company file with passwords**');
    expect(one).toContain(`at least ${MIN_CHALLENGE_SLOT_ANSWER} characters`);
    // The recovery key panel's own buttons.
    const panel = flat(read('components/FileProtection.tsx'));
    for (const label of ['Print…', 'Save to a File…']) {
      expect(panel).toContain(label);
      expect(one).toContain(`**${label}**`);
    }
    expect(one).toContain('recovery key');
  });

  it('section 6 says where the challenge question works and tries the recovery key', () => {
    const six = section('## 6. Passwords travel with the file', '## 7.');
    const login = flat(read('app/login/page.tsx'));
    for (const link of ['I forgot my password', 'Use the recovery key']) {
      expect(login).toContain(link);
      expect(six).toContain(`**${link}**`);
    }
    // The challenge answer opens the file only where it was saved before; PC B saved it in section 4.
    expect(six).toContain('has saved Field Test before (section 4)');
    expect(six).toContain('only with a user name and password or with its recovery key');
    const notHere = flat(read('lib/challengeQuestions.ts'));
    expect(notHere).toContain('opens only with a user name and password or with its recovery key');
    expect(flat(sheet.slice(sheet.indexOf('## 4.'), sheet.indexOf('## 5.')))).toContain('**Hand It Over**');
  });
});
