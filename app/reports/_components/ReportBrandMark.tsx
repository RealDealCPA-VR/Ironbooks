'use client';
/**
 * The company logo at the top of a report printed with the Print button (window.print()).
 * Hidden on screen (app/reports/print.css shows it on paper only). The PDF export draws the same
 * logo itself (lib/export/reportPdf.ts). Renders nothing for a company with no logo.
 */
import * as React from 'react';
import { api } from '@/lib/client';

export function ReportBrandMark() {
  const [src, setSrc] = React.useState<string | null>(null);
  React.useEffect(() => {
    let live = true;
    api
      .get<{ hasLogo: boolean; logoVersion: string | null }>('/api/company/branding')
      .then((b) => {
        if (live && b.hasLogo) setSrc(`/api/company/branding/logo?v=${encodeURIComponent(b.logoVersion ?? '')}`);
      })
      .catch(() => undefined); // no logo on paper is never worth an error on screen
    return () => {
      live = false;
    };
  }, []);
  if (!src) return null;
  return (
    <div className="report-brand-mark" aria-hidden="true">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" />
    </div>
  );
}

export default ReportBrandMark;
