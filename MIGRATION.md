# Migrating from QuickBooks Desktop to Ironbooks

A step-by-step guide for moving a company from QuickBooks Desktop
(Pro/Premier/Enterprise) into Ironbooks.

> **TL;DR:** Pick the last day you keep in QuickBooks. Export four files as of that day
> (your lists, the Trial Balance, Open Invoices, Unpaid Bills). Open **Migrate from
> QuickBooks** (File → Migrate from QuickBooks…), drop them all under **Convert from
> QuickBooks**, click **Rehearse**, read the report card, then click **Convert**. Sign the
> **Conversion Report Card** and start entering from the next day. That is section 2.
>
> Need every past transaction instead of balances? Choose **Full history** on the same
> screen and add the General Ledger (section 4).
>
> A conversion changes the whole company file, so it needs an **owner or admin** and
> **nobody else working in the company** while it runs (Setup → Multi-user), as in
> QuickBooks.

---

## 1. What you need to know first

### Two routes

| Route | What comes over | When to use it |
| ----- | --------------- | -------------- |
| **Start fresh** (section 2, recommended) | Lists, every account balance as of the cut-over day, each open invoice and unpaid bill as a real document | Almost always. Old transactions stay in QuickBooks for reference. |
| **Full history** (section 4) | Lists and every transaction from the General Ledger report, then the open invoices and bills | When you need past transactions inside Ironbooks. |

Choose one route for a company, not both.

### Known limitations

- **No direct `.QBB` / `.QBW` read.** Ironbooks cannot open QuickBooks company files
  (`.QBW`) or backups (`.QBB`): they are proprietary, encrypted formats. A conversion goes
  through QuickBooks' own **IIF export** (lists) and **reports** (balances, open items).
  Dropping one of those files says so and points back to the checklist.
- **Accrual basis.** The reports must be on an accrual basis. A cash-basis report is
  refused with the setting to change.
- **Payroll history** does not transfer line by line. Employees come with the lists; set up
  payroll items, and enter year-to-date totals if you move mid-year (section 3).
- **Memorized reports, custom templates and attachments** do not transfer. Re-create the
  reports you use and re-attach critical documents.

### What maps where

| QuickBooks Desktop            | Ironbooks                                  |
| ----------------------------- | ---------------------------------------------- |
| Chart of Accounts             | Chart of Accounts (`Accounts` page)            |
| Customers & Jobs              | Customers (jobs become Jobs / sub-customers)   |
| Vendors                       | Vendors                                        |
| Items (all types)             | Items — service, inventory, non-inventory, other charge, discount, subtotal, payment, sales tax |
| Classes                       | Classes                                        |
| Employees                     | Employees (+ Payroll Items)                    |
| Sales Tax Items/Groups        | Tax Rates (+ combined/group rates)             |
| Memorized Transactions        | Recurring Templates                            |
| Set Closing Date + password   | Settings → Closing Date (+ password)           |
| Condense Data                 | Backup & Restore → Condense / Archive          |
| Backup (`.QBB`)               | Backup (`.bka`) — full or per-company          |
| Bank Feeds / Web Connect      | Banking → Import (OFX, QFX, QBO, CSV, Excel, statement PDF / scan) |

---

## 2. Start fresh with the Conversion Assistant (recommended)

One screen does the whole conversion: **Migrate from QuickBooks → Convert from
QuickBooks**, with **Start fresh on a date** chosen under "How much history do you want to
bring?" (the default). Your files never leave the computer.

### Step 1. Pick the cut-over day

The cut-over day is the last day you keep in QuickBooks, usually the last day of a month,
quarter or year. Every report below is as of that day, and you start entering in Ironbooks
the day after. A day in the middle of a year is fine: income and expense accounts come over
with their year-to-date balances.

Before exporting, enter everything through that day in QuickBooks and reconcile the bank
and credit card accounts, so nothing changes under you.

### Step 2. Export four files from QuickBooks

| File | In QuickBooks Desktop | Settings |
| ---- | --------------------- | -------- |
| **Lists** | `File → Utilities → Export → Lists to IIF Files…` | Tick every list. Save one `.IIF` file. |
| **Trial Balance** (needed) | `Reports → Accountant & Taxes → Trial Balance` | Dates: the cut-over day, that one day. Accrual basis. Every sub-account showing (not collapsed). Excel or CSV. |
| **Open Invoices** | `Reports → Customers & Receivables → Open Invoices` | As of the same day. Excel or CSV. |
| **Unpaid Bills** | `Reports → Vendors & Payables → Unpaid Bills Detail` | As of the same day. Excel or CSV. |

Notes:

- Export each report with its title block (company name, report name, date). The date is
  read from it.
- Do not hide accounts on the Trial Balance. It has to balance.
- Do not collapse the Trial Balance's rows: every sub-account has to show. Collapsed, each
  parent's line holds its sub-accounts' balances, and they would all be posted to the parent
  (the report card would still match, since it compares with the same file). With the lists
  file among the files, the assistant notes a Trial Balance that shows none of the chart's
  sub-accounts.
- Only the Trial Balance is required. Without the lists file, the Trial Balance is matched
  to the chart of accounts already in the company file. Without Open Invoices (or Unpaid
  Bills), the A/R (or A/P) balance comes in as one total with no documents behind it, so the
  aging reports cannot show who owes what.
- The lists file carries each account's *current* balance. The assistant does not post
  those: every balance comes from the Trial Balance.

### Step 3. Create the company in Ironbooks

On the start screen choose **Convert from QuickBooks…**: it creates the company file and
opens Migrate from QuickBooks once the Admin is set up. For a company made with File → New
Company, leave the setup interview's opening balances empty: the Trial Balance brings every
balance. Set the fiscal-year start to match QuickBooks.

### Step 4. Drop the files

Open **Migrate from QuickBooks** and drop all the files on the drop box, in any order (or
click **Choose files**). Each file is recognised and ticked off on the checklist. A file
that cannot be used shows **Needs a new export** with the reason:

| The screen says | What to do |
| --------------- | ---------- |
| The report is on a cash basis | In QuickBooks: Customize Report → Report Basis: Accrual, then export it again. |
| The Trial Balance date was not found | Export it with its title block. |
| Open Invoices (or Unpaid Bills) is as of another day than the Trial Balance | Export both as of the same day. |
| Two files are both the same step | Remove one. |
| The file is empty, or an old-style Excel `.xls` | Export it again (Excel `.xlsx`, CSV or PDF). |
| An Open Invoices or Unpaid Bills report cannot be read (no Type column, amounts with a decimal comma) | Export it again from QuickBooks with its columns as they are; do not re-save it in Excel. |
| An empty Open Invoices or Unpaid Bills report whose title does not say which it is | Export it with its title block (Customize Report → Header/Footer: Report Title). |

A file the conversion does not use is marked **Not used** and left out, with the reason in the
notes under the files; it does not stop the conversion. That covers a General Ledger or an
Account Listing (not needed to start fresh), QuickBooks' own company file or backup (only
QuickBooks can open it), and any other report, such as a Balance Sheet or a Customer Balance
Detail. A file that cannot be read at all is never left out, as it may be one of the reports the
conversion needs.

A company with no open invoices (or no unpaid bills) can drop the empty report: it says so, and
the conversion brings nothing for it. The empty report needs its title block, as nothing else in
it says whether it is Open Invoices or Unpaid Bills.

### Step 5. Choose an account where the screen asks

Each Trial Balance line is matched to an account in your chart by number and name. A line
with no match appears under **Choose an account for these Trial Balance lines**. Pick the
account for each line.

- Without a lists file, these lines show as soon as the files are read.
- With a lists file, the chart only exists during the conversion, so the lines show after
  the first **Rehearse**. Pick the accounts, then click **Rehearse** again.

### Step 6. Rehearse, then Convert

**Rehearse** does the whole conversion and then throws it away. You see what each step
would do and the report card, and nothing is saved. **Convert** becomes available after a
rehearsal of the files and choices on the screen.

**Convert** does it for real, in one go. It is all of it or none: if any step fails,
nothing is saved. In order:

1. **Lists.** Your chart of accounts replaces Ironbooks' starter chart (the rules are in
   section 5), then customers, vendors, items and the other lists in the file.
2. **Opening balances.** The Trial Balance becomes one journal entry dated the cut-over
   day, "QuickBooks opening balances as of … (Trial Balance)". Every account is on it,
   income and expense included. Only the difference from what the books already hold on
   that day is posted.
3. **Open invoices.** Each one becomes a real invoice (a credit memo for a credit), dated
   as in QuickBooks.
4. **Unpaid bills.** Each one becomes a real bill (a vendor credit for a credit).

The invoices and bills are netted against **QB Conversion Clearing** (`QB-CONV`), so
Accounts Receivable and Accounts Payable keep the Trial Balance amounts and the clearing
account ends at zero.

Converting the same files a second time adds nothing to the books.

If the company file already has work in it, take a backup first (Backup & Restore).

### Step 7. Read and sign the report card

Rehearse and Convert both end with the **report card**: Ironbooks against QuickBooks as of
the cut-over day.

- The Trial Balance, line by line, with total debits and credits.
- Accounts Receivable against the open invoices in Ironbooks and against QuickBooks' Open
  Invoices report. The same for Accounts Payable and Unpaid Bills.
- Each bank and credit card balance.
- Counts of accounts, customers, vendors, items, employees, open invoices and bills.
- Anything left out, and why.

It says either that Ironbooks matches QuickBooks to the penny, or how many differences
there are, each one in words. Read it at the rehearsal, before you click Convert. Two
differences are common:

- **No Open Invoices (or Unpaid Bills) report was converted** and the balance is not zero:
  the account has no documents behind it. Export the report and rehearse again.
- **In QuickBooks itself the report does not equal the Trial Balance**, for example after
  a journal entry posted straight to Accounts Receivable. The books still equal the Trial
  Balance; the card names the gap so you can explain it or fix it in QuickBooks and export
  again.

Convert saves the card with the company. Open **Reports → Accountant & Taxes → Conversion
Report Card**, compare it with QuickBooks, type your name under **Reviewed by**, click
**Sign off**, then **Print** or **Download PDF** for the client file.

---

## 3. After the conversion

The assistant brings lists, balances and open documents. These are still yours to do. After
Convert, and from then on at the top of **Migrate from QuickBooks**, the screen lists them as
**What's left after converting**, each with a link to its screen. Ironbooks ticks a step it can
see is done (the report card is signed, the closing date is set, a backup was made); tick the
others yourself. Payroll and inventory are listed only when employees or inventory items came
over, and the 1099 totals only when a vendor marked for 1099s came over and the cut-over day
is not December 31.

- **Sales tax.** The lists file already brings your sales-tax items as tax rates, and your
  sales-tax groups as combined rates, each with its name, rate and the tax agency QuickBooks
  says it is paid to (the agency is added when it is not there yet, with the item's account as
  its liability account). Do not create them again
  (you would have each one twice). On **Sales tax items**, check each against QuickBooks and set
  the tax agency of any that has none (the import report names them; for a combined rate, on
  each of its parts), then try a test sale.
- **Payroll.** Set up payroll items (wage, tax, deduction) to mirror QuickBooks. If you
  moved mid-year, enter what was already paid this year in Payroll Setup.
- **Inventory.** Compare the Inventory Valuation report with QuickBooks' `Reports →
  Inventory → Inventory Valuation Summary` as of the cut-over day, quantity and value per
  item. The Trial Balance brought the Inventory Asset balance; the item list brought the
  quantities it carries.
- **1099s.** Ironbooks' 1099 Summary counts the bills and checks you pay in Ironbooks. After a
  cut-over during the year, what you paid your 1099 vendors from January 1 to the cut-over day
  is in QuickBooks (with Full history it came over as journal entries, which the 1099 Summary
  does not count). Save QuickBooks' 1099 Summary for those dates and use it with Ironbooks' for
  that year's 1099s.
- **Banking.** Import recent bank files (OFX, QFX, QBO, CSV) in Banking. Use the preview
  before committing, and exclude transactions up to the cut-over day: they are already in
  the opening balances. So is a check or deposit dated on or before the cut-over day that
  clears the bank later: exclude it when it comes in, or it counts twice. (With Full history
  that check is already in Ironbooks: match it to the one from QuickBooks instead.)
- **Closing date and backup.** Set the closing date to the cut-over day (Settings) so nobody
  posts into the converted period, and take a backup (Backup & Restore).

Keep the QuickBooks file, read-only, for at least your statutory retention period. The
history you did not bring over lives there.

---

## 4. Full history from the General Ledger

Instead of opening balances you can bring over **every transaction** from QuickBooks'
General Ledger report.

### With the Conversion Assistant

On **Migrate from QuickBooks → Convert from QuickBooks**, choose **Full history** under
"How much history do you want to bring?". The checklist changes to five exports:

| File | In QuickBooks Desktop | Settings |
| ---- | --------------------- | -------- |
| **Lists** | `File → Utilities → Export → Lists to IIF Files…` | Tick every list. Save one `.IIF` file. |
| **General Ledger** (needed) | `Reports → Accountant & Taxes → General Ledger` | Dates: from the first day you want to keep to your last day in QuickBooks, so the title shows them. Accrual basis. Excel, CSV or PDF. |
| **Trial Balance** (needed) | `Reports → Accountant & Taxes → Trial Balance` | As of the General Ledger's last day. Accrual basis. Every sub-account showing (not collapsed). Excel or CSV. |
| **Open Invoices** | `Reports → Customers & Receivables → Open Invoices` | As of the same day. |
| **Unpaid Bills** | `Reports → Vendors & Payables → Unpaid Bills Detail` | As of the same day. |

Drop them all, click **Rehearse**, read the report card, then **Convert**, as in section 2.
In order, Convert brings the lists (no balance from the file is posted), then every
transaction of the General Ledger with the importer described below (an account your
chart does not have is added; the Account Listing, if you drop it, gives its type), then
the open invoices and unpaid bills, netted against `QB Conversion Clearing` so A/R and A/P
keep what the ledger brought. The General Ledger import proves every account against the
ledger's own ending balances and the Trial Balance. If anything differs, **nothing is
saved** and the message says what; the assistant does not move differences to
`QB Import Suspense` or keep entries already in the books for you: for those choices use
the advanced steps below. The report card compares the books with the Trial Balance the
way QuickBooks prints it (income and expenses for the fiscal year to date, earlier years
in Retained Earnings). Converting the same files again adds nothing.

### One file at a time (advanced)

Open **Migrate from QuickBooks** and expand **Import one file at a time (advanced): full
General Ledger history and single lists**. Work through it in order.

1. **Chart of accounts and lists (start here)** — import your chart of accounts first (it replaces
   Ironbooks' starter chart), then your other IIF lists so contact details and items come over.
   Leave **"Post account balances from this file"** unticked: the General Ledger brings every
   balance in. If an account the General Ledger posts to already holds other entries (IIF
   opening balances, the setup interview's opening balances, manual entries — at any date), the
   practice run and the import stop and list them by source, because those balances would be
   counted twice. Void them first (for IIF opening balances, the "Opening balance for …"
   journal entries), map those QuickBooks accounts to new accounts, or explicitly confirm that
   you want to keep them. **Item quantities:** an IIF item list's quantities on hand are set
   up without posting a second inventory entry when the file also carries the Inventory Asset
   account's QuickBooks balance (the General Ledger import brings that balance).
   An item list whose asset account has no balance in the file posts its stock to Inventory
   Asset; the check above lists such entries.
2. **Upload** the General Ledger: `Reports → Accountant & Taxes → General Ledger`, date range
   *All* (or the years you want), no filters, then `Excel → Create New Worksheet` (.xlsx),
   `Excel → Create .CSV file`, or `File → Save as PDF`. Optionally add the **Account Listing**
   (`Reports → List → Account Listing`, or your IIF chart of accounts) so every account type is
   exact, and a **Trial Balance** as of the last day for a second check.
3. **Preview** — accounts, transaction count, date range, totals, and anything that needs review.
4. **Account types** — a GL doesn't say what kind each account is; Ironbooks works it out from
   QB's section order, account numbers, names, running-balance direction and how each account is
   used. Confirm or change them, and map accounts onto ones that already exist (no duplicates).
5. **Dry run** — the whole import runs and is proven, then rolled back. Expect it to take a
   while on a long history: about a minute for ~3,000 transactions, and the import itself
   takes as long again.
6. **Import** — one database transaction: accounts (numbers and `Parent:Child` hierarchy),
   classes, customers/vendors/employees, one opening entry dated the day before the period for
   the beginning balances, and every rebuilt transaction (each verified to balance, posted
   through the normal posting engine). Every line keeps its QuickBooks **Name**: a name on an
   Accounts Receivable line is always a customer and on an Accounts Payable line always a vendor
   (created if your lists don't have it yet); other names are sorted by how they are used
   (invoices and payments → customers, bills and checks → vendors, paychecks → employees).
7. **Proof** — every account's balance as of the period end must equal the report's ending
   balance (and the Trial Balance, if supplied), and debits must equal credits. If anything
   differs, **nothing is saved** — unless you explicitly choose to post the difference to a
   `QB Import Suspense` account to sort out later. The proof is stored with the import.
   - `QB Import Suspense` (code `QB-SUSPENSE`) is created as an equity account so it shows
     on the balance sheet as a clearing balance; reclassify its balance and bring it to zero.
     The variance entry is dated the period end, so closing-date rules apply to it.
   - A difference against the **Trial Balance** cannot be moved to suspense: if the General
     Ledger reconciles but the Trial Balance doesn't, the two exports describe different books
     (date, accrual/cash basis, filters) and the import is always rolled back.
   - The Trial Balance check reads it the way QuickBooks prints it: income and expense
     accounts for the **fiscal year to date** only, with earlier years' profit in Retained
     Earnings — so a multi-year General Ledger checks against a Trial Balance as of its last day.
   - Lines that offset each other but whose `Split` column points to other accounts are not
     forced into one entry; they go to the review list.
   - The proof compares the entries this import posted. If the company file already has other
     entries (at any date) in an account the import posts to, nothing is saved until you
     confirm; the result then warns that the account's full balance differs from QuickBooks.

8. **Open invoices and bills (Step 3)** — the General Ledger brings your A/R and A/P *balances*,
   not the documents behind them, so until this step the A/R and A/P aging reports (and Receive
   Payments / Pay Bills) don't show what each customer and vendor owes. Upload QuickBooks' Open
   Invoices and Unpaid Bills Detail reports with "My General Ledger history already has these
   balances" **ticked**: each open item becomes a real document netted against `QB Conversion
   Clearing`, so the A/R and A/P totals don't change. The step refuses items that add up to more
   than the A/R or A/P the books hold without documents, and shows the proof that A/R equals the
   A/R aging and A/P the A/P aging.

Notes:

- Re-importing the same report (or an overlapping one) never duplicates: each transaction has a
  stable fingerprint (`qbgl:` source reference). Import consecutive periods oldest first.
- Excel files must be saved by Excel (or QuickBooks): a workbook whose formulas were never
  calculated is refused (the cell is named), and so is one that expands to more than 200 MB —
  export a shorter date range, or use CSV.
- Lines that can't be matched into a balanced transaction (usually a filtered report or a
  missing page) are listed for review and never posted.
- This route creates its own opening entry. Do not also post one from a Trial Balance. Item
  quantities on hand imported afterwards (an IIF or CSV item list with quantities) set up the
  stock without posting it again: the GL import already holds the Inventory Asset balance.
- After the import you may have two accounts for the same thing (QuickBooks' "20000 Accounts
  Payable" next to Ironbooks' "2000 Accounts Payable"). Ironbooks posts Accounts Receivable,
  Accounts Payable, Inventory Asset, Cost of Goods Sold, Sales Tax Payable and Payroll
  Liabilities to the account that holds that **role** — see **sidebar → Setup → System Accounts**: by
  default the usual number when it is that kind of account, else the one account that clearly
  is, and you can choose your QuickBooks account there while the current one has no balance yet.
  Undeposited Funds is not on that page: it goes to 1050 when 1050 is an Undeposited Funds
  account, else to the account of that kind (your QuickBooks "12000 Undeposited Funds"). To combine two accounts, merge the
  other one **into** the account that holds the role (sidebar → Admin → Merge Records) and rename
  it afterwards if you like: the merge refuses to merge a role account away, and an account that
  holds a role can't be made inactive.
- Running an import twice at once (a double click, two windows) is safe: imports into one
  company run one after the other, and the second one finds everything already there.

---

## 5. One list or one report at a time (advanced)

The same section, **Import one file at a time (advanced)**, also imports a single list or
report. Use it to add a list later, or when you have a CSV or Excel list and no IIF file.

### Step 1 · Chart of accounts and lists

The QuickBooks IIF file, or a CSV / Excel list. Import the chart of accounts before
anything else.

- **Chart of accounts** (`!ACCNT`). **"Replace the chart of accounts in this company file
  with this one"** (ticked by default, and what the assistant does) makes your chart *the*
  chart, with your names and numbers: accounts already in the file that your chart doesn't
  have are removed (only ones never used — anything with a transaction, a sub-account or a
  Preferences setting stays and is listed in the results), and any account sitting on a
  number your chart uses moves aside (`4000` → `4000-2`). The accounts Ironbooks posts to
  on its own (A/R, A/P, Undeposited Funds, Inventory Asset, Sales Tax Payable, Payroll
  Liabilities, Retained Earnings, Sales Income, Cost of Goods Sold, Payroll Expense)
  become your matching account — its name and its number — when the file has exactly
  one counterpart, so nothing is doubled; the ones your chart has no counterpart for are
  kept inactive. 1000 Checking goes only when your file has a bank account. Verify account
  types/subtypes after import; A/R and A/P accounts must keep their special subtypes.
- **Account balances.** QuickBooks' list export carries each account's *current* balance.
  By default none of them are posted (each one is listed in the import results so nothing
  is silent): the assistant's Trial Balance or the General Ledger import brings the
  balances in. Only if you are doing neither, tick **"Post account balances from this
  file"** and enter the date the balances are as of (the export date): each is posted
  against Opening Balance Equity. The option is refused once a General Ledger import is in
  the books.
- **Customers and vendors** (`!CUST`, `!VEND`), or a CSV list. Jobs / sub-customers come in
  under their parent customers.
- **Items** (`!INVITEM`), or CSV. Check that each item's income / expense (and inventory
  asset / COGS) account mapping survived. QuickBooks' IIF item types: `INVENTORY` =
  Inventory Part, `PART` = Non-inventory Part, `ASSEMBLY` = Inventory Assembly (a `PART` row
  that carries an inventory asset account or a quantity on hand, as older Ironbooks exports
  wrote, still comes in as inventory). Ironbooks supports the full QB item-type set
  including other charge, discount, subtotal, payment, and sales-tax items.
- **Classes** (`!CLASS`) and **employees** (`!EMP`), or enter them by hand.
- Files over **60 MB** (IIF, CSV or Excel) are refused before they are read — split the
  export. Pick the IIF file with **Choose file…** as QuickBooks saved it: it is read in
  QuickBooks' own Windows character set, so accented names (Société, Müller) come over
  exactly.

### Step 3 · Open invoices and unpaid bills

Upload the Open Invoices / Unpaid Bills Detail export (Excel, CSV or PDF), or type each
balance in. Each becomes a real invoice / bill (credit memo / vendor credit for credits)
dated as in QuickBooks. Re-importing the same report adds nothing.

- After a General Ledger import, tick **"My General Ledger history already has these
  balances"** (section 4, step 8).
- With no General Ledger and no Trial Balance in the books, leave it unticked: the
  documents are posted against Opening Balance Equity, so their postings create the A/R
  and A/P balances.

### No QuickBooks files at all

For a small company, the setup interview's **Opening balances** step takes the bank, credit
card, loan and other account balances plus what each customer owes and what you owe each
vendor, as of the day before the start date. Each is balanced through Opening Balance
Equity (customers become invoices, vendors bills), respects the closing date, and
re-running the interview never doubles them.

---

## 6. Verify-your-data checklist

After a conversion with the assistant (start fresh or full history) the report card already proves the first four lines:
check that it says Ironbooks matches QuickBooks, and sign it. Run the rest in Ironbooks
against the same reports from QuickBooks **as of the cut-over day** before you stop using
the old file.

- [ ] **Trial Balance** matches QuickBooks line for line (Reports → Trial Balance). Total
      debits = total credits. (Invoices and bills post to Ironbooks' own A/R and A/P
      accounts unless you choose others under Setup > System Accounts. If QuickBooks used
      several A/R or A/P accounts, the balances brought over
      stay in those accounts, so the Trial Balance still matches line for line; the open
      documents and anything you enter or pay afterwards post to Ironbooks' own account, so
      from then on your receivables or payables are spread over both. The open-items step
      says so when it happens and, when it can, how to keep them in one account.)
- [ ] **A/R Aging Summary** matches, and the **count and total of open invoices** equals
      QB's Open Invoices report.
- [ ] **A/P Aging Summary** matches, and unpaid bill count/total equals QB's Unpaid Bills
      Detail.
- [ ] **Bank and credit card balances** match the QB registers and the statements.
- [ ] **Balance Sheet** total assets/liabilities/equity match.
- [ ] **Inventory Valuation** (quantity and value per item) matches.
- [ ] Spot-check 5–10 **customers and vendors** for contact info and terms.
- [ ] Each **item** points at the correct income/expense/COGS accounts: open it under
      Items to see its Income Account and Expense / COGS Account, or save one test
      invoice (not Pending: a pending invoice posts nothing), open it again and click
      **Journal** (Ctrl+Y) to see the accounts it posted to, then void it.
- [ ] **Sales tax rates** compute correctly on a test sale.
- [ ] **Closing date** is set and a **.bka backup** is saved off-machine.
- [ ] Run the built-in **Data Integrity** check (Integrity page) — zero issues.

---

## 7. Ongoing parity notes

- **Backups:** `.bka` files are portable zip archives. A *full backup* covers
  every company in the data directory; a *company backup* is a single tenant
  you can restore as a new company anywhere. Ironbooks also writes automatic
  **pre-operation backups** (last 5 kept) before restores and condense runs.
- **Condense/Archive** (QB "Condense Data" equivalent) lives on the Backup &
  Restore page: it summarizes closed-period detail to one entry per month and
  always writes a permanent archive `.bka` first. It is irreversible except by
  restoring that archive.
- **Bank imports:** OFX, QFX, QBO, CSV and Excel are supported; CSV / Excel
  have a full column mapper (separate debit/credit columns, date format, skip
  rows, sign flip) with a preview before anything is committed. Amounts such as
  `(12.50)`, `12.50-` and `$1,250.00` are understood, a `-` in an empty Debit or
  Credit cell counts as blank, and a file with an amount or date that is not
  real (`NaN`, Feb 30) is refused with the row number instead of being imported.
  Importing the same file again (or twice at once) adds nothing. Dates must carry
  their year: `01/31`, `Jan 31` and similar are refused with the row number rather than
  guessed; an Excel date serial (`46053`, from a re-saved CSV) and `YYYYMMDD` are read as
  dates. A statement
  **PDF, scan or photo** is read on this computer (text layer or offline OCR —
  your AI is asked only under its usual routing rules), and its rows are shown
  for review and **tied out** to the statement's opening and closing balances;
  a statement that doesn't tie out is only imported if you say so.
- **Batch work after the move:** *Accountant → Batch Enter Transactions* takes checks, deposits,
  card charges / credits, invoices, credit memos, bills, bill credits and journal entries typed
  or pasted from Excel — with item lines (quantity, rate, tax code, sales tax item), split lines,
  Customer:Job and check numbers — and saves each through its normal form, so the postings are
  the same as entering them one by one. *Batch Delete/Void* voids transactions in bulk and
  deletes General Journal entries, estimates, sales orders and purchase orders where QuickBooks
  allows it; deleted ones can be restored from the same screen.
- **IIF details:** names an IIF transaction uses on an A/R or A/P line that are
  not on your lists are added (as QuickBooks does), so those lines keep their
  name. Budgets (`!BUD`) land in the fiscal year each month belongs to.
