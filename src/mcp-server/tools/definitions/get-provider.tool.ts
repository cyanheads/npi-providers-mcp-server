/**
 * @fileoverview npi_get_provider — fetch the NPPES professional-practice record for
 * one or more NPIs. Checks each distinct NPI's check digit first, then looks up
 * at most 10 valid NPIs with partial-success and unprocessed-remainder reporting.
 * @module mcp-server/tools/definitions/get-provider.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { ErrorHandler, escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  additionalNpiNotices,
  CmsReleasesSchema,
  datasetNames,
  listedUnderNotice,
  revalidationDateNotice,
  undatedNotice,
} from '@/mcp-server/medicare-facts.js';
import { hasValidNpiCheckDigit } from '@/mcp-server/npi-check-digit.js';
import {
  FullProviderRecordSchema,
  renderRecord,
  toFullRecord,
} from '@/mcp-server/provider-record.js';
import {
  NuccReleaseSchema,
  renderNuccRelease,
  showsNuccText,
} from '@/mcp-server/provider-taxonomy.js';
import {
  coverageText,
  describeMisses,
  missText,
  RegistryMissSchema,
} from '@/mcp-server/registry-misses.js';
import { getCmsDataService } from '@/services/cms/cms-data-service.js';
import type { CmsReleases, GroupBatchResult, MedicareBatchResult } from '@/services/cms/types.js';
import { deactivationReport } from '@/services/nppes/deactivation-report.js';
import { getNppesService } from '@/services/nppes/nppes-service.js';
import { NUCC_RELEASE } from '@/services/taxonomy/taxonomy-data.js';
import { recordLimitClamp } from '@/utils/limit-clamp.js';

const INVALID_CHECK_DIGIT_REASON =
  'Fails the NPI check digit — not a valid NPI (usually a typo or transposed digits); not looked up.';

const NpiString = z
  .string()
  .regex(/^\d{10}$/, 'An NPI is exactly 10 digits.')
  .describe(
    'A 10-digit National Provider Identifier whose last digit is its check digit (Luhn over the number prefixed with 80840).',
  );

/** Build the batch schema using the configured raw-entry limit. */
export function createGetProviderTool(clampLimits: boolean) {
  return tool('npi_get_provider', {
    description: `Fetch NPPES records from up to ${clampLimits ? 100 : 10} raw NPI entries per call. Deduplicate in input order, validate check digits, and look up the first 10 distinct valid NPIs; remaining valid NPIs are listed in unprocessed and are never looked up. Decodes an NPI from a claim, prescription, or another health data source into the provider's professional-practice profile: every taxonomy with its primary flag, license number and state (a description the registry leaves blank comes from the bundled NUCC code set, marked descriptionSource "nucc"); practice addresses with phone and fax (individual mailing addresses are withheld and organization mailing addresses are retained), the additional practices in practiceLocations paged 20 per record by default with practice_location_limit and practice_location_skip and counted in practiceLocationsPage; credential, sex, sole-proprietor flag; enumeration and last-updated dates; active/deactivated status; any secondary identifiers the registry publishes; and FHIR/Direct endpoints. Pass include: ["medicare"] for separate Medicare FFS facts from CMS public files (enrollments with billing eligibility, and revocations, each found under any NPI CMS lists for the enrollment; ordering and referring flags; and opt-out affidavits without street address, city, or ZIP), include: ["groups"] for the Medicare group practices an individual clinician reassigns benefits to, with enrollment IDs and listed revalidation due dates (organization records omit groups with a notice pointing to npi_search_providers group_npi), or both together alongside dataset release labels in cmsReleases; omit include or pass [] to make zero CMS Data API calls. Each NPI must be 10 digits with a valid check digit (its last digit); every NPI failing the check digit lands in invalid and is never looked up. Confirmed registry misses land in notFound, checked against the monthly CMS deactivation report and the weekly files CMS has published since. Those can identify a deactivation and its date even when no records resolve; deactivationSource says which file gave it. Other misses have unknown status. Registry failures land in errored when a record resolves, otherwise the call returns the registry error.`,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    // npi is the natural key for one provider number; agents send it, and npi_numbers, for npis.
    inputAliases: {
      npi: 'npis',
      npi_numbers: 'npis',
      practice_location_offset: 'practice_location_skip',
    },

    errors: [
      {
        reason: 'none_found',
        code: JsonRpcErrorCode.NotFound,
        when: 'All attempted registry lookups returned no record and no CMS deactivation was established. Unprocessed NPIs remain unresolved.',
        recovery:
          'Verify the NPI(s) or search by name. A registry miss alone leaves status unknown.',
      },
      {
        reason: 'invalid_npi_format',
        code: JsonRpcErrorCode.ValidationError,
        when: 'Every requested NPI failed the NPI check digit, so none was looked up.',
        recovery:
          'The last digit does not match the NPI check digit, which usually means a typo or transposed digits — re-copy the NPI, or find it by name with npi_search_providers.',
      },
    ],

    input: z.object({
      npis: z
        .union([
          NpiString,
          z
            .array(NpiString)
            .min(1)
            .max(clampLimits ? 100 : 10)
            .describe(
              `An array of up to ${clampLimits ? 100 : 10} ten-digit NPIs; only the first 10 distinct valid NPIs are looked up.`,
            ),
        ])
        .describe(
          `A single 10-digit NPI, or an array of up to ${clampLimits ? 100 : 10}. Entries are deduplicated in order, then check digits are validated; the first 10 distinct valid NPIs are looked up and any remaining valid NPIs are listed in unprocessed. Every invalid NPI is reported in invalid.`,
        ),
      include: z
        .array(z.enum(['medicare', 'groups']))
        .optional()
        .describe(
          'Add "medicare" for Medicare FFS enrollment, ordering/referring, opt-out affidavit, and revocation status, "groups" for the Medicare group practices an individual clinician bills through, with the group and individual enrollment IDs and the revalidation due date CMS lists for each (omitted on organizations), or both, alongside dataset release labels in cmsReleases. Omit or pass [] to return only NPPES records with zero CMS Data API calls.',
        ),
      practice_location_limit: z
        .number()
        .int()
        .min(1)
        .default(20)
        .describe(
          'Most practiceLocations rows to return per record (default 20), with no maximum: a value at or above practiceLocationsPage.total returns the whole list. The longest lists run to a few hundred rows.',
        ),
      practice_location_skip: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'practiceLocations rows to skip in every record of the call (default 0). To continue one record, look up its NPI alone with skip set to its practiceLocationsPage.nextSkip.',
        ),
    }),

    output: z.object({
      unprocessed: z
        .array(NpiString)
        .optional()
        .describe(
          'Distinct valid NPIs beyond the first 10, in input order; not looked up. Present only when the lookup limit is exceeded.',
        ),
      found: z.array(FullProviderRecordSchema).describe('Decoded records for NPIs that resolved.'),
      deactivationReportDate: z.iso
        .date()
        .optional()
        .describe(
          'As-of date of the monthly CMS report consulted for registry misses, even if none matched.',
        ),
      weeklyUpdatesThrough: z.iso
        .date()
        .optional()
        .describe(
          'Last day covered by the latest weekly CMS file applied on top of that report. Omitted when none was applied. The notice names any dates, later ones included, whose file is missing.',
        ),
      nuccRelease: NuccReleaseSchema.optional().describe(
        'The bundled NUCC release behind the descriptions marked descriptionSource "nucc". Present only when a found record has one.',
      ),
      cmsReleases: CmsReleasesSchema.optional().describe(
        'Release labels of the CMS datasets consulted when include requests CMS enrichment. A dataset that was read without a label is absent here and named in the notice. Omitted when no CMS data was requested or no release labels were obtained.',
      ),
      notFound: z
        .array(RegistryMissSchema)
        .describe(
          'Confirmed registry misses. Status is unknown unless a CMS deactivation file supplies a date.',
        ),
      errored: z
        .array(
          z
            .object({
              npi: z.string().describe('The requested NPI whose lookup failed operationally.'),
              reason: z
                .string()
                .describe('The upstream failure reason (service unavailable, timeout, etc.).'),
            })
            .describe('A requested NPI whose lookup failed with an upstream error.'),
        )
        .describe(
          'NPIs whose lookups failed with an upstream/transport error (service unavailable, timeout) — distinct from a confirmed miss in notFound. These are unresolved, not absent; retry them.',
        ),
      invalid: z
        .array(
          z
            .object({
              npi: z.string().describe('The requested NPI that failed the check digit.'),
              reason: z.string().describe('Why the NPI was rejected.'),
            })
            .describe('A requested NPI that failed the NPI check digit.'),
        )
        .describe(
          'NPIs that failed the NPI check digit — not valid NPIs, usually a typo. They were never looked up, so they are neither confirmed misses nor upstream failures.',
        ),
    }),

    enrichment: {
      totalCount: z
        .number()
        .describe('Number of provider records that resolved from the requested NPIs.'),
      notice: z
        .string()
        .optional()
        .describe(
          'Guidance when some NPIs failed the check digit, returned no record, hit an upstream error, or when a CMS deactivation file or an optional CMS dataset could not be read; whose the enrollments and revocations with listedUnderNpi can be, and when ones that list an NPI as an additional one are missing or lack details; which CMS datasets were read without a release label; and what a listed revalidation due date does not tell.',
        ),
    },

    async handler(input, ctx) {
      const npis = Array.isArray(input.npis) ? input.npis : [input.npis];
      // De-dupe while preserving order.
      const unique = [...new Set(npis)];
      // A failing check digit is a typo, not a registry miss: report it and skip the lookup.
      const invalid = unique
        .filter((npi) => !hasValidNpiCheckDigit(npi))
        .map((npi) => ({ npi, reason: INVALID_CHECK_DIGIT_REASON }));
      const valid = unique.filter(hasValidNpiCheckDigit);
      const lookups = valid.slice(0, 10);
      const unprocessed = valid.slice(10);
      if (unprocessed.length > 0)
        recordLimitClamp(ctx, {
          tool: 'npi_get_provider',
          requested: valid.length,
          applied: lookups.length,
        });
      const nppes = getNppesService();

      // Only optional CMS work gives way as the default 60 s client timeout approaches.
      const reportDeadlineMs = Date.now() + 52_000;
      const settled = await Promise.allSettled(lookups.map((npi) => nppes.getByNumber(npi, ctx)));
      ctx.signal.throwIfAborted();

      const practicePage = {
        limit: input.practice_location_limit,
        skip: input.practice_location_skip,
      };
      const found: z.infer<typeof FullProviderRecordSchema>[] = [];
      const misses: string[] = [];
      const errored: { npi: string; reason: string }[] = [];
      const failures: unknown[] = [];

      // Three-way partition. A fulfilled-null leg is a CONFIRMED absence (result_count 0);
      // a rejected leg is an OPERATIONAL failure (service unavailable / timeout / non-OK
      // status / malformed body, already retried by the service). Never conflate the two: a
      // failure reported as "not found" would tell the caller to fix a valid NPI during an outage.
      for (const [idx, res] of settled.entries()) {
        const npi = lookups[idx] as string;
        if (res.status === 'fulfilled') {
          if (res.value) found.push(toFullRecord(res.value, practicePage));
          else misses.push(npi);
        } else {
          errored.push({
            npi,
            reason: res.reason instanceof Error ? res.reason.message : String(res.reason),
          });
          failures.push(res.reason);
        }
      }

      const includeMedicare = input.include?.includes('medicare') === true;
      const includeGroups = input.include?.includes('groups') === true;
      const individualNpis = found.filter((r) => r.type === 'individual').map((r) => r.npi);
      const orgCount = found.length - individualNpis.length;

      let cmsPromise: Promise<{ groups?: GroupBatchResult; medicare?: MedicareBatchResult }>;
      if (found.length > 0 && includeMedicare && includeGroups && individualNpis.length > 0) {
        cmsPromise = getCmsDataService().fetchMedicareAndGroupsBatch(
          found.map((r) => r.npi),
          individualNpis,
          ctx,
          reportDeadlineMs,
        );
      } else if (found.length > 0 && includeMedicare) {
        cmsPromise = getCmsDataService()
          .fetchMedicareBatch(
            found.map((r) => r.npi),
            ctx,
            reportDeadlineMs,
          )
          .then((medicare) => ({ medicare }));
      } else if (includeGroups && individualNpis.length > 0) {
        cmsPromise = getCmsDataService()
          .fetchGroupsBatch(individualNpis, ctx, { deadlineAtMs: reportDeadlineMs })
          .then((groups) => ({ groups }));
      } else {
        cmsPromise = Promise.resolve({});
      }

      const [reportResult, cmsResult] = await Promise.all([
        misses.length
          ? deactivationReport.read(ctx.signal, reportDeadlineMs - Date.now(), ctx.log)
          : Promise.resolve(undefined),
        cmsPromise,
      ]);
      ctx.signal.throwIfAborted();
      const medicareResult = cmsResult.medicare;
      const groupsResult = cmsResult.groups;
      const { coverage, notFound, notice } = reportResult
        ? describeMisses(misses, reportResult)
        : { coverage: {}, notFound: [], notice: '' };

      if (found.length === 0 && (failures.length || !notFound.some((row) => row.deactivatedOn))) {
        // Any operational failure means we can't honestly claim the batch was absent —
        // surface the real upstream error (its code, reason, and recovery) instead of
        // none_found. Only when every miss is a confirmed absence do we throw none_found.
        const invalidList = invalid.map((i) => i.npi).join(', ');
        const remainderNote =
          unprocessed.length > 0
            ? ` Attempted ${lookups.length} valid NPI lookup(s); unprocessed (not looked up): ${unprocessed.join(', ')}.`
            : '';
        const invalidNote =
          invalid.length > 0
            ? ` ${invalid.length} failed the NPI check digit and were not looked up: ${invalidList}.`
            : '';
        const details = notFound
          .map((row) => `${row.npi}: ${missText(row)}${row.deactivatedOn ? '.' : ''}`)
          .join(' ');
        const files = coverageText(coverage);
        const reportNote = misses.length ? ` ${files ? `${files}. ` : ''}${details} ${notice}` : '';
        const errorData = {
          invalid,
          ...(unprocessed.length > 0 ? { unprocessed } : {}),
          ...(misses.length ? { notFound, ...coverage, notice } : {}),
        };
        if (failures.length > 0) {
          const failure = failures[0];
          if (!misses.length && invalid.length === 0 && unprocessed.length === 0) throw failure;
          const classified = ErrorHandler.classifyOnly(failure);
          throw new McpError(
            classified.code,
            `${classified.message}${invalidNote}${remainderNote}${reportNote}`,
            { ...(failure instanceof McpError ? failure.data : classified.data), ...errorData },
            { cause: failure },
          );
        }
        if (lookups.length === 0) {
          throw ctx.fail(
            'invalid_npi_format',
            `Every requested NPI failed the NPI check digit: ${invalidList}.`,
            errorData,
          );
        }
        throw ctx.fail(
          'none_found',
          `None of the ${lookups.length} attempted valid NPI lookup(s) returned a record.${invalidNote}${remainderNote}${reportNote}`,
          errorData,
        );
      }

      if (medicareResult && medicareResult.byNpi.size > 0) {
        for (const record of found) {
          const status = medicareResult.byNpi.get(record.npi);
          if (status) record.medicare = status;
        }
      }
      if (groupsResult && !groupsResult.reassignmentFailed) {
        for (const record of found) {
          if (record.type !== 'individual') continue;
          const groups = groupsResult.byNpi.get(record.npi);
          if (groups !== undefined) record.groups = groups;
        }
      }
      const mergedReleases: CmsReleases = {
        ...(medicareResult?.cmsReleases ?? {}),
        ...(groupsResult?.cmsReleases ?? {}),
      };
      const cmsReleases: CmsReleases | undefined =
        Object.keys(mergedReleases).length > 0 ? mergedReleases : undefined;

      ctx.enrich.total(found.length);
      const notices: string[] = [];
      if (unprocessed.length > 0)
        notices.push(
          `Attempted ${lookups.length} valid NPI lookup(s); ${unprocessed.length} remaining valid NPI(s) were not looked up and are listed in unprocessed.`,
        );
      if (invalid.length > 0) {
        notices.push(
          `${invalid.length} of ${unique.length} NPI(s) failed the NPI check digit — not valid NPIs (usually a typo) and not looked up.`,
        );
      }
      if (notFound.length > 0) {
        notices.push(`${notFound.length} of ${unique.length} NPI(s) returned no record. ${notice}`);
      }
      if (errored.length > 0) {
        notices.push(
          `${errored.length} of ${unique.length} NPI(s) could not be reached due to an upstream error — unresolved, not absent; retry them.`,
        );
      }
      if (medicareResult && medicareResult.failedDatasets.length > 0) {
        notices.push(
          `CMS Medicare data could not be read for: ${datasetNames(medicareResult.failedDatasets)}. Omitted field(s) indicate unavailable data rather than absence; retry the call.`,
        );
      }
      notices.push(
        ...listedUnderNotice(found.map((record) => record.medicare)),
        ...additionalNpiNotices(medicareResult?.additionalNpiGaps ?? []),
      );
      if (includeGroups && orgCount > 0) {
        notices.push(
          'include "groups" applies to individual clinicians only and was omitted on organization record(s); use npi_search_providers with group_npi to list clinicians affiliated with an organization.',
        );
      }
      if (groupsResult?.reassignmentFailed) {
        notices.push(
          'CMS group practice data (Revalidation Reassignment) could not be read. Omitted groups indicate unavailable data rather than absence; retry the call.',
        );
      } else if (groupsResult?.ppeJoinFailed) {
        notices.push(
          'CMS Public Provider Enrollment could not be read to resolve group NPIs; groups are returned without organization NPIs. Retry the call to resolve them.',
        );
      }
      notices.push(
        ...undatedNotice(
          [...(medicareResult?.undatedDatasets ?? []), ...(groupsResult?.undatedDatasets ?? [])],
          cmsReleases,
        ),
        ...revalidationDateNotice(found.flatMap((record) => record.groups ?? [])),
      );
      if (notices.length > 0) ctx.enrich.notice(`${notices.join(' ')} Found ${found.length}.`);

      return {
        found,
        notFound,
        ...coverage,
        ...(showsNuccText(found.flatMap((record) => record.taxonomies))
          ? { nuccRelease: NUCC_RELEASE }
          : {}),
        ...(cmsReleases ? { cmsReleases } : {}),
        errored,
        invalid,
        ...(unprocessed.length > 0 ? { unprocessed } : {}),
      };
    },

    format: (result) => {
      const lines: string[] = [];
      if (result.found.length > 0) {
        for (const r of result.found) lines.push(renderRecord(r));
      }
      if (result.nuccRelease) lines.push(renderNuccRelease(result.nuccRelease));
      if (result.cmsReleases) {
        const releaseLines = [
          result.cmsReleases.enrollments && `Enrollments: ${result.cmsReleases.enrollments}`,
          result.cmsReleases.orderRefer && `Order and Referring: ${result.cmsReleases.orderRefer}`,
          result.cmsReleases.optOuts && `Opt Out Affidavits: ${result.cmsReleases.optOuts}`,
          result.cmsReleases.revocations && `Revoked Providers: ${result.cmsReleases.revocations}`,
          result.cmsReleases.reassignments &&
            `Group Reassignment: ${result.cmsReleases.reassignments}`,
        ].filter((entry): entry is string => Boolean(entry));
        if (releaseLines.length > 0) {
          lines.push(
            [
              '## CMS dataset releases',
              ...releaseLines.map((line) => `- ${escapeMarkdownInline(line)}`),
            ].join('\n'),
          );
        }
      }
      // An errored reason carries upstream error text, so every reason is escaped.
      const reasonItem = (row: { npi: string; reason: string }) =>
        `- **${escapeMarkdownInline(row.npi)}**: ${escapeMarkdownInline(row.reason)}`;
      if (result.notFound.length > 0) {
        lines.push('\n## Not found');
        const files = coverageText(result);
        if (files) lines.push(escapeMarkdownInline(files));
        for (const nf of result.notFound)
          lines.push(reasonItem({ npi: nf.npi, reason: missText(nf) }));
      }
      if (result.errored.length > 0) {
        lines.push('\n## Errored (upstream failure — unresolved, not absent; retry)');
        for (const e of result.errored) lines.push(reasonItem(e));
      }
      if (result.invalid.length > 0) {
        lines.push('\n## Invalid (failed the NPI check digit — not looked up)');
        for (const i of result.invalid) lines.push(reasonItem(i));
      }
      if (result.unprocessed?.length) {
        lines.push('\n## Unprocessed (valid NPIs — not looked up)');
        for (const npi of result.unprocessed) lines.push(`- ${escapeMarkdownInline(npi)}`);
      }
      return [{ type: 'text', text: lines.join('\n\n') }];
    },
  });
}

/** Canonical default definition retained for static discovery. */
export const getProviderTool = createGetProviderTool(true);
