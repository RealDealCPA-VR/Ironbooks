/**
 * AGENT_ACCESS.md, "The Admin role" (gap audit F17-05): the guide said an Admin-role agent "can
 * then ask for anything an Admin can do", but under the presets Admin work (users and security,
 * the company file, passwords and keys) is mostly Never, so the agent is refused, not asked. The
 * in-app warning (app/users/agents/words.ts ADMIN_ROLE_WARNING) was already corrected; this keeps
 * the guide in line with it and with the presets (lib/agent/policy.ts PRESET_DEFAULTS).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRESET_DEFAULTS } from '@/lib/agent/policy';
import { NEVER_ALLOW_CLASSES } from '@/lib/agent/operations/types';
import { ADMIN_ROLE_WARNING } from '@/app/users/agents/words';

const root = path.resolve(__dirname, '..');
const guide = fs.readFileSync(path.join(root, 'AGENT_ACCESS.md'), 'utf8').replace(/\r\n/g, '\n');
const para = (() => {
  const at = guide.indexOf('**The Admin role.**');
  return guide.slice(at, guide.indexOf('\n\n', at)).replace(/\s+/g, ' ');
})();

describe('AGENT_ACCESS.md: the Admin role paragraph', () => {
  it('says Admin work is asked only where the settings say Ask, like the in-app warning', () => {
    expect(para).not.toContain('anything an Admin can do');
    expect(para).toContain('wherever its settings say Ask for that work');
    expect(ADMIN_ROLE_WARNING).toContain('wherever its settings say Ask for that work');
  });

  it('names each preset the way the presets are set', () => {
    const adminWork = ['admin', 'file', 'secret'] as const;
    // "Ask for every change": all of it on Never.
    for (const c of adminWork) expect(PRESET_DEFAULTS.ask_every_change[c]).toBe('never');
    expect(para).toContain('"Ask for every change" has all of it on Never');
    // "Trusted bookkeeper": only the company file asks.
    expect(adminWork.filter((c) => PRESET_DEFAULTS.trusted_bookkeeper[c] === 'ask')).toEqual(['file']);
    expect(para).toContain('"Trusted bookkeeper" asks only for company file work');
    // "Full, with asks": all of it asks.
    for (const c of adminWork) expect(PRESET_DEFAULTS.full_with_asks[c]).toBe('ask');
    expect(para).toContain('only "Full, with asks" asks for all of it');
    // And none of it can be Allow.
    for (const c of adminWork) expect(NEVER_ALLOW_CLASSES).toContain(c);
    expect(para).toContain('it can never be Allow');
  });
});
