/**
 * "QuickBooks names" on Help & Glossary: every QuickBooks Desktop screen name beside the Ironbooks
 * screen it became, with its place in the menu. It is the list docs/guide/quickbooks-names.md
 * prints (lib/kb quickBooksNameScreens), shown here because the installed app has no docs folder
 * and the how-to "Where is the QuickBooks screen I am used to?" sends people to it.
 */
import Link from 'next/link';
import { menuPath, quickBooksNameScreens } from '@/lib/kb';

export default function QuickBooksNames() {
  const rows = quickBooksNameScreens();
  return (
    <details className="rounded-2xl border border-slate-100 bg-white p-6 shadow-xl" data-qb-names>
      <summary className="cursor-pointer text-sm font-semibold text-electric hover:underline">
        Show all {rows.length} QuickBooks names
      </summary>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="text-xs uppercase text-navy/50">
              <th scope="col" className="py-2 pr-4">In QuickBooks Desktop</th>
              <th scope="col" className="py-2 pr-4">In Ironbooks</th>
              <th scope="col" className="py-2">Menu</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={`${s.qb}|${s.path}`} className="border-t border-slate-100" data-qb-name={s.qb}>
                <td className="py-1.5 pr-4 text-navy">{s.qb}</td>
                <td className="py-1.5 pr-4">
                  <Link href={s.path} className="font-semibold text-electric hover:underline">
                    {s.label}
                  </Link>
                </td>
                <td className="py-1.5 text-navy/50">{menuPath(s.path) ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
