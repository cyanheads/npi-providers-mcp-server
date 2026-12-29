/**
 * @fileoverview Raw upstream and normalized domain types for the keyless CMS Data API
 * (https://data.cms.gov/data-api/v1). Covers the four Medicare participation datasets
 * used by `npi_get_provider` (`include: ["medicare"]`) and the Revalidation Clinic
 * Group Practice Reassignment dataset used for clinician-to-group and group-to-clinician
 * lookups (`include: ["groups"]`, `group_npi`).
 * @module services/cms/types
 */

// ─────────────────────────────────────────────────────────────────────────────
// Dataset registry
// ─────────────────────────────────────────────────────────────────────────────

/** Stable CMS Data API dataset UUIDs (data.cms.gov/data-api/v1/dataset/{id}/data). */
export const CMS_DATASET_IDS = {
  enrollments: '2457ea29-fc82-48b0-86ec-3b0755de7515',
  orderRefer: 'c99b5865-1119-4436-bb80-c5af2773ea1f',
  optOuts: '9887a515-7552-4693-bf58-735c77af46d7',
  revocations: 'a6496a7d-4e19-479a-a9ad-d4c0a49e07c3',
  reassignments: 'e1f1fa9a-d6b4-417e-948a-c72dead8a41c',
} as const;

/** Keys identifying all CMS Data API datasets used by this server. */
export type CmsDatasetKey = keyof typeof CMS_DATASET_IDS;

/** Ordered tuple of all four Medicare participation dataset keys. */
export const MEDICARE_DATASET_KEYS = [
  'enrollments',
  'orderRefer',
  'optOuts',
  'revocations',
] as const;

/** Keys identifying the four Medicare participation datasets. */
export type MedicareDatasetKey = (typeof MEDICARE_DATASET_KEYS)[number];

/** Datasets that print one NPI per enrollment and list the others in a companion file. */
export const COMPANION_DATASET_KEYS = ['enrollments', 'revocations'] as const;

/** Keys identifying the datasets that have a companion file. */
export type CompanionDatasetKey = (typeof COMPANION_DATASET_KEYS)[number];

// ─────────────────────────────────────────────────────────────────────────────
// Raw CMS Data API row shapes (sparse upstream strings)
// ─────────────────────────────────────────────────────────────────────────────

/** Raw row from CMS Medicare FFS Public Provider Enrollment (PPE). */
export interface RawCmsEnrollmentRow extends Record<string, unknown> {
  ENRLMT_ID?: string;
  FIRST_NAME?: string;
  LAST_NAME?: string;
  MDL_NAME?: string;
  MULTIPLE_NPI_FLAG?: string;
  NPI?: string;
  ORG_NAME?: string;
  PECOS_ASCT_CNTL_ID?: string;
  PROVIDER_TYPE_CD?: string;
  PROVIDER_TYPE_DESC?: string;
  STATE_CD?: string;
}

/** Raw row from CMS Order and Referring. */
export interface RawCmsOrderReferRow extends Record<string, unknown> {
  DME?: string;
  FIRST_NAME?: string;
  HHA?: string;
  HOSPICE?: string;
  LAST_NAME?: string;
  NPI?: string;
  PARTB?: string;
  PMD?: string;
}

/**
 * Raw row from CMS Opt Out Affidavits.
 * Street address, city, and ZIP columns are intentionally absent from normalized
 * output to avoid exposing individual home/mailing addresses.
 */
export interface RawCmsOptOutRow extends Record<string, unknown> {
  'City Name'?: string;
  'Eligible to Order and Refer'?: string;
  'First Line Street Address'?: string;
  'First Name'?: string;
  'Last Name'?: string;
  'Last Updated'?: string;
  NPI?: string;
  'Optout Effective Date'?: string;
  'Optout End Date'?: string;
  'Second Line Street Address'?: string;
  Specialty?: string;
  'State Code'?: string;
  'Zip code'?: string;
}

/** Raw row from CMS Revoked Medicare Providers and Suppliers. */
export interface RawCmsRevocationRow extends Record<string, unknown> {
  ENRLMT_ID?: string;
  FIRST_NAME?: string;
  LAST_NAME?: string;
  MDL_NAME?: string;
  MULTIPLE_NPI_FLAG?: string;
  NPI?: string;
  ORG_NAME?: string;
  PROVIDER_TYPE_DESC?: string;
  REENROLLMENT_BAR_EXPRTN_DT?: string;
  REVOCATION_EFCTV_DT?: string;
  REVOCATION_RSN?: string;
  STATE_CD?: string;
}

/** Raw row from CMS Revalidation Clinic Group Practice Reassignment. */
export interface RawCmsReassignmentRow extends Record<string, unknown> {
  'Group Due Date'?: string;
  'Group Enrollment ID'?: string;
  'Group Legal Business Name'?: string;
  'Group PAC ID'?: string;
  'Group Reassignments and Physician Assistants'?: string;
  'Group State Code'?: string;
  'Individual Due Date'?: string;
  'Individual Enrollment ID'?: string;
  'Individual First Name'?: string;
  'Individual Last Name'?: string;
  'Individual NPI'?: string;
  'Individual Specialty Description'?: string;
  'Individual State Code'?: string;
  'Individual Total Employer Associations'?: string;
  'Record Type'?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Normalized domain shapes
// ─────────────────────────────────────────────────────────────────────────────

/** One Medicare FFS enrollment row from Public Provider Enrollment. */
export interface MedicareEnrollment {
  /** `false` when `PROVIDER_TYPE_CD` starts with `"33"` (order/refer only); omitted if blank. */
  canBill?: boolean;
  /** The NPI CMS prints, when the enrollment lists the requested one as an additional NPI. */
  listedUnderNpi?: string;
  state?: string;
  type?: string;
}

/** Ordering and referring eligibility flags from CMS Order and Referring. */
export interface MedicareOrderRefer {
  dme?: boolean;
  homeHealth?: boolean;
  hospice?: boolean;
  partB?: boolean;
  powerMobility?: boolean;
}

/** One Medicare opt-out affidavit (street address, city, and ZIP withheld). */
export interface MedicareOptOut {
  effectiveDate?: string;
  eligibleToOrderRefer?: boolean;
  endDate?: string;
  lastUpdated?: string;
  specialty?: string;
  state?: string;
}

/** One Medicare revocation entry from CMS Revoked Providers. */
export interface MedicareRevocation {
  barEndDate?: string;
  effectiveDate?: string;
  /** The NPI CMS prints, when the enrollment lists the requested one as an additional NPI. */
  listedUnderNpi?: string;
  reason?: string;
  state?: string;
  type?: string;
}

/**
 * Per-provider Medicare status block.
 * Empty arrays and `orderRefer: null` mean the dataset was read and the NPI was not
 * listed; an omitted property means that dataset could not be read.
 */
export interface MedicareStatus {
  enrollments?: MedicareEnrollment[];
  optOuts?: MedicareOptOut[];
  orderRefer?: MedicareOrderRefer | null;
  revocations?: MedicareRevocation[];
}

/** Release labels (`dataset-resources/{id}` `data[0].name`) for consulted CMS datasets. */
export interface CmsReleases {
  enrollments?: string;
  optOuts?: string;
  orderRefer?: string;
  reassignments?: string;
  revocations?: string;
}

/** One of a clinician's Medicare enrollments, as Revalidation Reassignment lists it. */
export interface IndividualEnrollment {
  /** `Individual Enrollment ID`. */
  enrollmentId: string;
  /** Group enrollments it reassigns to; only on a roster that spans several. */
  groupEnrollmentIds?: string[];
  /** `Individual Due Date` as `YYYY-MM-DD`, or `TBD`; omitted when blank. */
  revalidationDue?: string;
  /** `Individual Specialty Description`; only when the listed enrollments differ in state or specialty. */
  specialty?: string;
  /** `Individual State Code`; only when the listed enrollments differ in state or specialty. */
  state?: string;
}

/** One of an organization's Medicare enrollments that clinicians reassign benefits to. */
export interface GroupEnrollment {
  /** `Group Enrollment ID`. */
  enrollmentId: string;
  /** On a roster, the NPI CMS prints when the enrollment lists the requested one as an additional NPI. */
  listedUnderNpi?: string;
  /** `Group Due Date` as `YYYY-MM-DD`, or `TBD`; omitted when blank. */
  revalidationDue?: string;
  /** `Group State Code`, when present. */
  state?: string;
}

/** One Medicare group practice affiliation from CMS Revalidation Reassignment. */
export interface GroupPractice extends GroupEnrollment {
  /** The clinician's enrollments under this group enrollment; omitted when CMS lists no ID for them. */
  individualEnrollments?: IndividualEnrollment[];
  /** Group legal business name (`Group Legal Business Name`). */
  name: string;
  /** Organization NPI from PPE `ENRLMT_ID` join; omitted when PPE lags or fails. */
  npi?: string;
  /** Per-enrollment reassignment/PA row count (`Group Reassignments and Physician Assistants`). */
  reassignments?: number;
}

/** One clinician affiliated with a group practice via CMS Revalidation Reassignment. */
export interface GroupClinician {
  /** The clinician's enrollments on this roster; omitted when CMS lists no ID for them. */
  individualEnrollments?: IndividualEnrollment[];
  /** Assembled `"First Last"` name, falling back to `NPI <npi>` when both are blank. */
  name: string;
  /** 10-digit Individual NPI. */
  npi: string;
  /** CMS free-text specialty (`Individual Specialty Description`) of the first enrollment, when present. */
  specialty?: string;
  /** CMS enrollment state (`Individual State Code`) of the first enrollment, when present. */
  state?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Query & batch options/results
// ─────────────────────────────────────────────────────────────────────────────

/** Parameters for a chunked, paginated `IN`-filter query against a CMS dataset. */
export interface CmsInQueryOptions {
  /** Exact CMS column name (case- and space-sensitive, e.g. `"NPI"`, `"ENRLMT_ID"`). */
  column: string;
  /** Target CMS dataset UUID. */
  datasetId: string;
  /** Optional wall-clock deadline (epoch ms) shared across chunks, pages, and retries. */
  deadlineAtMs?: number;
  /** Human-readable operation label for logs and retry telemetry. */
  operation: string;
  /** Rows requested per page (defaults to the service's configured page size, 1000). */
  pageSize?: number;
  /** Optional AbortSignal override (defaults to `ctx.signal`, e.g. a shared `BoundedCache` load signal). */
  signal?: AbortSignal;
  /** Values to match via `IN` (deduplicated, trimmed, and chunked <=100 / <8,192 chars). */
  values: readonly string[];
}

/** Optional overrides for constructing {@link CmsDataService} (primarily for tests). */
export interface CmsDataServiceOptions {
  /** Wall-clock function returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
  /** Default page size for paginated `IN` queries (defaults to 1000). */
  pageSize?: number;
  /** Page size for Revalidation Reassignment roster queries (defaults to 5000). */
  reassignmentPageSize?: number;
}

/** Options for {@link CmsDataService.fetchGroupsBatch}. */
export interface FetchGroupsBatchOptions {
  /** Optional wall-clock deadline (epoch ms) shared with the caller's budget. */
  deadlineAtMs?: number;
  /** Pre-fetched `ENRLMT_ID` -> `NPI` map (e.g. from parallel Medicare PPE fetch) to reuse. */
  knownEnrollmentNpiById?: ReadonlyMap<string, string>;
  /** Pre-resolved PPE release label corresponding to `knownEnrollmentNpiById`. */
  knownPpeRelease?: string;
  /** True when the caller already attempted PPE `/dataset-resources/` in this call. */
  ppeReleaseAttempted?: boolean;
  /** True when the caller's parallel PPE data fetch already failed in this call. */
  ppeUnavailable?: boolean;
}

/** Batch result from fetching clinician -> group practice affiliations. */
export interface GroupBatchResult {
  /** Per-individual-NPI groups (`[]` = read, none listed; empty map when Reassignment failed). */
  byNpi: Map<string, GroupPractice[]>;
  /** Release labels for consulted CMS datasets whose data read succeeded. */
  cmsReleases: CmsReleases;
  /** True when PPE `ENRLMT_ID` join failed or exhausted the remaining deadline (groups kept without `npi`). */
  ppeJoinFailed: boolean;
  /** True when the Reassignment data query failed or exhausted the remaining deadline (`groups` omitted). */
  reassignmentFailed: boolean;
  /** Datasets whose rows are in this result without a release label. */
  undatedDatasets: CmsDatasetKey[];
}

interface GroupRosterSource {
  readonly cmsReleases: Pick<CmsReleases, 'enrollments' | 'reassignments'>;
  /** Set when enrollments that list the NPI as an additional one could not be looked up. */
  readonly companionUnread?: true;
}

/** Result of looking up an organization's clinician roster from CMS PPE + Reassignment. */
export type GroupRosterResult =
  | (GroupRosterSource & { readonly kind: 'not_found' })
  | (GroupRosterSource & {
      /** Set when CMS prints none of those individual enrollments under the NPI itself. */
      readonly additionalOnly?: true;
      readonly kind: 'individual_only';
    })
  | (GroupRosterSource & {
      /**
       * The organization enrollments, of `enrollmentCount`, that list the NPI as an additional one.
       * PPE has no row for a few, which leaves the NPI printed there unknown.
       */
      readonly additionalEnrollments: readonly Pick<
        GroupEnrollment,
        'enrollmentId' | 'listedUnderNpi'
      >[];
      readonly clinicians: readonly GroupClinician[];
      /** Organization enrollments of the NPI, with or without reassignment rows. */
      readonly enrollmentCount: number;
      /** Organization enrollments that have reassignment rows, by ID; empty when none does. */
      readonly groupEnrollments: readonly GroupEnrollment[];
      readonly kind: 'roster';
      /** Set when the NPIs printed on `additionalEnrollments` could not be read. */
      readonly printedNpisUnread?: true;
      readonly rawRowCount: number;
    });

/** Rows of one dataset read for a batch, with the dataset's release label when CMS gave one. */
export type DatasetReadResult<TRaw> = { ok: false } | { ok: true; release?: string; rows: TRaw[] };

/**
 * Rows of the enrollments that list a requested NPI as an additional one. `idsByNpi` holds what the
 * companion file says, also when reading those enrollments failed.
 */
export type AdditionalReadResult<TRaw> =
  | { idsByNpi: ReadonlyMap<string, string[]>; ok: true; rows: TRaw[] }
  | { idsByNpi?: ReadonlyMap<string, string[]>; ok: false };

/** Something about additional NPIs that a Medicare answer lacks. */
export type AdditionalNpiGap =
  | {
      dataset: CompanionDatasetKey;
      /** The companion file could not be read, so any requested NPI can have unlisted enrollments. */
      reason: 'companion_unread';
    }
  | {
      dataset: CompanionDatasetKey;
      /** Enrollments the companion file lists `npi` on. */
      enrollmentIds: string[];
      npi: string;
      /** Reading those enrollments failed, or the dataset has no row for them. */
      reason: 'not_in_release' | 'rows_unread';
    };

/** Batch result from fetching all four Medicare participation datasets for a set of NPIs. */
export interface MedicareBatchResult {
  /** Enrollments under another NPI that `byNpi` can't show. Only for datasets that were read. */
  additionalNpiGaps: AdditionalNpiGap[];
  /** Per-NPI Medicare status containing only readable datasets (empty when all 4 failed). */
  byNpi: Map<string, MedicareStatus>;
  /** Release labels for datasets that were read and whose metadata resolved. */
  cmsReleases: CmsReleases;
  /** Map of `ENRLMT_ID` -> `NPI` from the batch's PPE rows, present when PPE read succeeded. */
  enrollmentNpiById?: ReadonlyMap<string, string>;
  /** Dataset keys whose data query failed or exhausted the remaining deadline. */
  failedDatasets: MedicareDatasetKey[];
  /** Datasets that were read without a release label. */
  undatedDatasets: MedicareDatasetKey[];
}
