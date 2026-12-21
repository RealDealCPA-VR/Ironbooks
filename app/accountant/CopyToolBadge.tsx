/**
 * A tag on an Accountant Center tool card in the accountant's working copy (gap audit F53-03,
 * F53-06): the card says before it is opened whether the tool can't save in the copy or whose
 * saves stay in it, as the banner and the tool's own page do. Nothing outside an Accountant's Copy.
 */
import { Badge } from '@/components/ui';
import { toolKeptInAccountantCopy, toolRefusedInAccountantCopy } from '@/lib/accountantCopyTools';

export function CopyToolBadge({ href, copyMode }: { href: string; copyMode: 'none' | 'client' | 'accountant' | null }) {
  if (copyMode !== 'accountant') return null;
  if (toolRefusedInAccountantCopy(href)) return <Badge tone="warning">Can&apos;t save in this copy</Badge>;
  if (toolKeptInAccountantCopy(href)) return <Badge tone="neutral">Stays in this copy</Badge>;
  return null;
}
