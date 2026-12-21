/**
 * The name a paycheck line groups under on reports, pay stubs and liability balances: the line's
 * name without the detail the app adds after it, "Regular Pay (40 hrs @ 25.00)",
 * "State Withholding (CA)", "Workers Compensation (8810)".
 *
 * Only a bracket that follows a SPACE at the very end is detail. The three copies of this used
 * to cut from the first "(" anywhere, so an item called "401(k)" was reported as "401", and
 * "401(k)" and "401(a)" were added together.
 */
export function stripLineDetail(name: string): string {
  return name.replace(/\s+\([^()]*\)\s*$/, '').trim();
}
