/**
 * @fileoverview One page of a group practice's Medicare clinician roster, for a
 * standalone `group_npi` search: rows, group enrollments, exact total, paging and guidance.
 * @module mcp-server/group-roster
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  companionUnreadNotice,
  revalidationDateNotice,
  undatedNotice,
} from '@/mcp-server/medicare-facts.js';
import { getCmsDataService } from '@/services/cms/cms-data-service.js';
import type { GroupClinician, GroupEnrollment, GroupRosterResult } from '@/services/cms/types.js';

/**
 * A roster page. `nextPage` is absent on the last one, and `groupEnrollments` when no enrollment
 * has reassignment rows; `notice` holds the guidance sentences.
 */
interface GroupRosterPage {
  cmsReleases?: GroupRosterResult['cmsReleases'];
  groupEnrollments?: GroupEnrollment[];
  nextPage?: { limit: number; skip: number };
  notice: string[];
  providers: (GroupClinician & { type: 'individual' })[];
  totalCount?: number;
}

/** Why an NPI with only individual enrollments has no roster, claiming no more than was read. */
function individualOnlyText(
  groupNpi: string,
  { additionalOnly, companionUnread }: Extract<GroupRosterResult, { kind: 'individual_only' }>,
): string {
  if (additionalOnly) {
    return `CMS Public Provider Enrollment prints no enrollment under NPI ${groupNpi} and lists it as an additional NPI only on individual enrollments (no organization O* enrollments), so it has no clinician roster. npi_get_provider with include: ["medicare"] shows the NPI each one is printed under.`;
  }
  const only = companionUnread
    ? `CMS Public Provider Enrollment prints NPI ${groupNpi} only on individual enrollments.`
    : `NPI ${groupNpi} has only individual Medicare enrollments in CMS Public Provider Enrollment (no organization O* enrollments).`;
  return `${only} To look up which group practices an individual clinician bills through, call npi_get_provider with include: ["groups"].`;
}

/**
 * How many of a roster's enrollments CMS prints under another NPI, and which NPI that is where
 * `groupEnrollments` doesn't say: it lists only the enrollments that have clinicians.
 */
function additionalEnrollmentNotice(
  groupNpi: string,
  {
    additionalEnrollments,
    enrollmentCount,
    groupEnrollments,
    printedNpisUnread,
  }: Extract<GroupRosterResult, { kind: 'roster' }>,
): string[] {
  if (additionalEnrollments.length === 0) return [];
  const shown = new Set(groupEnrollments.map(({ enrollmentId }) => enrollmentId));
  const byPrintedNpi = Map.groupBy(additionalEnrollments, (e) => e.listedUnderNpi);
  const unprinted = (byPrintedNpi.get(undefined) ?? []).map((e) => e.enrollmentId);
  byPrintedNpi.delete(undefined);
  const unshown = [...byPrintedNpi].flatMap(([npi, enrollments]) => {
    const ids = enrollments.map((e) => e.enrollmentId).filter((id) => !shown.has(id));
    return ids.length > 0 ? [`${ids.join(', ')} (printed under NPI ${npi})`] : [];
  });
  const pointer = groupEnrollments.some((e) => e.listedUnderNpi !== undefined)
    ? ' (see listedUnderNpi in groupEnrollments)'
    : '';
  return [
    `CMS prints ${additionalEnrollments.length} of the ${enrollmentCount} organization enrollment(s) under another NPI, which can belong to a different organization, and lists NPI ${groupNpi} there as an additional one${pointer}.`,
    ...(unshown.length > 0
      ? [
          `groupEnrollments leaves out enrollments that no clinician reassigns benefits to: ${unshown.join('; ')}.`,
        ]
      : []),
    ...(unprinted.length > 0
      ? [
          printedNpisUnread
            ? `The NPI printed on ${unprinted.join(', ')} could not be read from Public Provider Enrollment; retry the call to get it.`
            : `The main Public Provider Enrollment file has no row for ${unprinted.join(', ')}, so the NPI printed there is unknown.`,
        ]
      : []),
  ];
}

/** Read the roster for an organization NPI whose check digit already passed, and cut one page. */
export async function groupRosterPage(
  { groupNpi, limit, skip }: { groupNpi: string; limit: number; skip: number },
  ctx: Context,
): Promise<GroupRosterPage> {
  const roster = await getCmsDataService().fetchGroupRoster(groupNpi, ctx);
  const releases =
    Object.keys(roster.cmsReleases).length > 0 ? { cmsReleases: roster.cmsReleases } : {};
  // What holds for the whole roster, after what its page or kind says.
  const sourceNotice = [
    ...companionUnreadNotice(roster.companionUnread ? ['enrollments'] : []),
    ...undatedNotice(
      roster.kind === 'roster' ? ['enrollments', 'reassignments'] : ['enrollments'],
      roster.cmsReleases,
    ),
  ];

  switch (roster.kind) {
    case 'not_found':
      return {
        ...releases,
        providers: [],
        notice: [
          roster.companionUnread
            ? `CMS Public Provider Enrollment prints no enrollment under NPI ${groupNpi}.`
            : `No CMS Medicare Public Provider Enrollment record was found for NPI ${groupNpi}. Non-Medicare groups and practices enrolled after the current PPE release do not appear here; verify the organization in NPPES with npi_get_provider.`,
          ...sourceNotice,
        ],
      };

    case 'individual_only':
      return {
        ...releases,
        providers: [],
        notice: [individualOnlyText(groupNpi, roster), ...sourceNotice],
      };

    case 'roster': {
      const rosterNotice = [...additionalEnrollmentNotice(groupNpi, roster), ...sourceNotice];
      const totalCount = roster.clinicians.length;
      const groupEnrollments = [...roster.groupEnrollments];
      const everyPage = {
        ...releases,
        ...(groupEnrollments.length > 0 ? { groupEnrollments } : {}),
        totalCount,
      };
      if (totalCount === 0) {
        return {
          ...everyPage,
          providers: [],
          notice: [
            `CMS Public Provider Enrollment lists ${roster.enrollmentCount} organization enrollment(s) for NPI ${groupNpi}, but no clinicians currently reassign Medicare benefits to them in CMS Revalidation Reassignment.`,
            ...rosterNotice,
            ...revalidationDateNotice(groupEnrollments),
          ],
        };
      }
      if (skip >= totalCount) {
        return {
          ...everyPage,
          providers: [],
          notice: [
            `No clinicians at skip ${skip}: this group roster has ${totalCount} distinct clinician(s) — page back with a lower skip.`,
            ...rosterNotice,
            ...revalidationDateNotice(groupEnrollments),
          ],
        };
      }

      const providers = roster.clinicians
        .slice(skip, skip + limit)
        .map((clinician) => ({ ...clinician, type: 'individual' as const }));
      const nextSkip = skip + limit;
      const hasMore = skip + providers.length < totalCount;
      const notice: string[] = [];
      if (roster.rawRowCount > totalCount) {
        notice.push(
          `Deduplicated ${roster.rawRowCount} CMS reassignment row(s) across ${roster.enrollmentCount} organization enrollment(s) to ${totalCount} distinct clinician(s).`,
        );
      }
      if (hasMore) {
        notice.push(
          `Showing ${providers.length} of ${totalCount} clinicians; next page is skip ${nextSkip} (limit ${limit}).`,
        );
      }
      notice.push(...rosterNotice, ...revalidationDateNotice([...groupEnrollments, ...providers]));
      return {
        ...everyPage,
        ...(hasMore ? { nextPage: { skip: nextSkip, limit } } : {}),
        providers,
        notice,
      };
    }
  }
}
