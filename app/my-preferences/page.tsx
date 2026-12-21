'use client';
/**
 * My Preferences (prefsperms review P2): every user's own preferences - the name and address
 * they send forms from, Bcc me, menu style, spelling, reminders and the rest of QuickBooks'
 * "My Preferences" tabs - on a page open to EVERY member of the company, like QB Edit >
 * Preferences > My Preferences. /settings (Company Preferences as well) needs Company &
 * Preferences, which the A/R Clerk, A/P Clerk, Banking and Payroll roles do not have; they are
 * the people who email forms. Saves through PATCH /api/preferences/my (any member).
 */
import * as React from 'react';
import { User } from 'lucide-react';
import { Card, PageHeader } from '@/components/ui';
import { AppearanceControls } from '@/components/AppearancePicker';
import { PREFERENCE_CATEGORIES } from '@/lib/preferences';
import PreferencePane from '@/app/settings/PreferencePane';

/**
 * Appearance (light / dark / auto and the accent color) first, then the QB categories that have a
 * My Preferences side. Appearance is not a stored preference (lib/useTheme.ts keeps it on this
 * computer), but it is the person's own choice, and the help and the Desktop View note send
 * people here for it.
 */
const APPEARANCE = { id: 'appearance', label: 'Appearance' };
const MY_CATEGORIES = [APPEARANCE, ...PREFERENCE_CATEGORIES.filter((c) => c.my.length > 0 || Boolean(c.notes?.my))];

export default function MyPreferencesPage() {
  const [tab, setTab] = React.useState<string>(() => MY_CATEGORIES.find((c) => c.id === 'sendForms')?.id ?? MY_CATEGORIES[0]?.id ?? '');

  // Deep links: /my-preferences?tab=sendForms, ?tab=appearance.
  React.useEffect(() => {
    const want = new URLSearchParams(window.location.search).get('tab');
    if (want && MY_CATEGORIES.some((c) => c.id === want)) setTab(want);
  }, []);

  return (
    <main className="p-6 md:p-8">
      <PageHeader title="My Preferences" icon={User} />
      <p className="mb-6 max-w-3xl text-sm text-navy/60">
        These settings only change how Ironbooks works for you, such as the name and email address your forms are sent
        from. Company-wide preferences are under Company &gt; Preferences (they need Company &amp; Preferences access).
      </p>
      <div className="flex max-w-5xl items-start gap-8">
        <nav
          aria-label="My Preferences categories"
          className="flex w-56 shrink-0 flex-col gap-0.5 rounded-2xl border border-slate-200/70 bg-white p-1.5 shadow-xl"
        >
          {MY_CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-current={c.id === tab ? 'page' : undefined}
              onClick={() => setTab(c.id)}
              className={`rounded-lg px-3 py-1.5 text-left text-sm transition-colors ${
                c.id === tab ? 'bg-electric font-medium text-white' : 'text-navy/75 hover:bg-navy/[.05] hover:text-navy'
              }`}
            >
              {c.label}
            </button>
          ))}
        </nav>
        <div className="min-w-0 flex-1">
          {tab === APPEARANCE.id ? (
            // The same controls as Preferences > Appearance and the top bar's appearance button.
            <Card className="p-8">
              <h2 className="mb-1 text-lg font-bold text-navy">Appearance</h2>
              <p className="mb-6 text-sm text-navy/50">
                How Ironbooks looks on this computer, the window frame included. Printed forms and reports always print on
                white.
              </p>
              <AppearanceControls />
            </Card>
          ) : (
            tab && <PreferencePane key={tab} categoryId={tab} accounts={[]} myOnly />
          )}
        </div>
      </div>
    </main>
  );
}
