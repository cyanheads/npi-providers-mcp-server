/**
 * @fileoverview Raw upstream and normalized domain types for the NPPES NPI Registry API v2.1.
 * @module services/nppes/types
 *
 * Raw types mirror the live API response shape (probed against the registry).
 * Upstream is sparse — `license`, `state`, `middle_name`, `credential`,
 * `telephone_number`, and the `identifiers`/`endpoints`/`practiceLocations` arrays
 * are frequently null or empty. Raw fields default to optional unless the service
 * validates their presence (the identity fields on `RawNppesResult`, a taxonomy's
 * `code`); normalization preserves absence rather than fabricating defaults, except
 * for the marked NUCC taxonomy description (see {@link TaxonomyReference}).
 */

// ─────────────────────────────────────────────────────────────────────────────
// Raw upstream shapes (https://npiregistry.cms.hhs.gov/api/?version=2.1)
// ─────────────────────────────────────────────────────────────────────────────

/** An element of the `Errors[]` array the API returns inside an HTTP 200 body on validation failure. */
export interface RawNppesError {
  description?: string;
  field?: string;
  number?: string;
}

/** Raw `basic` block — union of individual (NPI-1) and organization (NPI-2) fields. */
export interface RawNppesBasic {
  authorized_official_credential?: string;
  authorized_official_first_name?: string;
  authorized_official_last_name?: string;
  authorized_official_middle_name?: string;
  authorized_official_name_prefix?: string;
  authorized_official_name_suffix?: string;
  authorized_official_telephone_number?: string;
  authorized_official_title_or_position?: string;
  certification_date?: string;
  credential?: string;
  enumeration_date?: string;
  // Individual
  first_name?: string;
  last_name?: string;
  last_updated?: string;
  middle_name?: string;
  name?: string;
  name_prefix?: string;
  name_suffix?: string;
  // Organization
  organization_name?: string;
  organizational_subpart?: string;
  parent_organization_legal_business_name?: string;
  sex?: string;
  sole_proprietor?: string;
  // Common
  status?: string;
}

/** Raw `taxonomies[]` element. The service validates `code` as a non-blank string. */
export interface RawNppesTaxonomy {
  code: string;
  desc?: string;
  license?: string | null;
  primary?: boolean;
  state?: string | null;
  taxonomy_group?: string;
}

/** Raw `addresses[]` / `practiceLocations[]` element. */
export interface RawNppesAddress {
  address_1?: string;
  address_2?: string;
  address_purpose?: string;
  address_type?: string;
  city?: string;
  country_code?: string;
  country_name?: string;
  fax_number?: string;
  postal_code?: string;
  state?: string;
  telephone_number?: string;
}

/** Raw `identifiers[]` element. */
export interface RawNppesIdentifier {
  code?: string;
  desc?: string;
  identifier?: string;
  issuer?: string;
  state?: string;
}

/** Raw `other_names[]` element. */
export interface RawNppesOtherName {
  code?: string;
  credential?: string;
  first_name?: string;
  last_name?: string;
  middle_name?: string;
  organization_name?: string;
  prefix?: string;
  suffix?: string;
  type?: string;
}

/**
 * Raw `endpoints[]` element (FHIR / Direct messaging endpoints). Live responses
 * carry an endpoint-specific address block plus routing/context fields
 * (`address_type`, `affiliationName`, `contentTypeDescription`, `country_name`,
 * `useDescription`) and free-text descriptions (`endpointDescription`, and
 * `useOtherDescription` / `contentOtherDescription` explaining a `use` or
 * `contentType` of `OTHER`) not present on the older probed shape.
 */
export interface RawNppesEndpoint {
  address_1?: string;
  address_2?: string;
  address_type?: string;
  affiliation?: string;
  affiliationName?: string;
  city?: string;
  contentOtherDescription?: string;
  contentType?: string;
  contentTypeDescription?: string;
  country_code?: string;
  country_name?: string;
  endpoint?: string;
  endpointDescription?: string;
  endpointType?: string;
  endpointTypeDescription?: string;
  postal_code?: string;
  state?: string;
  use?: string;
  useDescription?: string;
  useOtherDescription?: string;
}

/** Raw `enumeration_type` values the registry serves: individual vs organization. */
export type RawEnumerationType = 'NPI-1' | 'NPI-2';

/** Raw `basic.status` values: `A` active, `D` deactivated. */
export type RawStatusCode = 'A' | 'D';

/**
 * Raw `results[]` element whose identity fields the service has validated: a
 * 10-digit `number`, a known `enumeration_type`, and a `basic` block with a known
 * `status`. The six array fields are arrays of objects, `null`, or absent.
 */
export interface RawNppesResult {
  addresses?: RawNppesAddress[] | null;
  basic: RawNppesBasic & { status: RawStatusCode };
  created_epoch?: number | string;
  endpoints?: RawNppesEndpoint[] | null;
  enumeration_type: RawEnumerationType;
  identifiers?: RawNppesIdentifier[] | null;
  last_updated_epoch?: number | string;
  number: number | string;
  other_names?: RawNppesOtherName[] | null;
  practiceLocations?: RawNppesAddress[] | null;
  taxonomies?: RawNppesTaxonomy[] | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Normalized domain shapes
// ─────────────────────────────────────────────────────────────────────────────

/** Provider enumeration type, normalized from `enumeration_type`. */
export type ProviderType = 'individual' | 'organization';

/** Normalized provider status: `A` maps to `active`, `D` to `deactivated`. */
export type ProviderStatus = 'active' | 'deactivated';

/**
 * A taxonomy code with its description. `description` is the registry's `desc`
 * (`Classification` or `Classification, Specialization`) when it serves one; when it
 * serves none, the bundled NUCC entry's text in the same form, with `descriptionSource:
 * "nucc"` — the one field normalization fills that the registry omitted. A code the
 * bundled set lacks keeps no description.
 */
export interface TaxonomyReference {
  code: string;
  description?: string;
  descriptionSource?: 'nucc';
}

/** A normalized taxonomy on a provider record. */
export interface ProviderTaxonomy extends TaxonomyReference {
  license?: string;
  primary: boolean;
  state?: string;
  taxonomyGroup?: string;
}

/** A normalized address on a provider record. */
export interface ProviderAddress {
  addressType?: string;
  city?: string;
  countryCode?: string;
  countryName?: string;
  faxNumber?: string;
  line1?: string;
  line2?: string;
  postalCode?: string;
  purpose?: string;
  state?: string;
  telephoneNumber?: string;
}

/** A normalized secondary identifier, such as a state Medicaid number. */
export interface ProviderIdentifier {
  code?: string;
  description?: string;
  identifier: string;
  issuer?: string;
  state?: string;
}

/** A normalized former / DBA name. */
export interface ProviderOtherName {
  credential?: string;
  firstName?: string;
  lastName?: string;
  middleName?: string;
  organizationName?: string;
  prefix?: string;
  suffix?: string;
  type?: string;
}

/** A normalized FHIR / Direct endpoint, including its routing address and context. */
export interface ProviderEndpoint {
  addressType?: string;
  affiliation?: string;
  affiliationName?: string;
  city?: string;
  contentOtherDescription?: string;
  contentType?: string;
  contentTypeDescription?: string;
  countryCode?: string;
  countryName?: string;
  endpoint: string;
  endpointDescription?: string;
  endpointType?: string;
  endpointTypeDescription?: string;
  line1?: string;
  line2?: string;
  postalCode?: string;
  state?: string;
  use?: string;
  useDescription?: string;
  useOtherDescription?: string;
}

/** The authorized-official block for organization (NPI-2) records. */
export interface AuthorizedOfficial {
  credential?: string;
  firstName?: string;
  lastName?: string;
  middleName?: string;
  namePrefix?: string;
  nameSuffix?: string;
  telephoneNumber?: string;
  title?: string;
}

/**
 * When an NPI was registered and last updated, and an organization's reported place under a
 * parent. The parent is the organization's own text, recorded independently of the subpart
 * flag: either can appear without the other.
 */
export interface ProviderRegistration {
  enumerationDate?: string;
  lastUpdated?: string;
  organizationalSubpart?: string;
  parentOrganizationLegalBusinessName?: string;
}

/**
 * A decoded NPPES provider record: the registry's professional-practice data,
 * with an individual's (NPI-1) non-practice address rows withheld from `addresses`.
 */
export interface ProviderRecord extends ProviderRegistration {
  /** Organizations: every row. Individuals: `LOCATION` (practice) rows only. */
  addresses: ProviderAddress[];
  authorizedOfficial?: AuthorizedOfficial;
  certificationDate?: string;
  /** Record creation timestamp, epoch milliseconds (from raw `created_epoch`). */
  createdEpoch?: number;
  credential?: string;
  endpoints: ProviderEndpoint[];
  firstName?: string;
  identifiers: ProviderIdentifier[];
  lastName?: string;
  /** Record last-update timestamp, epoch milliseconds (from raw `last_updated_epoch`). */
  lastUpdatedEpoch?: number;
  middleName?: string;
  /** Assembled "First Last" (individual) or organization name. */
  name: string;
  namePrefix?: string;
  nameSuffix?: string;
  npi: string;
  organizationName?: string;
  otherNames: ProviderOtherName[];
  practiceLocations: ProviderAddress[];
  sex?: string;
  soleProprietor?: string;
  status: ProviderStatus;
  taxonomies: ProviderTaxonomy[];
  type: ProviderType;
}

/** The city/state/ZIP of one professional location, and on a country search its country code. */
export interface ProviderLocation {
  city?: string;
  countryCode?: string;
  postalCode?: string;
  state?: string;
}

/** Keep street details attached to the location that supplied them until filtering. */
export interface SearchLocation extends ProviderLocation {
  practiceAddress?: ProviderLocation & Pick<ProviderAddress, 'line1' | 'line2'>;
}

/** The other name a search row matched through: its assembled name and NPPES name type. */
export interface MatchedOtherName {
  name: string;
  type?: string;
}

/** An organization's authorized official as a search row names it: "First Middle Last" and title. */
export interface AuthorizedOfficialSummary {
  name: string;
  title?: string;
}

/**
 * A compact provider row for search disambiguation. `city`/`state`/`postalCode`
 * come from the primary `LOCATION` address; `practiceLocations` carries each
 * secondary practice location, so a location search can match either.
 * `matchesResolvedTaxonomies` is present only on the rows of a search with resolved
 * taxonomies, which keeps the rows where it is true. `matchedOtherName` is present only
 * when the row matched the search's name criteria through an other name rather than the
 * current name; `matchedTaxonomy` only when it matched the search's taxonomy filter
 * through a taxonomy other than `primaryTaxonomy` (with resolved taxonomies, the first
 * counting toward them); `authorizedOfficial` only on the rows of an authorized-official
 * name search, when the registry records a first or last name for the official; the
 * registration fields only when the search includes them.
 */
export interface ProviderSummary extends SearchLocation, ProviderRegistration {
  authorizedOfficial?: AuthorizedOfficialSummary;
  credential?: string;
  matchedOtherName?: MatchedOtherName;
  matchedTaxonomy?: TaxonomyReference;
  /**
   * Whether one of the row's taxonomies counts toward the search's resolved taxonomies
   * (`NppesSearchParams.taxonomyCodes`): a bundled code among them, or a code newer than
   * the bundled NUCC set that a classification-level one stands for (`taxonomyFilterCounts`
   * in `nppes-service.ts`). Absent when the search resolved none.
   */
  matchesResolvedTaxonomies?: boolean;
  name: string;
  npi: string;
  practiceLocations: SearchLocation[];
  primaryTaxonomy?: TaxonomyReference;
  status: ProviderStatus;
  taxonomies?: ProviderTaxonomy[];
  type: ProviderType;
}

/** Parameters accepted by the NPPES search call (already validated/resolved by the tool). */
export interface NppesSearchParams {
  city?: string;
  /** A code on the registry's list (`COUNTRY_NAMES`): it answers any other with an empty page. */
  countryCode?: string;
  enumerationType?: 'NPI-1' | 'NPI-2';
  firstName?: string;
  include?: readonly ('address' | 'taxonomies' | 'registration')[];
  lastName?: string;
  limit: number;
  /**
   * `AO` matches `firstName`/`lastName` against each organization's authorized official
   * instead of the provider's own name (`name_purpose=AO`); omitted, they match the provider.
   */
  namePurpose?: 'AO';
  organizationName?: string;
  postalCode?: string;
  skip: number;
  state?: string;
  /**
   * The codes that count as the resolved taxonomies `taxonomyDescription` came from (a
   * specialty's candidates or a decoded code, a classification-level code expanded to its
   * classification); absent when the text was sent as written. Never sent: a row's
   * taxonomy counts toward them by holding one of these codes, or, for a code the bundled
   * NUCC set lacks, by belonging to the classification of a classification-level one
   * (`matchesResolvedTaxonomies`, `matchedTaxonomy`).
   */
  taxonomyCodes?: ReadonlySet<string>;
  taxonomyDescription?: string;
  useFirstNameAlias?: boolean;
}
