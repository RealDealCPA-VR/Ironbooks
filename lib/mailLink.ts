/**
 * Email links ("mailto:") that work in the desktop app.
 *
 * The desktop shell blocks every navigation away from the app (electron/security.js: a script
 * that sets location.href is not a click). The one way out is a NEW WINDOW the person opens
 * (target="_blank", window.open): a plain https link goes to their browser, an email link to
 * their email program. So every email link opens "in a new window"; in a browser that is the
 * email program too.
 *
 *   <a href={`mailto:${email}`} {...MAIL_LINK_PROPS}>{email}</a>
 *   openMailDraft(`mailto:?subject=...`)   // from a button
 */
export const MAIL_LINK_PROPS = { target: '_blank', rel: 'noreferrer' } as const;

/** Open a draft in the person's email program (from a button's click). */
export function openMailDraft(href: string): void {
  if (!href.startsWith('mailto:')) return;
  window.open(href, '_blank', 'noopener,noreferrer');
}
