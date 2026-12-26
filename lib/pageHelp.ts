/**
 * "What is this page?" help (p1 ux): one or two plain-language sentences about each everyday
 * screen plus what to do first. The app shell shows it with the <Help page=…> bubble next to
 * the page, so every screen reachable from Simple mode and every Sales / Purchases / Banking
 * form explains itself. Where QuickBooks uses a different name, `qb` keeps it for reference.
 *
 * Pure data (no JSX) so tests can check coverage against the menus.
 */
import { CATALOG_BY_KEY, type CatalogEntry } from '@/lib/reports/catalog';

export interface PageHelpEntry {
  /** Page name as people know it. */
  title: string;
  /** What the page is for (one or two sentences, no jargon). */
  what: string;
  /** What to do first. */
  first: string;
  /** QuickBooks name, when different from the title. */
  qb?: string;
  /**
   * A few more short points, for the screens two sentences cannot explain (the agent screens).
   * The F1 window (components/ShortcutsHelp.tsx) lists them below `what` and `first`, the bubble's
   * "More about …" opens it there (components/Help.tsx), and the generated guide lists them with
   * the screen (lib/kb/render.ts). The bubble itself shows `what` and `first` only, so whatever a
   * person must know goes in those two; these points only add detail.
   */
  more?: string[];
}

export const PAGE_HELP: Record<string, PageHelpEntry> = {
  // ---- Home / everyday ----
  '/dashboard': {
    title: 'Home',
    what: 'Your starting point: "Needs attention" lists what is waiting on you, most urgent first; "Overview" shows how money moves, and you click any step to do it.',
    first: 'Work down Needs attention, or on Overview pick a task such as Create Invoices or Pay Bills.',
    qb: 'Home page',
  },
  '/attention': {
    title: 'Needs attention',
    what: 'Everything waiting on you, most urgent first: bank transactions to sort, late customers, bills due, reconciling, payroll taxes, to-dos and backups.',
    first: 'Use the button on each line (Sort it, Send reminder, Pay, Done). Not now? Choose Later to snooze or dismiss it.',
    qb: 'Company Snapshot / Reminders',
  },
  // Agent full access (plan §7): the approval center, on the menu while the company has an agent.
  // The Agents tab of Users & Roles has its own entry in TAB_HELP below. What a person must know
  // (on its own vs asks, approve once or standing permission, pausing one or all, the record) is in
  // `what` and `first`, the part every help screen shows. Every approver reads it, and not every
  // approver may pause: pausing one agent (Pause this agent) or taking back standing permission
  // (Revoke) is for whoever may change Users & Roles > Users, and Pause all agents for an Admin
  // (canPauseAll; lib/services/agentPolicies.ts). Only what an agent's settings say to ask about
  // comes here: work set to Never is refused without asking. "The books changed" is the stale mark
  // (plan 7.4): a record the request reads or changes was changed since it was asked; numbers and
  // records the run would make for itself do not count. A reveal (D6) is in the Audit Trail as
  // "revealed … to agent …, approved by …".
  '/agent-requests': {
    title: 'Agent requests',
    what: 'On its own an agent does only what its settings allow, usually looking and drafting; what it must ask for waits here, showing the change. The Audit Trail and Agent Activity report keep the record.',
    first: 'Approve once, Approve similar… (standing permission) or Deny. Whoever manages users can pause an agent; an Admin can pause all.',
    more: [
      'Usually an agent looks and prepares drafts by itself and asks before it enters, changes, deletes, emails or prints anything. Work set to Never is refused without asking.',
      'Approve similar… lets the agent do requests like this one by itself, within limits you tick, until the end of the day at most (30 minutes for emails and printing).',
      'Deleting, closed periods, settings, users, the company file and passwords are always asked one request at a time. Some requests need an Admin, a second person or a password.',
      '"The books changed since the agent asked" means a record the request uses was changed since. It shows what would happen now: approve again only if that is still right.',
      'An agent sees full Social Security or account numbers only through a request a person approves. The Audit Trail says which kinds were shown, to which agent and who approved it.',
      'Whoever manages users can pause an agent or Revoke standing permission in Users & Roles > Agents. Everything is kept in the Audit Trail and Reports > Accountant & Taxes > Agent Activity.',
    ],
  },
  '/todos': {
    title: 'To Do list',
    what: 'Calls, emails, meetings and tasks you want to remember, optionally about a customer, vendor, employee or lead. They also show on the Calendar and in Reminders.',
    first: 'Click "New to-do", describe it and pick a due date.',
    qb: 'To Do List',
  },
  '/calendar': {
    title: 'Calendar',
    what: 'A day, week or month view of entries, due dates (invoices, bills) and to-dos, with an Upcoming & Past Due list.',
    first: 'Click a day to see or add what is on it. Preferences > Calendar sets the starting view and how far the list looks.',
  },
  '/reminders': {
    title: 'Reminders',
    what: 'Everything that needs attention: overdue invoices, bills to pay, checks to print, money to deposit and to-dos.',
    first: 'Click a line to go straight to the screen that handles it.',
  },
  // Gap audit F48-12: menu screens that had no "What is this page?" help.
  '/letters': {
    title: 'Letters & Labels',
    what: 'Print letters, mailing labels and envelopes for customers, vendors, employees or leads, such as a collection letter to customers who are overdue.',
    first: 'Tick who to write to, pick a letter and click Preview, then "Print letters" (or print labels or envelopes).',
    qb: 'Prepare Letters with Envelopes',
  },
  '/attachments': {
    title: 'Attached documents',
    what: 'Every document kept in this company: receipts, bills and other files. New files wait in the Inbox until you file them to an invoice, bill, customer or other record.',
    first: 'Drag files onto the Inbox (or click "Browse files"), then pick a record for each and click File.',
    qb: 'Doc Center',
  },
  '/mileage': {
    title: 'Mileage',
    what: 'A log of business trips and the mileage deduction they add up to, at the IRS business rate unless you type your own. Logging a trip does not change your books.',
    first: 'Click "Log Miles" and enter the date and miles. Tick "Billable to customer" to bill the trip on their next invoice.',
    qb: 'Enter Vehicle Mileage',
  },
  '/fixed-assets': {
    title: 'Fixed Assets',
    what: 'Equipment, vehicles and other things the business owns for more than a year, with their cost and straight-line depreciation. Posting depreciation records it in your books.',
    first: 'Click "Add Asset" and enter its cost, salvage value, useful life and in-service date. Each period, click Depreciate.',
    qb: 'Fixed Asset Item List',
  },
  '/errors': {
    title: 'Error Review',
    what: 'Checks your journal for unbalanced entries, duplicates, missing fields and unusual amounts, and suggests a correction for each issue it finds.',
    first: 'Click "Run Checks", then Analyze an issue: approve or reject the suggestion, or click "Not a problem".',
  },
  '/tracking': {
    title: 'Classes & locations',
    what: 'Tags such as a department or a store that you put on transactions, so reports can be split by them. They do not change any account balance.',
    first: 'Click "Add Class" or "Add Location" for each one, then pick it when you enter transactions.',
    qb: 'Class List',
  },
  // ---- Customers / Sales ----
  '/invoices': {
    title: 'Invoices',
    what: 'Bill a customer who will pay you later. Saving an invoice records the sale and what the customer owes you.',
    first: 'Click "New Invoice", pick the customer, add what you sold and save. "Save & Print" also opens it as a PDF to print.',
    qb: 'Create Invoices',
  },
  '/invoices/batch': {
    title: 'Invoice many customers',
    what: 'Send the same charge (for example a monthly fee) to a group of customers in one go.',
    first: 'Pick the customers (or a saved Billing Group), add the items once, then create the invoices.',
    qb: 'Batch Invoicing',
  },
  // Gap audit F21-04: these screens showed their parent's help (Invoices, Employees, Receipts,
  // the Report Center). Screens opened only from another screen are in SUB_PAGE_HELP below.
  '/invoices/send-forms': {
    title: 'Print & Send Forms',
    what: 'Sales forms marked "To be emailed" or "To be printed" wait here to go out together. You can also email one customer statement.',
    first: 'Choose To be emailed or To be printed, tick the forms, then click Send selected or Print selected.',
    qb: 'Print Forms / Send Forms',
  },
  '/payments': {
    title: 'Receive Payments',
    what: 'Record money a customer paid you against their invoices, so their balance goes down.',
    first: 'Pick the customer, enter the amount, and tick the invoices it pays.',
    qb: 'Receive Payments',
  },
  '/customers': {
    title: 'Customers',
    what: 'Everyone you sell to, with their contact details, balance owed and history.',
    first: 'Click "Add Customer" to add one, or click a name to see what they owe.',
    qb: 'Customer Center',
  },
  '/sales-receipts': {
    title: 'Sales Receipts',
    what: 'Record a sale that was paid on the spot (cash, card or check), so no invoice is needed.',
    first: 'Click "New Sales Receipt", pick the customer, add what you sold and how they paid.',
    qb: 'Enter Sales Receipts',
  },
  '/estimates': {
    title: 'Estimates',
    what: 'A price quote for a customer. It does not change your books until you turn it into an invoice.',
    first: 'Click "New Estimate", add the work or items, then send it to the customer.',
    qb: 'Create Estimates',
  },
  // Gap audit F36-09: two Customers menu screens that had no "What is this page?" help.
  '/estimates-followup': {
    title: 'Estimate Follow-up',
    what: 'Estimates that expire within 7 or 30 days, and the other quotes still waiting for an answer, so you can chase them in time.',
    first: 'Click an estimate number to open it. "Expire Overdue Now" marks quotes past their expiration date as expired.',
    qb: 'Estimates follow-up',
  },
  '/jobs': {
    title: 'Jobs',
    what: 'Projects you do for a customer. Each job adds up what its sales earned and its bills and checks cost, so you see its profit against its budget.',
    first: 'Click "New Job", name it and pick the customer. Click a job to see its Job P&L.',
    qb: 'Customer:Job',
  },
  '/sales-orders': {
    title: 'Sales Orders',
    what: 'Track an order a customer placed that you will deliver and invoice later. It does not change your books by itself.',
    first: 'Click "New Sales Order", add the items, and invoice it when you ship.',
    qb: 'Create Sales Orders',
  },
  '/so-fulfillment': {
    title: 'Sales order fulfillment',
    what: 'See which open sales orders you can ship now with the stock on hand.',
    first: 'Tick the orders to fill, then print pick lists or create the invoices.',
    qb: 'Sales Order Fulfillment Worksheet',
  },
  '/credit-memos': {
    title: 'Credit Memos',
    what: 'Give a customer a credit (for a return or a mistake) that lowers what they owe, or refund them.',
    first: 'Click "New Credit Memo", pick the customer and add what you are crediting. Prices follow the price level set on the customer.',
    qb: 'Create Credit Memos/Refunds',
  },
  '/leads': {
    title: 'Leads',
    what: 'People who might become customers. Track calls and to-dos, then turn a lead into a customer in one click.',
    first: 'Add a lead, then add a to-do to follow up.',
    qb: 'Lead Center',
  },
  '/finance-charges': {
    title: 'Late-payment charges',
    what: 'Add interest or a late fee to customers whose invoices are overdue.',
    first: 'Check the rate and grace period, review the list, then assess the charges you want.',
    qb: 'Assess Finance Charges',
  },
  '/income-tracker': {
    title: 'Money coming in',
    what: 'One view of estimates, unbilled orders, unbilled time and costs, open and overdue invoices, and money paid in the last 30 days.',
    first: 'Click a coloured bar to see those transactions; use a row’s action to receive a payment or bill time and costs.',
    qb: 'Income Tracker',
  },
  '/collections-center': {
    title: 'Collect overdue payments',
    what: 'Customers who are late paying, with how much and how late, so you can follow up.',
    first: 'On a customer, log a call, email the overdue invoices or a statement, print a collection letter, or receive a payment.',
    qb: 'Collections Center',
  },
  '/sales-reps': {
    title: 'Sales Reps',
    what: 'The people credited with sales, so reports can show sales by rep.',
    first: 'Add each rep once, then pick them on invoices.',
  },
  '/advanced-pricing': {
    title: 'Pricing rules',
    what: 'Automatic price changes, for example 10% off for a customer group or a sale price for a date range.',
    first: 'Click "New rule", choose who and what it applies to, and the price change.',
    qb: 'Advanced Pricing',
  },
  '/items': {
    title: 'Items',
    what: 'The products and services you buy and sell. Each item knows its price and which account it goes to.',
    first: 'Click "Add Item" and add the things you sell most.',
    qb: 'Item List',
  },
  // ---- Vendors / Purchases ----
  '/bills': {
    title: 'Enter Bills',
    what: 'Record a bill you received and will pay later, so you know what you owe each vendor.',
    first: 'Click "New Bill" and pick the vendor, amount and account, or drag the bill (PDF or photo) onto it to fill it in.',
    qb: 'Enter Bills',
  },
  '/pay-bills': {
    title: 'Pay Bills',
    what: 'Pay the bills you already entered. Each payment lowers what you owe the vendor.',
    first: 'Pick a vendor, or All vendors for one payment per vendor; tick the bills, choose the bank account and date, then pay.',
    qb: 'Pay Bills',
  },
  '/vendors': {
    title: 'Vendors',
    what: 'Everyone you buy from, with their details, balance you owe and history.',
    first: 'Click "Add Vendor" to add one, or click a name to see open bills.',
    qb: 'Vendor Center',
  },
  '/purchase-orders': {
    title: 'Purchase Orders',
    what: 'An order you send a vendor. It does not change your books until the items arrive or the bill comes.',
    first: 'Click "New PO", pick the vendor and the items you are ordering.',
    qb: 'Create Purchase Orders',
  },
  '/item-receipts': {
    title: 'Receive Items',
    what: 'Record items that arrived before the bill, so your stock is right.',
    first: 'Pick the vendor and the purchase order, then enter what arrived.',
    qb: 'Receive Items',
  },
  '/receive-bill': {
    title: 'Bill for received items',
    what: 'When the bill comes for items you already received, turn that receipt into a bill.',
    first: 'Pick the vendor and the item receipt, check the amounts and save.',
    qb: 'Enter Bill for Received Items',
  },
  '/expenses': {
    title: 'Write Checks',
    what: 'Record money you paid right away by check, debit card or cash, and what it was for.',
    first: 'Fill in the form at the top: the bank account, the payee (a vendor or an Other Name) and the expense, then click "Save Check".',
    qb: 'Write Checks',
  },
  '/receipts': {
    title: 'Receipts',
    what: 'Photos and PDFs of receipts waiting to be entered. Ironbooks reads them on this computer and fills in a new expense or bill for you to check.',
    first: 'Drag a receipt anywhere in the app, or click Add receipts or Send from your phone.',
  },
  '/receipts/phone': {
    title: 'Send receipts from your phone',
    what: 'A short-lived link that lets your phone send receipt photos straight to this computer over your private network, not through a cloud service.',
    first: 'Click "Make a phone link", scan the code with your phone’s camera, then photograph each receipt and tap Send.',
  },
  '/vendor-credits': {
    title: 'Vendor Credits',
    what: 'A credit from a vendor (for a return or overcharge) that lowers what you owe them.',
    first: 'Click "New Vendor Credit", pick the vendor and the amount; use it when you pay bills.',
    qb: 'Enter Credit from Vendor',
  },
  '/expense-reports': {
    title: 'Expense Reports',
    what: 'Pay an employee back for money they spent for the business. Reimburse posts it from a bank account; Edit or Delete fixes an unpaid report, and Void takes back a payment.',
    first: 'Click "New Report", pick the employee and add a line for each expense. Then Submit it, and Reimburse to pay.',
    qb: 'Expense Reports',
  },
  '/print-checks': {
    title: 'Print Checks',
    what: 'Print the checks you saved with "Print later" or "To be printed" on your check stock.',
    first: 'Pick the bank account and starting check number, then print. Answer "Did check(s) print OK?" to record check numbers.',
  },
  '/sales-tax': {
    title: 'Pay Sales Tax',
    what: 'See the sales tax you collected and owe each tax agency, and pay it.',
    first: 'Pick the bank account and the "Show sales tax due through" date, tick the agencies to pay, then pay.',
    qb: 'Pay Sales Tax',
  },
  '/sales-tax-components': {
    title: 'Sales Tax Items',
    what: 'The sales tax rates you charge and the tax agency each one is paid to. Inactive items stay on old sales but are not offered on new ones.',
    first: 'Click "New sales tax item", give it a name and a rate, and pick (or add) its tax agency.',
    qb: 'Sales Tax Items (Item List)',
  },
  '/onboarding': {
    title: 'Setup Interview',
    what: 'Answer a few questions about your company and the app turns on only the features you use.',
    first: 'Fill in your company details, pick your tax form, then choose the features. You can skip any time.',
    qb: 'EasyStep Interview',
  },
  // ---- Banking ----
  '/banking': {
    title: 'Bank accounts',
    what: 'Your bank and credit card accounts with their balances.',
    first: 'Click an account to see its transactions, or add a new account.',
    qb: 'Banking',
  },
  '/registers': {
    title: 'Registers',
    what: 'Every transaction in one account, like a checkbook, with a running balance.',
    first: 'Pick an account to open its register.',
    qb: 'Use Register',
    more: [
      'Inside a register, turn on Edit inline (or press E) to batch-edit numbers, payees, offset accounts, classes and memos across open rows.',
      'Use Split Template to apply saved percentage or fixed-amount splits with penny-exact rounding, or drag a PDF or image onto any row to attach it directly.',
    ],
  },
  '/bank-feeds': {
    title: 'Bank Feeds / Import',
    what: 'Bring in transactions from statement files your bank gives you, so you do not type them.',
    first: 'Import the file from your bank, then review each line.',
    qb: 'Bank Feeds',
  },
  '/bank-review': {
    title: 'Review bank transactions',
    what: 'Match each imported bank line to a transaction you entered, or add it.',
    first: 'Work down the list: confirm the suggested match or choose a category.',
    qb: 'Bank Feeds Center',
  },
  '/bank-rules': {
    title: 'Bank rules',
    what: 'Rules tell the app which account to use for bank lines that look alike, such as every SHELL OIL charge going to Fuel. It also offers rules when you repeat a choice.',
    first: 'Click "New rule", say what the bank line contains and which account it goes to, then test it.',
    qb: 'Bank Feeds Rules',
  },
  '/deposits': {
    title: 'Make Deposits',
    what: 'Group customer payments you took to the bank into one deposit, so it matches your bank statement.',
    first: 'Tick the payments you deposited, choose the bank account and save.',
    qb: 'Make Deposits',
  },
  '/month-end': {
    title: 'Close the month',
    what: 'A guided checklist for the end of each month: reconcile, tidy up, review balances, then lock the books.',
    first: 'Pick the month, work through each step, then close the books and download the report pack.',
    qb: 'Month-End Close / Set Closing Date',
    more: [
      'Click "Download Executive PDF Pack" for a branded cover page, executive KPI summary, P&L, Balance Sheet, Cash Flows, A/R & A/P Aging, and Reconciliation Summary in one file, or "Email Pack…" to send it.',
      'The checklist also flags regular monthly vendors that appear missing for the period so nothing is left unaccrued before you close.',
    ],
  },
  '/reconcile': {
    title: 'Reconcile',
    what: 'Check your books against your bank statement so you know every transaction is right.',
    first: 'Pick the account, enter the statement date and ending balance, then tick what cleared.',
    qb: 'Reconcile',
    more: [
      'Click "Statement PDF" while reconciling to view your bank statement PDF or image side-by-side with zoom and rotate controls as you clear transactions.',
    ],
  },
  '/transfers': {
    title: 'Transfer Funds',
    what: 'Move money between your own accounts, for example checking to savings.',
    first: 'Pick the from and to accounts and the amount.',
    qb: 'Transfer Funds',
  },
  '/loans': {
    title: 'Loans',
    what: 'Track loans you owe, their payments and how much is interest. The balance owed is read from the loan account; "What if" compares another rate, payment or term, a lump sum or extra principal.',
    first: 'Add a loan with its amount, rate and term (tick "already being paid" if you have been paying it). Then set up each payment.',
    qb: 'Loan Manager',
  },
  '/accountant/batch-enter': {
    title: 'Enter many transactions',
    what: 'Type or paste lots of checks, deposits, card charges, bills, invoices or journal entries in one spreadsheet-style grid. Each row is checked as you go and saved as its own transaction.',
    first: 'Pick the transaction type, then type rows or paste them from Excel or Google Sheets. Fix rows marked red, then save.',
    qb: 'Batch Enter Transactions',
  },
  // ---- Employees ----
  '/pay-runs': {
    title: 'Run payroll',
    what: 'Pay your employees: work out each paycheck, the taxes withheld and what you owe the government.',
    first: 'Pick the pay period and employees, check the paychecks, then create them.',
    qb: 'Pay Employees',
  },
  '/employees': {
    title: 'Employees & payroll',
    what: 'Your employees, their pay rates and tax settings.',
    first: 'Add each employee, then run payroll.',
    qb: 'Employee Center',
  },
  '/employees/setup': {
    title: 'Payroll setup',
    what: "Year-to-date amounts for employees you start paying partway through the year, liability adjustments, state unemployment and disability rates, and workers' comp codes.",
    first: 'Pick a tab. Starting payroll mid-year? Enter what each employee was already paid under Year-to-date amounts.',
    qb: 'Payroll Setup',
  },
  '/pay-liabilities': {
    title: 'Pay payroll taxes',
    what: 'Record paying the payroll taxes you withheld and owe to the government (make the payment itself to the agency).',
    first: 'Tick what you are paying (owed through today), set the Payment Date and bank account, then choose Pay Selected.',
    qb: 'Pay Payroll Liabilities',
  },
  // ---- Reports / Company ----
  '/reports': {
    title: 'Report Center',
    what: 'Every report in one place: profit, what you own and owe, sales, spending, taxes and more.',
    first: 'Start with Profit & Loss and Balance Sheet; click any report to open it. In a report, drag a column heading’s edge to resize it.',
    qb: 'Report Center',
    more: [
      'On General Ledger and Transaction Detail reports, turn on Reclassify mode to select and recode lines inline with 1-click Undo, or stamp rows with review tickmarks (Reviewed, Needs Client, Adjusted).',
      'Click any $ Change or % Change cell on a comparative Profit & Loss to open Variance Diff and see new vendors, missing recurring vendors, and top vendor deltas.',
      'Pin up to 4 report totals to the Pinned Watch Strip so live KPIs stay visible and update automatically as you post or reclassify entries.',
    ],
  },
  '/reports/profit-loss': {
    title: 'Profit & Loss',
    what: 'Money in minus money out for a period: did the business make or lose money?',
    first: 'Choose the dates at the top; click any amount to see the transactions behind it.',
    qb: 'Profit & Loss Standard',
  },
  '/reports/balance-sheet': {
    title: 'Balance Sheet',
    what: 'What the business owns, what it owes, and what is left over for the owners, on one date.',
    first: 'Pick the date at the top; click any amount to see the details.',
    qb: 'Balance Sheet Standard',
  },
  // Gap audit F21-04: report screens on the menu that showed the Report Center's help. A report
  // screen showing one standard report gets that report's own help (REPORT_PAGE_KEYS below).
  '/reports/profit-loss-cash': {
    title: 'Profit & Loss (cash basis)',
    what: 'Money in minus money out for a period, counting income and expenses only when they are paid.',
    first: 'Choose the dates at the top; click any amount to see the transactions behind it.',
    qb: 'Profit & Loss Standard (cash basis)',
  },
  '/reports/balance-sheet-cash': {
    title: 'Balance Sheet (cash basis)',
    what: 'What the business owns and owes on one date, on a cash basis: income and expenses on unpaid invoices and bills are left out.',
    first: 'Pick the date at the top; click any amount to see the details.',
    qb: 'Balance Sheet Standard (cash basis)',
  },
  '/reports/1099-efile': {
    title: '1099 Data File',
    what: 'The 1099-NEC figures as an XML file, to check or to give your accountant or filing service. It does not file your 1099s, and the IRS does not accept it as it is.',
    first: 'Pick the calendar year, check the vendors found, then click "Download XML data file".',
  },
  '/reports/builder': {
    title: 'Custom Report Builder',
    what: 'Build your own report from your accounts: pick the dates, the account types and what to group the amounts by.',
    first: 'Set the dates, tick the account types and choose Group By, then click Run Report. Save Report keeps it for later.',
  },
  '/reports/consolidated': {
    title: 'Consolidated Reports',
    what: 'A Profit & Loss or Balance Sheet across the company files you may report on, one column each, with the combined total in the last column.',
    first: 'Choose Profit & Loss or Balance Sheet, then set the dates and run it. More combined reports are linked at the top.',
  },
  '/reports/graphs': {
    title: 'Graphs',
    what: 'Charts of income and expenses, net worth, sales, what customers owe you, what you owe vendors, and budget vs. actual.',
    first: 'Pick a graph and its dates, then click Draw graph. Click a bar to see the report behind it.',
  },
  '/reports/memorized': {
    title: 'Memorized Reports',
    what: 'Reports you saved with their settings, in groups. Run several at once and export them together into one Excel workbook.',
    first: "Click a report's name to run it, or tick several and click Export selected to Excel.",
    qb: 'Memorized Report List',
  },
  // On the Reports menu since gap audit F41-11 (it was in SUB_PAGE_HELP while only a card led here).
  '/reports/schedules': {
    title: 'Scheduled Reports',
    what: 'Memorized reports saved as files on this computer every day, week or month. A schedule can also email the files to the people you list.',
    first: 'Click "New schedule", pick a memorized report or group and how often, then click Save schedule.',
  },
  '/reports/pivot': {
    title: 'Advanced Reporting',
    what: 'A summary table built from your own books: choose what goes down the side, what goes across the top and what to add up.',
    first: 'Pick the Data, Rows, Columns and Add up, then click Build table. Click any number to see what is behind it.',
    qb: 'Advanced Reporting',
  },
  '/reports/reconciliation': {
    title: 'Reconciliation Reports',
    what: 'Every past reconciliation with what cleared and what did not, and the reconciled transactions changed or voided afterwards.',
    first: 'Click View Report on a reconciliation to see its summary and detail, or download the list as CSV.',
    qb: 'Previous Reconciliation / Reconciliation Discrepancy',
  },
  '/reports/commented': {
    title: 'Commented Reports',
    what: 'Reports saved with your comments on their amounts, kept exactly as they were when you commented them, to print, export or discuss later.',
    first: 'On any report click "Comment on report", click the amounts to explain, then save. Open one here to change or export it.',
    qb: 'Commented Reports',
  },
  '/reports/conversion-report-card': {
    title: 'Conversion Report Card',
    what: 'The proof that Ironbooks matches QuickBooks after a conversion: the Trial Balance line by line, A/R and A/P against the open invoices and bills, and each bank and credit card balance.',
    first: 'Compare it with QuickBooks, type your name under "Reviewed by", click "Sign off", then print it or download the PDF.',
    qb: 'Conversion proof',
  },
  '/reports/drilldown': {
    title: "What's behind this number",
    what: 'Every transaction that adds up to the amount you clicked on a report, using the same dates, basis and filters as the report.',
    first: 'Click a date to open that transaction and its original document; use Back to return to the report where you left it.',
    qb: 'QuickZoom',
  },
  '/accounts': {
    title: 'Chart of Accounts',
    what: 'The categories your money is sorted into: bank accounts, income, expenses, what you own and owe.',
    first: 'Look through the list; add an account only when you need a new category.',
    qb: 'Chart of Accounts',
  },
  '/journal': {
    title: 'Journal entries',
    what: 'Move amounts between accounts directly. Mostly used by accountants for adjustments.',
    first: 'Ask your accountant before using it; debits must equal credits.',
    qb: 'Make General Journal Entries',
  },
  '/recurring': {
    title: 'Recurring transactions',
    what: 'Transactions you enter again and again (rent, subscriptions), saved so they repeat on schedule or with one click.',
    first: 'Save a transaction as recurring from its form, then set how often.',
    qb: 'Memorized Transactions',
  },
  // gapsb K
  '/change-password': {
    title: 'Change My Password',
    what: 'Choose a new password for signing in, following the password rules an Admin set under Users & Roles. When your password expires, you come here first.',
    first: 'Type your current password, then the new one twice, and click Change password.',
    qb: 'Change Your Password',
  },
  '/sandbox': {
    title: 'Try it on a copy',
    what: 'Opens a throwaway copy of your whole company file so you can practice or test a change. Emails, scheduled reports and automatic backups are off there.',
    first: 'Click "Try it on a copy". When done, discard the copy or keep it as a training file.',
    qb: 'Sample / practice company file',
  },
  // prefsperms K: Users & Roles and its reports
  '/users': {
    title: 'Users & Roles',
    what: 'Who can sign in to this company file and what each person may do. A role sets access per activity, such as Invoices or Receive Payments.',
    first: 'Add a user and give them one or more roles, or clone a built-in role to make your own.',
    qb: 'Set Up Users and Roles',
  },
  '/users/permissions': {
    title: 'View Permissions',
    what: 'Reports of what each role or user may do in every area and activity, side by side, plus the user and role lists.',
    first: 'Pick a report, tick the roles or users to compare, then print it or download it as CSV.',
    qb: 'Users and Roles > View Permissions',
  },
  '/my-preferences': {
    title: 'My Preferences',
    what: 'Your own settings, open to every user: the name and email address your forms are sent from, a copy (Bcc) to yourself, menus and more.',
    first: 'Pick a category on the left, change what you need and save. Only you are affected.',
    qb: 'Edit > Preferences > My Preferences',
  },
  '/settings': {
    title: 'Preferences',
    what: 'Settings for the whole company and just for you, such as company details, branding (the logo and color on your forms and reports), the features you use and the mail server for Send Forms.',
    first: 'Open a category on the left, change what you need and save. Each category has a My Preferences and a Company Preferences tab.',
    qb: 'Edit > Preferences',
  },
  // filecrypto: the company file's own passwords
  '/security': {
    title: 'Security',
    what: 'Protects the company file with its own passwords: it is encrypted, and only its user names and passwords (or its recovery key) open it, on any computer.',
    first: 'An Admin clicks "Protect This Company File with Passwords", then prints or saves the recovery key.',
    qb: 'Set Up Users and Passwords',
  },
  '/login': {
    title: 'Sign in',
    what: 'Opens the company file with your user name and password. A protected company file is unlocked on this computer by this same sign-in.',
    first: 'Type your password and press Enter. Forgot it? Choose "I forgot my password", or use the recovery key.',
    qb: 'QuickBooks Desktop Login',
  },
  // team backups
  '/backup': {
    title: 'Back Up & Restore',
    what: 'Keeps safe copies of your company file, automatically on a schedule and whenever you ask. Look inside any copy before you restore it.',
    first: 'Check the automatic backup schedule, then click "Back up now" to make a copy today.',
    qb: 'Back Up Company / Restore Previous Local Backup',
  },
  // ---- Accountant's Copy (I1) / Period Copy (I7) ----
  '/accountant/accountants-copy': {
    title: "Accountant's Copy",
    what: 'Your accountant fixes anything dated on or before a dividing date while you keep working after it. Then you review their changes and import them.',
    first: 'Pick the dividing date and create the copy. When the changes file comes back, open it here, check each change, then import.',
    qb: "Accountant's Copy",
  },
  '/accountant/period-copy': {
    title: 'Period Copy',
    what: 'A separate copy of your company file that shows only one period, for an auditor: opening balances for everything before it and nothing after it. Your own file is not changed.',
    first: 'Pick the first and last day of the period and click "Create Period Copy".',
    qb: 'Period Copy',
  },
  // ---- The Accountant Center's tools, on the Admin menu (gap audit F53-07) ----
  '/accountant/client-data-review': {
    title: 'Client Data Review',
    what: "An accountant's clean-up checklist. Each task lists what it found, such as unapplied payments, old undeposited funds or balances changed since the last review, and how to fix it.",
    first: 'Work down the tasks and set each one\'s status. When done, pick the review end date and click "Save review balances".',
  },
  '/accountant/reclassify': {
    title: 'Reclassify Transactions',
    what: 'Move lines posted to the wrong account or class to the right one, many at once. Amounts never change, so the books stay balanced.',
    first: 'Choose the account and dates, click "Show transactions", tick the lines, pick where they belong, then click Reclassify.',
    more: [
      'Pick an account from the left sidebar or search across all non-control accounts, then use "Bulk Memo & Payee Cleanup" to standardize payees and memos in bulk.',
      'Reconciled, item-based and closed-period lines are cleanly skipped with reasons, and every batch can be reversed from "Recent batches" or with Ctrl+Z.',
    ],
  },
  '/accountant/client-questions': {
    title: 'Ask the Client',
    what: 'Transactions flagged "Needs Client ?" during your review, ready to export for client answers and bulk-reclassify.',
    first: 'Click "Download CSV", "Download PDF", or "Copy Email Table", then record answers and apply changes.',
    more: [
      'Stamp transactions with "Needs Client ?" on General Ledger, Transaction Detail, or P&L Detail reports to queue them here.',
      'Enter client replies, pick a Target Account for each line, tick the rows, and click "Apply & Reclassify Selected" to recode lines and mark them "Adjusted" or "Reviewed ✓".',
      'Tick specific rows and click "Export Selected PDF" to send a focused packet for just those items.',
    ],
  },
  '/accountant/working-trial-balance': {
    title: 'Working Trial Balance',
    what: "Each account's starting balance, the period's transactions, your adjusting entries and the ending balance, with a workpaper reference and notes for each account.",
    first: 'Pick the period and click Refresh. Add an adjusting entry or a note where an account needs one.',
  },
  '/accountant/batch-void': {
    title: 'Batch Delete/Void Transactions',
    what: 'Void or delete many transactions in one step. Transactions others depend on, reconciled lines and closed periods are protected.',
    first: 'Pick the dates and type, click "Show transactions", tick the ones to remove, choose Void or Delete, then confirm.',
  },
  '/accountant/write-off': {
    title: 'Write Off Invoices',
    what: 'Clear invoices a customer will never pay to a bad debt expense account. Each write-off is a credit memo applied to the invoice, so A/R and your reports agree.',
    first: 'Set how many days past due, click "Find invoices", tick them, choose the bad debt account, then click "Write off".',
  },
  '/accountant/list-changes': {
    title: 'Review List Changes',
    what: 'Everything added, changed or deleted in your lists (accounts, items, customers, vendors, payroll items) since a date, with who did it and which fields changed.',
    first: 'Pick the date and the list, click "Show changes", then tick what you have checked and click "Mark reviewed".',
  },
  '/accountant/fix-sales-tax': {
    title: 'Fix Incorrectly Recorded Sales Tax',
    what: 'Finds sales tax paid with a regular check or a journal entry, which Pay Sales Tax does not count as paid, so you can tie each one to its agency.',
    first: 'For each line, choose the agency, then click the button that says what it was, such as "It was a tax payment".',
  },
  '/accountant/sales-tax-adjustment': {
    title: 'Adjust Sales Tax Due',
    what: 'Lower what you owe a sales tax agency (an early-payment discount or rounding) or raise it (a penalty or interest). It shows on Pay Sales Tax and the Sales Tax Liability report.',
    first: 'Pick the date, the agency and the reason, enter the amount, then click "Record adjustment".',
  },
  // ---- feature round (accountant) ----
  '/system-accounts': {
    title: 'System Accounts',
    what: 'The accounts Ironbooks posts to on its own: Accounts Receivable and Payable, Inventory, Cost of Goods Sold, Sales Tax and Payroll Liabilities. A converted QuickBooks file may number them differently.',
    first: 'Check the account each line posts to. If one is wrong, choose the right account and click Save.',
  },
  // ---- Menu screens that had no help of any kind (gap audit F21-05; Currencies: F57-07) ----
  '/accountant': {
    title: 'Accountant Center',
    what: "An accountant's starting point: the closing date, sales tax owed, list changes to review and the last data review, then every accountant tool, reconciliation status and accountant reports.",
    first: 'Check the four figures at the top, then pick a tool under Tools, such as Client Data Review or Working Trial Balance.',
    qb: 'Accountant Center',
  },
  '/companies': {
    title: 'Companies',
    what: 'The companies you keep books for here. Open one to switch to it, rename it with the pencil, or archive one you no longer use: its books are kept and it can be restored.',
    first: 'Click Open on a company to switch to it, or "New Company" to start another. "Show archived" lists archived ones to restore.',
    qb: 'Open or Restore Company',
    more: [
      'Press Ctrl+Shift+C from anywhere in Ironbooks to open the quick company switcher with live unreviewed bank and attention counts.',
      'Set a per-company accent color strip to tell open clients apart at a glance, or click "Copy Setup from Template…" to copy Chart of Accounts, bank rules and memorized reports into another company.',
    ],
  },
  '/merge': {
    title: 'Merge Records',
    what: 'Combine duplicate customers, vendors, accounts, items, classes, employees or other names so all history moves to one record.',
    first: 'Review clusters in "Smart Duplicate Finder", or switch to "Manual Merge" to pick two records and click "Yes, Merge".',
    qb: 'Merge',
    more: [
      '"Smart Duplicate Finder" groups near-duplicate vendors, customers and accounts by normalized name and suggests the master record with the most activity.',
      'A merge cannot be undone; back up your company file first.',
    ],
  },
  // One rate per currency, no dated history: a transaction saved without a rate takes the list's
  // current rate (lib/services/exchangeRates.ts currencyRate, currencies.ts resolveDocumentCurrency).
  '/currencies': {
    title: 'Currencies',
    what: 'Your home currency and each foreign currency, with one current rate to the home currency (no history of rates by date). A transaction saved without a rate uses it.',
    first: 'Click "Add / Update Currency" for each currency. When rates move, "Home Currency Adjustment" revalues foreign balances.',
    qb: 'Currency List',
    more: [
      'The screen is there only while Preferences > Multiple Currencies ("I use more than one currency") is on.',
      'Saving a new rate replaces the old one. A saved transaction keeps the rate it was saved with, and a form can take another rate for one transaction.',
      'When a foreign invoice or bill is paid at another rate, the difference is posted to Exchange Gain/Loss.',
      'Home Currency Adjustment revalues foreign bank and card accounts, customer and vendor balances and loans as of a date, posting the unrealized gain or loss to Exchange Gain/Loss. The customer, vendor and loan part reverses the next day. Void one in the list on this screen.',
      'FX Adjustment posts one gain or loss against a single account, never Accounts Receivable or Payable.',
    ],
  },
  '/doc-numbers': {
    title: 'Document Numbers',
    what: 'The number each new invoice, estimate, order or other document gets next: the last one used plus one. Numbers may have letters, like INV-1001; the digits at the end count up.',
    first: 'To start a new series, type the next number in "Start the next one at" and click Save.',
    qb: 'Document numbering',
  },
  '/fifo': {
    title: 'FIFO Inventory Valuation',
    what: 'Items costed first in, first out: each batch received is a cost layer at its own price, and stock sold or used comes from the oldest layer first. An item with a layer is costed this way.',
    first: 'Click "Receive Stock" to add a layer or "Consume Stock" to use stock. The arrow beside an item shows its layers.',
    qb: 'FIFO cost',
  },
  '/inventory-sites': {
    title: 'Inventory Sites',
    what: 'Where your stock is kept (warehouses, stores, trucks) and the bins in each. A line that names no site uses the default site; moving stock between sites never changes your books.',
    first: 'Click "New Site" for each place you keep stock, then add its bins. Adjust Quantity and Reorder Points are tabs here.',
    qb: 'Inventory Site List',
  },
  '/inventory-transfers': {
    title: 'Transfer Inventory',
    what: 'Move stock from one site (and bin) to another. A transfer changes where the quantity is, never its cost, so your books do not change.',
    first: 'Click "New Transfer" (it needs two sites), pick the sites, add the items and quantities, then click Transfer.',
    qb: 'Transfer Inventory',
  },
  '/landed-cost': {
    title: 'Landed Cost',
    what: 'Spread freight, duty or handling from a vendor bill onto the item receipts it belongs to. Units still on hand take the cost into inventory; units already sold send it to cost of goods sold.',
    first: 'Enter the charge as an expense line on the bill, click "Allocate Charges", pick it and the receipts, Preview, then post.',
    qb: 'Landed Cost',
  },
  // The tools beside these lists have help of their own (SUB_PAGE_HELP, '/lists/multiple' and
  // '/lists/cleanup' below), so none of them shows the Lists help.
  '/lists': {
    title: 'Lists',
    what: 'The smaller lists in one place: Terms, Other Names, customer, vendor and job types, sales tax codes, payment methods, Ship Via, customer messages and vehicles, plus the list tools.',
    first: 'Pick a list on the left and click "New" to add an entry. The pencil changes one; "Make inactive" hides it.',
    qb: 'Lists menu',
  },
  '/lists/cleanup': {
    title: 'Clean Up Lists',
    what: 'Inactive list entries that nothing in the company file uses. Removing them only tidies your lists: your books and reports do not change.',
    first: 'Untick any entry you want to keep, then click Remove and confirm. Only a backup brings removed entries back.',
  },
  '/lists/multiple': {
    title: 'Add/Edit Multiple List Entries',
    what: 'Type or paste many customers, vendors or items at once in a grid, or change existing ones. Nothing is saved unless every row is correct.',
    first: 'Pick the List and whether to add or edit, type or paste the rows, click "Check rows", then "Save all".',
    qb: 'Add/Edit Multiple List Entries',
  },
  '/payroll-forms/reports': {
    title: 'Payroll reports',
    what: "Employee Earnings Summary, Payroll Item Detail, Payroll Transactions by Payee, Workers' Comp Summary and the state quarterly wage worksheet, with year-to-date amounts entered at setup.",
    first: 'Choose the Report and the dates (for the wage worksheet: the state, quarter and year), then click "Run report".',
    qb: 'Payroll Item Detail',
  },
  '/payroll-tax': {
    title: 'Payroll Tax Calculator',
    what: "Estimates one paycheck's federal income tax, Social Security, Medicare and state withholding from its gross pay. It saves and posts nothing: check the result before you file.",
    first: 'Enter the Gross Pay per Period, pick the Pay Frequency, Filing Status, Tax year and State, then click Calculate.',
    qb: 'Payroll Tax',
  },
  '/transaction-log': {
    title: 'Transaction Log',
    what: 'Every change saved to this company file, in plain words: who, when and what. Each record is chained to the one before it, so a check shows nothing was altered or removed.',
    first: 'Filter by dates, user, type or action, or search, and click a row for its details. "Verify now" checks the whole log.',
    qb: 'Transaction Log',
  },
};

/**
 * Help for a tab that has no address of its own (its page keeps the tab in its state), keyed
 * '<page>/<tab>'. The tab shows it itself, with <Help page="/users/agents"> in its header
 * (app/users/AgentsTab.tsx); the page's own help (PAGE_HELP) covers the page as a whole, and is
 * what the shell's bubble and F1 show on /users. As with PAGE_HELP, the essentials are in `what`
 * and `first`, the part the bubble shows.
 */
export const TAB_HELP: Record<string, PageHelpEntry> = {
  // Agent full access (plan §7.1, 4.4): Users & Roles > Agents, shown to anyone who may view
  // Users & Roles > Users (app/users/page.tsx). Only an Admin makes or removes an agent or lets one
  // do more by itself; whoever may change users may make one stricter, pause it or Revoke its
  // standing permission; Pause all agents is an Admin's (lib/services/agentPolicies.ts). Standing
  // permission is never given for deleting, closed periods, settings, users, the company file or
  // passwords, Admins included (GRANTABLE).
  '/users/agents': {
    title: 'Agents',
    what: 'AI agents you let into this file. For each kind of work choose Allow (does it alone), Ask (waits in Agent requests, where a person approves once or gives standing permission) or Never.',
    first: 'Click an agent. Pause this agent stops it; an Admin can pause all. The Audit Trail and Agent Activity report keep the record.',
    more: [
      'A preset is the starting point: Read only, Ask for every change (the usual choice), Trusted bookkeeper, or Full, with asks.',
      'Anyone who may see Users & Roles > Users sees this tab. Only an Admin can add or remove an agent, or let one do more by itself: a higher preset, Allow, a higher limit or another folder.',
      'Whoever may change users can make an agent stricter, pause it, or Revoke standing permission it was given. Nothing an agent already did is undone.',
      'Standing permission lets an agent do requests like one a person approved by itself, for a while. It is never given for deleting, closed periods, settings, users, the company file or passwords.',
      'An Admin can stop every agent at once with Pause all agents, on this tab and in the desktop app at the top of the window.',
      'Each agent’s Activity lists its recent work and requests. The Audit Trail and the Agent Activity report keep the full record, including which kinds of numbers were shown to it and who approved.',
    ],
  },
};

/**
 * Help for screens opened from another screen rather than from a menu: the tools beside the
 * invoice list and on the Lists page, and Report Center reports (gap audit F21-04: they showed
 * their parent's help). Kept apart from PAGE_HELP because lib/kb lists every PAGE_HELP page as a
 * screen of its own, while these are already listed there with the screen they are opened from
 * (HUB_SCREENS, the Report Center's cards). pageHelpFor reads both maps.
 */
export const SUB_PAGE_HELP: Record<string, PageHelpEntry> = {
  '/invoices/statement-charges': {
    title: 'Statement Charges',
    what: 'Add an amount to what a customer owes without sending an invoice. It shows on their next statement and can be paid in Receive Payments.',
    first: 'Pick the customer and the date, choose an item or type a description, enter the rate, then click "Add charge".',
    qb: 'Enter Statement Charges',
  },
  '/invoices/retainage': {
    title: 'Retainage',
    what: 'The part of an invoice your customer holds back until the job is accepted. It waits in Retainage Receivable, not in what the customer owes today.',
    first: 'When the customer releases it, click "Bill retainage" on their line to invoice it.',
  },
  '/lists/billing-rates': {
    title: 'Billing Rate Levels',
    what: "The hourly rate used when you bill a customer for someone's time. Without a level, the service item's own price is used.",
    first: 'Click "New level", name it and set its rate, then assign it to employees, vendors or other names.',
    qb: 'Billing Rate Level List',
  },
  // The other list tools (gap audit F21-05): without these they would show the Lists help.
  '/lists/uom': {
    title: 'Units of Measure',
    what: "Sets of units an item is counted in, such as Each and Case of 12. Stock is always counted in the set's base unit.",
    first: 'Click "New set", name the base unit and add the related units, then pick the set on the item in Items.',
  },
  '/lists/item-prices': {
    title: 'Change Item Prices',
    what: 'Raise or lower the sales price of many items at once, by a percent or an amount, starting from the current price or from cost.',
    first: 'Tick the items, choose how to change them, click "Preview new prices", check them, then click Apply.',
    qb: 'Change Item Prices',
  },
  '/reports/1099': {
    title: '1099 Worksheets',
    what: 'What you paid each 1099 vendor in a calendar year, by 1099-NEC and 1099-MISC box. With no accounts mapped, every eligible payment counts as 1099-NEC box 1.',
    first: 'Pick the calendar year. To split payments by box, map your expense accounts to the boxes and click Save Mapping.',
    qb: '1099 Summary / 1099 Detail',
  },
  '/reports/statements': {
    title: 'Customer Statements',
    what: "A customer's statement: their invoices and payments with a running balance, or only what is still open, with aging. Print it, or make many at once as one PDF.",
    first: 'Choose the format and the customer, then click View Statement. Combined PDF makes many statements in one file.',
    qb: 'Create Statements',
  },
  '/reports/open': {
    title: 'Transaction',
    what: 'A transaction from a report line that has no form of its own to open, such as a reversal or an entry imported from QuickBooks.',
    first: 'Look over its lines, then click "Back to the report".',
  },
};

/**
 * Report screens that show one standard report: app/reports/<page>/page.tsx renders StdReportView
 * with this catalog key (lib/pageHelp.gf-B053.test.ts checks). They get that report's own help,
 * as /reports/std/<key> does, instead of the Report Center's.
 */
export const REPORT_PAGE_KEYS: Record<string, string> = {
  '/reports/ap-aging': 'ap-aging-summary',
  '/reports/ap-aging-detail': 'ap-aging-detail',
  '/reports/ar-aging': 'ar-aging-summary',
  '/reports/ar-aging-detail': 'ar-aging-detail',
  '/reports/balance-sheet-classified': 'balance-sheet',
  '/reports/cash-flow': 'statement-of-cash-flows',
  '/reports/check-detail': 'check-detail',
  '/reports/closing-date-exceptions': 'closing-date-exceptions',
  '/reports/collections': 'collections-report',
  '/reports/deposit-detail': 'deposit-detail',
  '/reports/general-ledger': 'general-ledger',
  '/reports/inventory-sites': 'quantity-on-hand-by-site',
  '/reports/inventory-valuation': 'inventory-valuation-summary',
  '/reports/missing-checks': 'missing-checks',
  '/reports/open-invoices': 'open-invoices',
  '/reports/payroll-summary': 'payroll-summary',
  '/reports/pl-by-class': 'pl-by-class',
  '/reports/pl-comparative': 'profit-loss-prev-year',
  '/reports/pl-monthly': 'profit-loss-by-month',
  '/reports/pl-percent': 'profit-loss-percent',
  '/reports/purchases-by-item': 'purchases-by-item-summary',
  '/reports/purchases-by-vendor': 'purchases-by-vendor-summary',
  '/reports/sales-by-customer': 'sales-by-customer-summary',
  '/reports/sales-by-item': 'sales-by-item-summary',
  '/reports/sales-by-rep': 'sales-by-rep-summary',
  '/reports/transaction-detail': 'transaction-detail-by-account',
  '/reports/trial-balance': 'trial-balance',
};

const reportHelpCache = new Map<string, PageHelpEntry>();

/** What to do first on a standard report, from the controls its toolbar offers. */
function reportFirstStep(entry: CatalogEntry): string {
  const c = entry.controls;
  if (c.includes('range')) return 'Choose the dates at the top, then click Run Report. Memorize saves it with these settings.';
  if (c.includes('optionalRange')) return 'Choose the dates at the top (blank for all dates), then click Run Report. Memorize saves it with these settings.';
  if (c.includes('asOf')) return 'Pick the date at the top, then click Run Report. Memorize saves it with these settings.';
  return 'Print or export it with the buttons above the report. Memorize saves it to find again.';
}

/** The help for a standard report (lib/reports/catalog.ts): its own title and description. */
export function reportHelp(key: string): PageHelpEntry | null {
  const entry = Object.prototype.hasOwnProperty.call(CATALOG_BY_KEY, key) ? CATALOG_BY_KEY[key] : undefined;
  if (!entry) return null;
  let help = reportHelpCache.get(key);
  if (!help) {
    help = { title: entry.title, what: entry.description, first: reportFirstStep(entry) };
    reportHelpCache.set(key, help);
  }
  return help;
}

/** The help for a path (longest matching prefix, so /registers/abc gets the Registers help). */
export function pageHelpFor(pathname: string): PageHelpEntry | null {
  const path = pathname.split('?')[0].split('#')[0];
  // A tab's own help, asked for by its '<page>/<tab>' key, before the page's help it would match.
  if (Object.prototype.hasOwnProperty.call(TAB_HELP, path)) return TAB_HELP[path];
  // A standard report, under its own address or a report screen that shows it (F21-04).
  if (Object.prototype.hasOwnProperty.call(REPORT_PAGE_KEYS, path)) return reportHelp(REPORT_PAGE_KEYS[path]);
  const std = /^\/reports\/std\/([^/]+)$/.exec(path);
  if (std) {
    let key = std[1];
    try {
      key = decodeURIComponent(key);
    } catch {
      /* a malformed address: looked up as written */
    }
    const help = reportHelp(key);
    if (help) return help;
  }
  let best: string | null = null;
  let entry: PageHelpEntry | null = null;
  for (const map of [PAGE_HELP, SUB_PAGE_HELP]) {
    for (const key of Object.keys(map)) {
      if (path === key || path.startsWith(key + '/')) {
        if (!best || key.length > best.length) {
          best = key;
          entry = map[key];
        }
      }
    }
  }
  return entry;
}
