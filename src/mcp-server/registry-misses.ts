/**
 * @fileoverview What npi_get_provider says about NPIs the registry has no record for: a row for each,
 * the CMS deactivation files consulted, and the guidance that goes with them.
 * @module mcp-server/registry-misses
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  type DeactivationReportFailureCause,
  findDeactivation,
  type WeeklyGapCause,
} from '@/services/nppes/deactivation-evidence.js';
import type { DeactivationReportResult } from '@/services/nppes/deactivation-report.js';

const REPORT_UNAVAILABLE_NOTICE: Record<DeactivationReportFailureCause, string> = {
  timeout: 'The monthly CMS deactivation report timed out. Status is unknown for registry misses.',
  download_failed:
    'The monthly CMS deactivation report could not be downloaded. Status is unknown for registry misses.',
  unreadable:
    'The monthly CMS deactivation report could not be read due to an unexpected format. Status is unknown for registry misses.',
};

const GAP_CAUSE_TEXT: Record<WeeklyGapCause, string> = {
  timeout: 'timed out',
  download_failed: 'could not be downloaded',
  unreadable: 'could not be read due to an unexpected format',
  not_listed: 'not listed by CMS',
};

const SOURCE_TEXT = { monthly: 'monthly CMS report', weekly: 'weekly CMS file' } as const;

/** One `notFound` row. A row without `deactivatedOn` leaves the NPI's status unknown. */
export const RegistryMissSchema = z
  .object({
    npi: z.string().describe('The requested NPI with no record.'),
    reason: z.string().describe('Why it returned nothing (e.g. no registry record).'),
    deactivatedOn: z.iso
      .date()
      .optional()
      .describe('Deactivation date when CMS lists this NPI and reason is deactivated.'),
    deactivationSource: z
      .enum(['monthly', 'weekly'])
      .optional()
      .describe(
        'Which CMS file gives deactivatedOn: the monthly deactivation report, or a weekly file published after it. Present with deactivatedOn.',
      ),
  })
  .describe('A requested NPI that returned no record.');

type RegistryMiss = z.infer<typeof RegistryMissSchema>;

/** The CMS files consulted, as the tool reports them. */
interface DeactivationCoverage {
  deactivationReportDate?: string | undefined;
  weeklyUpdatesThrough?: string | undefined;
}

/** Rows, file coverage and one guidance text for `npis`, all confirmed registry misses. */
export function describeMisses(
  npis: readonly string[],
  result: DeactivationReportResult,
): { coverage: DeactivationCoverage; notFound: RegistryMiss[]; notice: string } {
  const undated = (npi: string) => ({
    npi,
    reason: 'No record in the NPPES registry for this NPI.',
  });
  if (result.status === 'failed') {
    return {
      coverage: {},
      notFound: npis.map(undated),
      notice: REPORT_UNAVAILABLE_NOTICE[result.cause],
    };
  }

  const { snapshot, weeks } = result;
  const unsettled: string[] = [];
  const notFound = npis.map((npi): RegistryMiss => {
    const deactivation = findDeactivation(npi, snapshot, weeks);
    if (!deactivation) return undated(npi);
    if (deactivation.unsettled) unsettled.push(npi);
    return {
      npi,
      reason: 'deactivated',
      deactivatedOn: deactivation.on,
      deactivationSource: deactivation.source,
    };
  });

  const notices = ['Status is unknown for registry misses without a reported deactivation date.'];
  const gaps = weeks.filter((week) => week.status === 'missing');
  if (gaps.length > 0) {
    const dates = gaps.map((gap) => `${gap.from} to ${gap.through} (${GAP_CAUSE_TEXT[gap.cause]})`);
    notices.push(
      `No weekly CMS file was applied for these dates: ${dates.join(', ')}. Deactivations and reactivations from those dates are missing here.`,
    );
    if (gaps.some((gap) => gap.cause !== 'not_listed')) {
      notices.push('Retry the call to request the failed files again.');
    }
  }
  if (unsettled.length > 0) {
    notices.push(
      `The deactivation reported for ${unsettled.join(', ')} comes from a file older than the missing dates, so it could since have been reversed or given a newer date.`,
    );
  }

  const latest = weeks.findLast((week) => week.status === 'applied');
  return {
    coverage: {
      deactivationReportDate: snapshot.asOf,
      ...(latest ? { weeklyUpdatesThrough: latest.through } : {}),
    },
    notFound,
    notice: notices.join(' '),
  };
}

/** A miss's reason, with the date and source of its deactivation when CMS gives one. */
export function missText({ deactivatedOn, deactivationSource, reason }: RegistryMiss): string {
  const source = deactivationSource ? ` (${SOURCE_TEXT[deactivationSource]})` : '';
  return deactivatedOn ? `${reason} on ${deactivatedOn}${source}` : reason;
}

/** The files behind the misses, or `undefined` when the monthly report could not be read. */
export function coverageText({
  deactivationReportDate,
  weeklyUpdatesThrough,
}: DeactivationCoverage): string | undefined {
  if (!deactivationReportDate) return;
  const weekly = weeklyUpdatesThrough
    ? `, weekly files applied through ${weeklyUpdatesThrough}`
    : '';
  return `CMS deactivation report as of ${deactivationReportDate}${weekly}`;
}
