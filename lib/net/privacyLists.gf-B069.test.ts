/**
 * Gap audit 2026-12-20, F20-09: PRIVACY.md's two lists had fallen behind the code.
 *  - "How it is enforced" named SMTP and the AI providers as what goes through the outbound gate,
 *    but vendor lookup (lib/services/vendorLookup.ts) calls through it too.
 *  - "User actions that open your system browser" named only Help > Ironbooks on the web and the
 *    IRS link, while the AI page opens OpenAI's sign-in, ChatGPT's usage page, each provider's
 *    "get a key" page and ollama.com/download.
 * These tests read each list from the code, so a new caller of the gate or a new outside link
 * fails here until PRIVACY.md names it.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { OUTBOUND_PURPOSES } from './policy';
import { AI_PRESETS } from '@/lib/ai/presets';

const root = path.resolve(__dirname, '..', '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const oneLine = (s: string) => s.replace(/\s+/g, ' ');

/** Source files under `dir` (relative to the project), tests left out. */
function sources(dir: string, exts: RegExp): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const ent of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${ent.name}`;
      if (ent.isDirectory()) {
        if (ent.name !== 'node_modules' && !ent.name.startsWith('.')) walk(child);
      } else if (exts.test(ent.name) && !/\.test\.|\.spec\./.test(ent.name)) {
        out.push(child);
      }
    }
  };
  walk(dir);
  return out;
}

const host = (url: string) => new URL(url).hostname.replace(/^www\./, '');

const privacy = read('PRIVACY.md');
const gateBullet = oneLine(privacy.slice(privacy.indexOf('- **Server:**'), privacy.indexOf('- **Set up free AI')));
const browserPart = oneLine(
  privacy.slice(privacy.indexOf('User actions that open your system browser'), privacy.indexOf('## Multi-user hosting')),
);

describe('PRIVACY.md: what goes through the outbound gate', () => {
  // Each module that makes outbound calls through lib/net/guard.ts, and the words PRIVACY.md uses for it.
  const NAMED: Record<string, string> = {
    'lib/ai/providers.ts': 'every AI provider',
    'lib/services/chatgptSignIn.ts': 'the ChatGPT sign-in and sign-out at OpenAI',
    'lib/services/emailSettings.ts': 'SMTP (email',
    'lib/services/vendorLookup.ts': 'vendor lookup (your SearXNG',
  };

  it('names every module that calls through the gate', () => {
    const callers = [...sources('lib', /\.tsx?$/), ...sources('app', /\.tsx?$/), ...sources('components', /\.tsx?$/)]
      .filter((f) => !f.startsWith('lib/net/'))
      .filter((f) =>
        /import\s*(type\s*)?\{[^}]*\b(policyFetch|assertOutboundAllowed)\b[^}]*\}\s*from\s*'@\/lib\/net\/guard'/.test(read(f)),
      )
      .sort();
    expect(callers).toEqual(Object.keys(NAMED).sort());
    for (const [file, words] of Object.entries(NAMED)) {
      expect(gateBullet, file).toContain(words);
      expect(gateBullet, file).toContain(`\`${file}\``);
    }
  });

  it('names every purpose the server gate decides', () => {
    // Update checks are asked for by the desktop shell (see "Updates" under Desktop app), not made
    // by the server through the gate.
    const words: Record<string, string> = { ai: 'every AI provider', email: 'SMTP (email', 'vendor-lookup': 'vendor lookup' };
    for (const purpose of OUTBOUND_PURPOSES) {
      if (purpose === 'updates') continue;
      expect(words[purpose], `no words for the purpose ${purpose}`).toBeTruthy();
      expect(gateBullet, purpose).toContain(words[purpose]);
    }
  });
});

describe('PRIVACY.md: what opens the system browser', () => {
  it('names the site of every fixed outside link a screen opens', () => {
    const hosts = new Set<string>();
    for (const f of [...sources('app', /\.tsx?$/), ...sources('components', /\.tsx?$/)]) {
      const src = read(f);
      for (const m of src.matchAll(/(?:href=["{`']*|window\.open\(\s*['"`])(https:\/\/[^'"`\s)]+)/g)) hosts.add(host(m[1]));
    }
    expect([...hosts].sort()).toEqual(['chatgpt.com', 'irs.gov', 'ollama.com']);
    for (const h of hosts) expect(browserPart, h).toContain(h);
  });

  it('names the pages the desktop shell opens in the browser', () => {
    const hosts = new Set<string>();
    for (const f of sources('electron', /\.js$/)) {
      for (const m of read(f).matchAll(/openExternal\(\s*'(https:\/\/[^']+)'/g)) hosts.add(host(m[1]));
    }
    // Set up free AI on macOS and Linux opens Ollama's download page (electron/ollamaSetup.js).
    const ollama = read('electron/ollamaSetup.js');
    expect(ollama).toMatch(/const OLLAMA_DOWNLOAD_PAGE = 'https:\/\/ollama\.com\/download';/);
    expect(ollama).toMatch(/if \(platform !== 'win32'\) \{\s*await deps\.openPage\(OLLAMA_DOWNLOAD_PAGE\);/);
    hosts.add('ollama.com');
    expect([...hosts].sort()).toEqual(['github.com', 'ollama.com']);
    for (const h of hosts) expect(browserPart, h).toContain(h);
    expect(browserPart).toContain('**Help → Ironbooks on the web**');
    // Help > Check for Updates with no company file open offers the download page.
    expect(read('electron/main.js')).toMatch(/shell\.openExternal\(updateChecks\.downloadPageUrl\(updateFeedUrl\(\)\)\)/);
    expect(browserPart).toContain('**Help → Check for Updates** with no company file open, which offers the download page');
  });

  it('names the AI page links that are not fixed in the page', () => {
    const page = read('app/ai-settings/page.tsx');
    // Continue with ChatGPT opens the sign-in address the server hands back.
    expect(page).toMatch(/'\/api\/ai\/chatgpt', \{ action: 'start' \}\);[\s\S]{0,120}window\.open\(url, '_blank'/);
    expect(browserPart).toContain("**Continue with ChatGPT**, which opens OpenAI's sign-in page");
    // Each provider's "Get ..." link comes from lib/ai/presets.ts.
    expect(page).toMatch(/<a href=\{pr\.getUrl\} target="_blank"/);
    expect(AI_PRESETS.filter((p) => p.getUrl).length).toBeGreaterThan(0);
    for (const p of AI_PRESETS) if (p.getUrl) expect(p.getUrl, p.id).toMatch(/^https:\/\//);
    expect(browserPart).toContain("the link beside each AI provider to get it or one of its API keys on that provider's own site");
  });

  it('says what an email link does, and no longer names the old IRS FIRE link', () => {
    expect(browserPart).toContain('opens a new message in your own email program');
    expect(browserPart).not.toMatch(/FIRE/);
  });
});
