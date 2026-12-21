/**
 * Email service — send forms through the company's mail server (nodemailer).
 *
 * prefsperms: the mail server is set up INSIDE the app (Preferences > Send Forms) and stored in the
 * company file (lib/services/emailSettings.ts, password sealed with the file's own vault secret).
 * This computer's SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / SMTP_FROM environment variables
 * still work as a fallback when the file has no mail server of its own (a server deployment).
 *
 * Every send:
 *  - is refused in a sandbox (practice copy);
 *  - throws a friendly VALIDATION ServiceError when no mail server is set up
 *    (EMAIL_NOT_SET_UP_MESSAGE, with a "Set up email" fix that opens Preferences > Send Forms), or
 *    when its password was typed on another computer (PASSWORD_NOT_HERE_MESSAGE, same fix);
 *  - obeys the company network policy: a mail relay on the LAN / tailnet is always fine, a public
 *    mail provider needs the company's opt-in for email (Privacy & Network);
 *  - comes from the sending user's own name and address when they set one (My Preferences >
 *    Send Forms) and the company allows it, else from the company's sender with replies to them;
 *  - explains a mail server failure in plain words;
 *  - goes through the effects outbox (lib/effects.ts): sent at once for a person, recorded in an
 *    agent's preview, and sent after the save in an agent's real run.
 */
import type { Attachment } from 'nodemailer/lib/mailer';
import type { ServiceContext } from './_base';
import { ServiceError } from './_base';
import { assertNotSandbox } from './sandboxState';
import { effects } from '@/lib/effects';
import {
  EMAIL_NOT_SET_UP_MESSAGE,
  assertMailServerAllowed,
  emailSetupState,
  explainMailError,
  isEmailConfigured,
  mailTransport,
  passwordNotHereError,
  resolveMailConfig,
  senderFor,
  transportOptions,
} from './emailSettings';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Can this company send email? True when the company file has a usable mail server
 * (Preferences > Send Forms) or this computer's SMTP environment variables are set.
 */
export async function isConfigured(ctx: ServiceContext): Promise<boolean> {
  return isEmailConfigured(ctx);
}

/** The "Email is not set up" error, with a fix that opens Preferences > Send Forms. */
export function emailNotSetUpError(): ServiceError {
  return new ServiceError('VALIDATION', EMAIL_NOT_SET_UP_MESSAGE, undefined, [
    { id: 'email.setup', label: 'Set up email', kind: 'navigate', href: '/settings?tab=sendForms' },
  ]);
}

/**
 * Why this computer cannot send, for the email actions that check isConfigured before they draw up
 * a form. A mail server saved in the file whose password was typed on another computer (or a
 * restored copy) is set up, so the error says to type the password once here, not that email is
 * not set up (gap audit F55-05).
 */
export async function emailNotReadyError(ctx: ServiceContext): Promise<ServiceError> {
  return (await emailSetupState(ctx)) === 'password_not_here' ? passwordNotHereError() : emailNotSetUpError();
}

// ---------------------------------------------------------------------------
// Low-level sendMail
// ---------------------------------------------------------------------------

export interface MailOptions {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: Attachment[];
}

/**
 * Send one email through the company's mail server, from the signed-in user's sender identity.
 * Returns the addresses used. Inside an effects scope (an agent's preview or real run) the same
 * answer comes back while the email is only recorded or queued, so the caller carries on.
 */
export async function sendMail(opts: MailOptions, ctx: ServiceContext): Promise<{ from: string; to: string }> {
  // Sandbox mode: nothing leaves a practice copy (checked first, even before the mail set-up).
  assertNotSandbox('Email');
  const cfg = await resolveMailConfig(ctx);
  if (!cfg) throw emailNotSetUpError();

  // Network policy: an SMTP relay on the LAN/tailnet is always fine; a public mail provider
  // needs the company's explicit cloud opt-in for 'email' (Settings → Privacy & Network).
  await assertMailServerAllowed(ctx, cfg);

  const sender = await senderFor(ctx, cfg);
  const message = {
    from: sender.from.name ? { name: sender.from.name, address: sender.from.address } : sender.from.address,
    to: opts.to,
    ...(sender.replyTo ? { replyTo: sender.replyTo } : {}),
    ...(sender.bcc.length ? { bcc: sender.bcc } : {}),
    subject: opts.subject,
    text: opts.text,
    html: opts.html,
    attachments: opts.attachments,
  };
  // Every form, statement, reminder and scheduled report is handed to the mail server here, through
  // the effects outbox (lib/effects.ts), so each caller gets the same treatment without a change of
  // its own. A person's request sends at once, as always. An agent's preview only records the
  // email (recipients, subject, attachment names), and an agent's real run sends it after its
  // changes were saved. The checks above still run in every case, so a preview fails where the
  // send would. The test email (sendTestEmail in emailSettings.ts) builds its own message and
  // transport, and goes through the same outbox.
  await effects.email(message, async (m) => {
    const transport = mailTransport.create(transportOptions(cfg));
    try {
      return await transport.sendMail(m);
    } catch (err) {
      throw new ServiceError('VALIDATION', explainMailError(err, { host: cfg.host, port: cfg.port, fromEmail: sender.from.address }));
    }
  });
  return { from: sender.from.address, to: opts.to };
}

// Forms themselves (invoices, estimates, receipts, statements, the Send Forms queue) are emailed by
// emailSalesForm and friends in lib/services/salesForms.ts, which word the message and call sendMail.
// There is deliberately no second invoice sender here: the old emailInvoice was removed because
// nothing called it and its tests said nothing about what is really sent.
