/**
 * Reports section layout — exists solely to attach the print stylesheet to
 * every report page (window.print() support without touching globals.css), and the company logo
 * that prints at the top of a report.
 */
import './print.css';
import { ReportBrandMark } from './_components/ReportBrandMark';

export default function ReportsLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {/* The company logo: on paper only (Preferences > Company > Branding). */}
      <ReportBrandMark />
      {children}
    </>
  );
}
