/**
 * @fileoverview Calendar dates in CMS files, rewritten as ISO dates that sort and compare as text.
 * @module utils/iso-date
 */

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD`, or `undefined` when the calendar has no such day (`02/30`). */
export function isoDate(year: string, month: string, day: string): string | undefined {
  const iso = [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-');
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().startsWith(iso)
    ? iso
    : undefined;
}

/** The ISO date of a `MM/DD/YYYY` cell, or `undefined` for any other text. */
export function isoDateFromCell(cell: string): string | undefined {
  const parts = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(cell);
  return parts?.[1] && parts[2] && parts[3] ? isoDate(parts[3], parts[1], parts[2]) : undefined;
}

/** The ISO date `days` after `iso`; negative counts back. */
export function shiftIsoDate(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * DAY_MS).toISOString().slice(0, 10);
}
