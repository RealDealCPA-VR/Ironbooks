/**
 * The home currencies offered when a company is set up (app/onboarding) and under Preferences >
 * Accounting (app/settings). One list for both screens: the two used to keep their own, and a
 * company set up in NZD, INR, BRL, SGD or HKD had no matching choice in Preferences, so the
 * Currency box showed USD instead of the company's real currency.
 */

export interface HomeCurrencyOption {
  /** Three-letter ISO 4217 code, as companies.settings.currency stores it. */
  value: string;
  label: string;
}

export const HOME_CURRENCIES: readonly HomeCurrencyOption[] = [
  { value: 'USD', label: 'USD — US Dollar ($)' },
  { value: 'EUR', label: 'EUR — Euro (€)' },
  { value: 'GBP', label: 'GBP — British Pound (£)' },
  { value: 'CAD', label: 'CAD — Canadian Dollar (C$)' },
  { value: 'AUD', label: 'AUD — Australian Dollar (A$)' },
  { value: 'NZD', label: 'NZD — New Zealand Dollar (NZ$)' },
  { value: 'JPY', label: 'JPY — Japanese Yen (¥)' },
  { value: 'CHF', label: 'CHF — Swiss Franc (Fr)' },
  { value: 'INR', label: 'INR — Indian Rupee (₹)' },
  { value: 'MXN', label: 'MXN — Mexican Peso (MX$)' },
  { value: 'BRL', label: 'BRL — Brazilian Real (R$)' },
  { value: 'SGD', label: 'SGD — Singapore Dollar (S$)' },
  { value: 'HKD', label: 'HKD — Hong Kong Dollar (HK$)' },
];

/**
 * The choices for a company whose home currency is `current`. A code not on the list (the setup
 * interview's API and PATCH /api/company take any three-letter code) is added as stored, so the
 * box shows what the company really uses instead of falling back to the first choice.
 */
export function homeCurrencyOptions(current?: string | null): HomeCurrencyOption[] {
  if (!current || HOME_CURRENCIES.some((c) => c.value === current)) return [...HOME_CURRENCIES];
  return [...HOME_CURRENCIES, { value: current, label: current }];
}
