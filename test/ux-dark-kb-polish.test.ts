/**
 * v1.10.0 UX Polish Guardrails:
 *  - In-App Help & Knowledge Base coverage for Ask the Client (`/accountant/client-questions`),
 *    Merge Records (`/merge`), and enriched v1.10 workflows across reports, reclassify, registers,
 *    companies, month-end, and reconcile.
 *  - Dark-mode theme contrast hardening across all 12 v1.10 UI components:
 *    Ironbooks themes via `[data-theme='dark']` / `[data-theme='system']` CSS variables
 *    (`bg-white`, `offwhite`, `navy`, `electric`, `emerald`, `gold`, `slate-*`, `red-*`,
 *    `amber-*`, `yellow-*`). Un-remapped Tailwind palettes (`rose-*`, `indigo-*`, `blue-*`,
 *    `green-*`, etc.) stay blinding light in dark mode, `emerald-<shade>` generates zero CSS
 *    (because `colors.emerald` is a single token in `tailwind.config.ts`), and `dark:*`
 *    prefixes never activate because `lib/theme.ts` sets `data-theme`, never `.dark`.
 *  - Documentation highlights in `README.md` and `PARITY.md`.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PAGE_HELP, pageHelpFor } from '@/lib/pageHelp';
import { KB_ARTICLES, KB_SCREENS, linksOf, searchArticles } from '@/lib/kb';

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

const decodeJsx = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&hellip;/g, '…')
    .replace(/&(apos|#39|rsquo|lsquo);/g, "'")
    .replace(/&(quot|ldquo|rdquo);/g, '"')
    .replace(/\s+/g, ' ');

const quoted = (s: string) => [...s.matchAll(/"([^"]+)"|“([^”]+)”/g)].map((m) => (m[1] ?? m[2]).trim());

const OWNED_V110_COMPONENTS = [
  'components/SideDrawer.tsx',
  'components/SplitDocumentViewer.tsx',
  'components/TickmarkPopover.tsx',
  'components/VarianceDiffModal.tsx',
  'components/PinnedWatchStrip.tsx',
  'components/EntryGuardrailsBanner.tsx',
  'components/RuleSuggestionToast.tsx',
  'components/SplitTemplatePicker.tsx',
  'components/RowDropAttach.tsx',
  'components/ShortcutHintBar.tsx',
  'components/CompanySwitcherModal.tsx',
  'components/ReclassifyBar.tsx',
] as const;

const PRINT_HIDDEN_COMPONENTS = [
  'components/TickmarkPopover.tsx',
  'components/PinnedWatchStrip.tsx',
  'components/EntryGuardrailsBanner.tsx',
  'components/RuleSuggestionToast.tsx',
  'components/RowDropAttach.tsx',
  'components/ShortcutHintBar.tsx',
  'components/CompanySwitcherModal.tsx',
  'components/ReclassifyBar.tsx',
] as const;

describe('v1.10 In-App Help & Knowledge Base coverage', () => {
  it('registers /accountant/client-questions help with valid verbatim UI labels and a searchable KB guide', () => {
    const help = PAGE_HELP['/accountant/client-questions'];
    expect(help).toBeDefined();
    expect(pageHelpFor('/accountant/client-questions')).toBe(help);
    expect(help.title).toBe('Ask the Client');
    expect(help.what.length).toBeLessThanOrEqual(200);
    expect(help.first.length).toBeLessThanOrEqual(130);
    expect(help.more?.length ?? 0).toBeGreaterThanOrEqual(2);

    const screen = KB_SCREENS.find((s) => s.path === '/accountant/client-questions');
    expect(screen).toBeDefined();
    expect(screen?.what).toBe(help.what);
    expect(screen?.first).toBe(help.first);

    // Every quoted label in /accountant/client-questions page help exists verbatim on the page.
    const pageSrc = decodeJsx(read('app/accountant/client-questions/page.tsx'));
    const labels = [help.what, help.first, ...(help.more ?? [])].flatMap(quoted);
    expect(labels.length).toBeGreaterThanOrEqual(5);
    for (const label of labels) {
      expect(pageSrc, `/accountant/client-questions quotes "${label}"`).toContain(label);
    }

    // Dedicated how-to article exists, links both screens, and ranks #1 for common questions.
    const article = KB_ARTICLES.find((a) => a.id === 'client-questions');
    expect(article).toBeDefined();
    expect(article!.go?.href).toBe('/accountant/client-questions');
    expect(linksOf(article!).map((l) => l.href)).toEqual(
      expect.arrayContaining(['/accountant/client-questions', '/reports/general-ledger']),
    );
    for (const q of ['ask the client', 'review tickmarks', 'flag transaction for client', 'client questions']) {
      expect(searchArticles(q)[0]?.article.id, q).toBe('client-questions');
    }
  });

  it('registers /merge page help referencing Smart Duplicate Finder and Manual Merge labels', () => {
    const help = PAGE_HELP['/merge'];
    expect(help).toBeDefined();
    expect(pageHelpFor('/merge')).toBe(help);
    expect(help.what.length).toBeLessThanOrEqual(200);
    expect(help.first.length).toBeLessThanOrEqual(130);

    const pageSrc = decodeJsx(read('app/merge/page.tsx'));
    const labels = [help.what, help.first, ...(help.more ?? [])].flatMap(quoted);
    expect(labels).toEqual(expect.arrayContaining(['Smart Duplicate Finder', 'Manual Merge', 'Yes, Merge']));
    for (const label of labels) {
      expect(pageSrc, `/merge quotes "${label}"`).toContain(label);
    }
  });

  it('enriches core screen help entries for v1.10 workflows', () => {
    const fullText = (route: string) => {
      const h = PAGE_HELP[route];
      expect(h, route).toBeDefined();
      return [h.what, h.first, ...(h.more ?? [])].join(' ');
    };

    expect(fullText('/reports')).toMatch(/Reclassify mode/i);
    expect(fullText('/reports')).toMatch(/tickmark/i);
    expect(fullText('/reports')).toMatch(/Variance Diff/i);
    expect(fullText('/reports')).toMatch(/Pinned Watch Strip/i);
    expect(fullText('/accountant/reclassify')).toMatch(/Bulk Memo & Payee Cleanup/);
    expect(fullText('/accountant/reclassify')).toMatch(/Recent batches/);
    expect(fullText('/registers')).toMatch(/Edit inline/i);
    expect(fullText('/registers')).toMatch(/Split Template/i);
    expect(fullText('/companies')).toMatch(/Ctrl\+Shift\+C/);
    expect(fullText('/companies')).toMatch(/Copy Setup from Template/);
    expect(fullText('/month-end')).toMatch(/Download Executive PDF Pack/);
    expect(fullText('/reconcile')).toMatch(/Statement PDF/);
  });
});

describe('v1.10 Dark-Mode contrast & theme-token hardening across all 12 owned components', () => {
  it('verifies Ironbooks dark-mode CSS-variable token wiring in globals.css and tailwind.config.ts', () => {
    const css = read('app/globals.css');
    const tw = read('tailwind.config.ts');
    expect(css).toContain("[data-theme='dark']");
    expect(css).toContain("[data-theme='system']");
    for (const scale of ['slate', 'red', 'amber', 'yellow']) {
      expect(tw, scale).toContain(`${scale}: scale("${scale}")`);
    }
    expect(tw).toContain('emerald: v("success")');
    expect(tw).toContain('electric: v("accent")');
    expect(tw).toContain('white: v("surface")');
  });

  it('contains zero un-remapped Tailwind palette classes (rose/indigo/blue/green/etc.) across all 12 components', () => {
    const UNREMAPPED_RE =
      /\b(?:bg|text|border|ring|divide|outline|from|to|via)-(?:rose|indigo|blue|green|purple|pink|orange|teal|sky|violet|cyan|lime|fuchsia|gray|zinc|neutral|stone)-\d+(?:\/\d+)?\b/g;

    const offenders: string[] = [];
    for (const rel of OWNED_V110_COMPONENTS) {
      const src = read(rel);
      const hits = src.match(UNREMAPPED_RE);
      if (hits) offenders.push(`${rel}: ${[...new Set(hits)].join(', ')}`);
    }
    expect(offenders).toEqual([]);
  });

  it('contains zero nonexistent emerald-<shade> classes (which generate no CSS) across all 12 components', () => {
    const BAD_EMERALD_RE = /\b(?:bg|text|border|ring|divide|outline)-emerald-\d+(?:\/\d+)?\b/g;

    const offenders: string[] = [];
    for (const rel of OWNED_V110_COMPONENTS) {
      const src = read(rel);
      const hits = src.match(BAD_EMERALD_RE);
      if (hits) offenders.push(`${rel}: ${[...new Set(hits)].join(', ')}`);
    }
    expect(offenders).toEqual([]);
  });

  it('contains zero inert dark:* prefixes (which never activate under data-theme="dark") across all 12 components', () => {
    const offenders: string[] = [];
    for (const rel of OWNED_V110_COMPONENTS) {
      const src = read(rel);
      if (/\bdark:[a-z]/i.test(src)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it('fixes specific dark-mode contrast hazards (modal scrim, low-contrast amber button, textarea surface)', () => {
    const switcher = read('components/CompanySwitcherModal.tsx');
    expect(switcher).not.toContain('bg-navy/40');
    expect(switcher).toContain('bg-black/40');

    const tickmark = read('components/TickmarkPopover.tsx');
    expect(tickmark).not.toContain('bg-amber-500 text-white');
    expect(tickmark).toContain('bg-emerald/15 text-emerald');
    expect(tickmark).toContain('bg-electric/10 text-electric');
    expect(tickmark).toContain('text-red-600 hover:bg-red-50 hover:text-red-700');

    const variance = read('components/VarianceDiffModal.tsx');
    expect(variance).not.toContain('shadow-xs');
    expect(variance).toContain('text-emerald');
    expect(variance).toContain('text-red-600');

    const watch = read('components/PinnedWatchStrip.tsx');
    expect(watch).not.toContain('py-0.25');
    expect(watch).toContain('bg-emerald/15 text-emerald');
    expect(watch).toContain('bg-red-100 text-red-600');
  });

  it('preserves print-hidden on all floating, overlay, and review-chrome components', () => {
    for (const rel of PRINT_HIDDEN_COMPONENTS) {
      expect(read(rel), rel).toContain('print-hidden');
    }
  });
});

describe('v1.10 documentation highlights in README.md and PARITY.md', () => {
  it('documents the v1.10 UX suite accurately in both README.md and PARITY.md', () => {
    const readme = read('README.md');
    const parity = read('PARITY.md');

    for (const phrase of [
      'v1.10',
      'tear-off',
      'Ask the Client',
      'Variance Diff',
      'Watch Strip',
      'Entry Guardrails',
      'Missing-Recurring Radar',
      'Split Templates',
      'Ctrl+Shift+C',
      'Smart Duplicate Finder',
      'Executive Month-End PDF Pack',
    ]) {
      expect(readme, `README.md missing "${phrase}"`).toContain(phrase);
      expect(parity, `PARITY.md missing "${phrase}"`).toContain(phrase);
    }
  });
});
