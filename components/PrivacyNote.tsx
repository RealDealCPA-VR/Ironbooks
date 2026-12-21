'use client';
/**
 * The short privacy line on the first screens (sign-in, the Admin setup of a new company file and
 * the setup interview's Welcome step use this; the desktop's "No Company Open" screen says the same
 * words in electron/startScreen.js, and test/closeCompany.test.ts keeps the two equal). Someone
 * moving from QuickBooks Desktop asks first whether their books go to the cloud, so the answer is
 * where they start, before any setting.
 *
 * Keep it true: PRIVACY.md is the full list, lib/ai/redact.ts is what a cloud AI call loses
 * (customer, vendor and employee names, labeled account numbers and long digit runs, card numbers,
 * SSNs and EINs, and more), and receipt pictures never go to a cloud AI at all.
 */
import Link from 'next/link';
import { ShieldCheck } from 'lucide-react';

export const PRIVACY_FIRST_LINE =
  'Your books stay on your own computer, not in the cloud. AI runs on this computer or your own network unless you turn on a cloud AI service, and then customer, vendor and employee names, bank and card numbers and tax IDs are replaced before anything is sent.';

/** Before anyone is signed in the Privacy & Network page cannot open yet, so say where it is. */
export const PRIVACY_MORE_SIGNED_OUT = 'Once you are signed in, Privacy & Network lists everything that could ever leave this computer.';

export default function PrivacyNote({ signedIn = false, className = '' }: { signedIn?: boolean; className?: string }) {
  return (
    <p data-privacy-note className={`flex items-start gap-2 text-xs text-navy/55 ${className}`}>
      <ShieldCheck className="h-4 w-4 flex-none text-emerald mt-px" aria-hidden />
      <span>
        {PRIVACY_FIRST_LINE}{' '}
        {signedIn ? (
          <Link href="/privacy" className="font-semibold text-electric hover:underline">
            Learn more
          </Link>
        ) : (
          PRIVACY_MORE_SIGNED_OUT
        )}
      </span>
    </p>
  );
}
