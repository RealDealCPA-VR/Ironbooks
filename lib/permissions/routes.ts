/**
 * Declarative permission map: every API route path + HTTP method → the permission it needs.
 *
 * ENFORCEMENT is central and automatic: middleware.ts stamps each request with its pathname and
 * method (ROUTE_PATH_HEADER / ROUTE_METHOD_HEADER, overwriting any client-supplied value), and
 * `getServerContext` (lib/context.ts) looks the pair up here and throws FORBIDDEN unless the
 * caller's effective permissions allow it. A route can't "forget" — calling getServerContext is
 * how a route gets a context at all, and lib/permissions/routes.test.ts walks every
 * app/api/**\/route.ts and FAILS if any exported HTTP method is missing from this map (or if an
 * area-mapped route never calls getServerContext). Unmapped API paths are denied (fail closed).
 *
 * Rule kinds:
 *  - { area, action }  checked against the caller's effective permissions.
 *  - 'member'          any active member of the company (no specific area); still requires a
 *                      valid session + unlocked file via getServerContext.
 *  - 'self'            acts on the signed-in USER rather than the active company (company-file
 *                      list/create/select/rename/archive, the caller's own 2FA settings). These
 *                      call getSessionGate (lib/context.ts), which still enforces the file lock,
 *                      the session's file binding and deactivation; per-company checks (e.g.
 *                      rename needs company:modify in the company named by the URL) are in the
 *                      handler. The employee portal uses its own portal session. Never put data
 *                      routes here (routes.test.ts checks every 'self' route uses the gate).
 *  - 'public'          no authentication at all (login, signup, unlock, status probes).
 *
 * Pure module (no Node/DB imports): also used client-side to filter navigation.
 */
import type { Action, Area } from './model';
import type { ActivityKey } from './activities';
import { PAGE_ACTIVITIES as PAGE_ACTIVITY_PREFIXES, activityForRoute, pageActivitiesFor } from './routeActivities';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export type AreaRule = { area: Area; action: Action };
export type RouteRule = AreaRule | 'member' | 'self' | 'public';
export type MethodRules = Partial<Record<HttpMethod, RouteRule>>;

/** Request headers stamped by middleware.ts (never trusted from the client — always overwritten). */
export { ROUTE_PATH_HEADER, ROUTE_METHOD_HEADER } from './headers';

const DEFAULT_ACTION: Record<HttpMethod, Action> = {
  GET: 'view',
  POST: 'create',
  PUT: 'modify',
  PATCH: 'modify',
  DELETE: 'delete',
};

/**
 * Map methods to an area. `spec` lists methods, each optionally with an explicit action:
 * 'GET POST' → GET view, POST create; 'GET POST:modify DELETE' → POST mapped to modify.
 */
function r(area: Area, spec: string): MethodRules {
  const out: MethodRules = {};
  for (const tok of spec.trim().split(/\s+/)) {
    const [m, a] = tok.split(':') as [HttpMethod, Action | undefined];
    out[m] = { area, action: a ?? DEFAULT_ACTION[m] };
  }
  return out;
}
function kind(k: 'member' | 'self' | 'public', spec: string): MethodRules {
  const out: MethodRules = {};
  for (const m of spec.trim().split(/\s+/) as HttpMethod[]) out[m] = k;
  return out;
}

export const API_ROUTE_PERMISSIONS: Record<string, MethodRules> = {
  // ---- Auth / session / file lock ----
  '/api/auth/login': kind('public', 'POST'),
  '/api/auth/logout': kind('public', 'POST'),
  '/api/auth/signup': kind('public', 'POST'),
  '/api/auth/request-reset': kind('public', 'POST'),
  '/api/auth/reset': kind('public', 'POST'),
  '/api/auth/me': kind('public', 'GET'), // returns null without a valid session
  '/api/auth/2fa/setup': kind('self', 'POST'),
  '/api/auth/2fa/enable': kind('self', 'POST'),
  '/api/auth/2fa/disable': kind('self', 'POST'),
  '/api/auth/2fa/recovery-codes': kind('self', 'GET POST'), // prefsperms: own one-time recovery codes
  '/api/auth/change-password': kind('self', 'POST'), // gapsb K: change own password (also when expired)
  '/api/auth/password-policy': kind('public', 'GET'), // gapsb K: the file's password rules for the forms
  '/api/auth/challenge': kind('self', 'GET POST'), // own challenge question for "I forgot my password"
  '/api/auth/recover': kind('public', 'POST'), // filecrypto: the recovery key sets an Admin's new password (rate-limited, local only)
  '/api/file-protection': kind('self', 'GET POST'), // filecrypto: protect the company file with passwords (file Admin)
  '/api/file-protection/recovery-key': kind('self', 'POST'), // filecrypto: make a new recovery key (file Admin)
  '/api/file-protection/file-key': kind('self', 'POST'), // filecrypto: change the file key (file Admin)
  '/api/unlock': kind('public', 'POST'),
  '/api/unlock/admin': kind('public', 'POST'), // forgotten file password: a file Admin's own sign-in removes it (unencrypted files, local only)
  '/api/file-lock': { GET: 'member', ...r('users', 'POST:modify') },
  // Company > Security: whether Windows encrypts the drive holding the file (a yes / no / don't
  // know, nothing from the books; 'unknown' for another computer).
  '/api/device-security': kind('member', 'GET'),
  '/api/portal/login': kind('public', 'POST'),
  '/api/portal/logout': kind('public', 'POST'),
  '/api/portal/me': kind('self', 'GET'),
  // prefsperms: whether this company can send email (file mail server or SMTP env); nothing secret.
  '/api/email/status': kind('member', 'GET'),
  // prefsperms: Preferences > Send Forms mail server (Company & Preferences > Send Forms set-up).
  '/api/email/settings': r('company', 'GET PUT:modify DELETE:modify'),
  // Test: typed settings need the set-up right (checked in the service); anyone may test the saved
  // ones to their OWN address (My Preferences > Send Forms).
  '/api/email/test': kind('member', 'POST'),

  // ---- Company files / company settings ----
  '/api/companies': kind('self', 'GET POST'),
  '/api/companies/[id]': kind('self', 'PATCH DELETE'),
  '/api/companies/[id]/accent': kind('self', 'PATCH'),
  '/api/companies/copy-template': kind('self', 'POST'),
  '/api/companies/firm-overview': kind('self', 'GET'),
  '/api/companies/select': kind('self', 'POST'),
  '/api/company': { GET: 'member', ...r('company', 'PATCH') },
  '/api/company/closing-date': r('closing', 'GET PATCH'),
  // Company branding (logo, color, tagline): any member reads it (forms print with it).
  '/api/company/branding': { GET: 'member', ...r('company', 'PATCH:modify') },
  '/api/company/branding/logo': { GET: 'member', ...r('company', 'POST:modify DELETE:modify') },
  '/api/company/multi-currency': { GET: 'member' }, // gapsb A2: Multiple Currencies status / lock
  // P1 setup: EasyStep interview (apply answers / skip) for the active company.
  '/api/company/setup-interview': { GET: 'member', ...r('company', 'POST:modify') },
  // wave2 foundation: document numbering (next number for forms; starting numbers).
  '/api/doc-numbers': { GET: 'member', ...r('company', 'PUT') },
  '/api/custom-fields': r('lists', 'GET PATCH'),
  // A record's custom field values take that record's Modify right (Customer Center, Vendor
  // Center, Items, Invoices), checked per record in lib/services/customFields.ts.
  '/api/custom-fields/values': kind('member', 'POST'),
  '/api/currencies': r('lists', 'GET POST'),
  '/api/currencies/fx-adjustment': r('accounting', 'POST'),
  // p1 fx: Home Currency Adjustment (preview + post, list, void)
  '/api/currencies/home-currency-adjustment': r('accounting', 'GET POST'),
  '/api/currencies/home-currency-adjustment/[id]': r('accounting', 'GET DELETE'),
  '/api/budgets': r('company', 'GET POST'),
  '/api/budgets/[id]': r('company', 'GET PATCH PUT DELETE:modify'), // PUT rename, DELETE (gap F49-10; Budgets has only Create / Modify)
  '/api/budgets/[id]/vs-actual': r('reports_financial', 'GET'),
  // reports (H17): budget tools — create from actuals, copy & adjust, adjust row amounts.
  '/api/budgets/[id]/fill-from-actuals': r('company', 'POST:modify'),
  '/api/budgets/[id]/copy': r('company', 'POST:create'),
  '/api/budgets/[id]/adjust': r('company', 'POST:modify'),
  '/api/fiscal-periods': r('closing', 'GET POST:modify'),
  '/api/fiscal-periods/[id]': r('closing', 'PATCH DELETE:modify'), // DELETE removes a reopened period (Fiscal Periods has only Modify)
  '/api/year-end-close': r('closing', 'GET POST:modify'),
  // month-end close wizard (lib/services/monthEndClose.ts): checklist + review progress are
  // Sensitive Accounting; the close itself sets the closing date; the PDF pack is a report print.
  '/api/month-end-close': r('accounting', 'GET'),
  '/api/month-end-close/steps': r('accounting', 'PATCH'),
  '/api/month-end-close/scan': r('accounting', 'POST'),
  '/api/month-end-close/close': r('closing', 'POST:modify'),
  '/api/month-end-close/report-pack': r('reports_financial', 'GET:print'),
  '/api/dashboard': r('reports_financial', 'GET'),
  '/api/search': kind('member', 'GET'), // results filtered per area in the route
  '/api/command-bar': kind('member', 'POST'), // cmdbar: read-only; every result checked per area in lib/services/commandBar.ts
  '/api/memorized-reports': kind('member', 'GET POST'),
  // wave2 reports: memorized report groups / Process Multiple Reports run each report through
  // runStandardReport, which checks that report's own area — so these are member routes.
  '/api/memorized-reports/[id]': kind('member', 'GET PATCH DELETE'),
  '/api/memorized-reports/groups': kind('member', 'GET POST'),
  '/api/memorized-reports/groups/[id]': kind('member', 'PATCH DELETE'),
  '/api/memorized-reports/process': kind('member', 'POST'),
  // reports: Commented Reports — the service runs / shows each report only to someone who may view
  // that report's own area (commentedReports.ts), so these are member routes like the above.
  '/api/commented-reports': kind('member', 'GET POST'),
  '/api/commented-reports/[id]': kind('member', 'GET PATCH DELETE'),
  // Scheduled reports write export files to the local disk (a file utility).
  '/api/report-schedules': r('file_utilities', 'GET POST'),
  '/api/report-schedules/[id]': r('file_utilities', 'PATCH:modify DELETE'),
  '/api/report-schedules/run-due': r('file_utilities', 'POST:create'),
  '/api/reports/schedules/run-due': r('file_utilities', 'POST:create'),
  // Privacy & Network (team hosting): any member may read the policy (admins see more; the
  // route decides) and ask whether a destination is allowed; changing it is a company setting
  // (the service additionally requires owner/admin).
  '/api/network-policy': { GET: 'member', ...r('company', 'PUT:modify PATCH:modify') },
  '/api/network-policy/check': kind('member', 'GET'),
  // AI & Automation (team ai): provider settings are company preferences; tailnet discovery
  // and Test Connection are part of editing them.
  '/api/ai/settings': r('company', 'GET PUT:modify'),
  '/api/ai/tailnet': r('company', 'GET:modify'),
  '/api/ai/test': r('company', 'POST:modify'),
  '/api/ai/pull': r('company', 'POST:modify'), // download a starter model into local Ollama
  '/api/ai/chatgpt': r('company', 'GET:modify POST:modify'), // Continue with ChatGPT (sign in / status / disconnect)
  // Advanced pricing / receiving preferences (team pricing).
  '/api/pricing/settings': r('company', 'GET PATCH'),
  '/api/receiving/settings': r('company', 'GET PATCH'),
  // wave2 prefs: resolved Preferences (company + My Preferences). Any member reads them (forms
  // and reports honor them); company preferences are written through PATCH /api/company; My
  // Preferences only change the signed-in person's own settings.
  '/api/preferences': kind('member', 'GET'),
  '/api/preferences/my': kind('member', 'GET PATCH'),
  // Form templates: any member may list them (print/email template pickers); designing them is a
  // company preference.
  '/api/form-templates': { GET: 'member', ...r('company', 'POST') },
  '/api/form-templates/[id]': { GET: 'member', ...r('company', 'PATCH DELETE') },
  '/api/form-templates/[id]/logo': r('company', 'POST:modify DELETE:modify'),
  '/api/form-templates/preview': r('company', 'POST:view'),
  // Reminders / Calendar / To Do list: per-member views; the services drop categories from areas
  // the member can't view. To-dos are personal notes (no books data).
  '/api/reminders': kind('member', 'GET'),
  '/api/calendar': kind('member', 'GET'),
  // THE To Do list (p1 ux): one store. Any member may keep to-dos; a to-do linked to a record
  // follows that record's area (customers/leads, vendors, payroll, lists) in lib/services/todos.ts.
  // /api/calendar/todos is a thin alias of /api/todos for older callers.
  '/api/calendar/todos': kind('member', 'GET POST'),
  '/api/calendar/todos/[id]': kind('member', 'PATCH DELETE'),
  // Letters & labels: the templates are a list; producing letters/labels/envelopes needs print
  // on the recipients' area (customers / vendors / payroll), checked in the handlers.
  '/api/letters/templates': r('lists', 'GET POST'),
  '/api/letters/templates/[id]': r('lists', 'PATCH DELETE'),
  '/api/letters/recipients': kind('member', 'GET'),
  '/api/letters/prepare': kind('member', 'POST'),
  '/api/letters/labels': kind('member', 'POST'),
  '/api/letters/envelopes': kind('member', 'POST'),

  // ---- Users & Roles ----
  '/api/users': r('users', 'GET POST'),
  // Agent access (AGENT_ACCESS.md): an Admin lets an AI agent read the books. Admin only (service),
  // and made or removed only on the computer that holds the company file (the routes).
  '/api/agents': r('users', 'GET POST'),
  '/api/agents/[id]': r('users', 'GET PATCH DELETE:modify'),
  // Agent full access (plan 7.1): pause one agent or every agent (the Integrated Applications
  // switch, one click away), its standing permissions and what it did. Never an agent's (handlers).
  '/api/agents/[id]/pause': r('users', 'POST:modify'),
  '/api/agents/pause-all': r('users', 'POST:modify'),
  '/api/agents/[id]/grants': r('users', 'GET'),
  '/api/agents/[id]/activity': r('users', 'GET'),
  // The approval center (plan 7.2): who may approve, deny or take back standing permission is
  // decided per request by the services (the approver must be allowed the operation itself), so
  // any member reaches the routes. Never an agent: the handlers refuse a context that has one.
  '/api/agent-requests': kind('member', 'GET'),
  '/api/agent-requests/count': kind('member', 'GET'),
  '/api/agent-requests/batch-approve': kind('member', 'POST'),
  '/api/agent-requests/[id]': kind('member', 'GET'),
  '/api/agent-requests/[id]/approve': kind('member', 'POST'),
  '/api/agent-requests/[id]/deny': kind('member', 'POST'),
  '/api/agent-grants/[id]': kind('member', 'DELETE'),
  // For the agent itself: who it is here and which books these are (a chosen set of facts).
  '/api/agent/whoami': kind('member', 'GET'),
  // For the agent itself: its own permission requests, and one of them with a long poll for the
  // answer. The handlers refuse a person and only ever answer the agent's own requests.
  '/api/agent/requests': kind('member', 'GET'),
  '/api/agent/requests/[id]': kind('member', 'GET'),
  // The one route an agent's changes go through. Each action is checked against the route a
  // person would use for the same thing, and against the agent's mode (lib/agent/actions.ts).
  '/api/agent/actions': kind('member', 'POST'),
  // The connector's check that it is talking to this Ironbooks before it shows its token
  // (lib/agent/endpointFile.ts); answers from memory, never opens the company file.
  '/api/agent/hello': kind('public', 'GET'),
  // The desktop shell's own calls when it was started for an agent with no window showing
  // (internal token checked in the handler, so 'public' here, like closing the company file).
  '/api/agent/service': kind('public', 'GET POST'),
  '/api/users/[id]': r('users', 'GET PATCH'),
  '/api/users/[id]/reset-password': r('users', 'POST:modify'),
  '/api/users/password-policy': r('users', 'GET PUT:modify'), // gapsb K: Admin-only save (requireFileAdmin)
  '/api/users/permissions-report': r('users', 'GET'), // prefsperms K: View Permissions / user & role lists (CSV needs Print, service)
  '/api/roles': r('users', 'GET POST'),
  '/api/roles/[id]': r('users', 'GET PATCH DELETE'),
  // Multi-user hosting (team hosting): who is logged in / sign-out / single-user mode. Every
  // member sees their own session and may sign it out; the services restrict everything else
  // (other people's sessions, sign-out-others, single-user mode) to owner/admin.
  '/api/sessions': kind('member', 'GET POST'),
  '/api/sessions/[id]': kind('member', 'DELETE'),
  '/api/single-user': { GET: 'member', ...r('file_utilities', 'POST:modify') },

  // ---- File utilities ----
  '/api/backup': r('file_utilities', 'GET:create POST:delete'),
  '/api/backup/company': r('file_utilities', 'GET:create POST:delete'),
  '/api/dashboard/auto-backup': r('file_utilities', 'POST'),
  // team backups: history/schedule (PUT, run, preview and restore also require requireFileAdmin)
  '/api/backups': r('file_utilities', 'GET PUT:modify'),
  '/api/backups/status': r('file_utilities', 'GET'),
  '/api/backups/run': r('file_utilities', 'POST:create'),
  '/api/backups/preview': r('file_utilities', 'POST:create'),
  '/api/backups/restore': r('file_utilities', 'POST:delete'),
  '/api/condense': r('file_utilities', 'POST:delete'),
  '/api/condense/archives': r('file_utilities', 'GET POST:delete'), // POST restores the whole file
  '/api/integrity/books-in-balance': r('file_utilities', 'GET'),
  // Company file (team companyfile): portable file = full copy of the file (create, like a
  // backup); restoring one is a restore ('delete', like /api/backup); the shareable ledger
  // and transaction log are exports / an audit view of the books.
  '/api/portable': r('file_utilities', 'GET:create POST:create'), // filecrypto: POST { password } = encrypted .bkp
  '/api/portable/restore': r('file_utilities', 'POST:delete'),
  '/api/portable/shareable': r('file_utilities', 'GET:print'),
  // Single-file company file (lib/services/companyFileSave.ts): anyone signed in sees whether it
  // is saved and may save now; closing and Save Copy As are the desktop shell's own calls
  // (internal token checked in the handlers, so 'public' here); the sign-in screen's file info
  // is public like the unlock screen.
  '/api/company-file/status': kind('member', 'GET'),
  '/api/company-file/save': kind('member', 'POST'),
  '/api/company-file/close': kind('public', 'POST'),
  '/api/company-file/save-as': kind('public', 'POST'),
  '/api/company-file/info': kind('public', 'GET'),
  // The desktop shell's start-up check that the port answers with the server it started: a keyed
  // hash of the shell's own nonce, nothing from the company file (lib/net/internalToken.ts).
  '/api/handshake': kind('public', 'GET'),
  // Keyboard (F2 / Ctrl+1): Product Information — version, company file and list totals.
  '/api/product-info': kind('member', 'GET'),
  '/api/transaction-log': r('reports_financial', 'GET'),
  '/api/transaction-log/verify': r('reports_financial', 'GET'),
  // reports: the filtered log as CSV, every record (streamed); the raw .bktlg + its verification
  // report is a copy of part of the company file (file utility, like /api/portable). The CSV is a
  // print of the Audit Trail & Transaction Log activity (gap audit F31-04).
  '/api/transaction-log/export': r('reports_financial', 'GET:print'),
  '/api/transaction-log/download': r('file_utilities', 'GET:create'),
  '/api/qb-import/gl': r('file_utilities', 'GET POST'),
  // Conversion Assistant: Start fresh from QuickBooks in one go (plan / opening / rehearse / run).
  '/api/conversion': r('file_utilities', 'GET POST'),
  '/api/qb-import/open-items': r('file_utilities', 'GET POST'),
  '/api/integrity': r('file_utilities', 'GET'),
  // Bank statement / bank feed files (OFX, QBO, CSV, Excel, PDF or scanned statements) only stage
  // lines in a bank or card account's feed (Banking > Bank Feeds in QB), so they need Banking —
  // not File Utilities, which a Bookkeeper or the Banking role does not have (review round 5).
  '/api/import': r('banking', 'POST'),
  '/api/import/csv-preview': r('banking', 'POST'),
  '/api/import/ofx-preview': r('banking', 'POST'),
  '/api/import/history': r('banking', 'GET'),
  '/api/import/history/[id]': r('banking', 'DELETE:modify'),
  '/api/import/extract': r('banking', 'POST'),
  '/api/import/statement-assist': r('banking', 'POST'),
  '/api/import/qb': r('file_utilities', 'POST'),
  '/api/import/rebuild': r('file_utilities', 'GET POST:modify'),
  '/api/qb-import': r('file_utilities', 'POST'),
  '/api/export/[list]': r('file_utilities', 'GET:print'),
  // A report's Excel / PDF file, downloaded or emailed: the service asks for the Print right of the
  // report the rows came from (lib/services/reportExport.ts), so an A/R Clerk can export A/R Aging.
  '/api/export/reports': kind('member', 'POST'),
  '/api/export/reports/email': kind('member', 'POST'),
  '/api/export/statements/batch': r('customers', 'GET:print'),
  '/api/export/statements/open-item': r('customers', 'GET:print'),
  '/api/export/statements/open-item/pdf': r('customers', 'GET:print'),

  // ---- Lists ----
  '/api/accounts': { ...r('lists', 'GET'), ...r('accounting', 'POST') },
  '/api/accounts/[id]': { ...r('lists', 'GET'), ...r('accounting', 'PATCH DELETE') },
  // wave2 foundation: income-tax form + account tax-line mapping.
  '/api/accounts/tax-lines': { ...r('lists', 'GET'), ...r('accounting', 'PUT') },
  '/api/classes': r('lists', 'GET POST'),
  '/api/classes/[id]': r('lists', 'PUT PATCH'), // PUT: rename / move / make active again (gap F48-04)
  '/api/locations': r('lists', 'GET POST'),
  '/api/locations/[id]': r('lists', 'PUT PATCH'), // PUT: rename / make active again (gap F48-04)
  '/api/items': r('lists', 'GET POST'),
  '/api/items/[id]': r('lists', 'GET PATCH DELETE'),
  '/api/items/[id]/components': r('lists', 'GET'),
  '/api/items/barcode': r('lists', 'GET'),
  // Advanced pricing (team pricing): price levels, price rules and customer/vendor type lists
  // are lists; assigning them to a customer/vendor edits that customer/vendor.
  '/api/pricing/levels': r('lists', 'GET POST'),
  '/api/pricing/levels/[id]': r('lists', 'PUT:modify DELETE'),
  '/api/pricing/levels/[id]/items': r('lists', 'PUT:modify'),
  '/api/pricing/rules': r('lists', 'GET POST'),
  '/api/pricing/rules/[id]': r('lists', 'PUT:modify DELETE'),
  '/api/type-lists/[kind]': r('lists', 'GET POST'),
  '/api/type-lists/[kind]/[id]': r('lists', 'PUT:modify DELETE'),
  '/api/ai/recurring': r('lists', 'GET POST'), // memorizes via the recurring-template list
  '/api/sales-reps': r('lists', 'GET POST'),
  '/api/sales-reps/[id]': r('lists', 'GET PATCH DELETE'),
  '/api/sales-reps/assign': r('customers', 'POST:modify'),
  // Doc Center: a document takes the permission area of the record it is filed to (payroll
  // documents need Payroll, bills need Vendors, the unfiled inbox needs Lists), checked per
  // document in lib/services/attachments.ts, so the routes only require company membership.
  '/api/attachments': kind('member', 'GET POST'),
  '/api/attachments/[id]': kind('member', 'GET PATCH DELETE'),
  // Receipt capture: receipts sit in the Doc Center inbox (Lists). Saving one creates an expense
  // (Banking) or bill (Vendors) — checked in lib/services/receipts.ts, so save is 'member'. The
  // phone link route is the one public route: its token (15 min, one company, limited uploads)
  // is the credential and it can only add files to that company's inbox.
  '/api/receipts': r('lists', 'GET POST'),
  '/api/receipts/[id]': r('lists', 'GET DELETE'),
  '/api/receipts/[id]/extract': r('lists', 'POST:create'),
  '/api/receipts/[id]/save': kind('member', 'POST'),
  '/api/receipts/[id]/attach': kind('member', 'POST'),
  '/api/receipts/reread-failed': r('lists', 'POST:create'),
  '/api/receipts/settings': { ...r('lists', 'GET'), ...r('company', 'PUT:modify') },
  '/api/receipts/upload-links': r('lists', 'GET POST'),
  '/api/receipts/upload-links/[id]': r('lists', 'DELETE:create'),
  '/api/receipts/mobile/[token]': kind('public', 'GET POST'),
  '/api/recurring': r('lists', 'GET POST'),
  '/api/recurring/[id]': r('lists', 'GET PATCH DELETE'),
  '/api/recurring/run': r('accounting', 'POST'),
  '/api/merge': r('lists', 'POST:delete'),
  '/api/fixed-assets': r('lists', 'GET POST'),
  '/api/fixed-assets/[id]': { ...r('lists', 'GET PATCH DELETE'), ...r('accounting', 'POST') },
  // Wave-2 lists: simple QB lists (Other Names, Job Types, Terms, Ship Via, Payment Methods,
  // Customer Messages, Sales Tax Codes, Vehicles), To Do, Billing Rate Levels, U/M sets, item
  // tools. Notes are 'member' — the handler checks the area of the record the note is on.
  '/api/lists/[list]': r('lists', 'GET POST'),
  '/api/lists/[list]/[id]': r('lists', 'PATCH DELETE'),
  '/api/lists/duplicates': kind('member', 'GET'), // per-area visibility filtered in the route
  '/api/lists/duplicates/merge': r('lists', 'POST:delete'),
  '/api/split-templates': r('lists', 'GET POST'),
  '/api/split-templates/[id]': r('lists', 'PATCH DELETE'),
  '/api/terms/compute': r('lists', 'GET'),
  '/api/todos': kind('member', 'GET POST'), // p1 ux: the one To Do list (see /api/calendar/todos)
  '/api/todos/[id]': kind('member', 'GET PATCH DELETE'),
  '/api/notes': kind('member', 'GET POST'),
  '/api/notes/[id]': kind('member', 'PATCH DELETE'),
  '/api/billing-rate-levels': r('lists', 'GET POST'),
  '/api/billing-rate-levels/[id]': r('lists', 'GET PUT:modify DELETE'),
  '/api/billing-rate-levels/assign': r('lists', 'POST:modify'),
  '/api/billing-rate-levels/resolve': r('time', 'GET'),
  '/api/uom-sets': r('lists', 'GET POST'),
  '/api/uom-sets/[id]': r('lists', 'GET PUT:modify DELETE'),
  '/api/items/bulk': r('lists', 'GET POST'),
  '/api/items/change-prices': r('lists', 'POST:modify'),
  '/api/cleanup': r('file_utilities', 'GET POST:delete'),

  // ---- Customers & Receivables ----
  '/api/customers': r('customers', 'GET POST'),
  '/api/customers/[id]': r('customers', 'GET PATCH DELETE'),
  '/api/customers/bulk': r('customers', 'GET POST'), // Add/Edit Multiple (edits also need modify)
  '/api/jobs': r('customers', 'GET POST'),
  '/api/jobs/[id]': r('customers', 'GET PATCH DELETE'),
  '/api/job-type-assign': r('customers', 'POST:modify'), // wave-2 lists: a job's Job Type
  // Lead Center (wave2 prefs): prospects before they become customers.
  '/api/leads': r('customers', 'GET POST'),
  '/api/leads/[id]': r('customers', 'GET PATCH DELETE'),
  '/api/leads/[id]/convert': r('customers', 'POST:create'),
  '/api/customer-prices': r('customers', 'GET POST'),
  '/api/customer-prices/[id]': r('customers', 'DELETE'),
  '/api/pricing/customers/[id]': r('customers', 'PATCH'),
  '/api/pricing/quote': r('customers', 'POST:view'), // advisory price lookup for sales forms
  '/api/invoices': r('customers', 'GET POST'),
  '/api/invoices/[id]': r('customers', 'GET PUT PATCH DELETE'),
  // Drop a document on Create Invoices: read it to fill the form (nothing saved; Create Invoices: Create).
  '/api/invoices/read-document': r('customers', 'POST:create'),
  '/api/invoices/[id]/email': r('customers', 'POST:print'),
  '/api/invoices/[id]/packing-slip': r('customers', 'GET:print'),
  '/api/invoices/[id]/pdf': r('customers', 'GET:print'),
  '/api/invoices/[id]/post': r('customers', 'POST:modify'),
  '/api/invoices/custom-fields': r('customers', 'GET'),
  '/api/estimates': r('customers', 'GET POST'),
  '/api/estimates/[id]': r('customers', 'GET PATCH POST:modify DELETE'),
  '/api/estimates/[id]/pdf': r('customers', 'GET:print'),
  '/api/estimates/expire': r('customers', 'POST:modify'),
  '/api/sales-orders': r('customers', 'GET POST'),
  '/api/sales-orders/[id]': r('customers', 'GET POST:modify PUT PATCH DELETE'),
  '/api/sales-orders/backorders': r('customers', 'GET'),
  // SO fulfillment worksheet (team pricing): batch-invoicing creates invoices.
  '/api/fulfillment': r('customers', 'GET POST'),
  '/api/fulfillment/pick-list': r('customers', 'GET:print'),
  '/api/fulfillment/packing-slips': r('customers', 'GET:print'),
  '/api/sales-receipts': r('customers', 'GET POST'),
  '/api/sales-receipts/[id]': r('customers', 'GET PUT PATCH DELETE'),
  '/api/payments': r('customers', 'GET POST'),
  '/api/payments/[id]': r('customers', 'GET POST:modify PUT PATCH DELETE'),
  '/api/payments/[id]/adjacent': r('customers', 'GET'),
  '/api/credit-memos': r('customers', 'GET POST'),
  '/api/credit-memos/[id]': r('customers', 'GET POST:modify PUT PATCH DELETE'),
  '/api/finance-charges': r('customers', 'POST'),
  '/api/finance-charges/preview': r('customers', 'GET'),
  '/api/finance-charges/settings': r('company', 'GET PUT PATCH'),
  '/api/billables': r('customers', 'GET'),
  // wave2 sales: batch invoicing, statement charges, discounts/credits in Receive Payments,
  // sales-form PDFs/email/queues, Income Tracker, Collections Center.
  '/api/invoices/batch': r('customers', 'POST'),
  '/api/invoices/statement-charges': r('customers', 'GET POST'),
  '/api/invoices/statement-charges/[id]': r('customers', 'PUT PATCH'),
  '/api/invoices/retainage': r('customers', 'GET POST'), // p1/salesforms: retainage report + billing
  '/api/payments/credits': r('customers', 'GET'),
  '/api/payments/discounts': r('customers', 'GET'),
  '/api/payments/journal-items': r('customers', 'GET POST:modify'),
  '/api/sales-forms/[kind]/[id]/pdf': r('customers', 'GET:print'),
  '/api/sales-forms/[kind]/[id]/email': r('customers', 'POST:print'),
  '/api/sales-forms/[kind]/[id]/flags': r('customers', 'PATCH'),
  '/api/sales-forms/queue': r('customers', 'GET:print POST:print'),
  '/api/sales-forms/statement-email': r('customers', 'POST:print'),
  '/api/income-tracker': r('customers', 'GET'),
  '/api/income-tracker/actions': r('customers', 'POST:create'),
  '/api/collections': r('customers', 'GET'),
  '/api/collections/notes': r('customers', 'GET POST'),
  '/api/collections/notes/[id]': r('customers', 'PATCH'),
  // salesar (C6/C9): Billing Groups for Batch Invoicing; Collections Center actions.
  '/api/billing-groups': r('customers', 'GET POST'),
  '/api/billing-groups/[id]': r('customers', 'GET PATCH DELETE'),
  '/api/collections/contacts': r('customers', 'POST'),
  '/api/collections/email': r('customers', 'POST:print'),
  '/api/collections/letter': r('customers', 'POST:print'),
  '/api/time-entries/bill': r('customers', 'POST'),

  // ---- Vendors & Payables ----
  '/api/vendors': r('vendors', 'GET POST'),
  '/api/vendors/[id]': r('vendors', 'GET PATCH DELETE'),
  '/api/vendors/bulk': r('vendors', 'GET POST'), // Add/Edit Multiple (edits also need modify)
  '/api/bills': r('vendors', 'GET POST'),
  '/api/bills/[id]': r('vendors', 'GET PATCH DELETE'),
  '/api/bills/to-pay': r('vendors', 'GET'), // wave2 purchases: Pay Bills due/discount filters
  '/api/bills/duplicate-number': r('vendors', 'GET'), // wave2 purchases: duplicate ref warning
  // Drop a bill on Enter Bills: read it (OCR + AI) to fill the form (nothing saved; Enter Bills: Create).
  '/api/bills/read-document': r('vendors', 'POST:create'),
  '/api/bill-payments': r('vendors', 'GET POST'),
  '/api/bill-payments/[id]': r('vendors', 'GET PATCH DELETE'),
  '/api/bill-payments/journal-items': r('vendors', 'GET POST:modify'),
  '/api/vendor-credits': r('vendors', 'GET POST'),
  '/api/vendor-credits/[id]': r('vendors', 'GET POST:modify PATCH DELETE'),
  '/api/vendor-credits/[id]/pdf': r('vendors', 'GET:print'), // p1 purchases
  '/api/purchase-orders': r('vendors', 'GET POST'),
  '/api/purchase-orders/[id]': r('vendors', 'GET POST:modify PATCH DELETE'),
  '/api/purchase-orders/[id]/pdf': r('vendors', 'GET:print'),
  '/api/purchase-orders/[id]/email': r('vendors', 'POST:print'), // prefsperms: email the P.O. to the vendor
  '/api/expense-reports': r('vendors', 'GET POST'),
  '/api/expense-reports/[id]': r('vendors', 'GET POST:modify PATCH DELETE'), // PATCH changes, DELETE deletes / voids (gap F37-03)
  '/api/reports/1099/mapping': r('vendors', 'GET PATCH'),
  '/api/type-lists/vendor-assign': r('vendors', 'POST:modify'),
  // Enhanced receiving (team pricing): bill received items.
  '/api/receiving/open-lines': r('vendors', 'GET'),
  '/api/receiving/po/[id]': r('vendors', 'GET'),
  '/api/receiving/bill': r('vendors', 'POST'),
  // AI vendor pre-fill of expense accounts (bills / checks / expenses).
  '/api/ai/prefill': r('vendors', 'GET'),

  // ---- Banking ----
  '/api/bank-accounts': r('banking', 'GET POST'),
  '/api/bank-accounts/[id]': r('banking', 'PATCH DELETE:modify'), // DELETE unlinks an unused link (gap F38-09; Bank Accounts has no Delete right)
  '/api/bank-transactions': r('banking', 'GET'),
  '/api/bank-transactions/[id]/matches': r('banking', 'GET'),
  '/api/bank-transactions/matches': r('banking', 'GET'), // banking r5: every line's candidates in one request
  '/api/bank-transactions/bulk': r('banking', 'POST:modify'),
  '/api/bank-transactions/categorize': r('banking', 'POST'),
  '/api/bank-transactions/exclude': r('banking', 'POST:modify'),
  '/api/bank-transactions/match': r('banking', 'POST:modify'),
  '/api/bank-transactions/unmatch': r('banking', 'POST:modify'),
  '/api/ai/posts': r('banking', 'GET POST:modify'), // What the AI posted: list + Undo (= Unmatch)
  '/api/rules': r('banking', 'GET POST'),
  // bankrules: self-learning bank feed rules, suggestions with confidence, bulk accept.
  '/api/bank-rules': r('banking', 'GET POST'),
  '/api/bank-rules/[id]': r('banking', 'GET PUT DELETE'),
  '/api/bank-rules/reorder': r('banking', 'POST:modify'),
  '/api/bank-rules/test': r('banking', 'POST:view'),
  '/api/bank-rules/export': r('banking', 'GET'),
  '/api/bank-rules/import': r('banking', 'POST:modify'),
  '/api/bank-rules/offers': r('banking', 'GET POST'),
  '/api/bank-rules/run': r('banking', 'POST'),
  '/api/bank-transactions/suggestions': r('banking', 'GET'),
  '/api/bank-transactions/bulk-accept': r('banking', 'POST'),
  // AI categorization of bank feed lines (team ai): auto-apply posts through categorize.
  '/api/ai/bank-suggestions': r('banking', 'GET POST'),
  '/api/ai/categorizer': r('banking', 'GET POST:modify'),
  '/api/demo-feed': r('banking', 'POST'),
  '/api/deposits': r('banking', 'GET POST'),
  '/api/deposits/[id]': r('banking', 'GET PATCH DELETE'),
  '/api/deposits/undeposited': r('banking', 'GET'),
  '/api/expenses': r('banking', 'GET POST'),
  '/api/expenses/[id]': r('banking', 'GET PATCH DELETE'),
  '/api/expenses/[id]/print': r('banking', 'POST:print'),
  '/api/checks/pdf': r('banking', 'POST:print'),
  '/api/check-numbers/next': r('banking', 'GET'),
  // ux smartdefaults: recall a name's last transaction (+ next check number) for new forms.
  '/api/smart-defaults/bills': r('vendors', 'GET'),
  '/api/smart-defaults/expenses': r('banking', 'GET'),
  '/api/smart-defaults/sales': r('customers', 'GET'),
  // wave2 purchases: duplicate check numbers, unified print queue, printer setup, Loan Manager,
  // bank / card account currency.
  '/api/check-numbers/duplicate': r('banking', 'GET'),
  '/api/print-queue': r('banking', 'GET POST:print'),
  '/api/print-queue/paychecks': r('payroll', 'GET POST:print'),
  '/api/print-queue/refunds': r('banking', 'GET POST:print'),
  '/api/print-queue/run': r('banking', 'POST:print'), // purchbank D3: check a run before printing (paychecks also need payroll:print)
  '/api/print-queue/confirm': r('banking', 'POST:print'), // purchbank D3: "Did check(s) print OK?"
  '/api/print-queue/reprint': r('banking', 'POST:print'), // purchbank D3: put a printed check back in the queue
  '/api/checks/settings': r('banking', 'GET PUT:modify'),
  '/api/loans': r('banking', 'GET POST'),
  '/api/loans/[id]': r('banking', 'GET PATCH DELETE'),
  '/api/loans/[id]/payments': r('banking', 'POST DELETE'), // p1 fx: DELETE voids a payment + its FX entry
  '/api/loans/[id]/restore': r('banking', 'POST:delete'), // gap fix B031: undoes a Remove (DELETE /api/loans/[id]), same right
  '/api/loans/[id]/what-if': r('banking', 'POST:view'), // purchbank F1: What If Scenarios (nothing saved)
  '/api/loans/what-if': r('banking', 'POST:view'), // purchbank F1: evaluate a new loan (nothing saved)
  '/api/banking/account-currency': r('accounting', 'POST:modify'),
  '/api/registers': r('banking', 'GET'),
  '/api/registers/[accountId]': r('banking', 'GET POST DELETE'),
  '/api/registers/[accountId]/batch-edit': r('banking', 'POST:modify'),
  '/api/transactions/guardrails': kind('member', 'POST'), // read-only pre-save advisory check; service scopes per kind/area

  // ---- Sensitive accounting ----
  '/api/journal-entries': r('accounting', 'GET POST'),
  '/api/journal-entries/[id]': r('accounting', 'GET PATCH DELETE'),
  '/api/journal-entries/[id]/history': r('accounting', 'GET'),
  '/api/journal-entries/[id]/reverse': r('accounting', 'POST'),
  // wave2 foundation: Adjusting Journal Entries report data.
  '/api/journal-entries/adjusting': r('accounting', 'GET'),
  // Ctrl+Y / Ctrl+H from an open document: which journal entry it posted (same view as the entry).
  '/api/journal-entries/for-source': r('accounting', 'GET'),
  '/api/transfers': r('accounting', 'GET POST'),
  '/api/transfers/[id]': r('accounting', 'GET PATCH DELETE'), // wave2 purchases: edit / void
  '/api/reconciliations': r('accounting', 'GET POST'),
  '/api/reconciliations/[id]': r('accounting', 'GET PATCH DELETE'),
  '/api/reconciliations/[id]/clearable': r('accounting', 'GET'),
  '/api/reconciliations/[id]/pay': r('accounting', 'POST'),
  '/api/reconciliations/[id]/report': r('accounting', 'GET:print'),
  '/api/reconciliations/discrepancies': r('accounting', 'GET'),
  '/api/reconciliations/info': r('accounting', 'GET'),
  '/api/reconciliations/undo': r('accounting', 'POST:delete'),
  '/api/errors': r('accounting', 'GET POST'),
  '/api/errors/[id]/analyze': r('accounting', 'POST'),
  '/api/errors/[id]/apply': r('accounting', 'POST:modify'),
  '/api/errors/[id]/reject': r('accounting', 'POST:modify'),
  '/api/errors/[id]/dismiss': r('accounting', 'POST:modify'),
  // AI assistant (team ai): answers come from read-only report tools; proposals are journal
  // entries that post only when approved, under the approver's own permissions.
  '/api/ai/assistant': r('reports_financial', 'POST:view'),
  '/api/ai/proposals': r('accounting', 'GET'),
  '/api/ai/proposals/[id]': r('accounting', 'POST'),
  '/api/audit-trail': r('reports_financial', 'GET'),
  '/api/audit-trail/[id]': r('reports_financial', 'GET'),
  // ux/undo: Undo toasts (the service checks the permission of the record / inverse action) and
  // "Why did this number change?" on report totals and account balances.
  '/api/undo/prepare': kind('member', 'POST'),
  '/api/undo/commit': kind('member', 'POST'),
  '/api/undo/[id]': kind('member', 'POST'),
  '/api/why-changed': r('reports_financial', 'GET'),
  // wave2 accountant: Accountant Center tools.
  '/api/accountant/center': r('accounting', 'GET'),
  '/api/accountant/reclassify': r('accounting', 'GET POST:modify'),
  '/api/accountant/reclassify/undo': r('accounting', 'POST:modify'),
  '/api/accountant/reclassify/history': r('accounting', 'GET'),
  '/api/accountant/mass-cleanup': r('accounting', 'POST:modify'),
  '/api/accountant/tickmarks': r('accounting', 'GET POST:modify DELETE:modify'),
  '/api/accountant/tickmarks/bulk': r('accounting', 'POST:modify'),
  '/api/accountant/client-questions/export': r('accounting', 'POST:view'),
  '/api/accountant/client-questions/import': r('accounting', 'POST:modify'),
  '/api/accountant/client-questions/apply': r('accounting', 'POST:modify'),
  '/api/accountant/write-off': r('customers', 'GET POST'),
  '/api/accountant/batch-enter': r('accounting', 'POST'),
  '/api/accountant/batch-enter/lookups': r('accounting', 'GET:create'), // team keyboard: grid matching (same right as the POST)
  '/api/accountant/batch-void': r('accounting', 'GET POST:delete'),
  '/api/accountant/batch-void/restore': r('accounting', 'POST:create'),
  '/api/accountant/working-trial-balance': { GET: { area: 'reports_financial', action: 'view' }, ...r('accounting', 'PUT:modify POST') },
  '/api/accountant/list-changes': r('accounting', 'GET POST:modify'),
  '/api/accountant/client-data-review': r('accounting', 'GET POST:modify'),
  '/api/accountant/closing-date-exceptions': r('closing', 'GET'),
  '/api/accountant/voided-deleted': r('reports_financial', 'GET'),
  // Accountant's Copy (I1) + Period Copy (I7). Creating a copy / opening one carries every user
  // of the file, so those handlers also require a file admin (requireFileAdmin / owner-admin).
  '/api/accountant-copy': { ...r('accounting', 'GET'), ...r('file_utilities', 'POST:create') },
  '/api/accountant-copy/cancel': r('file_utilities', 'POST:modify'),
  '/api/accountant-copy/open': r('file_utilities', 'POST:create'),
  '/api/accountant-copy/changes': r('accounting', 'GET POST:create'),
  '/api/accountant-copy/changes/review': r('accounting', 'POST:view'),
  '/api/accountant-copy/changes/import': r('accounting', 'POST:modify'),
  '/api/period-copy': r('file_utilities', 'POST:create'),

  // ---- Inventory ----
  '/api/inventory': r('inventory', 'GET POST'),
  '/api/inventory/batch-count': r('inventory', 'POST:modify'),
  '/api/inventory/physical-count': r('inventory', 'POST:modify'),
  '/api/inventory/reorder': r('inventory', 'GET'),
  '/api/inventory/value-adjust': r('inventory', 'POST:modify'),
  '/api/inventory/stock-status': r('reports_inventory', 'GET'),
  '/api/inventory/worksheet': r('reports_inventory', 'GET'),
  // Wave-2 lists: Inventory Center, POs from the reorder list, stock status by vendor.
  '/api/inventory/center': r('inventory', 'GET'),
  '/api/inventory/center/[id]': r('inventory', 'GET'),
  '/api/inventory/reorder/create-po': r('vendors', 'POST'),
  '/api/inventory/stock-by-vendor': r('reports_inventory', 'GET'),
  '/api/item-receipts': r('inventory', 'GET POST'),
  '/api/item-receipts/[id]': r('inventory', 'GET POST:modify PATCH'),
  '/api/assemblies': r('inventory', 'GET PUT PATCH'),
  '/api/assemblies/build': r('inventory', 'POST'),
  '/api/assemblies/pending': r('inventory', 'GET POST'),
  '/api/assemblies/pending/[id]': r('inventory', 'POST:modify'),
  '/api/fifo': r('inventory', 'GET POST'),
  // Advanced Inventory (team inventory): sites, bins, transfers, landed cost.
  '/api/inventory-sites': r('inventory', 'GET POST'),
  '/api/inventory-sites/[id]': r('inventory', 'GET PATCH'),
  '/api/inventory-sites/adjust': r('inventory', 'POST:modify'),
  '/api/inventory-sites/bins': r('inventory', 'GET POST'),
  '/api/inventory-sites/bins/[id]': r('inventory', 'PATCH'),
  '/api/inventory-sites/reorder-points': r('inventory', 'GET PUT'),
  '/api/inventory-sites/reports': r('reports_inventory', 'GET'),
  '/api/inventory-transfers': r('inventory', 'GET POST'),
  '/api/inventory-transfers/[id]': r('inventory', 'GET POST:modify'),
  '/api/landed-cost': r('inventory', 'GET POST'),
  '/api/landed-cost/[id]': r('inventory', 'GET POST:modify'),
  '/api/landed-cost/preview': r('inventory', 'POST:view'),

  // ---- Sales tax ----
  '/api/tax-agencies': r('sales_tax', 'GET POST'),
  '/api/tax-agencies/[id]': r('sales_tax', 'PATCH DELETE:modify'), // rename (gap F49-10), delete an unused agency (F13-03; Sales Tax Items & Agencies has only Create / Modify)
  '/api/tax-rates': r('sales_tax', 'GET POST'),
  '/api/tax-rates/[id]/components': r('sales_tax', 'GET PATCH'),
  '/api/tax-rates/[id]': r('sales_tax', 'PATCH'),
  '/api/pay-liabilities/sales-tax': r('sales_tax', 'GET'),
  // p1 purchases: Pay Sales Tax is a sales_tax action (bookkeepers have it; payroll-only users don't).
  '/api/sales-tax/pay': r('sales_tax', 'GET POST'),
  '/api/sales-tax/payments': r('sales_tax', 'GET'),
  '/api/sales-tax/payments/[id]': r('sales_tax', 'GET POST:delete'),
  // wave2 accountant: sales tax liability engine, adjustments, fix incorrectly recorded tax.
  '/api/accountant/sales-tax/liability': r('sales_tax', 'GET'),
  '/api/accountant/sales-tax/revenue-summary': r('sales_tax', 'GET'),
  '/api/accountant/sales-tax/adjustments': r('sales_tax', 'POST'),
  '/api/accountant/sales-tax/fix': r('sales_tax', 'GET POST:modify'),

  // ---- Time & mileage ----
  '/api/time-entries': r('time', 'GET POST'),
  '/api/time-entries/[id]': r('time', 'PATCH DELETE'),
  '/api/mileage': r('time', 'GET POST'),
  '/api/mileage/[id]': r('time', 'PATCH DELETE'),

  // ---- Employees & payroll ----
  '/api/employees': r('payroll', 'GET POST'),
  '/api/employees/[id]': r('payroll', 'GET PATCH'),
  '/api/employees/[id]/portal-password': r('payroll', 'POST:modify DELETE:modify'),
  '/api/payroll-items': r('payroll', 'GET POST'),
  '/api/payroll-items/[id]': r('payroll', 'GET PATCH'),
  '/api/payroll': r('payroll', 'GET POST'),
  '/api/payroll/[id]': r('payroll', 'GET PATCH DELETE'),
  '/api/payroll/adjustments': r('payroll', 'GET POST'),
  '/api/payroll/adjustments/[id]': r('payroll', 'DELETE'),
  '/api/payroll/state-settings': r('payroll', 'GET POST:modify'),
  '/api/payroll/state-settings/[id]': r('payroll', 'DELETE:modify'),
  '/api/payroll/workers-comp': r('payroll', 'GET POST'),
  '/api/payroll/workers-comp/[id]': r('payroll', 'PATCH'),
  '/api/payroll/state-wage-worksheet': r('reports_payroll', 'GET'),
  '/api/payroll/accruals': r('payroll', 'GET PUT'),
  '/api/payroll/calc': r('payroll', 'POST:view'),
  '/api/payroll/state-tax': r('payroll', 'POST:view'),
  '/api/payroll/pay-runs': r('payroll', 'GET POST'),
  '/api/payroll/paystub': r('payroll', 'GET:print'),
  '/api/payroll/unpaid-time': r('payroll', 'GET'),
  '/api/pay-liabilities': r('payroll', 'GET POST'),
  '/api/pay-liabilities/by-item': r('payroll', 'GET POST'),
  '/api/pay-liabilities/checks': r('payroll', 'GET'),
  '/api/pay-liabilities/checks/[id]': r('payroll', 'POST:delete'),
  '/api/payroll/940': r('reports_payroll', 'GET'),
  '/api/payroll/941': r('reports_payroll', 'GET'),
  '/api/payroll/reports': r('reports_payroll', 'GET'),
  '/api/payroll/w2': r('reports_payroll', 'GET'),
  '/api/payroll/w3': r('reports_payroll', 'GET'),

  // ---- Reports ----
  '/api/report-builder': r('reports_financial', 'POST:view'),
  '/api/reports/balance-sheet': r('reports_financial', 'GET'),
  '/api/reports/balance-sheet-cash': r('reports_financial', 'GET'),
  '/api/reports/balance-sheet-classified': r('reports_financial', 'GET'),
  '/api/reports/budget-vs-actual': r('reports_financial', 'GET'),
  '/api/reports/budget-vs-actual-class': r('reports_financial', 'GET'),
  '/api/reports/cash-flow': r('reports_financial', 'GET'),
  '/api/reports/check-detail': r('reports_financial', 'GET'),
  '/api/reports/consolidated': r('reports_financial', 'GET'),
  '/api/reports/deposit-detail': r('reports_financial', 'GET'),
  '/api/reports/general-ledger': r('reports_financial', 'GET'),
  '/api/reports/missing-checks': r('reports_financial', 'GET'),
  '/api/reports/pl-by-class': r('reports_financial', 'GET'),
  '/api/reports/pl-comparative': r('reports_financial', 'GET'),
  '/api/reports/pl-monthly': r('reports_financial', 'GET'),
  '/api/reports/pl-percent': r('reports_financial', 'GET'),
  '/api/reports/profit-loss': r('reports_financial', 'GET'),
  '/api/reports/profit-loss-cash': r('reports_financial', 'GET'),
  '/api/reports/transaction-detail': r('reports_financial', 'GET'),
  '/api/reports/trial-balance': r('reports_financial', 'GET'),
  '/api/reports/variance-diff': r('reports_financial', 'GET'),
  '/api/reports/month-end-pack': r('reports_financial', 'POST:print'),
  // wave2 reports: one route serves every standard report; runStandardReport checks the
  // report's own area (financial / sales / purchases / time). Graphs check per graph kind.
  '/api/reports/std/[report]': kind('member', 'GET'),
  // reportexplain: number explanations / drill-down and the one-line summary; the services
  // check each report's own area (view) via prepareStandardReport, like /api/reports/std.
  '/api/reports/drilldown/[report]': kind('member', 'GET'),
  '/api/reports/summary/[report]': kind('member', 'GET'),
  '/api/reports/graphs': kind('member', 'GET'),
  '/api/reports/filter-options': kind('member', 'GET'), // names only; service requires a report area
  '/api/reports/pivot': r('reports_financial', 'GET'),
  '/api/find': r('reports_financial', 'GET'),
  '/api/reports/ar-aging': r('reports_sales', 'GET'),
  '/api/reports/ar-aging-detail': r('reports_sales', 'GET'),
  '/api/reports/collections': r('reports_sales', 'GET'),
  '/api/reports/commissions': r('reports_sales', 'GET'),
  '/api/reports/customer-statement': r('reports_sales', 'GET'),
  '/api/reports/customer-statement/pdf': r('reports_sales', 'GET:print'),
  '/api/reports/open-invoices': r('reports_sales', 'GET'),
  '/api/reports/sales-by-customer': r('reports_sales', 'GET'),
  '/api/reports/sales-by-item': r('reports_sales', 'GET'),
  '/api/reports/sales-tax-by-agency': r('sales_tax', 'GET'),
  '/api/reports/ap-aging': r('reports_purchases', 'GET'),
  '/api/reports/ap-aging-detail': r('reports_purchases', 'GET'),
  '/api/reports/purchases-by-item': r('reports_purchases', 'GET'),
  '/api/reports/purchases-by-vendor': r('reports_purchases', 'GET'),
  '/api/reports/1099': r('reports_purchases', 'GET'),
  '/api/reports/1099-pdf': r('reports_purchases', 'GET:print'),
  '/api/reports/1099-xml': r('reports_purchases', 'GET:print'),
  '/api/reports/inventory-valuation': r('reports_inventory', 'GET'),
  '/api/reports/inventory-valuation/detail': r('reports_inventory', 'GET'),
  // team home: "Needs attention" inbox. The list/count/snooze are per person (the service only
  // returns items the member's roles can act on); the actions keep their own areas.
  '/api/attention': kind('member', 'GET'),
  '/api/attention/count': kind('member', 'GET'),
  '/api/attention/missing-recurring': kind('member', 'GET'),
  '/api/attention/state': kind('member', 'POST'),
  '/api/attention/invoice-reminder': r('customers', 'POST:print'), // like /api/invoices/[id]/email
  '/api/attention/backup': r('file_utilities', 'POST:create'), // + file Admin (service), like /api/backup
  // Sandbox mode ("Try it on a copy", lib/services/sandbox.ts): copying / switching the whole file
  // is a file utility (the service also requires an Admin of every company); leaving is checked
  // against the REAL file's admins by the service, so it is open to any member of the copy; the
  // banner flag is public so it shows on the sign-in page of a sandbox too.
  '/api/sandbox': r('file_utilities', 'GET POST'),
  '/api/sandbox/status': kind('public', 'GET'),
  '/api/sandbox/discard': kind('member', 'POST'),
  '/api/sandbox/keep': kind('member', 'POST'),
  '/api/sandbox/leftovers/[id]': r('file_utilities', 'POST:create DELETE'),
  // feature round (accountant): System Accounts by role (choosing one is a company setting).
  '/api/account-roles': { ...r('accounting', 'GET'), ...r('company', 'PATCH:modify') },
};

const ANY_REPORT: Area[] = [
  'reports_financial',
  'reports_sales',
  'reports_purchases',
  'reports_payroll',
  'reports_inventory',
];

/**
 * Page (navigation) prefixes → the area whose 'view' they need (an array = any of them). Used to
 * (a) hide sidebar entries the user can't use (cosmetic) and (b) gate server-rendered pages
 * through getServerContext. Longest prefix wins; paths not listed are open to every member
 * (their data still flows through the API map above).
 */
export const PAGE_AREAS: Record<string, Area | Area[]> = {
  '/invoices': 'customers',
  '/sales-receipts': 'customers',
  '/estimates': 'customers',
  '/estimates-followup': 'customers',
  '/sales-orders': 'customers',
  '/payments': 'customers',
  '/credit-memos': 'customers',
  '/customers': 'customers',
  '/finance-charges': 'customers',
  '/income-tracker': 'customers',
  '/collections-center': 'customers',
  '/customer-pricing': 'customers',
  '/jobs': 'customers',
  '/items': 'lists',
  '/sales-reps': 'lists',
  '/tracking': 'lists',
  '/recurring': 'lists',
  '/attachments': 'lists',
  '/receipts': 'lists', // receipt capture (the phone page /m/receipt/<token> has no session)
  '/letters': 'lists',
  '/leads': 'customers',
  '/templates': 'company',
  '/merge': 'lists',
  '/fixed-assets': 'lists',
  '/lists': 'lists',
  '/lists/cleanup': 'file_utilities',
  '/inventory-center': 'inventory',
  '/currencies': 'lists',
  '/purchase-orders': 'vendors',
  '/item-receipts': 'inventory',
  '/bills': 'vendors',
  '/pay-bills': 'vendors',
  '/vendor-credits': 'vendors',
  '/vendors': 'vendors',
  '/expense-reports': 'vendors',
  '/expenses': 'banking',
  '/print-checks': 'banking',
  '/loans': 'banking', // wave2 purchases: Loan Manager
  '/banking': 'banking',
  '/registers': 'banking',
  '/bank-feeds': 'banking',
  '/bank-review': 'banking',
  '/ai-posts': 'banking',
  '/bank-rules': 'banking',
  '/deposits': 'banking',
  '/transactions': 'banking',
  '/reconcile': 'accounting',
  '/transfers': 'accounting',
  '/journal': 'accounting',
  '/accounts': 'lists',
  '/errors': 'accounting',
  '/pay-liabilities': 'payroll',
  '/employees': 'payroll',
  '/pay-runs': 'payroll',
  '/pay-stubs': 'payroll',
  '/payroll-forms': 'reports_payroll',
  '/payroll-forms/reports': 'reports_payroll',
  '/employees/setup': 'payroll',
  '/payroll-tax': 'payroll',
  '/sales-tax-components': 'sales_tax',
  '/sales-tax': 'sales_tax', // p1 purchases: Pay Sales Tax
  '/fiscal-periods': 'closing',
  '/year-end': 'closing',
  '/month-end': 'accounting', // month-end close wizard
  '/budgets': 'company',
  '/settings': 'company',
  '/doc-numbers': 'company', // wave2 foundation: starting document numbers
  '/time-tracking': 'time',
  '/mileage': 'time',
  '/assemblies': 'inventory',
  '/inventory-ops': 'inventory',
  '/fifo': 'inventory',
  '/inventory-sites': 'inventory',
  '/inventory-transfers': 'inventory',
  '/landed-cost': 'inventory',
  '/advanced-pricing': 'lists',
  '/so-fulfillment': 'customers',
  '/receive-bill': 'vendors',
  '/ai-settings': 'company',
  '/privacy': 'company',
  '/transaction-log': 'reports_financial',
  '/audit-trail': 'reports_financial',
  // wave2 accountant
  '/accountant': 'accounting',
  '/accountant/client-questions': 'accounting',
  '/accountant/write-off': 'customers',
  '/accountant/working-trial-balance': 'reports_financial',
  '/accountant/fix-sales-tax': 'sales_tax',
  '/accountant/sales-tax-adjustment': 'sales_tax',
  '/accountant/accountants-copy': 'accounting',
  '/accountant/period-copy': 'file_utilities',
  '/integrity': 'file_utilities',
  '/backup': 'file_utilities',
  '/qb-import': 'file_utilities',
  '/users': 'users',
  '/reports': ANY_REPORT, // the Report Center lists whatever the user may run
  '/reports/builder': 'reports_financial',
  '/reports/balance-sheet': 'reports_financial',
  '/reports/balance-sheet-cash': 'reports_financial',
  '/reports/balance-sheet-classified': 'reports_financial',
  '/reports/cash-flow': 'reports_financial',
  '/reports/check-detail': 'reports_financial',
  '/reports/consolidated': 'reports_financial',
  '/reports/deposit-detail': 'reports_financial',
  '/reports/general-ledger': 'reports_financial',
  '/reports/missing-checks': 'reports_financial',
  '/reports/pl-by-class': 'reports_financial',
  '/reports/pl-comparative': 'reports_financial',
  '/reports/pl-monthly': 'reports_financial',
  '/reports/pl-percent': 'reports_financial',
  '/reports/profit-loss': 'reports_financial',
  '/reports/profit-loss-cash': 'reports_financial',
  '/reports/transaction-detail': 'reports_financial',
  '/reports/trial-balance': 'reports_financial',
  '/reports/sales-by-rep': 'reports_sales',
  '/reports/statements': ['reports_sales', 'customers'], // printing statements is a Customers activity (F31-07)
  '/reports/ar-aging': 'reports_sales',
  '/reports/ar-aging-detail': 'reports_sales',
  '/reports/collections': 'reports_sales',
  '/reports/open-invoices': 'reports_sales',
  '/reports/sales-by-customer': 'reports_sales',
  '/reports/sales-by-item': 'reports_sales',
  '/reports/ap-aging': 'reports_purchases',
  '/reports/ap-aging-detail': 'reports_purchases',
  '/reports/purchases-by-item': 'reports_purchases',
  '/reports/purchases-by-vendor': 'reports_purchases',
  '/reports/1099': 'reports_purchases',
  '/reports/1099-efile': 'reports_purchases',
  '/reports/payroll-summary': 'reports_payroll',
  '/reports/inventory-valuation': 'reports_inventory',
  '/reports/inventory-sites': 'reports_inventory',
  '/reports/sales-tax': 'sales_tax',
  '/reports/closing-date-exceptions': 'closing',
  '/reports/voided-deleted': 'reports_financial',
  '/reports/reconciliation': 'accounting',
  // The saved report card of a QuickBooks conversion (Conversion Assistant): part of the import.
  '/reports/conversion-report-card': 'file_utilities',
  // wave2 reports. The standard report viewer, memorized reports and graphs host reports from
  // several areas; their APIs check each report's own area (runStandardReport / graph kind).
  // reports: the std viewer also hosts the Sales Tax and Closing Date Exception reports.
  '/reports/std': [...ANY_REPORT, 'time', 'sales_tax', 'closing'],
  '/reports/commented': [...ANY_REPORT, 'time', 'sales_tax', 'closing'],
  // QuickZoom to the source form: the form page then checks its own area.
  '/reports/open': [
    ...ANY_REPORT,
    'banking',
    'accounting',
    'customers',
    'vendors',
    'inventory',
    'payroll',
    'time',
    'sales_tax',
    'closing',
  ],
  '/reports/drilldown': ANY_REPORT, // reportexplain: QuickZoom list; the API checks the report's area
  '/reports/memorized': ANY_REPORT,
  '/reports/graphs': ['reports_financial', 'reports_sales', 'reports_purchases'],
  '/reports/pivot': 'reports_financial',
  '/reports/schedules': 'file_utilities',
  '/find': 'reports_financial',
  '/sandbox': 'file_utilities', // Try it on a copy
  '/system-accounts': 'accounting', // feature round (accountant): Company > System Accounts
};

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** Convert an app/api file path (…/app/api/x/[id]/route.ts) to its route pattern (/api/x/[id]). */
export function routePatternFromFile(relPath: string): string {
  const norm = relPath.replace(/\\/g, '/');
  const idx = norm.indexOf('app/api/');
  const tail = norm.slice(idx + 'app/'.length).replace(/\/route\.(ts|tsx|js)$/, '');
  // Drop route groups "(group)" — they don't appear in URLs.
  return '/' + tail.split('/').filter((s) => !/^\(.*\)$/.test(s)).join('/');
}

const isDynamic = (seg: string) => seg.startsWith('[') && seg.endsWith(']');
const isCatchAll = (seg: string) => seg.startsWith('[...') || seg.startsWith('[[...');

/**
 * Find the route pattern matching a concrete pathname. Static segments beat dynamic ones at the
 * same position (Next.js precedence), so /api/estimates/expire never matches /api/estimates/[id].
 */
export function matchRoutePattern(
  pathname: string,
  patterns: Iterable<string> = Object.keys(API_ROUTE_PERMISSIONS),
): string | null {
  const segs = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  let best: { pattern: string; score: number[] } | null = null;
  for (const pattern of patterns) {
    const psegs = pattern.split('/').filter(Boolean);
    const score: number[] = [];
    let ok = true;
    for (let i = 0; i < psegs.length; i++) {
      const p = psegs[i];
      if (isCatchAll(p)) {
        if (i >= segs.length && !p.startsWith('[[')) ok = false;
        score.push(0);
        i = psegs.length; // consumes the rest
        break;
      }
      if (i >= segs.length) {
        ok = false;
        break;
      }
      if (isDynamic(p)) score.push(1);
      else if (p === segs[i]) score.push(2);
      else {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const hasCatchAll = psegs.some(isCatchAll);
    if (!hasCatchAll && psegs.length !== segs.length) continue;
    if (!best || compareScore(score, best.score) > 0) best = { pattern, score };
  }
  return best?.pattern ?? null;
}

function compareScore(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The rule for a concrete API request, or null when the path/method is unmapped (callers must
 * treat null as DENY).
 */
export function apiRuleFor(pathname: string, method: string): RouteRule | null {
  const pattern = matchRoutePattern(pathname);
  if (!pattern) return null;
  const m = method.toUpperCase() as HttpMethod;
  // HEAD is answered by GET handlers.
  const rules = API_ROUTE_PERMISSIONS[pattern];
  return rules[m] ?? (m === ('HEAD' as HttpMethod) ? (rules.GET ?? null) : null);
}

/**
 * prefsperms (QB Enterprise activities): the ACTIVITY of the rule's area a concrete API request
 * needs (lib/permissions/routeActivities.ts), or null for non-area rules and unmapped routes —
 * enforce.ts then checks the whole area.
 */
export function apiActivityFor(pathname: string, method: string): ActivityKey | null {
  const rule = apiRuleFor(pathname, method);
  if (!rule || typeof rule !== 'object') return null;
  const pattern = matchRoutePattern(pathname)!;
  const m = method.toUpperCase();
  return activityForRoute(pattern, m === 'HEAD' ? 'GET' : m, rule.area, pathname);
}

/**
 * The areas a page path needs 'view' of (ANY one suffices), or null when the page is open to
 * every member.
 */
export function pageAreasFor(pathname: string): Area[] | null {
  let best: string | null = null;
  for (const prefix of Object.keys(PAGE_AREAS)) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) {
      if (!best || prefix.length > best.length) best = prefix;
    }
  }
  if (!best) return null;
  const v = PAGE_AREAS[best];
  return Array.isArray(v) ? v : [v];
}

/**
 * What a page needs (prefsperms): View of one of these ACTIVITIES when
 * lib/permissions/routeActivities.ts maps the page at least as precisely as PAGE_AREAS does,
 * else View of one of the AREAS; null when the page is open to every member.
 */
export function pageAccessFor(
  pathname: string,
): { activities: ActivityKey[]; areas: Area[] } | { activities: null; areas: Area[] } | null {
  const areas = pageAreasFor(pathname);
  const activities = pageActivitiesFor(pathname);
  if (!areas && !activities) return null;
  if (activities && (!areas || prefixLength(pathname, Object.keys(PAGE_AREAS)) <= prefixLengthOfActivities(pathname))) {
    return { activities, areas: areas ?? [] };
  }
  return { activities: null, areas: areas ?? [] };
}

function prefixLength(pathname: string, prefixes: string[]): number {
  let best = -1;
  for (const p of prefixes) if ((pathname === p || pathname.startsWith(p + '/')) && p.length > best) best = p.length;
  return best;
}

function prefixLengthOfActivities(pathname: string): number {
  return prefixLength(pathname, Object.keys(PAGE_ACTIVITY_PREFIXES));
}
