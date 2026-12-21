/**
 * @fileoverview npi_get_provider — fetch the NPPES professional-practice record for
 * one or more NPIs. Checks each distinct NPI's check digit first, then looks up
 * at most 10 valid NPIs with partial-success and unprocessed-remainder reporting.
 * @module mcp-server/tools/definitions/get-provider.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { ErrorHandler, escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { headingText } from '@/mcp-server/heading-text.js';
import { hasValidNpiCheckDigit } from '@/mcp-server/npi-check-digit.js';
import { renderProviderTaxonomy, TaxonomySchema } from '@/mcp-server/provider-taxonomy.js';
import { deactivationReport } from '@/services/nppes/deactivation-report.js';
import { getNppesService } from '@/services/nppes/nppes-service.js';
import type { ProviderRecord } from '@/services/nppes/types.js';
import { recordLimitClamp } from '@/utils/limit-clamp.js';

const INVALID_CHECK_DIGIT_REASON =
  'Fails the NPI check digit — not a valid NPI (usually a typo or transposed digits); not looked up.';

const NpiString = z
  .string()
  .regex(/^\d{10}$/, 'An NPI is exactly 10 digits.')
  .describe(
    'A 10-digit National Provider Identifier whose last digit is its check digit (Luhn over the number prefixed with 80840).',
  );

const AddressSchema = z
  .object({
    purpose: z
      .string()
      .optional()
      .describe(
        'Address purpose, such as LOCATION (practice) or MAILING. Secondary practices may omit it.',
      ),
    addressType: z.string().optional().describe('Address type (DOM domestic or FOR foreign).'),
    line1: z.string().optional().describe('Address line 1.'),
    line2: z.string().optional().describe('Address line 2.'),
    city: z.string().optional().describe('City.'),
    state: z.string().optional().describe('State.'),
    postalCode: z.string().optional().describe('Postal/ZIP code.'),
    countryCode: z.string().optional().describe('ISO country code.'),
    countryName: z.string().optional().describe('Country name.'),
    telephoneNumber: z.string().optional().describe('Telephone number, when present.'),
    faxNumber: z.string().optional().describe('Fax number, when present.'),
  })
  .describe('A practice address or an organization mailing address.');

const IdentifierSchema = z
  .object({
    code: z.string().optional().describe('Identifier type code.'),
    description: z.string().optional().describe('Identifier type description (e.g. "MEDICAID").'),
    identifier: z.string().describe('The secondary identifier value.'),
    issuer: z.string().optional().describe('Issuing organization, when present.'),
    state: z.string().optional().describe('Associated state, when present.'),
  })
  .describe('A secondary identifier (Medicaid, etc.).');

const OtherNameSchema = z
  .object({
    type: z.string().optional().describe('Other-name type (former name, DBA, etc.).'),
    firstName: z.string().optional().describe('First name, for individuals.'),
    middleName: z.string().optional().describe('Middle name, for individuals, when present.'),
    lastName: z.string().optional().describe('Last name, for individuals.'),
    prefix: z.string().optional().describe('Name prefix, when present.'),
    suffix: z.string().optional().describe('Name suffix, when present.'),
    organizationName: z.string().optional().describe('Organization name, for organizations.'),
    credential: z.string().optional().describe('Credential, when present.'),
  })
  .describe('A former or alternate name.');

const EndpointSchema = z
  .object({
    endpointType: z.string().optional().describe('Endpoint type code (e.g. "DIRECT", "FHIR").'),
    endpointTypeDescription: z.string().optional().describe('Endpoint type description.'),
    endpoint: z.string().describe('The endpoint URI/address.'),
    endpointDescription: z
      .string()
      .optional()
      .describe('Free-text description of the endpoint (e.g. "Carequality"), when present.'),
    use: z.string().optional().describe('Endpoint use code (e.g. "HIE"), when present.'),
    useDescription: z.string().optional().describe('Endpoint use description, when present.'),
    useOtherDescription: z
      .string()
      .optional()
      .describe('What the endpoint is used for when the use code is OTHER, when present.'),
    contentType: z.string().optional().describe('Endpoint content type code, when present.'),
    contentTypeDescription: z
      .string()
      .optional()
      .describe('Endpoint content type description, when present.'),
    contentOtherDescription: z
      .string()
      .optional()
      .describe(
        'The content the endpoint carries when the content type is OTHER (e.g. "C-CDA"), when present.',
      ),
    affiliation: z
      .string()
      .optional()
      .describe('Whether the endpoint is affiliated with an organization (Y/N), when present.'),
    affiliationName: z
      .string()
      .optional()
      .describe('Name of the affiliated organization, when present.'),
    addressType: z.string().optional().describe('Endpoint address type (DOM/FOR), when present.'),
    line1: z.string().optional().describe('Endpoint address line 1, when present.'),
    line2: z.string().optional().describe('Endpoint address line 2, when present.'),
    city: z.string().optional().describe('Endpoint city, when present.'),
    state: z.string().optional().describe('Endpoint state, when present.'),
    postalCode: z.string().optional().describe('Endpoint postal/ZIP code, when present.'),
    countryCode: z.string().optional().describe('Endpoint ISO country code, when present.'),
    countryName: z.string().optional().describe('Endpoint country name, when present.'),
  })
  .describe('A FHIR or Direct messaging endpoint with its routing address and context.');

const AuthorizedOfficialSchema = z
  .object({
    firstName: z.string().optional().describe('Authorized official first name.'),
    lastName: z.string().optional().describe('Authorized official last name.'),
    middleName: z.string().optional().describe('Authorized official middle name.'),
    namePrefix: z.string().optional().describe('Authorized official name prefix, when present.'),
    nameSuffix: z.string().optional().describe('Authorized official name suffix, when present.'),
    credential: z.string().optional().describe('Authorized official credential.'),
    title: z.string().optional().describe('Authorized official title or position.'),
    telephoneNumber: z.string().optional().describe('Authorized official telephone number.'),
  })
  .describe('The authorized official (organization records).');

const FullProviderRecordSchema = z
  .object({
    npi: z.string().describe('10-digit National Provider Identifier.'),
    type: z.enum(['individual', 'organization']).describe('Enumeration type (NPI-1 vs NPI-2).'),
    status: z
      .enum(['active', 'deactivated'])
      .describe('Registry status — never treat a deactivated NPI as current.'),
    name: z.string().describe('Assembled "First Last" or organization name.'),
    firstName: z.string().optional().describe('First name, for individuals.'),
    lastName: z.string().optional().describe('Last name, for individuals.'),
    middleName: z.string().optional().describe('Middle name, when present.'),
    namePrefix: z.string().optional().describe('Name prefix (e.g. "Dr."), when present.'),
    nameSuffix: z.string().optional().describe('Name suffix (e.g. "Jr."), when present.'),
    organizationName: z.string().optional().describe('Organization legal name, for organizations.'),
    credential: z.string().optional().describe('Credential (e.g. "MD"), when present.'),
    sex: z.string().optional().describe('Sex code, for individuals, when present.'),
    soleProprietor: z.string().optional().describe('Sole-proprietor flag (YES/NO), when present.'),
    organizationalSubpart: z
      .string()
      .optional()
      .describe('Organizational subpart flag, for organizations.'),
    authorizedOfficial: AuthorizedOfficialSchema.optional().describe(
      'Authorized official block, for organizations.',
    ),
    enumerationDate: z.string().optional().describe('Date the NPI was enumerated.'),
    lastUpdated: z.string().optional().describe('Date the record was last updated.'),
    certificationDate: z.string().optional().describe('Certification date, when present.'),
    createdEpoch: z
      .number()
      .optional()
      .describe('Record creation timestamp, epoch milliseconds, when present.'),
    lastUpdatedEpoch: z
      .number()
      .optional()
      .describe('Record last-update timestamp, epoch milliseconds, when present.'),
    taxonomies: z.array(TaxonomySchema).describe('All taxonomies (specialties) on the record.'),
    addresses: z
      .array(AddressSchema)
      .describe(
        'Registry addresses. Only LOCATION (practice) rows are kept for individual providers — their mailing address is withheld; organizations carry both LOCATION and MAILING rows.',
      ),
    practiceLocations: z
      .array(AddressSchema)
      .describe(
        'Additional practices, including those without a purpose label. Rows marked MAILING are withheld for individuals.',
      ),
    identifiers: z
      .array(IdentifierSchema)
      .describe('Secondary identifiers (Medicaid, etc.), when present.'),
    otherNames: z.array(OtherNameSchema).describe('Former / alternate names, when present.'),
    endpoints: z.array(EndpointSchema).describe('FHIR / Direct endpoints, when present.'),
  })
  .describe(
    "A decoded NPPES provider record — the registry's professional-practice data. Individuals retain only LOCATION rows in addresses and all secondary practiceLocations except those marked MAILING. Organizations retain both lists in full.",
  );

/** Map a domain record to the output shape (domain already omits absent fields). */
function toFullRecord(r: ProviderRecord): z.infer<typeof FullProviderRecordSchema> {
  return r as z.infer<typeof FullProviderRecordSchema>;
}

/**
 * The record as Markdown. Registry text is encoded where it is placed: a list item's
 * whole text, which holds only plain authored separators, goes through
 * `escapeMarkdownInline` as one run, so a value can't combine with the text around it
 * into syntax (a last line of digits before the closing `)` would open an ordered
 * list); beside authored `**Label:**` markup, each value is escaped alone.
 */
function renderRecord(r: z.infer<typeof FullProviderRecordSchema>): string {
  const lines = [`## ${headingText(`${r.name}${r.credential ? `, ${r.credential}` : ''}`)}`];
  lines.push(
    `**NPI:** ${escapeMarkdownInline(r.npi)} | **Type:** ${r.type} | **Status:** ${r.status}`,
  );
  if (r.namePrefix || r.firstName || r.middleName || r.lastName || r.nameSuffix) {
    const full = [r.namePrefix, r.firstName, r.middleName, r.lastName, r.nameSuffix]
      .filter(Boolean)
      .join(' ');
    if (full) lines.push(`**Name:** ${escapeMarkdownInline(full)}`);
  }
  const labeled = [
    ['Organization', r.organizationName],
    ['Sex', r.sex],
    ['Sole proprietor', r.soleProprietor],
    ['Organizational subpart', r.organizationalSubpart],
    ['Enumerated', r.enumerationDate],
    ['Last updated', r.lastUpdated],
    ['Certified', r.certificationDate],
  ] as const;
  for (const [label, value] of labeled) {
    if (value) lines.push(`**${label}:** ${escapeMarkdownInline(value)}`);
  }
  if (r.createdEpoch !== undefined) lines.push(`**Created (epoch ms):** ${r.createdEpoch}`);
  if (r.lastUpdatedEpoch !== undefined)
    lines.push(`**Last updated (epoch ms):** ${r.lastUpdatedEpoch}`);

  if (r.authorizedOfficial) {
    const ao = r.authorizedOfficial;
    const name = [ao.namePrefix, ao.firstName, ao.middleName, ao.lastName, ao.nameSuffix]
      .filter(Boolean)
      .join(' ');
    const bits = [
      name && `**Name:** ${escapeMarkdownInline(name)}`,
      ao.credential && `**Credential:** ${escapeMarkdownInline(ao.credential)}`,
      ao.title && `**Title:** ${escapeMarkdownInline(ao.title)}`,
      ao.telephoneNumber && `**Phone:** ${escapeMarkdownInline(ao.telephoneNumber)}`,
    ].filter(Boolean);
    if (bits.length) lines.push(`\n**Authorized Official** — ${bits.join(' | ')}`);
  }

  if (r.taxonomies.length) {
    lines.push('\n**Taxonomies:**');
    for (const t of r.taxonomies) lines.push(renderProviderTaxonomy(t));
  }

  const renderAddrs = (label: string, addrs: typeof r.addresses) => {
    if (!addrs.length) return;
    lines.push(`\n**${label}:**`);
    for (const a of addrs) {
      const street = [a.line1, a.line2].filter(Boolean).join(', ');
      const cityLine = [a.city, a.state, a.postalCode].filter(Boolean).join(' ');
      const country = [a.countryName, a.countryCode ? `(${a.countryCode})` : undefined]
        .filter(Boolean)
        .join(' ');
      const meta = [
        a.addressType && `type ${a.addressType}`,
        a.telephoneNumber && `tel ${a.telephoneNumber}`,
        a.faxNumber && `fax ${a.faxNumber}`,
      ]
        .filter(Boolean)
        .join(', ');
      const head = a.purpose ?? 'ADDRESS';
      const body = [street, cityLine, country].filter(Boolean).join(', ');
      lines.push(`- ${escapeMarkdownInline(`${head}: ${body}${meta ? ` — ${meta}` : ''}`)}`);
    }
  };
  renderAddrs('Addresses', r.addresses);
  renderAddrs('Practice locations', r.practiceLocations);

  if (r.identifiers.length) {
    lines.push('\n**Identifiers:**');
    for (const i of r.identifiers) {
      const label = [i.description, i.code ? `(${i.code})` : undefined].filter(Boolean).join(' ');
      const issuer = i.issuer ? ` — ${i.issuer}` : '';
      const state = i.state ? ` (${i.state})` : '';
      lines.push(`- ${escapeMarkdownInline(`${label || 'ID'}: ${i.identifier}${issuer}${state}`)}`);
    }
  }
  if (r.otherNames.length) {
    lines.push('\n**Other names:**');
    for (const n of r.otherNames) {
      const nm = [
        n.prefix,
        n.organizationName,
        n.firstName,
        n.middleName,
        n.lastName,
        n.suffix,
        n.credential,
      ]
        .filter(Boolean)
        .join(' ');
      lines.push(`- ${escapeMarkdownInline(`${nm || 'Unknown'}${n.type ? ` (${n.type})` : ''}`)}`);
    }
  }
  if (r.endpoints.length) {
    lines.push('\n**Endpoints:**');
    for (const e of r.endpoints) {
      const meta = [
        e.endpointTypeDescription,
        e.endpointType,
        e.endpointDescription,
        e.use && `use ${e.use}`,
        e.useDescription,
        e.useOtherDescription,
        e.contentType && `content ${e.contentType}`,
        e.contentTypeDescription,
        e.contentOtherDescription,
        e.affiliation && `affiliation ${e.affiliation}`,
        e.affiliationName,
      ]
        .filter(Boolean)
        .join(' · ');
      const addr = [e.line1, e.line2, e.city, e.state, e.postalCode].filter(Boolean).join(', ');
      const country = [e.countryName, e.countryCode ? `(${e.countryCode})` : undefined]
        .filter(Boolean)
        .join(' ');
      const loc = [
        [addr, country].filter(Boolean).join(', '),
        e.addressType && `(type ${e.addressType})`,
      ]
        .filter(Boolean)
        .join(' ');
      lines.push(`- ${escapeMarkdownInline(`${e.endpoint}${meta ? ` — ${meta}` : ''}`)}`);
      if (loc) lines.push(`  ${escapeMarkdownInline(loc)}`);
    }
  }
  return lines.join('\n');
}

/** Build the batch schema using the configured raw-entry limit. */
export function createGetProviderTool(clampLimits: boolean) {
  return tool('npi_get_provider', {
    description: `Fetch NPPES records from up to ${clampLimits ? 100 : 10} raw NPI entries per call. Deduplicate in input order, validate check digits, and look up the first 10 distinct valid NPIs; remaining valid NPIs are listed in unprocessed and are never looked up. Decodes an NPI from a claim, prescription, or another health data source into the provider's professional-practice profile: every taxonomy with its primary flag, license number and state (a description the registry leaves blank comes from the bundled NUCC code set, marked descriptionSource "nucc"); practice addresses with phone and fax (individual mailing addresses are withheld and organization mailing addresses are retained); credential, sex, sole-proprietor flag; enumeration and last-updated dates; active/deactivated status; secondary identifiers (Medicaid, etc.); and FHIR/Direct endpoints. Each NPI must be 10 digits with a valid check digit (its last digit); every NPI failing the check digit lands in invalid and is never looked up. Confirmed registry misses land in notFound. The monthly CMS report can identify a deactivation and its date even when no records resolve. Other misses have unknown status. Registry failures land in errored when a record resolves, otherwise the call returns the registry error.`,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    // The natural key for one provider number; agents send it, and npi_numbers, for npis.
    inputAliases: { npi: 'npis', npi_numbers: 'npis' },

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
      notFound: z
        .array(
          z
            .object({
              npi: z.string().describe('The requested NPI with no record.'),
              reason: z.string().describe('Why it returned nothing (e.g. no registry record).'),
              deactivatedOn: z.iso
                .date()
                .optional()
                .describe('Deactivation date when CMS lists this NPI and reason is deactivated.'),
            })
            .describe('A requested NPI that returned no record.'),
        )
        .describe(
          'Confirmed registry misses. Status is unknown unless the monthly CMS report supplies a deactivation date.',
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
          'Guidance when some NPIs failed the check digit, returned no record, or hit an upstream error.',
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
          if (res.value) found.push(toFullRecord(res.value));
          else misses.push(npi);
        } else {
          errored.push({
            npi,
            reason: res.reason instanceof Error ? res.reason.message : String(res.reason),
          });
          failures.push(res.reason);
        }
      }

      const report = misses.length
        ? await deactivationReport.read(ctx.signal, reportDeadlineMs - Date.now())
        : undefined;
      ctx.signal.throwIfAborted();
      const notFound = misses.map((npi) => {
        const deactivatedOn = report?.dates.get(npi);
        return deactivatedOn
          ? { npi, reason: 'deactivated', deactivatedOn }
          : { npi, reason: 'No record in the NPPES registry for this NPI.' };
      });
      const evidence = report ? { deactivationReportDate: report.asOf } : {};
      const notice = report
        ? 'Status is unknown for registry misses without a reported deactivation date.'
        : 'The monthly CMS deactivation report was unavailable within this call’s time budget. Status is unknown for registry misses.';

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
          .map(
            (row) =>
              `${row.npi}: ${row.reason}${row.deactivatedOn ? ` on ${row.deactivatedOn}.` : ''}`,
          )
          .join(' ');
        const reportNote = misses.length
          ? ` ${report ? `CMS deactivation report as of ${report.asOf}. ` : ''}${details} ${notice}`
          : '';
        const errorData = {
          invalid,
          ...(unprocessed.length > 0 ? { unprocessed } : {}),
          ...(misses.length ? { notFound, ...evidence, notice } : {}),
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
      if (notices.length > 0) ctx.enrich.notice(`${notices.join(' ')} Found ${found.length}.`);

      return {
        found,
        notFound,
        ...evidence,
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
      // An errored reason carries upstream error text, so every reason is escaped.
      const reasonItem = (row: { npi: string; reason: string }) =>
        `- **${escapeMarkdownInline(row.npi)}**: ${escapeMarkdownInline(row.reason)}`;
      if (result.notFound.length > 0) {
        lines.push('\n## Not found');
        if (result.deactivationReportDate)
          lines.push(
            `CMS deactivation report as of ${escapeMarkdownInline(result.deactivationReportDate)}`,
          );
        for (const nf of result.notFound)
          lines.push(
            reasonItem(nf) +
              (nf.deactivatedOn ? ` on ${escapeMarkdownInline(nf.deactivatedOn)}` : ''),
          );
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
