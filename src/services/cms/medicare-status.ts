/**
 * @fileoverview Medicare participation per requested NPI, read out of the rows of four CMS
 * datasets: enrollments, ordering and referring, opt-outs, and revocations. An enrollment
 * prints one NPI and can list others, so its rows belong to a requested NPI either way.
 * @module services/cms/medicare-status
 */

import { trimmed } from './cell-text.js';
import {
  type AdditionalNpiGap,
  type AdditionalReadResult,
  type CompanionDatasetKey,
  type DatasetReadResult,
  MEDICARE_DATASET_KEYS,
  type MedicareBatchResult,
  type MedicareEnrollment,
  type MedicareOptOut,
  type MedicareOrderRefer,
  type MedicareRevocation,
  type MedicareStatus,
  type RawCmsEnrollmentRow,
  type RawCmsOptOutRow,
  type RawCmsOrderReferRow,
  type RawCmsRevocationRow,
} from './types.js';

/** What a Medicare batch reads: each dataset by NPI, then what the companion files add to two. */
export interface MedicareReads {
  additional: {
    enrollments: AdditionalReadResult<RawCmsEnrollmentRow>;
    revocations: AdditionalReadResult<RawCmsRevocationRow>;
  };
  enrollments: DatasetReadResult<RawCmsEnrollmentRow>;
  optOuts: DatasetReadResult<RawCmsOptOutRow>;
  orderRefer: DatasetReadResult<RawCmsOrderReferRow>;
  revocations: DatasetReadResult<RawCmsRevocationRow>;
}

/** The NPI CMS prints for each enrollment ID in `rows`. */
export function buildEnrollmentNpiMap(rows: readonly RawCmsEnrollmentRow[]): Map<string, string> {
  const byId = new Map<string, string>();
  for (const row of rows) {
    const id = trimmed(row.ENRLMT_ID);
    const npi = trimmed(row.NPI);
    if (id !== undefined && npi !== undefined && !byId.has(id)) {
      byId.set(id, npi);
    }
  }
  return byId;
}

function parseYesNo(value: unknown): boolean | undefined {
  const t = trimmed(value)?.toUpperCase();
  if (t === 'Y') return true;
  if (t === 'N') return false;
  return undefined;
}

function normalizeEnrollment(row: RawCmsEnrollmentRow): MedicareEnrollment {
  const state = trimmed(row.STATE_CD);
  const type = trimmed(row.PROVIDER_TYPE_DESC);
  const code = trimmed(row.PROVIDER_TYPE_CD);
  const canBill = code === undefined ? undefined : !code.startsWith('33');
  return {
    ...(state !== undefined ? { state } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(canBill !== undefined ? { canBill } : {}),
  };
}

function normalizeOrderRefer(row: RawCmsOrderReferRow): MedicareOrderRefer {
  const partB = parseYesNo(row.PARTB);
  const dme = parseYesNo(row.DME);
  const homeHealth = parseYesNo(row.HHA);
  const powerMobility = parseYesNo(row.PMD);
  const hospice = parseYesNo(row.HOSPICE);
  return {
    ...(partB !== undefined ? { partB } : {}),
    ...(dme !== undefined ? { dme } : {}),
    ...(homeHealth !== undefined ? { homeHealth } : {}),
    ...(powerMobility !== undefined ? { powerMobility } : {}),
    ...(hospice !== undefined ? { hospice } : {}),
  };
}

/** Normalize an Opt Out row while strictly withholding street address, city, and ZIP columns. */
function normalizeOptOut(row: RawCmsOptOutRow): MedicareOptOut {
  const state = trimmed(row['State Code']);
  const specialty = trimmed(row.Specialty);
  const effectiveDate = trimmed(row['Optout Effective Date']);
  const endDate = trimmed(row['Optout End Date']);
  const eligibleToOrderRefer = parseYesNo(row['Eligible to Order and Refer']);
  const lastUpdated = trimmed(row['Last Updated']);
  return {
    ...(state !== undefined ? { state } : {}),
    ...(specialty !== undefined ? { specialty } : {}),
    ...(effectiveDate !== undefined ? { effectiveDate } : {}),
    ...(endDate !== undefined ? { endDate } : {}),
    ...(eligibleToOrderRefer !== undefined ? { eligibleToOrderRefer } : {}),
    ...(lastUpdated !== undefined ? { lastUpdated } : {}),
  };
}

function normalizeRevocation(row: RawCmsRevocationRow): MedicareRevocation {
  const state = trimmed(row.STATE_CD);
  const type = trimmed(row.PROVIDER_TYPE_DESC);
  const reason = trimmed(row.REVOCATION_RSN);
  const effectiveDate = trimmed(row.REVOCATION_EFCTV_DT);
  const barEndDate = trimmed(row.REENROLLMENT_BAR_EXPRTN_DT);
  return {
    ...(state !== undefined ? { state } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(effectiveDate !== undefined ? { effectiveDate } : {}),
    ...(barEndDate !== undefined ? { barEndDate } : {}),
  };
}

/** Each NPI's items from the rows that print it, in row order. An NPI no row prints gets `[]`. */
function itemsByNpi<TRaw extends { NPI?: string }, TItem>(
  npis: readonly string[],
  rows: readonly TRaw[],
  normalize: (row: TRaw) => TItem,
): Map<string, TItem[]> {
  const byNpi = new Map<string, TItem[]>(npis.map((npi) => [npi, []]));
  for (const row of rows) byNpi.get(trimmed(row.NPI) ?? '')?.push(normalize(row));
  return byNpi;
}

/** Add the enrollments that list each NPI as an additional one, marked with the NPI they print. */
function addListed<
  TRaw extends { ENRLMT_ID?: string; NPI?: string },
  TItem extends { listedUnderNpi?: string },
>(
  byNpi: ReadonlyMap<string, TItem[]>,
  additional: AdditionalReadResult<TRaw>,
  normalize: (row: TRaw) => TItem,
): void {
  if (!additional.ok) return;
  const rowsById = Map.groupBy(additional.rows, (row) => trimmed(row.ENRLMT_ID));
  for (const [npi, enrollmentIds] of additional.idsByNpi) {
    for (const row of enrollmentIds.flatMap((id) => rowsById.get(id) ?? [])) {
      const printed = trimmed(row.NPI);
      // A row that prints this NPI is already among its own.
      if (printed === npi) continue;
      byNpi.get(npi)?.push({
        ...normalize(row),
        ...(printed !== undefined ? { listedUnderNpi: printed } : {}),
      });
    }
  }
}

/** Drop the repeats of a row CMS lists more than once. One normalizer orders every item's fields. */
function withoutRepeats<TItem>(items: readonly TItem[]): TItem[] {
  return [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];
}

/** What the companion file says, or could have said, about enrollments the answer has no row for. */
function gapsIn(
  dataset: CompanionDatasetKey,
  additional: AdditionalReadResult<{ ENRLMT_ID?: string }>,
): AdditionalNpiGap[] {
  if (!additional.idsByNpi) return [{ dataset, reason: 'companion_unread' }];
  const read = new Set(additional.ok ? additional.rows.map((row) => trimmed(row.ENRLMT_ID)) : []);
  const reason = additional.ok ? 'not_in_release' : 'rows_unread';
  return [...additional.idsByNpi].flatMap(([npi, ids]) => {
    const enrollmentIds = ids.filter((id) => !read.has(id));
    return enrollmentIds.length > 0 ? [{ dataset, enrollmentIds, npi, reason }] : [];
  });
}

/**
 * One Medicare status per NPI, from the datasets that were read. The rest are in `failedDatasets`,
 * and when all four are, no NPI gets a status.
 */
export function assembleMedicareBatch(
  npis: readonly string[],
  reads: MedicareReads,
): MedicareBatchResult {
  const batch: MedicareBatchResult = {
    additionalNpiGaps: [],
    byNpi: new Map(),
    cmsReleases: {},
    failedDatasets: [],
    undatedDatasets: [],
  };
  for (const key of MEDICARE_DATASET_KEYS) {
    const read = reads[key];
    if (!read.ok) batch.failedDatasets.push(key);
    else if (read.release === undefined) batch.undatedDatasets.push(key);
    else batch.cmsReleases[key] = read.release;
  }
  if (batch.failedDatasets.length === MEDICARE_DATASET_KEYS.length) return batch;

  const { additional, enrollments, optOuts, orderRefer, revocations } = reads;
  const statuses = new Map<string, MedicareStatus>(npis.map((npi) => [npi, {}]));
  if (enrollments.ok) {
    const byNpi = itemsByNpi(npis, enrollments.rows, normalizeEnrollment);
    addListed(byNpi, additional.enrollments, normalizeEnrollment);
    for (const [npi, status] of statuses) status.enrollments = byNpi.get(npi) ?? [];
    batch.enrollmentNpiById = buildEnrollmentNpiMap(enrollments.rows);
    batch.additionalNpiGaps.push(...gapsIn('enrollments', additional.enrollments));
  }
  if (orderRefer.ok) {
    const byNpi = itemsByNpi(npis, orderRefer.rows, normalizeOrderRefer);
    for (const [npi, status] of statuses) status.orderRefer = byNpi.get(npi)?.[0] ?? null;
  }
  if (optOuts.ok) {
    const byNpi = itemsByNpi(npis, optOuts.rows, normalizeOptOut);
    for (const [npi, status] of statuses) status.optOuts = withoutRepeats(byNpi.get(npi) ?? []);
  }
  if (revocations.ok) {
    const byNpi = itemsByNpi(npis, revocations.rows, normalizeRevocation);
    addListed(byNpi, additional.revocations, normalizeRevocation);
    for (const [npi, status] of statuses) {
      status.revocations = withoutRepeats(byNpi.get(npi) ?? []);
    }
    batch.additionalNpiGaps.push(...gapsIn('revocations', additional.revocations));
  }
  batch.byNpi = statuses;
  return batch;
}
