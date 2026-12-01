/**
 * Reports section layout — attaches the print stylesheet to every report page (window.print()
 * support without touching globals.css), the company logo that prints at the top of a report,
 * and column resizing (drag a heading's edge) for every report table.
 */
import './print.css';
import { ReportBrandMark } from './_components/ReportBrandMark';
import { ReportColumnSizer } from './_components/ReportColumnSizer';

export default function ReportsLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {/* The company logo: on paper only (Preferences > Company > Branding). */}
      <ReportBrandMark />
      {/* Drag a column heading's right edge to resize it; double-click it to reset. */}
      <ReportColumnSizer />
      {children}
    </>
  );
}
