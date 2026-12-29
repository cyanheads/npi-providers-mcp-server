/**
 * @fileoverview Weigh what CMS files say about one NPI: the monthly deactivation report first, then
 * each later weekly file in date order, the latest statement winning.
 * @module services/nppes/deactivation-evidence
 */
import { shiftIsoDate } from '@/utils/iso-date.js';
import type { WeeklyFile, WeeklyUpdate } from './weekly-file.js';

/** Why a CMS file could not be read. */
export type DeactivationReportFailureCause = 'timeout' | 'download_failed' | 'unreadable';

/** Why a stretch of days after the monthly report has no weekly evidence. */
export type WeeklyGapCause = DeactivationReportFailureCause | 'not_listed';

/** The monthly report: every NPI deactivated by `asOf`, with its date. */
export interface MonthlyReport {
  asOf: string;
  dates: ReadonlyMap<string, string>;
}

/** Days CMS's index has no weekly file for, though it lists a later one. */
export interface UnlistedDays {
  from: string;
  name?: never;
  through: string;
}

/** One stretch of days after the monthly report, in date order: its weekly file, or why there is none. */
export type WeekReading =
  | { from: string; status: 'applied'; through: string; update: WeeklyUpdate }
  | { cause: WeeklyGapCause; from: string; status: 'missing'; through: string };

/** What the files establish about an NPI. */
export interface Deactivation {
  on: string;
  /** The file that first gave the date. */
  source: 'monthly' | 'weekly';
  /** A missing week comes after the evidence, and could hold a reactivation or a newer date. */
  unsettled: boolean;
}

/**
 * The weekly files that add to a report dated `asOf`, in date order, with the days between them
 * that no file covers. The first file starts on the report's own date and still adds to it: CMS
 * issues the report early that morning, before most of the day's deactivations.
 *
 * A file that ends after `today` can't be complete, so it is left out, as is one that ends before
 * it starts. Neither is taken as coverage.
 */
export function weeksAfter(
  asOf: string,
  listed: readonly WeeklyFile[],
  today: string,
): (WeeklyFile | UnlistedDays)[] {
  const files = listed
    .filter(({ from, through }) => through >= asOf && through <= today && from <= through)
    .sort((a, b) => a.through.localeCompare(b.through) || a.from.localeCompare(b.from));
  const weeks: (WeeklyFile | UnlistedDays)[] = [];
  let next = asOf;
  for (const file of files) {
    if (file.from > next) weeks.push({ from: next, through: shiftIsoDate(file.from, -1) });
    weeks.push(file);
    next = shiftIsoDate(file.through, 1);
  }
  return weeks;
}

/** The deactivation the files leave standing for `npi`, or `undefined` when they establish none. */
export function findDeactivation(
  npi: string,
  report: MonthlyReport,
  weeks: readonly WeekReading[],
): Deactivation | undefined {
  const key = Number(npi);
  const reported = report.dates.get(npi);
  let standing: Deactivation | undefined = reported
    ? { on: reported, source: 'monthly', unsettled: false }
    : undefined;
  for (const week of weeks) {
    if (week.status === 'missing') {
      if (standing) standing = { ...standing, unsettled: true };
      continue;
    }
    const on = week.update.deactivated.get(key);
    if (on) {
      standing = {
        on,
        source: standing?.on === on ? standing.source : 'weekly',
        unsettled: false,
      };
    } else if (week.update.active.includes(key)) standing = undefined;
  }
  return standing;
}
