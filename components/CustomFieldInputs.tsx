'use client';
/**
 * Custom fields on a record's form (Vendors, Items): the fields the company defined under
 * Preferences > Custom Fields, entered on the record and saved with it.
 *
 * Preferences let a company define fields for Customers, Vendors and Items and said "values are
 * entered on each record's form", but only the customer form had them: a vendor or item field
 * could be defined and never filled in. The values route (POST /api/custom-fields/values) has
 * always taken all three.
 */
import * as React from 'react';
import { Input, Label } from '@/components/ui';
import { api } from '@/lib/client';

export type CustomFieldEntity = 'customer' | 'vendor' | 'item';

type CustomFieldDefs = Record<string, Array<{ name: string }> | undefined>;

/** The names of the custom fields defined for `entity` (none until they load, or if refused). */
export function useCustomFieldNames(entity: CustomFieldEntity): string[] {
  const [names, setNames] = React.useState<string[]>([]);
  React.useEffect(() => {
    let cancelled = false;
    api
      .get<CustomFieldDefs>('/api/custom-fields')
      .then((defs) => {
        if (!cancelled) setNames((defs?.[entity] ?? []).map((d) => d.name));
      })
      .catch(() => {
        /* non-fatal: the form works without custom fields */
      });
    return () => {
      cancelled = true;
    };
  }, [entity]);
  return names;
}

/**
 * Save a record's custom-field values (nothing is sent when no field is defined).
 *
 * A new record: the fields that were filled in. An edit (`original` = the values the record
 * had): only the fields that changed, a cleared one as '' so it is removed. Nothing changed means
 * nothing is sent, so someone who may edit the record but not its custom fields is not told of a
 * failure for a save they never asked for.
 */
export async function saveCustomFieldValues(
  entity: CustomFieldEntity,
  id: string,
  names: string[],
  values: Record<string, string>,
  opts?: { original?: Record<string, string> | null },
): Promise<void> {
  if (names.length === 0) return;
  const payload: Record<string, string> = {};
  for (const name of names) {
    const v = (values[name] ?? '').trim();
    if (opts?.original !== undefined) {
      if (v !== (opts.original?.[name] ?? '').trim()) payload[name] = v;
    } else if (v !== '') payload[name] = v;
  }
  if (Object.keys(payload).length === 0) return;
  await api.post('/api/custom-fields/values', { entity, id, values: payload });
}

/** The inputs, one per defined field (nothing when none is defined). */
export function CustomFieldInputs({
  names,
  values,
  onChange,
  idPrefix = 'cf',
}: {
  names: string[];
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
  idPrefix?: string;
}) {
  if (names.length === 0) return null;
  return (
    <div className="border-t border-slate-100 pt-4" data-custom-fields="">
      <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-navy/50">Custom Fields</p>
      <div className="grid grid-cols-2 gap-3">
        {names.map((name, i) => (
          <div key={name}>
            <Label htmlFor={`${idPrefix}-${i}`}>{name}</Label>
            <Input id={`${idPrefix}-${i}`} value={values[name] ?? ''} onChange={(e) => onChange(name, e.target.value)} />
          </div>
        ))}
      </div>
    </div>
  );
}
