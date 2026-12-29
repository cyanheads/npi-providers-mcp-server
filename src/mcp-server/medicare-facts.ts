/**
 * @fileoverview CMS Medicare facts on a provider record: enrollment, ordering/referring,
 * opt-out, revocation and group-practice schemas, their Markdown, and the dataset labels
 * notices name them by.
 * @module mcp-server/medicare-facts
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import type {
  AdditionalNpiGap,
  CmsDatasetKey,
  CmsReleases,
  CompanionDatasetKey,
} from '@/services/cms/types.js';

const DATASET_LABELS: Record<CmsDatasetKey, string> = {
  enrollments: 'Public Provider Enrollment (enrollments)',
  orderRefer: 'Order and Referring (orderRefer)',
  optOuts: 'Opt Out Affidavits (optOuts)',
  revocations: 'Revoked Providers (revocations)',
  reassignments: 'Revalidation Reassignment (reassignments)',
};

/** The datasets as a notice names them, each with the output field it fills. */
export function datasetNames(keys: readonly CmsDatasetKey[]): string {
  return keys.map((key) => DATASET_LABELS[key]).join(', ');
}

const MedicareEnrollmentSchema = z
  .object({
    listedUnderNpi: z
      .string()
      .optional()
      .describe(
        "The NPI CMS prints for this enrollment, given when the enrollment lists this record's NPI as an additional one. The printed NPI can belong to a different organization or person.",
      ),
    state: z.string().optional().describe('Two-letter state code of the Medicare enrollment.'),
    type: z
      .string()
      .optional()
      .describe('CMS provider or supplier type description (PROVIDER_TYPE_DESC).'),
    canBill: z
      .boolean()
      .optional()
      .describe(
        'True for billing enrollments; false for order-and-referring-only (33-*) enrollments. Omitted when CMS leaves PROVIDER_TYPE_CD blank.',
      ),
  })
  .describe('A Medicare FFS enrollment record from CMS Public Provider Enrollment.');

const MedicareOrderReferSchema = z
  .object({
    partB: z
      .boolean()
      .optional()
      .describe('Eligible to order and refer Part B clinical laboratory and imaging services.'),
    dme: z
      .boolean()
      .optional()
      .describe(
        'Eligible to order Durable Medical Equipment, Prosthetics, Orthotics, and Supplies.',
      ),
    homeHealth: z.boolean().optional().describe('Eligible to order Home Health Agency services.'),
    powerMobility: z.boolean().optional().describe('Eligible to order Power Mobility Devices.'),
    hospice: z.boolean().optional().describe('Eligible to order Hospice services.'),
  })
  .describe('CMS Order and Referring eligibility flags.');

const MedicareOptOutSchema = z
  .object({
    state: z.string().optional().describe('Two-letter state code on the opt-out affidavit.'),
    specialty: z.string().optional().describe('CMS specialty listed on the opt-out affidavit.'),
    effectiveDate: z.string().optional().describe('Opt-out affidavit effective date (YYYY-MM-DD).'),
    endDate: z.string().optional().describe('Opt-out affidavit end date (YYYY-MM-DD).'),
    eligibleToOrderRefer: z
      .boolean()
      .optional()
      .describe('Whether the opted-out provider remains eligible to order and refer.'),
    lastUpdated: z
      .string()
      .optional()
      .describe('Date the opt-out affidavit row was last updated (YYYY-MM-DD).'),
  })
  .describe(
    'A Medicare opt-out affidavit from CMS Opt Out Affidavits (street address, city, and ZIP withheld).',
  );

const MedicareRevocationSchema = z
  .object({
    listedUnderNpi: z
      .string()
      .optional()
      .describe(
        "The NPI CMS prints for the revoked enrollment, given when the enrollment lists this record's NPI as an additional one. The printed NPI can belong to a different organization or person.",
      ),
    state: z.string().optional().describe('Two-letter state code of the revoked enrollment.'),
    type: z
      .string()
      .optional()
      .describe('CMS provider or supplier type description (PROVIDER_TYPE_DESC).'),
    reason: z.string().optional().describe('CMS revocation authority or reason (REVOCATION_RSN).'),
    effectiveDate: z.string().optional().describe('Revocation effective date (YYYY-MM-DD).'),
    barEndDate: z.string().optional().describe('Reenrollment bar expiration date (YYYY-MM-DD).'),
  })
  .describe('A Medicare revocation record from CMS Revoked Providers.');

export const MedicareStatusSchema = z
  .object({
    enrollments: z
      .array(MedicareEnrollmentSchema)
      .optional()
      .describe(
        'Medicare FFS enrollments from Public Provider Enrollment, including those that list this NPI as an additional one (see listedUnderNpi). Empty array means not listed in that release, unless the notice names this NPI or a companion file that could not be read; omitted means the dataset could not be read.',
      ),
    orderRefer: MedicareOrderReferSchema.nullable()
      .optional()
      .describe(
        'Ordering and referring eligibility from CMS Order and Referring. Null means not listed in that release; omitted means the file could not be read.',
      ),
    optOuts: z
      .array(MedicareOptOutSchema)
      .optional()
      .describe(
        'Medicare opt-out affidavits from CMS Opt Out Affidavits. Empty array means not listed in that release; omitted means the file could not be read.',
      ),
    revocations: z
      .array(MedicareRevocationSchema)
      .optional()
      .describe(
        'Medicare revocation records from CMS Revoked Providers, including those of enrollments that list this NPI as an additional one (see listedUnderNpi). Empty array means not listed in that release, unless the notice names this NPI or a companion file that could not be read; omitted means the dataset could not be read.',
      ),
  })
  .describe(
    'Medicare participation facts from CMS public files, present when include contains "medicare" and at least one dataset could be read. Empty arrays and orderRefer: null mean not listed, subject to what the notice says about additional NPIs; an omitted field means that dataset could not be read.',
  );

const RevalidationDueSchema = z
  .string()
  .optional()
  .describe(
    'Revalidation due date CMS lists for this enrollment alone (YYYY-MM-DD), or "TBD" when CMS has not set one. Omitted when CMS leaves it blank. It can be in the past: past dates stay listed, and CMS does not report whether the revalidation happened.',
  );

const IndividualEnrollmentSchema = z
  .object({
    enrollmentId: z.string().describe("CMS Individual Enrollment ID, the clinician's own."),
    revalidationDue: RevalidationDueSchema,
    state: z
      .string()
      .optional()
      .describe(
        'Individual State Code of this enrollment. Given only when the listed enrollments differ in state or specialty, unless CMS leaves it blank.',
      ),
    specialty: z
      .string()
      .optional()
      .describe(
        'CMS free-text specialty of this enrollment. Given only when the listed enrollments differ in state or specialty, unless CMS leaves it blank.',
      ),
  })
  .describe("One of a clinician's Medicare enrollments from CMS Revalidation Reassignment.");

/** A clinician's enrollment on a `group_npi` roster, which can span several group enrollments. */
export const RosterEnrollmentSchema = IndividualEnrollmentSchema.extend({
  groupEnrollmentIds: z
    .array(z.string().describe('A Group Enrollment ID.'))
    .optional()
    .describe(
      'The groupEnrollments this enrollment reassigns benefits to. Given only when groupEnrollments lists several.',
    ),
}).describe(
  "One of a clinician's Medicare enrollments that reassigns benefits to the organization.",
);

/** An organization's enrollment on a `group_npi` roster. */
export const GroupEnrollmentSchema = z
  .object({
    enrollmentId: z.string().describe("CMS Group Enrollment ID, the organization's own."),
    listedUnderNpi: z
      .string()
      .optional()
      .describe(
        'The NPI CMS prints for this enrollment, given when the enrollment lists group_npi as an additional one. The printed NPI can belong to a different organization. When CMS publishes no printed NPI for such an enrollment, or it could not be read, the notice names the enrollment instead.',
      ),
    state: z
      .string()
      .optional()
      .describe('Two-letter state code of the group enrollment, when present.'),
    revalidationDue: RevalidationDueSchema,
  })
  .describe("One of the organization's Medicare enrollments that clinicians reassign benefits to.");

export const GroupPracticeSchema = z
  .object({
    npi: z
      .string()
      .optional()
      .describe(
        'The one NPI CMS Public Provider Enrollment prints for this group enrollment. CMS can list more NPIs for the same enrollment, so a different NPI does not rule this group out; npi_search_providers with group_npi checks one. Omitted when PPE lags behind monthly Reassignment or could not be read.',
      ),
    enrollmentId: GroupEnrollmentSchema.shape.enrollmentId,
    name: z.string().describe('Group legal business name (Group Legal Business Name).'),
    state: z.string().optional().describe('Two-letter group state code, when present.'),
    reassignments: z
      .number()
      .optional()
      .describe(
        'CMS count of reassignment and physician assistant rows under this Group Enrollment ID (per-enrollment count, not distinct organization clinicians).',
      ),
    revalidationDue: RevalidationDueSchema,
    individualEnrollments: z
      .array(IndividualEnrollmentSchema)
      .optional()
      .describe(
        "The clinician's own enrollments that reassign benefits to this group enrollment, each with its own due date. Omitted when CMS lists no enrollment ID for them.",
      ),
  })
  .describe(
    "A Medicare group practice affiliation from CMS Revalidation Reassignment, one per Group Enrollment ID. Its enrollmentId, state and revalidationDue are the group enrollment's.",
  );

export const CmsReleasesSchema = z
  .object({
    enrollments: z
      .string()
      .optional()
      .describe('Release label for CMS Public Provider Enrollment, when consulted.'),
    orderRefer: z
      .string()
      .optional()
      .describe('Release label for CMS Order and Referring, when consulted.'),
    optOuts: z
      .string()
      .optional()
      .describe('Release label for CMS Opt Out Affidavits, when consulted.'),
    revocations: z
      .string()
      .optional()
      .describe('Release label for CMS Revoked Medicare Providers and Suppliers, when consulted.'),
    reassignments: z
      .string()
      .optional()
      .describe(
        'Release label for CMS Revalidation Clinic Group Practice Reassignment, when consulted.',
      ),
  })
  .describe('Release labels of the CMS datasets consulted for this response.');

/** A group enrollment, affiliation or roster row: a due date of its own, of its enrollments, or both. */
interface RevalidationDates {
  individualEnrollments?: readonly RevalidationDates[] | undefined;
  revalidationDue?: string | undefined;
}

function hasRevalidationDate(listed: RevalidationDates): boolean {
  return (
    (listed.revalidationDue !== undefined && listed.revalidationDue !== 'TBD') ||
    (listed.individualEnrollments?.some(hasRevalidationDate) ?? false)
  );
}

/**
 * The caveat a listed revalidation date needs, for a handler's notice: nothing in the rows says
 * what a past date means, and it reads as a lapse. Empty when nothing listed has a date.
 */
export function revalidationDateNotice(listed: readonly RevalidationDates[]): string[] {
  return listed.some(hasRevalidationDate)
    ? [
        'Each revalidation due date is the one CMS lists for that enrollment alone. Past dates stay listed, and CMS does not report whether the revalidation happened, so a past date shows neither a lapsed nor a completed revalidation.',
      ]
    : [];
}

/**
 * Says the results may lack enrollments that list a requested NPI as an additional one, naming the
 * datasets whose companion file went unread. Empty when there are none.
 */
export function companionUnreadNotice(datasets: readonly CompanionDatasetKey[]): string[] {
  return datasets.length > 0
    ? [
        `CMS prints one NPI per enrollment and lists any others in a companion file, which could not be read for: ${datasetNames(datasets)}. Enrollments that list a requested NPI as an additional one may be missing from these results, so an empty result does not rule one out; retry the call.`,
      ]
    : [];
}

/** Says what the Medicare fields leave out about each NPI that CMS lists as an additional one. */
export function additionalNpiNotices(gaps: readonly AdditionalNpiGap[]): string[] {
  return [
    ...companionUnreadNotice(
      gaps.flatMap((gap) => (gap.reason === 'companion_unread' ? [gap.dataset] : [])),
    ),
    ...gaps.flatMap((gap) => {
      if (gap.reason === 'companion_unread') return [];
      const listed = `CMS lists NPI ${gap.npi} as an additional NPI on enrollment(s) ${gap.enrollmentIds.join(', ')}`;
      const dataset = datasetNames([gap.dataset]);
      return gap.reason === 'rows_unread'
        ? [`${listed} in ${dataset}, but the details could not be read; retry the call.`]
        : [`${listed}, but ${dataset} has no matching row, so the details are unknown.`];
    }),
  ];
}

/**
 * Says whose the rows under another NPI can be. An individual's enrollment often lists the NPI of a
 * colleague or an employer, so without this such a row reads as the requested provider's own.
 * Empty when no status has one.
 */
export function listedUnderNotice(
  statuses: readonly (z.infer<typeof MedicareStatusSchema> | undefined)[],
): string[] {
  return statuses.some((status) =>
    [...(status?.enrollments ?? []), ...(status?.revocations ?? [])].some((e) => e.listedUnderNpi),
  )
    ? [
        "Enrollments and revocations with listedUnderNpi are printed under that NPI, which can belong to a different organization or person; look it up with npi_get_provider before treating them as the requested provider's own.",
      ]
    : [];
}

/** Names the datasets whose rows are given without a release label. Empty when every one is dated. */
export function undatedNotice(
  datasets: readonly CmsDatasetKey[],
  releases: CmsReleases | undefined,
): string[] {
  const undated = (Object.keys(DATASET_LABELS) as CmsDatasetKey[]).filter(
    (key) => datasets.includes(key) && releases?.[key] === undefined,
  );
  return undated.length > 0
    ? [
        `CMS returned no release label for: ${datasetNames(undated)}. The results were read, but their release date is unknown; retry the call to get it.`,
      ]
    : [];
}

/** One enrollment's present fields as escaped text, its ID first. */
function enrollmentText(
  e: z.infer<typeof GroupEnrollmentSchema> & z.infer<typeof RosterEnrollmentSchema>,
): string {
  const groupIds = e.groupEnrollmentIds;
  return escapeMarkdownInline(
    [
      e.enrollmentId,
      e.listedUnderNpi && `listed under NPI ${e.listedUnderNpi}`,
      e.state,
      e.specialty,
      e.revalidationDue && `revalidation due date ${e.revalidationDue}`,
      groupIds && `group enrollment${groupIds.length === 1 ? '' : 's'} ${groupIds.join(', ')}`,
    ]
      .filter(Boolean)
      .join(' — '),
  );
}

/** Render a roster's enrollments: a single one on its label's line, several as a list under it. */
export function renderEnrollments(
  label: string,
  enrollments: readonly Parameters<typeof enrollmentText>[0][],
): string[] {
  const items = enrollments.map(enrollmentText);
  return items.length === 1
    ? [`**${label}:** ${items[0]}`]
    : [`**${label}s:**`, ...items.map((item) => `- ${item}`)];
}

/** Render optional CMS Medicare group practices on an individual provider record. */
export function renderGroups(groups: z.infer<typeof GroupPracticeSchema>[]): string[] {
  if (groups.length === 0) {
    return ['\n**Medicare group practices:** None listed'];
  }
  const lines = ['\n**Medicare group practices:**'];
  for (const g of groups) {
    const parts = [
      g.name,
      g.npi && `NPI ${g.npi}`,
      g.state,
      g.reassignments !== undefined
        ? `${g.reassignments} ${g.reassignments === 1 ? 'reassignment' : 'reassignments'}`
        : undefined,
      `group enrollment ${g.enrollmentId}`,
      g.revalidationDue && `revalidation due date ${g.revalidationDue}`,
    ].filter(Boolean);
    lines.push(`- ${escapeMarkdownInline(parts.join(' — '))}`);
    for (const e of g.individualEnrollments ?? []) {
      lines.push(`  - Individual enrollment ${enrollmentText(e)}`);
    }
  }
  return lines;
}

/** Render optional CMS Medicare facts on a provider record, mirroring every present field. */
export function renderMedicare(m: z.infer<typeof MedicareStatusSchema>): string[] {
  const lines: string[] = [];
  if (m.enrollments !== undefined) {
    if (m.enrollments.length === 0) {
      lines.push('\n**Medicare enrollments:** None listed');
    } else {
      lines.push('\n**Medicare enrollments:**');
      for (const e of m.enrollments) {
        const parts = [
          e.state,
          e.type,
          e.canBill !== undefined ? `can bill: ${e.canBill ? 'yes' : 'no'}` : undefined,
          e.listedUnderNpi && `listed under NPI ${e.listedUnderNpi}`,
        ].filter(Boolean);
        lines.push(`- ${escapeMarkdownInline(parts.join(' — ') || 'Listed')}`);
      }
    }
  }
  if (m.orderRefer === null) {
    lines.push('\n**Medicare order and referring:** Not listed');
  } else if (m.orderRefer !== undefined) {
    const flags = [
      m.orderRefer.partB !== undefined ? `Part B: ${m.orderRefer.partB ? 'yes' : 'no'}` : undefined,
      m.orderRefer.dme !== undefined ? `DME: ${m.orderRefer.dme ? 'yes' : 'no'}` : undefined,
      m.orderRefer.homeHealth !== undefined
        ? `home health: ${m.orderRefer.homeHealth ? 'yes' : 'no'}`
        : undefined,
      m.orderRefer.powerMobility !== undefined
        ? `power mobility: ${m.orderRefer.powerMobility ? 'yes' : 'no'}`
        : undefined,
      m.orderRefer.hospice !== undefined
        ? `hospice: ${m.orderRefer.hospice ? 'yes' : 'no'}`
        : undefined,
    ].filter(Boolean);
    lines.push(`\n**Medicare order and referring:** ${flags.length ? flags.join(', ') : 'Listed'}`);
  }
  if (m.optOuts !== undefined) {
    if (m.optOuts.length === 0) {
      lines.push('\n**Medicare opt-out affidavits:** None listed');
    } else {
      lines.push('\n**Medicare opt-out affidavits:**');
      for (const o of m.optOuts) {
        const dates =
          o.effectiveDate || o.endDate
            ? `effective ${o.effectiveDate ?? '?'} to ${o.endDate ?? '?'}`
            : undefined;
        const parts = [
          o.state,
          o.specialty,
          dates,
          o.eligibleToOrderRefer !== undefined
            ? `eligible to order/refer: ${o.eligibleToOrderRefer ? 'yes' : 'no'}`
            : undefined,
          o.lastUpdated && `updated ${o.lastUpdated}`,
        ].filter(Boolean);
        lines.push(`- ${escapeMarkdownInline(parts.join(' — ') || 'Listed')}`);
      }
    }
  }
  if (m.revocations !== undefined) {
    if (m.revocations.length === 0) {
      lines.push('\n**Medicare revocations:** None listed');
    } else {
      lines.push('\n**Medicare revocations:**');
      for (const rev of m.revocations) {
        const parts = [
          rev.state,
          rev.type,
          rev.reason && `reason: ${rev.reason}`,
          rev.effectiveDate && `effective ${rev.effectiveDate}`,
          rev.barEndDate && `bar ends ${rev.barEndDate}`,
          rev.listedUnderNpi && `listed under NPI ${rev.listedUnderNpi}`,
        ].filter(Boolean);
        lines.push(`- ${escapeMarkdownInline(parts.join(' — ') || 'Listed')}`);
      }
    }
  }
  return lines;
}
