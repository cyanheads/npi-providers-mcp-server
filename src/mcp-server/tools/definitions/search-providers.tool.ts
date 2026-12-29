/**
 * @fileoverview npi_search_providers — search the NPPES registry for individual
 * practitioners and organizations, with NUCC specialty resolution and honest
 * pagination disclosure.
 * @module mcp-server/tools/definitions/search-providers.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { groupRosterPage } from '@/mcp-server/group-roster.js';
import { headingText } from '@/mcp-server/heading-text.js';
import {
  CmsReleasesSchema,
  GroupEnrollmentSchema,
  RosterEnrollmentSchema,
  renderEnrollments,
} from '@/mcp-server/medicare-facts.js';
import { hasValidNpiCheckDigit } from '@/mcp-server/npi-check-digit.js';
import {
  NuccReleaseSchema,
  renderNuccRelease,
  renderProviderTaxonomy,
  showsNuccText,
  TaxonomySchema,
} from '@/mcp-server/provider-taxonomy.js';
import {
  EXACT_PARTIAL_ZIP,
  LETTERED_POSTAL_CODE,
  locationMatches,
  renderLocation,
} from '@/mcp-server/search-location.js';
import {
  normalizePostalCode,
  quotesSearchText,
  searchText,
  spellingNotice,
  splitName,
  textRefusal,
  unmatchedWildcardNotice,
} from '@/mcp-server/search-text.js';
import { MAX_LIMIT, MAX_SKIP, nextPage, postalContinuation } from '@/mcp-server/search-window.js';
import { readCountryCode } from '@/services/nppes/country-codes.js';
import { getNppesService } from '@/services/nppes/nppes-service.js';
import type { NppesSearchParams } from '@/services/nppes/types.js';
import { NUCC_RELEASE } from '@/services/taxonomy/taxonomy-data.js';
import {
  describeInactiveEntries,
  getTaxonomyService,
  resolvedCodeSet,
  specialtyCandidates,
  stopWordOnlyQuery,
  taxonomyDescriptionOf,
} from '@/services/taxonomy/taxonomy-service.js';
import type { TaxonomyEntry } from '@/services/taxonomy/types.js';
import { recordLimitClamp } from '@/utils/limit-clamp.js';

/** String criteria that cannot be combined with `group_npi`. */
const GROUP_NPI_CONFLICTING_STRING_FIELDS = [
  'name_search',
  'first_name',
  'last_name',
  'organization_name',
  'specialty',
  'taxonomy_description',
  'city',
  'state',
  'country_code',
  'postal_code',
] as const;

/**
 * Render a taxonomy as `Description (code)`, naming a description filled from NUCC, as
 * escaped Markdown. The text is escaped as one run with its authored parentheses, so a
 * code can't complete syntax with them (`&amp` before `; description`, a last line of
 * digits before `)`).
 */
function renderTaxonomy(taxonomy: {
  code: string;
  description?: string | undefined;
  descriptionSource?: 'nucc' | undefined;
}): string {
  const source = taxonomy.descriptionSource === 'nucc' ? '; description from NUCC' : '';
  return escapeMarkdownInline(`${taxonomy.description ?? 'Unknown'} (${taxonomy.code}${source})`);
}

const TaxonomyReferenceSchema = TaxonomySchema.pick({
  code: true,
  description: true,
  descriptionSource: true,
});

const ProviderRowSchema = z
  .object({
    npi: z
      .string()
      .describe('10-digit National Provider Identifier — the chaining key for npi_get_provider.'),
    type: z
      .enum(['individual', 'organization'])
      .describe('Provider enumeration type (NPI-1 vs NPI-2).'),
    name: z.string().describe('Assembled "First Last" (individual) or organization name.'),
    credential: z.string().optional().describe('Credential (e.g. "MD", "DO", "RN") when present.'),
    authorizedOfficial: z
      .object({
        name: z
          .string()
          .describe(
            'The official\'s name as "First Middle Last", leaving out parts the registry does not record. Prefix, suffix, credential, and telephone are on the npi_get_provider record.',
          ),
        title: z.string().optional().describe("The official's title or position, when recorded."),
      })
      .optional()
      .describe(
        'The organization\'s authorized official, whose name a name_role "authorized_official" search matched. Present only on the rows of such a search, when the registry records a first or last name for the official.',
      ),
    taxonomies: z
      .array(TaxonomySchema)
      .optional()
      .describe(
        'With include ["taxonomies"], all entries in registry order. An empty list means none listed. An absent list means coverage is unknown.',
      ),
    practiceAddress: z
      .object({
        line1: z.string().optional().describe('First street line.'),
        line2: z.string().optional().describe('Second street line.'),
        city: z.string().optional().describe('Practice city.'),
        state: z.string().optional().describe('Practice state.'),
        postalCode: z.string().optional().describe('Practice postal code.'),
        countryCode: z
          .string()
          .optional()
          .describe('Practice country code, on country_code searches.'),
      })
      .optional()
      .describe(
        'With include ["address"], available fields from the matched secondary practice or, on a primary match, the primary practice. Requires a LOCATION label. Never a mailing address.',
      ),
    primaryTaxonomy: TaxonomyReferenceSchema.optional().describe(
      "The provider's primary taxonomy (the entry flagged primary, else the first listed).",
    ),
    specialty: z
      .string()
      .optional()
      .describe(
        'CMS free-text specialty description (Individual Specialty Description) on group_npi rows, where no NUCC taxonomy code is provided. It belongs to the first of individualEnrollments, which gives a specialty for each when they differ.',
      ),
    city: z.string().optional().describe('Primary practice-location city when present.'),
    state: z
      .string()
      .optional()
      .describe(
        'Primary practice-location state on NPPES searches, or CMS enrollment state (Individual State Code) on group_npi rows, when present. On a group_npi row it belongs to the first of individualEnrollments, so filter a roster by the states listed there as well.',
      ),
    postalCode: z
      .string()
      .optional()
      .describe('Primary practice-location postal/ZIP code when present.'),
    countryCode: z
      .string()
      .optional()
      .describe(
        'Primary practice-location country code. Present only on country_code searches, where it can differ from the one searched (see matchedLocation).',
      ),
    matchedLocation: z
      .object({
        city: z.string().optional().describe('City of the matching practice location.'),
        state: z.string().optional().describe('State of the matching practice location.'),
        postalCode: z
          .string()
          .optional()
          .describe('Postal/ZIP code of the matching practice location.'),
        countryCode: z
          .string()
          .optional()
          .describe('Country code of the matching practice location, on country_code searches.'),
      })
      .optional()
      .describe(
        'The additional practice location that satisfied the requested city/state/country_code/postal_code. Present only when the primary practice location is elsewhere.',
      ),
    enumerationDate: z
      .string()
      .optional()
      .describe('With include ["registration"], the date the NPI was enumerated (YYYY-MM-DD).'),
    lastUpdated: z
      .string()
      .optional()
      .describe(
        'With include ["registration"], the date the record was last updated (YYYY-MM-DD).',
      ),
    organizationalSubpart: z
      .string()
      .optional()
      .describe(
        'With include ["registration"], whether an organization reports being a subpart of another (YES/NO).',
      ),
    parentOrganizationLegalBusinessName: z
      .string()
      .optional()
      .describe(
        'With include ["registration"], the legal business name of the parent an organization reports. Self-reported and spelled inconsistently between records, so compare spellings before grouping by it. Absent when none is recorded, which organizationalSubpart does not predict.',
      ),
    matchedOtherName: z
      .object({
        name: z
          .string()
          .describe('The other name as "First Middle Last", or its organization name.'),
        type: z
          .string()
          .optional()
          .describe('Registry name type, e.g. "Former Name", "Professional Name".'),
      })
      .optional()
      .describe(
        'The other (former, professional, DBA, or alternate) name this row matched the name search through. Present only when the current name fails a requested last_name, organization_name, or wildcard first_name and this other name satisfies it (case-insensitive, ignoring punctuation and spaces, trailing "*" as a prefix). An exact first_name alone never marks a row: the registry also matches first-name variants (Bob for Robert). Under name_role "authorized_official" only organization_name can mark a row, since the official\'s name is matched against the official alone.',
      ),
    matchedTaxonomy: TaxonomyReferenceSchema.optional().describe(
      "The taxonomy this row matched the specialty filter through, present only when primaryTaxonomy does not match and another taxonomy does. When the search resolved taxonomies (resolvedTaxonomies), it is the first of the row's taxonomies holding a resolved code, a classification-level code counting every code of its classification, including a code newer than the bundled NUCC set as resolvedTaxonomies describes. When taxonomy_description was sent as written, it is the first whose classification or specialization starts with appliedTaxonomyDescription (case-insensitive, its wildcard aside, in the registry's wording), as the registry matches.",
    ),
    status: z
      .enum(['active', 'deactivated'])
      .optional()
      .describe(
        'Registry status — never treat a deactivated NPI as current. Always present on NPPES searches; omitted on group_npi rows (CMS Revalidation Reassignment does not carry NPPES status).',
      ),
    individualEnrollments: z
      .array(RosterEnrollmentSchema)
      .optional()
      .describe(
        "On group_npi rows, the clinician's Medicare enrollments that reassign benefits to this organization, each with its own revalidation due date. The first is the one the row's state and specialty come from. Omitted when CMS lists no enrollment ID, and never present on NPPES searches.",
      ),
  })
  .describe('A compact provider row for disambiguation.');

/** How a name or city is respelled before searching, for each such input's description. */
const SPELLING_RULE = `Latin accents are removed, and typographic apostrophes, dashes, and spaces are sent as "'", "-", and " ", and a tab or line break as " ". Punctuation and spacing are otherwise matched as sent: "OBrien" and "O'Brien" find different providers.`;

/** Where a name's wildcard is accepted, for each name input's description. */
const NAME_WILDCARD_RULE =
  'Trailing wildcard "*" allowed after at least 2 characters; it finds nothing after a period or "(".';

/** Build the search definition with deployment-selected over-cap handling. */
export function createSearchProvidersTool(clampLimits: boolean) {
  return tool('npi_search_providers', {
    description:
      'Search the NPPES NPI registry for individual practitioners and healthcare organizations by name, organization name, location, provider type, and specialty, or pass group_npi alone (with optional limit and skip) to list the Medicare clinicians affiliated with a group practice from CMS Public Provider Enrollment and Revalidation Reassignment. Plain-language specialty terms (e.g. "cardiologist", "pediatric cardiologist") resolve through the bundled NUCC taxonomy; the top match\'s search text becomes taxonomy_description, and all resolved candidates are returned in metadata. taxonomy_description also takes a NUCC code, such as one npi_get_provider returns, and searches with that code\'s text. Location belongs in the dedicated city/state/country_code/postal_code inputs, not inside specialty. Use include to add the matched practice address, full taxonomies, or the registration dates and reported parent organization on NPPES searches. Each NPPES provider row includes the NPI, name, primary specialty, city/state/ZIP, type, and active/deactivated status; each group_npi row omits status and returns CMS free-text specialty, enrollment state, and Medicare enrollments with the revalidation due date CMS lists for each, alongside totalCount, groupEnrollments, and cmsReleases, paging past skip 1000 without the NPPES 1200-match cap. The NPI is the input for npi_get_provider when the full record is needed. With name_role "authorized_official", first_name, last_name, and name_search match each organization\'s authorized official instead of the provider, the search covers organizations only, and each row names the official in authorizedOfficial. At least one search criterion is required, and the registry rejects state-only searches; a country_code other than US can stand alone. When city/state/country_code/postal_code are given, only practice addresses are searched, never mailing addresses: a provider is returned only when its primary practice location or one of its other practice locations matches all of them. A provider kept on another practice location names it in matchedLocation. A specialty filter matches any of a provider\'s taxonomies, as a case-insensitive prefix of the taxonomy\'s classification or specialization; text from a resolved specialty or a decoded code returns only rows holding a code in resolvedTaxonomies (a classification-level code counts its whole classification, and a code newer than the bundled NUCC set counts only toward a classification-level code of its classification), and a row matched through a taxonomy other than its primary names it in matchedTaxonomy. Name searches also match former and other names, sorted by current name; such a row names the matching name in matchedOtherName. NPPES never reports a true match total, and one NPPES search reaches only its first 1200 matches: a full page names the next in nextPage, and the terminal window (skip 1000, limit 200) returns continuationPostalCodes, the postal_code values that continue the search.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

    errors: [
      {
        reason: 'no_search_criteria',
        code: JsonRpcErrorCode.ValidationError,
        when: 'No effective search criterion was provided. state, provider_type, and country_code "US" are not one, alone or together.',
        recovery:
          'Provide at least one of name, organization, specialty, city, postal_code, or a country_code other than US — the registry accepts state, provider_type, and country_code US only beside one of these.',
      },
      {
        reason: 'conflicting_specialty',
        code: JsonRpcErrorCode.ValidationError,
        when: 'Both specialty and taxonomy_description were supplied.',
        recovery:
          "Pass either specialty (plain-language, resolved) or taxonomy_description (a NUCC code or the registry's text), not both.",
      },
      {
        reason: 'mixed_provider_criteria',
        code: JsonRpcErrorCode.ValidationError,
        when: 'Individual criteria (first_name, last_name, name_search) were combined with organization criteria (organization_name), directly or through provider_type. Under name_role "authorized_official" the name fields and name_role are organization criteria.',
        recovery:
          'Keep one side: first_name, last_name, and name_search search individuals (organizations, under name_role "authorized_official"); organization_name searches organizations. Drop the other side, or set provider_type to match.',
      },
      {
        reason: 'official_name_required',
        code: JsonRpcErrorCode.ValidationError,
        when: 'name_role "authorized_official" was given without a first_name, last_name, or name_search to match the official by.',
        recovery:
          "Add the official's first_name or last_name (or name_search), or drop name_role to search by organization_name, specialty, or location alone.",
      },
      {
        reason: 'unresolved_specialty',
        code: JsonRpcErrorCode.NotFound,
        when: 'The specialty term matched no active NUCC taxonomy (the message names any inactive codes it matched), or was made only of generic words ("doctor", "M.D.", "specialist") that name no specialty; or taxonomy_description was a NUCC code the bundled set lacks or NUCC marks inactive (the message names an inactive code\'s replacement). No search is sent.',
        recovery:
          'Call npi_lookup_taxonomy mode resolve to find a valid specialty, or pass taxonomy_description directly.',
      },
      {
        reason: 'invalid_npi_format',
        code: JsonRpcErrorCode.ValidationError,
        when: 'group_npi failed the NPI check digit, so no lookup was sent.',
        recovery:
          'The last digit does not match the NPI check digit, which usually means a typo or transposed digits — re-copy the organization NPI, or find it with organization_name.',
      },
      {
        reason: 'conflicting_group_npi',
        code: JsonRpcErrorCode.ValidationError,
        when: 'group_npi was combined with another search criterion, include, provider_type, name_role, or use_first_name_alias.',
        recovery:
          'Send group_npi alone (with optional limit and skip) to list the group roster, or omit group_npi to run an NPPES search.',
      },
      {
        reason: 'invalid_search_field',
        code: JsonRpcErrorCode.ValidationError,
        when: 'skip exceeded 1000 on an NPPES search; a name, organization, city, or taxonomy text held "*" anywhere but at its end after at least 2 characters; a name, organization, or city held no letter or digit and can\'t match (the message names each refused field, and no search is sent); country_code named no code on the registry\'s country list; or the registry returned a field error (e.g. an unsupported character, a postal_code with a space or the wrong number of digits, bad provider type). A country_code, postal_code, or skip-over-1000 error carries its own recovery naming what to send.',
        recovery:
          'Read the field error and resend that field: a wildcard is "*" at the end of a value after at least 2 characters, a name or city needs a letter or digit, and state needs a companion filter.',
      },
      {
        reason: 'unmatched_taxonomy_description',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The registry found no taxonomy for the description sent (its error 14): taxonomy_description, or the text a specialty resolved to, starts no classification or specialization in the registry\'s wording. The combined "Classification, Specialization" text never matches. When the text sent is the search text of a bundled NUCC code, the error carries its own recovery naming the broader classification to search, or a related one to browse for. A "*" after text that contains a period or "(" also carries its own, to send the text without it.',
        recovery:
          'Find the taxonomy with npi_lookup_taxonomy mode resolve and pass its code as taxonomy_description, or describe the specialty in plain language as specialty.',
        // Raised by the NPPES service's Errors[]-on-200 mapping (error 14), not by this handler.
        thrownBy: 'service',
      },
    ],

    input: z.object({
      name_search: z
        .string()
        .optional()
        .describe(
          `One person's name: the provider's, or the authorized official's under name_role "authorized_official". A single token becomes last_name only (no first_name, so use_first_name_alias does not apply); two or more tokens map the first token to first_name and the last token to last_name. Explicit first_name/last_name win; use them when middle names or multi-part surnames matter. Each token takes the wildcard its field does. ${SPELLING_RULE}`,
        ),
      first_name: z
        .string()
        .optional()
        .describe(
          `Individual first name, or the authorized official's under name_role "authorized_official". ${NAME_WILDCARD_RULE} ${SPELLING_RULE}`,
        ),
      last_name: z
        .string()
        .optional()
        .describe(
          `Individual last name, or the authorized official's under name_role "authorized_official". ${NAME_WILDCARD_RULE} ${SPELLING_RULE}`,
        ),
      name_role: z
        .enum(['provider', 'authorized_official'])
        .optional()
        .describe(
          "Whose name first_name, last_name and name_search match: the provider's own (default) or an organization's authorized official. authorized_official searches organizations only and needs a first or last name.",
        ),
      use_first_name_alias: z
        .boolean()
        .optional()
        .describe(
          "Include first-name variants (default true upstream). False requests exact first-name matching. Applies to the resolved first_name, including name_search and an authorized official's first name, only without a wildcard; other-name matching remains enabled.",
        ),
      organization_name: z
        .string()
        .optional()
        .describe(
          `Organization name (implies provider_type organization; combines with first_name, last_name, or name_search only under name_role "authorized_official"). ${NAME_WILDCARD_RULE} ${SPELLING_RULE}`,
        ),
      provider_type: z
        .enum(['individual', 'organization'])
        .optional()
        .describe(
          'Restrict to individuals (NPI-1) or organizations (NPI-2). Omit to search both; when set, it must match the name fields ("individual" for first_name/last_name/name_search, "organization" for organization_name or name_role "authorized_official").',
        ),
      specialty: z
        .string()
        .optional()
        .describe(
          'Plain-language specialty (e.g. "pediatric cardiologist"), resolved through the bundled NUCC taxonomy to exact descriptions before searching. Codes NUCC marks inactive are never resolved. The resolved taxonomies are echoed in resolvedTaxonomies, and only rows holding one of their codes (a classification-level code counting every code of its classification) are returned, since the text sent also matches other codes that start with it (e.g. Family Medicine for "family nurse practitioner"). A code newer than the bundled NUCC set counts only toward a classification-level code of its classification, as resolvedTaxonomies describes. Mutually exclusive with taxonomy_description.',
        ),
      taxonomy_description: z
        .string()
        .optional()
        .describe(
          'A NUCC taxonomy code in any case (e.g. "207RC0000X", as npi_get_provider returns it) or taxonomy text. A code searches with that code\'s text, named in resolvedTaxonomies, and so does a NUCC display name such as "Cardiovascular Disease Physician" unless it is itself the start of a NUCC classification or specialization (e.g. "Critical Access Hospital"); a code the bundled NUCC set lacks or marks inactive is rejected before searching. Other text goes to the registry as written, except that Latin accents are removed and typographic apostrophes, dashes, and spaces are made plain. The registry matches the text sent as a case-insensitive prefix of each taxonomy\'s classification or specialization (a "*" adds nothing, and is accepted only at the end after at least 2 characters), so a classification code (e.g. "207R00000X", Internal Medicine) also reaches its specializations. A decoded code or display name returns only rows holding that code, or for a classification code any code of its classification (a code newer than the bundled NUCC set included, as resolvedTaxonomies describes), since the text also reaches other codes that start with it; text sent as written is never filtered. Mutually exclusive with specialty.',
        ),
      city: z
        .string()
        .regex(
          /^[^*]*$|^[^*]{2,}\*$/,
          'A city wildcard is at least 2 characters followed by one trailing "*" (e.g. "SAN F*").',
        )
        .optional()
        .describe(
          `Practice-location city, case-insensitive. A trailing "*" after at least 2 characters matches every city starting with them (e.g. "SAN F*"), but finds nothing after a period or "(". ${SPELLING_RULE}`,
        ),
      state: z
        .union([
          z.literal(''),
          z
            .string()
            .regex(/^[A-Za-z]{2}$/, 'State must be two ASCII letters (e.g. "WA" or "wa").')
            .describe('Two ASCII letters in either case (e.g. "WA" or "wa").'),
        ])
        .optional()
        .describe(
          'Two-letter state code in either case (e.g. "WA" or "wa"). The registry rejects state-only searches, so another criterion is required; a country_code other than US counts as one. Outside the US the province or region is often recorded spelled out, which a code never matches. A blank value is treated as omitted.',
        ),
      country_code: z
        .string()
        .optional()
        .describe(
          'Practice-location country, as a two-letter code in either case (e.g. "CA" for Canada, "MX", "GB"; "UK" is searched as GB). A country other than US can stand alone or with state; "US" also needs a name, city, postal_code, or specialty. US military practices abroad are mostly recorded under US (state AE, AP, or AA) and the rest under the host country, so its rows can include some. Puerto Rico, Guam, and the other US territories are states of US: send state "PR", not a country_code. Some US and territory practices are recorded under "UM" instead, and a "US" search leaves them out. A blank value is treated as omitted.',
        ),
      postal_code: z
        .string()
        .regex(
          /^[^*]*$|^\s*\d{2,9}\*\s*$/,
          'A postal_code wildcard is 2–9 digits followed by one trailing "*" (e.g. "98*", "981*").',
        )
        .optional()
        .describe(
          'Practice-location postal code: a 5-digit ZIP (also matching the ZIP+4 codes that extend it), a 9-digit ZIP+4 (ddddd-dddd accepted, with any dash), or a 2–9 digit prefix with one trailing "*" (e.g. "98*", "981*"). Any other 2–4 or 6–8 digit string is matched exactly, as a non-US postcode is: "981" finds only an address recorded as exactly 981, and "981*" is the ZIP prefix. A ZIP+4 prefix (6+ digits) never matches a practice address recorded with only a 5-digit ZIP. A lettered postal code (Canadian, UK) matches only some providers recorded with it; search those by city and country_code. A blank value is treated as omitted.',
        ),
      group_npi: z
        .union([
          z
            .string()
            .regex(/^\s*$/, 'An NPI is exactly 10 digits.')
            .describe('A blank value, treated as omitted.'),
          z
            .string()
            .regex(/^\d{10}$/, 'An NPI is exactly 10 digits.')
            .describe('A 10-digit organization NPI.'),
        ])
        .optional()
        .describe(
          '10-digit organization NPI whose affiliated Medicare clinicians to list from CMS Public Provider Enrollment and Revalidation Reassignment. Covers every organization enrollment that CMS prints under this NPI or that lists it as an additional one. Mutually exclusive with all other search criteria, provider_type, name_role, use_first_name_alias, and non-empty include; only limit and skip may accompany it. Supports skip past 1,000 and returns totalCount, groupEnrollments, and cmsReleases. A blank value is treated as omitted.',
        ),
      include: z
        .array(z.enum(['address', 'taxonomies', 'registration']))
        .optional()
        .describe(
          'Add "address" for practiceAddress, "taxonomies" for all registry taxonomies, or "registration" for enumerationDate, lastUpdated, and an organization\'s organizationalSubpart and parentOrganizationLegalBusinessName, in any combination and with no extra request. Omit or pass [] for compact rows. Non-empty include is not accepted with group_npi.',
        ),
      limit: (clampLimits ? z.number().int().min(1) : z.number().int().min(1).max(200))
        .default(10)
        .describe(
          clampLimits
            ? 'Maximum providers to return (default 10). Values above 200 are clamped to the registry cap of 200 with a notice.'
            : 'Maximum providers to return (1–200; default 10).',
        ),
      skip: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Results to skip for pagination. NPPES searches accept 0–1000; group_npi roster lookups accept any non-negative integer past 1000. A full page names the next in nextPage.',
        ),
    }),

    output: z.object({
      providers: z
        .array(ProviderRowSchema)
        .describe(
          'Matching provider rows (up to limit). An empty list means this page has none, and the notice says why.',
        ),
    }),

    enrichment: {
      appliedFirstNameAlias: z
        .boolean()
        .optional()
        .describe(
          'Effective first-name alias expansion for a resolved non-wildcard first name, including the upstream default true. Absent when no first name exists or it contains a wildcard.',
        ),
      resolvedTaxonomies: z
        .array(
          z.object({
            code: z.string().describe('Resolved NUCC taxonomy code.'),
            description: z
              .string()
              .describe(
                "The text that searches the registry for this code: its specialization, else its classification, in the registry's wording where that differs from NUCC's.",
              ),
          }),
        )
        .optional()
        .describe(
          'The taxonomies the search resolved: for a specialty term, the top five ranked candidates plus every later one that sends the first one\'s text at its level (specialization or classification); for a taxonomy_description code or display name, the one code it decoded to. The first supplies appliedTaxonomyDescription; pass another candidate\'s code as taxonomy_description to search it instead. Only rows holding one of these codes are returned, a classification-level code counting every code of its classification. A code newer than the bundled NUCC set counts only when its description is the classification of a classification-level code among these, alone or followed by ", " and a specialization, and its first four characters are those of a code that counts; with no classification-level code among these, no new code counts. Absent when taxonomy_description was sent as written.',
        ),
      appliedTaxonomyDescription: z
        .string()
        .optional()
        .describe(
          "The taxonomy_description text sent to the registry as the specialty filter: the first resolvedTaxonomies description, else the caller's taxonomy_description, trimmed and in the spelling the notice names when that differs.",
        ),
      nuccRelease: NuccReleaseSchema.optional().describe(
        'The bundled NUCC release this result used. Present when resolvedTaxonomies is, or when a returned row shows a taxonomy with descriptionSource "nucc".',
      ),
      truncated: z
        .boolean()
        .optional()
        .describe(
          'On NPPES searches, true when the NPPES page contained at least cap providers before the location and resolved-code filters ran; more may match even when shown is below cap, or 0. On a group_npi roster, true when clinicians remain after this page under totalCount.',
        ),
      shown: z.number().optional().describe('Number of providers returned.'),
      cap: z.number().optional().describe('The limit that was applied.'),
      totalCount: z
        .number()
        .optional()
        .describe(
          'Exact count of distinct clinicians in the CMS group roster, over every page. When the notice says a companion file could not be read, it counts only the enrollments CMS prints under group_npi. Present only on group_npi lookups (NPPES searches never report a grand total).',
        ),
      cmsReleases: CmsReleasesSchema.pick({ enrollments: true, reassignments: true })
        .optional()
        .describe(
          'Release labels of the CMS datasets consulted on group_npi lookups. A dataset that was read without a label is absent here and named in the notice.',
        ),
      groupEnrollments: z
        .array(GroupEnrollmentSchema)
        .optional()
        .describe(
          "The organization's Medicare enrollments that have reassignment rows, each with its own revalidation due date and, when it lists group_npi as an additional NPI, the NPI CMS prints for it. On every page of a group_npi roster, a skip past the end included; absent when no enrollment has rows.",
        ),
      nextPage: z
        .object({
          skip: z.number().describe('The skip to send for the next page.'),
          limit: z.number().describe('The limit to send for the next page.'),
        })
        .optional()
        .describe(
          'The next page: re-run the same arguments with this skip and limit. On NPPES searches, present after a full page while rows remain reachable; when skip + limit passes 1000 it is skip 1000, limit 200, whose leading rows repeat rows already returned (the notice says how many) — dedupe by NPI. On a group_npi roster, skip advances by limit without repeats, past 1000 as well, until totalCount is reached.',
        ),
      continuationPostalCodes: z
        .array(
          z
            .string()
            .describe(
              'A postal_code to re-run with: a trailing-"*" prefix, or the digits of the prefix being split without "*".',
            ),
        )
        .optional()
        .describe(
          'NPPES searches only, never a group_npi roster. Present only at the terminal window (a full page at skip 1000, limit 200): postal_code values that continue the same search, each re-run from skip 0 with the same arguments — the notice gives the full procedure. Splitting a 2–4 or 6–8 digit prefix lists the prefix\'s digits without "*" first, which match only a postal code recorded with exactly those digits, then its ten one-digit-longer prefixes. Empty when no postal split remains (postal_code is already a 5-digit ZIP, a full ZIP+4, an exact 2–4 or 6–8 digit value, or not a numeric ZIP prefix).',
        ),
      notice: z
        .string()
        .optional()
        .describe(
          'Guidance. On NPPES searches: the spelling searched for each value respelled to match the registry, the page-size-not-total caveat, the next page or terminal-window continuation procedure, other-name, matched-taxonomy, location-filter, and resolved-code-filter counts, a lettered postal_code\'s partial matching, or how to broaden an empty result (for an exactly matched partial ZIP, its trailing-"*" form; for a wildcard after a period or "(", what to send instead). On a group_npi roster: why it is empty, how many reassignment rows were deduplicated, the next page, how many of its enrollments CMS prints under another NPI, whether some could not be looked up, which CMS datasets were read without a release label, and what a listed revalidation due date does not tell. On either: a limit clamped to the maximum.',
        ),
    },

    enrichmentTrailer: {
      notice: {
        render: (notice) => {
          if (!notice) return '';
          // Only a sentence about a search text quotes the caller. Preserve authored postal wildcards.
          return `> ${quotesSearchText(notice) ? escapeMarkdownInline(notice) : notice}`;
        },
      },
      appliedFirstNameAlias: {
        render: (enabled) => (enabled === undefined ? '' : `**First-name aliases:** ${enabled}`),
      },
      resolvedTaxonomies: {
        render: (taxes) =>
          taxes && taxes.length > 0
            ? `**Resolved specialty →** ${escapeMarkdownInline(taxes.map((t) => `${t.description} (${t.code})`).join(', '))}`
            : '',
      },
      nuccRelease: { render: (release) => (release ? renderNuccRelease(release) : '') },
      nextPage: {
        render: (page) => (page ? `**Next page:** skip ${page.skip}, limit ${page.limit}` : ''),
      },
      continuationPostalCodes: {
        render: (codes) =>
          codes
            ? `**Continue with postal_code:** ${codes.length > 0 ? codes.join(', ') : 'none — no postal split remains'}`
            : '',
      },
      cmsReleases: {
        render: (releases) => {
          if (!releases) return '';
          const parts = [
            releases.enrollments && `Enrollments: ${releases.enrollments}`,
            releases.reassignments && `Group Reassignment: ${releases.reassignments}`,
          ].filter((entry): entry is string => Boolean(entry));
          return parts.length > 0
            ? `**CMS releases:** ${escapeMarkdownInline(parts.join('; '))}`
            : '';
        },
      },
      groupEnrollments: {
        render: (enrollments) =>
          enrollments ? renderEnrollments('Group enrollment', enrollments).join('\n') : '',
      },
    },

    async handler(input, ctx) {
      if (input.group_npi?.trim()) {
        if (!hasValidNpiCheckDigit(input.group_npi)) {
          throw ctx.fail(
            'invalid_npi_format',
            `group_npi ${input.group_npi} failed the NPI check digit — not a valid NPI.`,
          );
        }

        const conflictingFields: string[] = [];
        for (const field of GROUP_NPI_CONFLICTING_STRING_FIELDS) {
          if (input[field]?.trim()) conflictingFields.push(field);
        }
        if (input.provider_type !== undefined) conflictingFields.push('provider_type');
        if (input.name_role !== undefined) conflictingFields.push('name_role');
        if (input.use_first_name_alias !== undefined)
          conflictingFields.push('use_first_name_alias');
        if (input.include && input.include.length > 0) conflictingFields.push('include');
        if (conflictingFields.length > 0) {
          throw ctx.fail(
            'conflicting_group_npi',
            `group_npi cannot be combined with ${conflictingFields.join(', ')}.`,
          );
        }

        const limit = Math.min(input.limit, MAX_LIMIT);
        const clamped = limit !== input.limit;
        if (clamped) {
          recordLimitClamp(ctx, {
            tool: 'npi_search_providers',
            requested: input.limit,
            applied: limit,
          });
        }

        const page = await groupRosterPage(
          { groupNpi: input.group_npi, limit, skip: input.skip },
          ctx,
        );
        if (page.cmsReleases) ctx.enrich({ cmsReleases: page.cmsReleases });
        if (page.groupEnrollments) ctx.enrich({ groupEnrollments: page.groupEnrollments });
        if (page.totalCount !== undefined) ctx.enrich.total(page.totalCount);
        if (page.nextPage) {
          ctx.enrich.truncated({ shown: page.providers.length, cap: limit });
          ctx.enrich({ nextPage: page.nextPage });
        }
        const notices = [
          ...(clamped
            ? [`Requested limit ${input.limit} was clamped to ${limit}, the maximum page size.`]
            : []),
          ...page.notice,
        ];
        if (notices.length > 0) ctx.enrich.notice(notices.join(' '));
        return { providers: page.providers };
      }

      if (input.skip > MAX_SKIP) {
        throw ctx.fail(
          'invalid_search_field',
          `skip (${input.skip}) exceeds the NPPES registry maximum of ${MAX_SKIP}.`,
          {
            recovery: {
              hint: `Pass skip between 0 and ${MAX_SKIP} for NPPES searches (at skip ${MAX_SKIP}, limit ${MAX_LIMIT}, use continuationPostalCodes to continue past 1200 matches). Only group_npi lookups support skip above ${MAX_SKIP}.`,
            },
          },
        );
      }

      // Validate the specialty/taxonomy_description XOR before any work.
      if (input.specialty?.trim() && input.taxonomy_description?.trim()) {
        throw ctx.fail('conflicting_specialty');
      }

      /**
       * The registry rejects any mix of individual (NPI-1) and organization (NPI-2)
       * criteria with its error 13; name the conflicting fields before a request. Under
       * name_role "authorized_official" the name fields match organizations' officials,
       * so they leave the individual side and name_role stands for them on the other.
       */
      const officialSearch = input.name_role === 'authorized_official';
      const individualSide = [
        ...(officialSearch
          ? []
          : (['first_name', 'last_name', 'name_search'] as const).filter((f) => input[f]?.trim())),
        ...(input.provider_type === 'individual' ? ['provider_type "individual"'] : []),
      ];
      const organizationSide = [
        ...(input.organization_name?.trim() ? ['organization_name'] : []),
        ...(input.provider_type === 'organization' ? ['provider_type "organization"'] : []),
        ...(officialSearch ? ['name_role "authorized_official"'] : []),
      ];
      if (individualSide.length > 0 && organizationSide.length > 0) {
        const individual = individualSide.join(' and ');
        const organization = organizationSide.join(' and ');
        const orgSuggestion =
          individualSide.includes('name_search') && !input.organization_name?.trim()
            ? `send the name as organization_name instead of ${individual} to search organizations`
            : `drop ${individual} to search organizations`;
        throw ctx.fail(
          'mixed_provider_criteria',
          `Individual and organization criteria can't be combined: ${individual} searches individuals (NPI-1), while ${organization} searches organizations (NPI-2).`,
          {
            recovery: {
              hint: `Keep one side: ${orgSuggestion}, or drop ${organization} to search individuals.`,
            },
          },
        );
      }

      // Derive name parts (explicit fields win over the convenience shortcut).
      const fromShortcut = splitName(input.name_search);
      const firstNameText = searchText('first_name', input.first_name, fromShortcut.firstName);
      const lastNameText = searchText('last_name', input.last_name, fromShortcut.lastName);
      const organizationNameText = searchText('organization_name', input.organization_name);
      const cityText = searchText('city', input.city);
      const taxonomyText = searchText('taxonomy_description', input.taxonomy_description);
      const nameAndCityTexts = [firstNameText, lastNameText, organizationNameText, cityText].filter(
        (text) => text !== undefined,
      );
      const refusals = [...nameAndCityTexts, ...(taxonomyText ? [taxonomyText] : [])].flatMap(
        (text) => textRefusal(text) ?? [],
      );
      if (refusals.length > 0) throw ctx.fail('invalid_search_field', refusals.join(' '));
      // The registry answers a code it doesn't list with an empty page, which reads as "none there".
      const country = readCountryCode(input.country_code);
      if (country?.kind === 'unlisted') {
        throw ctx.fail('invalid_search_field', country.message, {
          recovery: { hint: country.recovery },
        });
      }

      const firstName = firstNameText?.searched;
      const lastName = lastNameText?.searched;
      const organizationName = organizationNameText?.searched;
      const city = cityText?.searched;
      // ctx.enrich.notice is last-wins, so assemble one notice from fragments.
      const noticeParts = nameAndCityTexts.flatMap((text) => spellingNotice(text) ?? []);
      if (country && country.sent.toUpperCase() !== country.code) {
        noticeParts.push(`country_code "${country.sent}" was searched as "${country.code}".`);
      }

      // The registry refuses name_purpose=AO without a first or last name (its error 17).
      if (officialSearch && !firstName && !lastName) {
        throw ctx.fail(
          'official_name_required',
          'name_role "authorized_official" matches first_name, last_name, or name_search against each organization\'s authorized official, and none was given.',
        );
      }

      // Resolve specialty → taxonomy_description, or decode / pass through taxonomy_description.
      let taxonomyDescription: string | undefined;
      // The taxonomies the filter text comes from: a specialty's candidates, or a decoded code.
      let resolved: TaxonomyEntry[] | undefined;
      if (input.specialty?.trim()) {
        // "doctor", "M.D.", "specialist" alone name no specialty; point at browse.
        const stopWordsOnly = stopWordOnlyQuery(input.specialty);
        if (stopWordsOnly) {
          throw ctx.fail(
            'unresolved_specialty',
            `Specialty "${input.specialty}" names no specialty on its own.`,
            {
              recovery: {
                hint:
                  stopWordsOnly === 'physician'
                    ? 'Call npi_lookup_taxonomy mode browse with grouping "Allopathic & Osteopathic Physicians" to pick a physician specialty, or name one in specialty (e.g. "heart doctor").'
                    : 'Call npi_lookup_taxonomy mode browse to walk groupings then classifications, or name the specialty in specialty (e.g. "nurse specialist").',
              },
            },
          );
        }
        const { matches: hits, inactiveMatches } = specialtyCandidates(
          getTaxonomyService(),
          input.specialty,
          5,
        );
        if (hits.length === 0) {
          const inactive = describeInactiveEntries(inactiveMatches);
          throw ctx.fail(
            'unresolved_specialty',
            inactive
              ? `Specialty "${input.specialty}" matched no active NUCC taxonomy. It matched only codes NUCC marks inactive: ${inactive}.`
              : `Specialty "${input.specialty}" matched no NUCC taxonomy.`,
          );
        }
        resolved = hits;
      } else if (taxonomyText) {
        /**
         * A NUCC code, or a display name that starts no bundled classification or
         * specialization, searches with the code's text exactly as a resolved specialty
         * does. An unknown or inactive code never becomes a search. Anything else goes to
         * the registry as written, in its spelling.
         */
        const decoded = getTaxonomyService().decodeTaxonomyDescription(taxonomyText.searched);
        if (decoded.kind === 'unknown_code') {
          throw ctx.fail(
            'unresolved_specialty',
            `taxonomy_description ${decoded.code} matches no code in the bundled NUCC taxonomy.`,
            {
              recovery: {
                hint: 'Check the code for a typo, or find a valid one with npi_lookup_taxonomy mode resolve or browse.',
              },
            },
          );
        }
        if (decoded.kind === 'inactive_code') {
          const { replacedBy } = decoded.entry;
          throw ctx.fail(
            'unresolved_specialty',
            `taxonomy_description names a code NUCC marks inactive: ${describeInactiveEntries([decoded.entry])}.`,
            {
              recovery: {
                hint: replacedBy
                  ? `Pass the replacement code ${replacedBy} as taxonomy_description, or find another active code with npi_lookup_taxonomy mode resolve or browse.`
                  : 'Find an active code with npi_lookup_taxonomy mode resolve or browse.',
              },
            },
          );
        }
        if (decoded.kind === 'decoded') resolved = [decoded.entry];
        else taxonomyDescription = decoded.text;
      }
      /**
       * The NPPES API matches `taxonomy_description` as a case-insensitive prefix of a
       * taxonomy's classification or specialization, in its own wording — NOT the combined
       * description or the NUCC display name (which carries a "... Physician" suffix the
       * API rejects). Send the first resolved taxonomy's search text (`taxonomyDescriptionOf`);
       * echo all with their codes so alternate candidates remain selectable through
       * taxonomy_description. The text also reaches every other code that starts with it, so
       * `taxonomyCodes` filters the rows (below).
       */
      const resolvedTaxonomies = resolved?.map((entry) => ({
        code: entry.code,
        description: taxonomyDescriptionOf(entry),
      }));
      if (resolvedTaxonomies) taxonomyDescription = resolvedTaxonomies[0]?.description;
      const taxonomySpelling = taxonomyText && spellingNotice(taxonomyText, taxonomyDescription);
      if (taxonomySpelling) noticeParts.push(taxonomySpelling);
      const taxonomyCodes = resolved && resolvedCodeSet(getTaxonomyService(), resolved);

      // Provider type: explicit input, or implied by organization_name or an official search.
      let enumerationType: 'NPI-1' | 'NPI-2' | undefined;
      if (input.provider_type === 'individual') enumerationType = 'NPI-1';
      else if (input.provider_type === 'organization') enumerationType = 'NPI-2';
      else if (organizationName || officialSearch) enumerationType = 'NPI-2';

      const state = input.state?.toUpperCase();
      const postalCode = normalizePostalCode(input.postal_code);

      // Mirror the API's "no valid search criteria" rule, and its rejection of a search by
      // state, provider type, or the US alone, before spending an upstream call.
      const abroad = country !== undefined && country.code !== 'US';
      const hasCriterion = Boolean(
        firstName || lastName || organizationName || taxonomyDescription || city || postalCode,
      );
      if (!hasCriterion && !abroad) {
        throw ctx.fail(
          'no_search_criteria',
          country &&
            'country_code "US" needs a name, city, postal_code, or specialty beside it: the registry refuses it alone or with only state or provider_type.',
        );
      }

      const limit = Math.min(input.limit, MAX_LIMIT);
      const clamped = limit !== input.limit;
      if (clamped)
        recordLimitClamp(ctx, {
          tool: 'npi_search_providers',
          requested: input.limit,
          applied: limit,
        });
      const params: NppesSearchParams = {
        ...(input.include ? { include: input.include } : {}),
        limit,
        skip: input.skip,
        ...(enumerationType ? { enumerationType } : {}),
        ...(firstName ? { firstName } : {}),
        ...(input.use_first_name_alias !== undefined
          ? { useFirstNameAlias: input.use_first_name_alias }
          : {}),
        ...(lastName ? { lastName } : {}),
        ...(officialSearch ? { namePurpose: 'AO' as const } : {}),
        ...(organizationName ? { organizationName } : {}),
        ...(taxonomyDescription ? { taxonomyDescription } : {}),
        ...(taxonomyCodes ? { taxonomyCodes } : {}),
        ...(city ? { city } : {}),
        ...(state ? { state } : {}),
        ...(country ? { countryCode: country.code } : {}),
        ...(postalCode ? { postalCode } : {}),
      };

      const providers = await getNppesService().search(params, ctx);

      // Surface what was actually searched.
      if (resolvedTaxonomies) ctx.enrich({ resolvedTaxonomies });
      if (taxonomyDescription) ctx.enrich({ appliedTaxonomyDescription: taxonomyDescription });
      const aliasApplicable = Boolean(firstName && !firstName.includes('*'));
      if (aliasApplicable)
        ctx.enrich({ appliedFirstNameAlias: input.use_first_name_alias ?? true });

      /**
       * The service asks NPPES for practice-address matches only (address_purpose=LOCATION),
       * which covers the primary LOCATION address and every practiceLocations[] entry.
       * This filter is the guarantee on top of it: keep a row only when one professional
       * location satisfies every requested field on its own, so requested fields split
       * across two locations, or any other row the registry returns without a matching
       * practice location, never reach the caller. Such drops are rare. A row kept on a
       * secondary practice location carries it as matchedLocation, so the primary
       * address is never the only location shown for it.
       */
      const rawCount = providers.length;
      const providersInLocation = providers.flatMap(({ practiceLocations, ...row }) => {
        if (locationMatches(row, params)) return [row];
        const match = practiceLocations.find((l) => locationMatches(l, params));
        if (!match) return [];
        const { practiceAddress, ...matchedLocation } = match;
        const { practiceAddress: _primaryAddress, ...summary } = row;
        return [{ ...summary, matchedLocation, ...(practiceAddress ? { practiceAddress } : {}) }];
      });
      const filteredOut = rawCount - providersInLocation.length;

      /**
       * Text from resolved taxonomies also reaches every other code that starts with it
       * (Family Medicine for a family nurse practitioner's "Family", physician Pediatrics
       * for a pediatric nurse practitioner's "Pediatrics"), so keep only the rows holding a
       * resolved code, a classification-level one also counting a code newer than the bundled
       * NUCC set of its classification (`matchesResolvedTaxonomies`, decided by the NPPES
       * service). Text sent as written is never filtered. Runs on the location filter's
       * survivors, so each dropped row counts against the filter that dropped it.
       */
      const providersShown = providersInLocation.flatMap(({ matchesResolvedTaxonomies, ...row }) =>
        !taxonomyCodes || matchesResolvedTaxonomies ? [row] : [],
      );
      const holdingNoResolvedCode = providersInLocation.length - providersShown.length;

      const shownTaxonomies = providersShown.flatMap((row) => [
        row.primaryTaxonomy,
        row.matchedTaxonomy,
        ...(row.taxonomies ?? []),
      ]);
      if (resolvedTaxonomies || showsNuccText(shownTaxonomies)) {
        ctx.enrich({ nuccRelease: NUCC_RELEASE });
      }

      // A full upstream page means more may match upstream regardless of how many
      // survived the post-filters — key truncation on the raw page size so post-filtering
      // never hides a full page. `shown` reflects the kept rows.
      const fullPage = rawCount >= limit;
      if (fullPage) {
        ctx.enrich.truncated({ shown: providersShown.length, cap: limit });
      }

      if (clamped)
        noticeParts.push(
          `Requested limit ${input.limit} was clamped to ${limit}, the registry's maximum page size.`,
        );
      if (input.use_first_name_alias !== undefined && !aliasApplicable)
        noticeParts.push(
          firstName
            ? 'use_first_name_alias is inapplicable because the resolved first_name contains a wildcard.'
            : 'use_first_name_alias is inapplicable because no first_name was resolved.',
        );
      const letteredPostalCode = Boolean(postalCode && LETTERED_POSTAL_CODE.test(postalCode));
      if (rawCount === 0) {
        const unmatchedWildcards = nameAndCityTexts.flatMap(
          (text) => unmatchedWildcardNotice(text) ?? [],
        );
        if (unmatchedWildcards.length > 0) {
          noticeParts.push('No providers matched.', ...unmatchedWildcards);
        } else if (input.skip > 0) {
          noticeParts.push(
            `No providers at skip ${input.skip}. The registry gives no match total, so this can be past the last match, or the search can match nothing: lower skip, or omit it to page from the start.`,
          );
        } else if (letteredPostalCode) {
          // The lettered-code notice below says why.
          noticeParts.push('No providers matched.');
        } else if (postalCode && EXACT_PARTIAL_ZIP.test(postalCode)) {
          noticeParts.push(
            `No providers matched. postal_code ${postalCode} was matched exactly, so it matches only a practice address recorded as exactly ${postalCode} — the registry extends only a 5-digit ZIP to the ZIP+4 codes that start with it. To match every ZIP starting with ${postalCode}, send postal_code ${postalCode}*; when ${postalCode} came from continuationPostalCodes, that search already ran and this empty result ends the branch.`,
          );
        } else if (country) {
          const otherFilters = hasCriterion || state || enumerationType;
          noticeParts.push(
            `No providers matched with a practice location under country_code ${country.code} (${country.name}).${otherFilters ? ` Broaden or drop another filter${taxonomyDescription ? ', and verify the specialty resolution' : ''}.` : ''} Some practices are recorded under another country's code, so a city search without country_code can find more.`,
          );
        } else {
          noticeParts.push(
            "No providers matched. The registry matches a specialty filter as a case-insensitive prefix of a taxonomy's classification or specialization, and rejects state-only searches — try broadening, verifying the specialty resolution, or pairing state with a name/city.",
          );
        }
      } else if (providersInLocation.length === 0) {
        // Upstream matched, but no provider practices in the requested location. The
        // other criteria DID match, so don't emit the generic broaden notice.
        noticeParts.push(
          `${rawCount} provider(s) on this page matched, but none were in the requested location: no provider's practice location matches every requested location field on its own.`,
        );
        // A full page says below how to reach the rest of the search, which can hold matches.
        if (!fullPage) {
          noticeParts.push(
            input.skip > 0
              ? 'No later page exists, so unless earlier pages showed some, broaden or drop the location.'
              : 'Broaden or drop the location.',
          );
        }
      } else if (filteredOut > 0) {
        noticeParts.push(
          `${filteredOut} out-of-location row(s) the registry returned were filtered out: for each, no practice location matches every requested location field on its own.`,
        );
      }
      if (letteredPostalCode) {
        noticeParts.push(
          `The postal_code contains letters, and the registry matches a lettered postal code for only some of the practice addresses recorded with it, so providers at this code can be missing. To reach them all, search by ${country ? 'country_code and the practice city without postal_code.' : 'the practice city without postal_code; a non-US state is recorded inconsistently (e.g. "AB" or "ALBERTA"), so adding state can drop some.'}`,
        );
      }
      if (abroad && state) {
        noticeParts.push(
          `state "${state}" matches only practices recorded with that code in their state. Outside the US the province or region is often spelled out (e.g. "BRITISH COLUMBIA"), so dropping state can return more.`,
        );
      }
      if (holdingNoResolvedCode > 0) {
        noticeParts.push(
          providersShown.length === 0
            ? `${holdingNoResolvedCode} row(s) matched appliedTaxonomyDescription, but none holds a resolved taxonomy code, so none is shown: the registry matched the text through other codes whose taxonomies start with it (see resolvedTaxonomies; a classification-level code counts every code of its classification).`
            : `${holdingNoResolvedCode} row(s) holding no resolved taxonomy code were filtered out: the registry matched appliedTaxonomyDescription through another code whose taxonomy starts with the same text (see resolvedTaxonomies; a classification-level code counts every code of its classification).`,
        );
      }

      const otherNameRows = providersShown.filter((p) => p.matchedOtherName).length;
      if (otherNameRows > 0) {
        noticeParts.push(
          `${otherNameRows} of ${providersShown.length} row(s) matched through an other name rather than the current name (see matchedOtherName). The registry sorts by current name, so other-name matches can fill pages ahead of current-name matches.`,
        );
      }

      const otherTaxonomyRows = providersShown.filter((p) => p.matchedTaxonomy).length;
      if (otherTaxonomyRows > 0) {
        noticeParts.push(
          `${otherTaxonomyRows} of ${providersShown.length} row(s) matched the specialty filter through a taxonomy other than their primary specialty (see matchedTaxonomy).`,
        );
      }

      if (fullPage) {
        noticeParts.push(
          'This page is full, and its size is not a grand total — the registry never reports the true match count, so at least this many match.',
        );
        const next = nextPage(input.skip, limit);
        if (next) {
          ctx.enrich({ nextPage: next });
          const repeated = input.skip + limit - MAX_SKIP;
          noticeParts.push(
            repeated > 0
              ? `More may match: the next reachable page is skip ${next.skip} with limit ${next.limit}, and its first ${repeated} row(s) repeat rows already returned — dedupe by NPI. Only the first 1200 matches of a search are reachable by skip.`
              : `More may match: the next page is skip ${next.skip} (limit ${next.limit}). Only the first 1200 matches of a search are reachable by skip.`,
          );
        } else {
          const continuation = postalContinuation(postalCode);
          const postalCodes = 'postalCodes' in continuation ? continuation.postalCodes : [];
          const exact = postalCodes.find((code) => !code.endsWith('*'));
          let unreached = '; most are outside the US.';
          if (country) {
            unreached = abroad
              ? '. In a country whose postal codes start with a letter, such as Canada, that is nearly every address: narrow by city, name, specialty, or provider_type instead.'
              : '.';
          }
          ctx.enrich({ continuationPostalCodes: postalCodes });
          noticeParts.push(
            'This is the terminal window: no further live-API page exists for this search, because only the first 1200 matches are reachable (skip max 1000, limit max 200).',
            'postalCodes' in continuation
              ? `To continue, re-run the same arguments once per postal_code in continuationPostalCodes (${postalCodes[0]} … ${postalCodes.at(-1)}, ${postalCodes.length} values), each starting at skip 0, and follow each one's nextPage until a response names none (a page the location or resolved-code filter trimmed below limit can still name one); split a value that returns its own continuationPostalCodes the same way.${exact ? ` ${exact}, the one value without a wildcard, matches only a postal code recorded with exactly those digits, which the wildcard values miss, so an empty result for it ends that branch.` : ''} A provider with several practice locations can appear under more than one value — dedupe by NPI. Practice addresses whose postal code is blank, or has a letter, space, or hyphen in a position the split adds, are not reached this way${unreached}`
              : `No postal split remains: ${continuation.deadEnd}. Narrowing by name, specialty, or provider_type reaches other subsets of this search but is not guaranteed to cover every match.`,
          );
        }
      }
      if (noticeParts.length > 0) {
        ctx.enrich.notice(noticeParts.join(' '));
      }

      return { providers: providersShown };
    },

    format: (result) => {
      if (result.providers.length === 0) {
        // Another page or a roster can still hold matches, so the text claims no more; the notice says why.
        return [{ type: 'text', text: 'No providers on this page.' }];
      }
      const lines = [`## Providers (${result.providers.length})`];
      for (const p of result.providers) {
        lines.push(`\n### ${headingText(`${p.name}${p.credential ? `, ${p.credential}` : ''}`)}`);
        lines.push(
          `**NPI:** ${escapeMarkdownInline(p.npi)} | **Type:** ${p.type}${p.status !== undefined ? ` | **Status:** ${p.status}` : ''}`,
        );
        if (p.authorizedOfficial) {
          const { name, title } = p.authorizedOfficial;
          lines.push(
            `**Authorized official:** ${escapeMarkdownInline(`${name}${title ? ` (${title})` : ''}`)}`,
          );
        }
        if (p.primaryTaxonomy) {
          lines.push(`**Primary specialty:** ${renderTaxonomy(p.primaryTaxonomy)}`);
        }
        if (p.matchedTaxonomy) {
          lines.push(`**Matched specialty:** ${renderTaxonomy(p.matchedTaxonomy)}`);
        }
        if (p.specialty) {
          lines.push(`**CMS specialty:** ${escapeMarkdownInline(p.specialty)}`);
        }
        const location = renderLocation(p);
        if (location) lines.push(`**Location:** ${location}`);
        if (p.matchedLocation) {
          lines.push(`**Matched practice location:** ${renderLocation(p.matchedLocation)}`);
        }
        if (p.practiceAddress) {
          lines.push(`**Practice address:** ${renderLocation(p.practiceAddress)}`);
        }
        const registration = [
          p.enumerationDate && `**Enumerated:** ${escapeMarkdownInline(p.enumerationDate)}`,
          p.lastUpdated && `**Last updated:** ${escapeMarkdownInline(p.lastUpdated)}`,
          p.organizationalSubpart &&
            `**Organizational subpart:** ${escapeMarkdownInline(p.organizationalSubpart)}`,
        ].filter(Boolean);
        if (registration.length > 0) lines.push(registration.join(' | '));
        if (p.parentOrganizationLegalBusinessName) {
          lines.push(
            `**Parent organization:** ${escapeMarkdownInline(p.parentOrganizationLegalBusinessName)}`,
          );
        }
        if (p.matchedOtherName) {
          const { name, type } = p.matchedOtherName;
          lines.push(
            `**Matched other name:** ${escapeMarkdownInline(`${name}${type ? ` (${type})` : ''}`)}`,
          );
        }
        if (p.individualEnrollments) {
          lines.push(...renderEnrollments('Enrollment', p.individualEnrollments));
        }
        if (p.taxonomies) {
          lines.push(p.taxonomies.length ? '\n**Taxonomies:**' : '**Taxonomies:** None listed.');
          for (const t of p.taxonomies) lines.push(renderProviderTaxonomy(t));
        }
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
  });
}

/** Canonical search definition with default limit clamping. */
export const searchProvidersTool = createSearchProvidersTool(true);
