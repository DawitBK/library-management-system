/** Money is stored as integer minor units (santim); this is the only place it becomes text. */
export function formatMoney(minor: number | null | undefined, currency = 'ETB'): string {
  if (minor === null || minor === undefined) return '–';
  try {
    return new Intl.NumberFormat('en-ET', {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
    }).format(minor / 100);
  } catch {
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }
}

/** "12.50" -> 1250. Returns null for anything that is not a plain non-negative amount. */
export function parseMoney(input: string): number | null {
  const t = input.trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const [whole, frac = ''] = t.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

/** Minor units as an editable decimal string ("1250" -> "12.50"). */
export function toInput(minor: number | null | undefined): string {
  if (minor === null || minor === undefined) return '';
  return (minor / 100).toFixed(2);
}

/**
 * Dates are shown in the library's time zone, whatever zone the server or the browser is in, so the desk
 * and the messages to members name the same day. Set it to the same value as the API's LIBRARY_TIME_ZONE.
 */
const TIME_ZONE = process.env.NEXT_PUBLIC_LIBRARY_TIME_ZONE ?? 'Africa/Addis_Ababa';

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '–';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString('en-GB', {
        timeZone: TIME_ZONE,
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '–';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString('en-GB', {
        timeZone: TIME_ZONE,
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
}

export function label(value: string): string {
  const t = value.replace(/_/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}
