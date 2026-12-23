"use client";

/**
 * Migrate from QuickBooks.
 *
 *   Step 1 (start here) — Chart of accounts and lists: IIF / CSV / Excel import of the chart of accounts (full
 *                       hierarchy), customers & jobs, vendors, items, classes, employees and the
 *                       other QuickBooks lists (ListImport.tsx).
 *   Step 2 — History: the QuickBooks General Ledger report (Excel, CSV or PDF) becomes part of
 *                       the record, reconciled account by account (GlWizard.tsx).
 *   Step 3 — Open invoices & bills: unpaid invoices / bills become real documents without
 *                       changing the A/R and A/P totals (OpenItemsImport.tsx).
 *   Step 4 — Export: any list (or the journal) back out as CSV / Excel / IIF (ExportLists.tsx).
 *   Payroll year-to-date amounts are entered on Payroll › Setup (app/employees/setup).
 *
 * Everything runs on this computer: files are read locally and sent only to the local server.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Upload } from "lucide-react";
import { Card, PageHeader } from "@/components/ui";
import { GlWizard } from "./GlWizard";
import { ListImport } from "./ListImport";
import { OpenItemsImport } from "./OpenItemsImport";
import { ExportLists } from "./ExportLists";
import { ConversionAssistant } from "./ConversionAssistant";
import { AfterConversion } from "./AfterConversion";

function Section({
  title,
  open,
  onToggle,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <Card className="p-0 overflow-hidden">
      <button
        type="button"
        className="w-full flex items-center justify-between p-6 text-left"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="text-lg font-bold text-navy">{title}</span>
        {open ? (
          <ChevronDown className="h-5 w-5" />
        ) : (
          <ChevronRight className="h-5 w-5" />
        )}
      </button>
      {open && <div className="px-6 pb-6">{children}</div>}
    </Card>
  );
}

export default function QbImportPage() {
  // Step 1 is where a conversion starts (the chart of accounts first): open from the start.
  const [showLists, setShowLists] = useState(true);
  const [showOpenItems, setShowOpenItems] = useState(false);
  const [showExport, setShowExport] = useState(false);
  // The step-by-step screens (one file at a time) sit under the Conversion Assistant.
  const [showAdvanced, setShowAdvanced] = useState(false);
  // File > Utilities > Export Lists to IIF Files (electron/menuRoutes.js) opens straight onto the export and scrolls to it.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("tab") === "export") {
      setShowExport(true);
      setTimeout(() => {
        document.getElementById("qb-export-section")?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 80);
    }
  }, []);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Migrate from QuickBooks" icon={Upload} />

      <div className="max-w-5xl mx-auto space-y-6">
        {/* A company that was converted: what is still to do, before anything else. */}
        <AfterConversion card />
        <Card className="p-6 space-y-4">
          <div>
            <h2 className="text-lg font-bold text-navy">
              Convert from QuickBooks
            </h2>
            <p className="text-sm text-navy/70">
              Bring your lists, every open invoice and unpaid bill, and either
              your balances on the day before you start (start fresh) or every
              transaction from the General Ledger (full history), in one go.
              Your files never leave this computer.
            </p>
          </div>
          <ConversionAssistant />
        </Card>

        <Section
          title="Import one file at a time (advanced): full General Ledger history and single lists"
          open={showAdvanced}
          onToggle={() => setShowAdvanced((v) => !v)}
        >
          <div className="space-y-6">
            <Card className="p-6 space-y-2">
              <p className="text-navy">
                Move your books from QuickBooks Desktop step by step,{" "}
                <b>in this order</b>. Your files never leave this computer.
              </p>
              <ol className="list-decimal pl-5 text-sm text-navy/70 space-y-1">
                <li>
                  <b>Chart of accounts and lists (start here):</b> import your
                  chart of accounts first — it replaces Ironbooks&apos; starter
                  accounts — then customers and jobs, vendors, items and
                  employees, from QuickBooks IIF, CSV or Excel exports (File
                  &rsaquo; Utilities &rsaquo; Export &rsaquo; Lists to IIF Files
                  exports them all in one file).
                </li>
                <li>
                  <b>History:</b> upload your General Ledger report. We rebuild
                  every transaction, check that each one balances, and prove
                  that every account ends with exactly the same balance as in
                  QuickBooks before anything is saved.
                </li>
                <li>
                  <b>Open invoices and bills:</b> bring each unpaid invoice and
                  bill over as a real document so you can receive payments and
                  pay bills right away — your totals stay exactly the same.
                </li>
                <li>
                  <b>Payroll mid-year?</b> Enter each employee&apos;s
                  year-to-date pay on{" "}
                  <Link
                    href="/employees/setup"
                    className="text-electric underline"
                  >
                    Payroll setup
                  </Link>{" "}
                  so W-2s, 941s and wage limits are right.
                </li>
              </ol>
            </Card>

            <Section
              title="Step 1 · Chart of accounts and lists (IIF / CSV / Excel) — start here"
              open={showLists}
              onToggle={() => setShowLists((v) => !v)}
            >
              <ListImport />
            </Section>

            <div className="space-y-3">
              <h2 className="text-lg font-bold text-navy">
                Step 2 · History from your General Ledger
              </h2>
              <p className="text-sm text-navy/60">
                After your chart of accounts is in (Step 1): each QuickBooks
                account then finds its account here by name.
              </p>
              <GlWizard />
            </div>

            <Section
              title="Step 3 · Open invoices and unpaid bills"
              open={showOpenItems}
              onToggle={() => setShowOpenItems((v) => !v)}
            >
              <OpenItemsImport />
            </Section>
          </div>
        </Section>

        <div id="qb-export-section">
          <Section
            title="Export lists and transactions"
            open={showExport}
            onToggle={() => setShowExport((v) => !v)}
          >
            <ExportLists />
          </Section>
        </div>
      </div>
    </main>
  );
}
