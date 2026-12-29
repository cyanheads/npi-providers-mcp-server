/**
 * @fileoverview The decoded NPPES provider record: its output schema and its Markdown.
 * @module mcp-server/provider-record
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { headingText } from '@/mcp-server/heading-text.js';
import {
  GroupPracticeSchema,
  MedicareStatusSchema,
  renderGroups,
  renderMedicare,
} from '@/mcp-server/medicare-facts.js';
import { renderProviderTaxonomy, TaxonomySchema } from '@/mcp-server/provider-taxonomy.js';
import type { ProviderRecord } from '@/services/nppes/types.js';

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
  .describe('A secondary identifier, such as a state Medicaid number.');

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

const PracticeLocationsPageSchema = z
  .object({
    total: z
      .number()
      .describe('Additional practices on the record, not counting rows withheld for individuals.'),
    skip: z.number().describe('How many of them come before this page.'),
    nextSkip: z
      .number()
      .optional()
      .describe(
        'The practice_location_skip of the next page. Look this NPI up again with it and the same practice_location_limit. Omitted when no rows remain.',
      ),
  })
  .describe('Where this page of practiceLocations sits in the full list.');

export const FullProviderRecordSchema = z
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
    parentOrganizationLegalBusinessName: z
      .string()
      .optional()
      .describe(
        'Legal business name of the parent an organization reports. Self-reported and spelled inconsistently between records, so compare spellings before grouping by it. Absent when none is recorded, which organizationalSubpart does not predict.',
      ),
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
        'One page of the additional practices, in registry order, including those without a purpose label. Rows marked MAILING are withheld for individuals. practiceLocationsPage says how many there are in all, so an empty page is not an empty list.',
      ),
    practiceLocationsPage: PracticeLocationsPageSchema,
    identifiers: z
      .array(IdentifierSchema)
      .describe(
        'Secondary identifiers, such as a state Medicaid number. Empty when the registry publishes none for this NPI.',
      ),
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
    "A decoded NPPES provider record — the registry's professional-practice data. practiceLocations is paged; every other list is complete. Individuals retain only LOCATION rows in addresses and all secondary practiceLocations except those marked MAILING. Organizations retain every row of both.",
  );

/** Map a domain record to the output shape (domain already omits absent fields), its practices paged. */
export function toFullRecord(
  r: ProviderRecord,
  { limit, skip }: { limit: number; skip: number },
): z.infer<typeof FullProviderRecordSchema> {
  const total = r.practiceLocations.length;
  const end = skip + limit;
  return {
    ...(r as Omit<z.infer<typeof FullProviderRecordSchema>, 'practiceLocationsPage'>),
    practiceLocations: r.practiceLocations.slice(skip, end),
    practiceLocationsPage: { total, skip, ...(end < total ? { nextSkip: end } : {}) },
  };
}

function renderAddress(a: z.infer<typeof AddressSchema>): string {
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
  return `- ${escapeMarkdownInline(`${head}: ${body}${meta ? ` — ${meta}` : ''}`)}`;
}

/** The page's rows under their range, and the call for the next page of this one NPI. */
function renderPracticeLocations(r: z.infer<typeof FullProviderRecordSchema>): string[] {
  const { nextSkip, skip, total } = r.practiceLocationsPage;
  const lines: string[] = [];
  if (r.practiceLocations.length > 0) {
    const range = `${skip + 1}–${skip + r.practiceLocations.length} of ${total}`;
    lines.push(
      `\n**Practice locations (${range}${skip > 0 ? `, skip ${skip}` : ''}):**`,
      ...r.practiceLocations.map(renderAddress),
    );
  } else if (total > 0) {
    lines.push(`\n**Practice locations:** none at skip ${skip} (${total} total)`);
  } else {
    const beyond = r.addresses.length > 0 ? ' beyond the addresses above' : '';
    lines.push(`\n**Practice locations:** None listed${beyond}`);
  }
  if (nextSkip !== undefined) {
    const call = `Next: npi_get_provider with npis "${r.npi}", practice_location_skip ${nextSkip}, practice_location_limit ${nextSkip - skip}`;
    // The blank line ends the list; without it this reads as part of the last row.
    lines.push(`\n${escapeMarkdownInline(call)}`);
  }
  return lines;
}

/**
 * The record as Markdown. Registry text is encoded where it is placed: a list item's
 * whole text, which holds only plain authored separators, goes through
 * `escapeMarkdownInline` as one run, so a value can't combine with the text around it
 * into syntax (a last line of digits before the closing `)` would open an ordered
 * list); beside authored `**Label:**` markup, each value is escaped alone.
 */
export function renderRecord(r: z.infer<typeof FullProviderRecordSchema>): string {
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
    ['Parent organization', r.parentOrganizationLegalBusinessName],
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

  if (r.addresses.length) lines.push('\n**Addresses:**', ...r.addresses.map(renderAddress));
  lines.push(...renderPracticeLocations(r));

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
