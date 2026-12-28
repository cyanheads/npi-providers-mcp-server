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
import { getCmsDataService } from '@/services/cms/cms-data-service.js';
import type {
  CmsReleases,
  GroupBatchResult,
  MedicareBatchResult,
  MedicareDatasetKey,
} from '@/services/cms/types.js';
import {
  type DeactivationReportFailureCause,
  deactivationReport,
} from '@/services/nppes/deactivation-report.js';
import { getNppesService } from '@/services/nppes/nppes-service.js';
import type { ProviderRecord } from '@/services/nppes/types.js';
import { recordLimitClamp } from '@/utils/limit-clamp.js';

const INVALID_CHECK_DIGIT_REASON =
  'Fails the NPI check digit — not a valid NPI (usually a typo or transposed digits); not looked up.';

const MEDICARE_DATASET_LABELS: Record<MedicareDatasetKey, string> = {
  enrollments: 'Public Provider Enrollment (enrollments)',
  orderRefer: 'Order and Referring (orderRefer)',
  optOuts: 'Opt Out Affidavits (optOuts)',
  revocations: 'Revoked Providers (revocations)',
};

const REPORT_UNAVAILABLE_NOTICE: Record<DeactivationReportFailureCause, string> = {
  timeout: 'The monthly CMS deactivation report timed out. Status is unknown for registry misses.',
  download_failed:
    'The monthly CMS deactivation report could not be downloaded. Status is unknown for registry misses.',
  unreadable:
    'The monthly CMS deactivation report could not be read due to an unexpected format. Status is unknown for registry misses.',
};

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

const MedicareEnrollmentSchema = z
  .object({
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

const MedicareStatusSchema = z
  .object({
    enrollments: z
      .array(MedicareEnrollmentSchema)
      .optional()
      .describe(
        'Medicare FFS enrollments from Public Provider Enrollment. Empty array means not listed in that release; omitted means the file could not be read.',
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
        'Medicare revocation records from CMS Revoked Providers. Empty array means not listed in that release; omitted means the file could not be read.',
      ),
  })
  .describe(
    'Medicare participation facts from CMS public files, present when include contains "medicare" and at least one dataset could be read. Empty arrays and orderRefer: null mean not listed; an omitted field means that dataset could not be read.',
  );

const GroupPracticeSchema = z
  .object({
    npi: z
      .string()
      .optional()
      .describe(
        '10-digit organization NPI resolved from CMS Public Provider Enrollment; omitted when PPE lags behind monthly Reassignment or could not be read.',
      ),
    name: z.string().describe('Group legal business name (Group Legal Business Name).'),
    state: z.string().optional().describe('Two-letter group state code, when present.'),
    reassignments: z
      .number()
      .optional()
      .describe(
        'CMS count of reassignment and physician assistant rows under this Group Enrollment ID (per-enrollment count, not distinct organization clinicians).',
      ),
  })
  .describe('A Medicare group practice affiliation from CMS Revalidation Reassignment.');

const CmsReleasesSchema = z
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
    medicare: MedicareStatusSchema.optional().describe(
      'CMS Medicare FFS enrollment, ordering/referring, opt-out affidavit, and revocation facts when include contains "medicare".',
    ),
    groups: z
      .array(GroupPracticeSchema)
      .optional()
      .describe(
        'Medicare group practices this individual clinician reassigns benefits to, present on individual records when include contains "groups" and CMS Revalidation Reassignment could be read. Empty array means none listed; omitted means unreadable or the record is an organization.',
      ),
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
  if (r.medicare) {
    lines.push(...renderMedicare(r.medicare));
  }
  if (r.groups !== undefined) {
    lines.push(...renderGroups(r.groups));
  }
  return lines.join('\n');
}

/** Render optional CMS Medicare group practices on an individual provider record. */
function renderGroups(groups: z.infer<typeof GroupPracticeSchema>[]): string[] {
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
    ].filter(Boolean);
    lines.push(`- ${escapeMarkdownInline(parts.join(' — '))}`);
  }
  return lines;
}

/** Render optional CMS Medicare facts on a provider record, mirroring every present field. */
function renderMedicare(m: z.infer<typeof MedicareStatusSchema>): string[] {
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
        ].filter(Boolean);
        lines.push(`- ${escapeMarkdownInline(parts.join(' — ') || 'Listed')}`);
      }
    }
  }
  return lines;
}

/** Build the batch schema using the configured raw-entry limit. */
export function createGetProviderTool(clampLimits: boolean) {
  return tool('npi_get_provider', {
    description: `Fetch NPPES records from up to ${clampLimits ? 100 : 10} raw NPI entries per call. Deduplicate in input order, validate check digits, and look up the first 10 distinct valid NPIs; remaining valid NPIs are listed in unprocessed and are never looked up. Decodes an NPI from a claim, prescription, or another health data source into the provider's professional-practice profile: every taxonomy with its primary flag, license number and state (a description the registry leaves blank comes from the bundled NUCC code set, marked descriptionSource "nucc"); practice addresses with phone and fax (individual mailing addresses are withheld and organization mailing addresses are retained); credential, sex, sole-proprietor flag; enumeration and last-updated dates; active/deactivated status; secondary identifiers (Medicaid, etc.); and FHIR/Direct endpoints. Pass include: ["medicare"] for separate Medicare FFS facts from CMS public files (enrollments with billing eligibility, ordering and referring flags, opt-out affidavits without street address, city, or ZIP, and revocations), include: ["groups"] for the Medicare group practices an individual clinician reassigns benefits to (organization records omit groups with a notice pointing to npi_search_providers group_npi), or both together alongside dataset release labels in cmsReleases; omit include or pass [] to make zero CMS Data API calls. Each NPI must be 10 digits with a valid check digit (its last digit); every NPI failing the check digit lands in invalid and is never looked up. Confirmed registry misses land in notFound. The monthly CMS report can identify a deactivation and its date even when no records resolve. Other misses have unknown status. Registry failures land in errored when a record resolves, otherwise the call returns the registry error.`,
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
      include: z
        .array(z.enum(['medicare', 'groups']))
        .optional()
        .describe(
          'Add "medicare" for Medicare FFS enrollment, ordering/referring, opt-out affidavit, and revocation status, "groups" for the Medicare group practices an individual clinician bills through (omitted on organizations), or both, alongside dataset release labels in cmsReleases. Omit or pass [] to return only NPPES records with zero CMS Data API calls.',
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
      cmsReleases: CmsReleasesSchema.optional().describe(
        'Release labels of the CMS datasets consulted when include requests CMS enrichment. Omitted when no CMS data was requested or no release labels were obtained.',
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
          'Guidance when some NPIs failed the check digit, returned no record, hit an upstream error, or when an optional CMS dataset could not be read.',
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
      const report = reportResult?.status === 'ok' ? reportResult.snapshot : undefined;
      const notFound = misses.map((npi) => {
        const deactivatedOn = report?.dates.get(npi);
        return deactivatedOn
          ? { npi, reason: 'deactivated', deactivatedOn }
          : { npi, reason: 'No record in the NPPES registry for this NPI.' };
      });
      const evidence = report ? { deactivationReportDate: report.asOf } : {};
      const notice =
        reportResult?.status === 'failed'
          ? REPORT_UNAVAILABLE_NOTICE[reportResult.cause]
          : 'Status is unknown for registry misses without a reported deactivation date.';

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
        const failedNames = medicareResult.failedDatasets
          .map((key) => MEDICARE_DATASET_LABELS[key])
          .join(', ');
        notices.push(
          `CMS Medicare data could not be read for: ${failedNames}. Omitted field(s) indicate unavailable data rather than absence; retry the call.`,
        );
      }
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
      if (notices.length > 0) ctx.enrich.notice(`${notices.join(' ')} Found ${found.length}.`);

      return {
        found,
        notFound,
        ...evidence,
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
