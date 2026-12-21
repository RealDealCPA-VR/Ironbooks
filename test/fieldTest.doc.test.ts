/**
 * FIELD-TEST.md (the two-PC field test sheet) follows what the app shows. Gap audit F15-09: the
 * first time PC B joins a hosted file it shows the host's connection code and asks to check it
 * against PC A's Multi-user screen (electron/main.js confirmHostPin); the sheet went straight from
 * Let Them In to the sign-in box, so a tester following it would log the question as a fault.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

describe('FIELD-TEST.md: joining a hosted file', () => {
  it('has the connection-code check, with the words the app uses, before the sign-in box', () => {
    const main = read('electron/main.js');
    const confirm = main.slice(main.indexOf('async function confirmHostPin('));
    const question = /message: changed \? '[^']*' : '([^']*)'/.exec(confirm)?.[1] ?? '';
    const join = /buttons: \['([^']*)', 'Cancel'\]/.exec(confirm)?.[1] ?? '';
    expect(question).toBe('Check the host computer before joining');
    expect(join).toBe('The code matches — Join');

    const sheet = read('FIELD-TEST.md');
    const section = sheet.slice(sheet.indexOf('## 3. Working together'), sheet.indexOf('## 4.'));
    expect(section).toContain(`"${question}"`);
    expect(section).toContain(`**${join}**`);
    expect(section).toContain('**Connection code**');
    expect(read('app/multi-user/page.tsx')).toContain('Connection code:');
    // Checked after Let Them In, before PC B shows the sign-in box.
    const at = (s: string) => section.indexOf(s);
    expect(at('**Let Them In**')).toBeLessThan(at(join));
    expect(at(join)).toBeLessThan(at('shows the sign-in box'));
  });
});
