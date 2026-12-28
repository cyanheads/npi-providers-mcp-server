/**
 * @fileoverview Keyless CMS Data API v1 client (`https://data.cms.gov/data-api/v1`)
 * with shared IN-filter URL chunking (<=100 IDs, <8,192 chars), size/offset pagination,
 * mandatory client-side column verification, `BoundedCache` release-label caching (6 h TTL),
 * deadline-clamped parallel Medicare batch queries, and reusable PPE enrollment lookups.
 * @module services/cms/cms-data-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  CMS_DATASET_IDS,
  type CmsDataServiceOptions,
  type CmsDatasetKey,
  type CmsInQueryOptions,
  type CmsReleases,
  type FetchGroupsBatchOptions,
  type GroupBatchResult,
  type GroupClinician,
  type GroupPractice,
  type GroupRosterResult,
  MEDICARE_DATASET_KEYS,
  type MedicareBatchResult,
  type MedicareDatasetKey,
  type MedicareEnrollment,
  type MedicareOptOut,
  type MedicareOrderRefer,
  type MedicareRevocation,
  type MedicareStatus,
  type RawCmsEnrollmentRow,
  type RawCmsOptOutRow,
  type RawCmsOrderReferRow,
  type RawCmsReassignmentRow,
  type RawCmsRevocationRow,
} from './types.js';

/** Default base URL for the keyless CMS Open Data API v1. */
export const CMS_DATA_API_BASE_URL = 'https://data.cms.gov/data-api/v1';

/** Maximum IDs per CMS `IN` filter request (stays safely below CMS's 8,192-char URL cap). */
export const CMS_MAX_IN_VALUES = 100;

/** Hard URL length limit documented in the CMS Data API v1.6 guide. */
export const CMS_MAX_URL_LENGTH = 8192;

/** Default page size matching CMS Data API's native 1,000-row page default. */
const CMS_DEFAULT_PAGE_SIZE = 1000;

/** Documented maximum page size used for group-roster Reassignment pagination. */
const CMS_REASSIGNMENT_PAGE_SIZE = 5000;

/** 6-hour TTL for `/dataset-resources/{id}` release labels in `BoundedCache`. */
const RELEASE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/** 30-minute TTL for compact deduplicated group rosters in `BoundedCache`. */
const GROUP_ROSTER_CACHE_TTL_MS = 30 * 60 * 1000;

/** Total wall-clock budget for a cold group-roster load (settles under MCP's 60 s default). */
const CMS_ROSTER_BUDGET_MS = 52_000;

/** Maximum byte budget for cached group rosters (16 MiB). */
const GROUP_ROSTER_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** Maximum distinct group rosters retained concurrently. */
const GROUP_ROSTER_CACHE_MAX_ENTRIES = 128;

/** Safety cap on sequential pages per chunk to prevent runaway loops on malformed upstreams. */
const MAX_PAGES_PER_CHUNK = 100;

/** Reserved offset suffix for worst-case URL budget sizing during chunking. */
const WORST_CASE_OFFSET = 9_999_999;

function trimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  return t.length > 0 ? t : undefined;
}

function uniqueNonEmpty(values: readonly string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter((v) => v.length > 0))];
}

function parseNonNegativeInt(value: unknown): number | undefined {
  const t = trimmed(value);
  if (!t || !/^\d+$/.test(t)) return undefined;
  const parsed = Number.parseInt(t, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function estimateStringBytes(value: string | undefined): number {
  return value === undefined ? 0 : 24 + value.length * 2;
}

/** Estimate memory footprint of a cached {@link GroupRosterResult} for `BoundedCache`. */
function estimateRosterBytes(roster: GroupRosterResult): number {
  let bytes =
    128 +
    estimateStringBytes(roster.cmsReleases.enrollments) +
    estimateStringBytes(roster.cmsReleases.reassignments);
  if (roster.kind === 'roster') {
    for (const c of roster.clinicians) {
      bytes +=
        64 +
        estimateStringBytes(c.npi) +
        estimateStringBytes(c.name) +
        estimateStringBytes(c.specialty) +
        estimateStringBytes(c.state);
    }
  }
  return bytes;
}

function buildEnrollmentNpiMap(rows: readonly RawCmsEnrollmentRow[]): Map<string, string> {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse a CMS HTTP 200 body as JSON, classifying HTML error pages and invalid JSON as transient. */
function parseCmsJson(text: string, label: string): unknown {
  if (/^\s*<(?:!doctype\s+html|html[\s>])/i.test(text)) {
    throw serviceUnavailable(`CMS Data API (${label}) returned HTML instead of JSON.`);
  }
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw serviceUnavailable(
      `Failed to parse CMS Data API (${label}) response as JSON.`,
      undefined,
      {
        cause,
      },
    );
  }
}

/** Validate a CMS dataset `/data` response as a JSON array of plain row objects. */
function validateCmsRows(parsed: unknown, datasetId: string): Record<string, unknown>[] {
  if (!Array.isArray(parsed)) {
    throw serviceUnavailable(
      'CMS Data API returned a malformed response: expected a JSON array of rows.',
      { datasetId },
    );
  }
  for (let i = 0; i < parsed.length; i++) {
    if (!isPlainObject(parsed[i])) {
      throw serviceUnavailable(
        `CMS Data API returned a malformed response: row[${i}] is not an object.`,
        { datasetId },
      );
    }
  }
  return parsed as Record<string, unknown>[];
}

/** Extract the trimmed `data[0].name` release label from a `/dataset-resources/{id}` body. */
function extractReleaseName(parsed: unknown): string | undefined {
  if (!isPlainObject(parsed) || !Array.isArray(parsed.data) || parsed.data.length === 0) {
    return undefined;
  }
  const first = parsed.data[0];
  return isPlainObject(first) ? trimmed(first.name) : undefined;
}

/**
 * Build a CMS Data API v1 `/dataset/{id}/data` URL using a Drupal JSON:API `IN` filter.
 * Omits `offset` when 0 to keep URLs compact and clean.
 */
export function buildCmsInQueryUrl(
  baseUrl: string,
  datasetId: string,
  column: string,
  values: readonly string[],
  size: number,
  offset: number,
): URL {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const url = new URL(`${cleanBase}/dataset/${encodeURIComponent(datasetId)}/data`);
  url.searchParams.set('filter[q][condition][path]', column);
  url.searchParams.set('filter[q][condition][operator]', 'IN');
  for (const value of values) {
    url.searchParams.append('filter[q][condition][value][]', value);
  }
  url.searchParams.set('size', String(size));
  if (offset > 0) {
    url.searchParams.set('offset', String(offset));
  }
  return url;
}

/**
 * Deduplicate, trim, and split `IN` filter values into chunks of at most
 * {@link CMS_MAX_IN_VALUES} (100) items whose serialized URLs stay strictly under
 * {@link CMS_MAX_URL_LENGTH} (8,192 characters), even on paginated requests.
 */
export function chunkInQueryValues(
  baseUrl: string,
  datasetId: string,
  column: string,
  values: readonly string[],
  size: number,
): string[][] {
  const unique = uniqueNonEmpty(values);
  if (unique.length === 0) return [];

  const chunks: string[][] = [];
  let current: string[] = [];
  for (const val of unique) {
    if (
      current.length > 0 &&
      (current.length >= CMS_MAX_IN_VALUES ||
        buildCmsInQueryUrl(baseUrl, datasetId, column, [...current, val], size, WORST_CASE_OFFSET)
          .href.length >= CMS_MAX_URL_LENGTH)
    ) {
      chunks.push(current);
      current = [val];
    } else {
      current.push(val);
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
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

function optOutTupleKey(item: MedicareOptOut): string {
  return JSON.stringify([
    item.state ?? null,
    item.specialty ?? null,
    item.effectiveDate ?? null,
    item.endDate ?? null,
    item.eligibleToOrderRefer ?? null,
    item.lastUpdated ?? null,
  ]);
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

function revocationTupleKey(item: MedicareRevocation): string {
  return JSON.stringify([
    item.state ?? null,
    item.type ?? null,
    item.reason ?? null,
    item.effectiveDate ?? null,
    item.barEndDate ?? null,
  ]);
}

function groupByNpi<TRaw extends { NPI?: string }, TItem>(
  uniqueNpis: readonly string[],
  rows: readonly TRaw[],
  normalize: (row: TRaw) => TItem,
  dedupeKey?: (item: TItem) => string,
): Map<string, TItem[]> {
  const byNpi = new Map<string, TItem[]>(uniqueNpis.map((npi) => [npi, []]));
  const seenByNpi = dedupeKey ? new Map<string, Set<string>>() : undefined;
  for (const row of rows) {
    const npi = trimmed(row.NPI);
    const bucket = npi ? byNpi.get(npi) : undefined;
    if (!bucket || !npi) continue;
    const item = normalize(row);
    if (dedupeKey && seenByNpi) {
      let seen = seenByNpi.get(npi);
      if (!seen) {
        seen = new Set();
        seenByNpi.set(npi, seen);
      }
      const key = dedupeKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    bucket.push(item);
  }
  return byNpi;
}

type DatasetReadResult<T> = { ok: true; release?: string; rows: T[] } | { ok: false };

/** Keyless CMS Data API service for Medicare participation and group-practice lookups. */
export class CmsDataService {
  private readonly baseUrl: string;
  private readonly defaultPageSize: number;
  private readonly groupRosterCache: BoundedCache<GroupRosterResult>;
  private readonly now: () => number;
  private readonly reassignmentPageSize: number;
  private readonly releaseCache: BoundedCache<string>;

  constructor(
    baseUrl: string = CMS_DATA_API_BASE_URL,
    private readonly timeoutMs: number = 15_000,
    options?: CmsDataServiceOptions,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.defaultPageSize = options?.pageSize ?? CMS_DEFAULT_PAGE_SIZE;
    this.reassignmentPageSize = options?.reassignmentPageSize ?? CMS_REASSIGNMENT_PAGE_SIZE;
    this.now = options?.now ?? (() => Date.now());
    this.releaseCache = new BoundedCache<string>({
      name: 'cms-dataset-releases',
      maxBytes: 256 * 1024,
      maxEntries: 64,
      ttlMs: RELEASE_CACHE_TTL_MS,
      ...(options?.now ? { now: options.now } : {}),
    });
    this.groupRosterCache = new BoundedCache<GroupRosterResult>({
      name: 'cms-group-rosters',
      maxBytes: GROUP_ROSTER_CACHE_MAX_BYTES,
      maxEntries: GROUP_ROSTER_CACHE_MAX_ENTRIES,
      ttlMs: GROUP_ROSTER_CACHE_TTL_MS,
      sizeOf: estimateRosterBytes,
      ...(options?.now ? { now: options.now } : {}),
    });
  }

  /**
   * Query a CMS dataset using an `IN` filter on `column`, automatically chunking values
   * (<=100 IDs and <8,192 URL chars), paginating via `size`/`offset` when a full page
   * returns, and filtering every returned row client-side against the requested values.
   *
   * Client-side verification is mandatory because CMS silently ignores unknown filter
   * columns (returning unfiltered rows) and Revoked contains blank-`NPI` rows.
   */
  async queryByColumnValues<T extends Record<string, unknown>>(
    options: CmsInQueryOptions,
    ctx: Context,
  ): Promise<T[]> {
    const signal = options.signal ?? ctx.signal;
    signal.throwIfAborted();
    const pageSize = options.pageSize ?? this.defaultPageSize;
    const chunks = chunkInQueryValues(
      this.baseUrl,
      options.datasetId,
      options.column,
      options.values,
      pageSize,
    );
    if (chunks.length === 0) return [];

    const verified: T[] = [];
    for (const chunk of chunks) {
      const chunkSet = new Set(chunk);
      for (let page = 0; page < MAX_PAGES_PER_CHUNK; page++) {
        signal.throwIfAborted();
        const remainingMs =
          options.deadlineAtMs === undefined ? undefined : options.deadlineAtMs - this.now();
        if (remainingMs !== undefined && remainingMs <= 0) {
          throw timeout('CMS Data API request exceeded remaining time budget.', {
            reason: 'cms_deadline_exceeded',
            datasetId: options.datasetId,
          });
        }

        const url = buildCmsInQueryUrl(
          this.baseUrl,
          options.datasetId,
          options.column,
          chunk,
          pageSize,
          page * pageSize,
        );

        const rawRows = await withRetry(
          async ({ signal: attemptSignal, remainingMs: attemptRemainingMs }) => {
            const perAttemptMs = Math.min(this.timeoutMs, attemptRemainingMs);
            if (perAttemptMs <= 0) {
              throw timeout('CMS Data API request exceeded remaining time budget.', {
                reason: 'cms_deadline_exceeded',
                datasetId: options.datasetId,
              });
            }
            const response = await fetchWithTimeout(url, perAttemptMs, ctx, {
              signal: attemptSignal,
            });
            const parsed = parseCmsJson(await response.text(), options.operation);
            return validateCmsRows(parsed, options.datasetId);
          },
          {
            operation: options.operation,
            context: ctx,
            baseDelayMs: 500,
            signal,
            ...(remainingMs !== undefined ? { deadlineMs: remainingMs } : {}),
          },
        );

        let matchedOnPage = 0;
        for (const row of rawRows) {
          const cell = trimmed(row[options.column]);
          if (cell !== undefined && chunkSet.has(cell)) {
            verified.push(row as T);
            matchedOnPage++;
          }
        }

        // Stop on a short page or if CMS returned a full page with zero matches (ignored filter).
        if (rawRows.length < pageSize || matchedOnPage === 0) break;
      }
    }
    return verified;
  }

  /**
   * Read a dataset's release label (`data[0].name`) from `/dataset-resources/{id}`,
   * cached in `BoundedCache` for 6 hours. Returns `undefined` gracefully on metadata
   * failure or deadline exhaustion without discarding valid data rows; always rethrows
   * cancellation on the active signal (`signal ?? ctx.signal`).
   */
  async getReleaseLabel(
    datasetId: string,
    ctx: Context,
    deadlineAtMs?: number,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const baseSignal = signal ?? ctx.signal;
    baseSignal.throwIfAborted();
    const cached = this.releaseCache.get(datasetId);
    if (cached !== undefined) return cached;

    const remainingMs = deadlineAtMs === undefined ? undefined : deadlineAtMs - this.now();
    if (remainingMs !== undefined && remainingMs <= 0) return undefined;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let callerSignal = baseSignal;
    if (remainingMs !== undefined) {
      const deadlineController = new AbortController();
      timer = setTimeout(
        () => deadlineController.abort(new DOMException('CMS metadata timeout', 'TimeoutError')),
        remainingMs,
      );
      callerSignal = AbortSignal.any([baseSignal, deadlineController.signal]);
    }

    try {
      return await this.releaseCache.getOrLoad(
        datasetId,
        async (loadSignal) => {
          const url = new URL(`${this.baseUrl}/dataset-resources/${encodeURIComponent(datasetId)}`);
          const parsed = await withRetry(
            async ({ signal: attemptSignal, remainingMs: attemptRemainingMs }) => {
              const perAttemptMs = Math.min(this.timeoutMs, attemptRemainingMs);
              if (perAttemptMs <= 0) {
                throw timeout('CMS dataset metadata request timed out.', {
                  reason: 'cms_deadline_exceeded',
                  datasetId,
                });
              }
              const response = await fetchWithTimeout(url, perAttemptMs, ctx, {
                signal: attemptSignal,
              });
              return parseCmsJson(await response.text(), 'dataset-resources');
            },
            {
              operation: `cms.datasetResources.${datasetId}`,
              context: ctx,
              baseDelayMs: 250,
              maxRetries: 1,
              signal: loadSignal,
              deadlineMs: this.timeoutMs,
            },
          );
          const name = extractReleaseName(parsed);
          if (!name) {
            throw serviceUnavailable(
              `CMS dataset-resources response for ${datasetId} lacked data[0].name.`,
              { datasetId },
            );
          }
          return name;
        },
        { signal: callerSignal },
      );
    } catch (err) {
      if (baseSignal.aborted) throw err;
      ctx.log.warning('CMS dataset release metadata lookup failed.', {
        datasetId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Fetch `ENRLMT_ID` -> `NPI` mappings from Public Provider Enrollment (chunked <=100 IDs/URL).
   * Reusable by group-practice joins (`Group Enrollment ID` -> organization NPI).
   */
  async fetchEnrollmentsByIds(
    enrollmentIds: readonly string[],
    ctx: Context,
    deadlineAtMs?: number,
  ): Promise<Map<string, string>> {
    const rows = await this.queryByColumnValues<RawCmsEnrollmentRow>(
      {
        datasetId: CMS_DATASET_IDS.enrollments,
        column: 'ENRLMT_ID',
        values: enrollmentIds,
        operation: 'cms.ppe.byEnrollmentId',
        ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
      },
      ctx,
    );
    return buildEnrollmentNpiMap(rows);
  }

  private async readDataset<T extends Record<string, unknown>>(
    params: {
      column: string;
      deadlineAtMs?: number;
      key: CmsDatasetKey;
      operation: string;
      values: readonly string[];
    },
    ctx: Context,
  ): Promise<DatasetReadResult<T>> {
    const datasetId = CMS_DATASET_IDS[params.key];
    const [rowsResult, release] = await Promise.all([
      this.queryByColumnValues<T>(
        {
          datasetId,
          column: params.column,
          values: params.values,
          operation: params.operation,
          ...(params.deadlineAtMs !== undefined ? { deadlineAtMs: params.deadlineAtMs } : {}),
        },
        ctx,
      ).then(
        (rows) => ({ ok: true as const, rows }),
        (err: unknown) => {
          if (ctx.signal.aborted) throw err;
          ctx.log.warning('CMS dataset lookup failed.', {
            dataset: params.key,
            datasetId,
            error: err instanceof Error ? err.message : String(err),
          });
          return { ok: false as const };
        },
      ),
      this.getReleaseLabel(datasetId, ctx, params.deadlineAtMs),
    ]);

    ctx.signal.throwIfAborted();
    if (!rowsResult.ok) return { ok: false };
    return {
      ok: true,
      rows: rowsResult.rows,
      ...(release !== undefined ? { release } : {}),
    };
  }

  private startMedicareReads(uniqueNpis: readonly string[], ctx: Context, deadlineAtMs?: number) {
    const deadline = deadlineAtMs !== undefined ? { deadlineAtMs } : {};
    return {
      enrollments: this.readDataset<RawCmsEnrollmentRow>(
        {
          key: 'enrollments',
          column: 'NPI',
          values: uniqueNpis,
          operation: 'cms.medicare.enrollments',
          ...deadline,
        },
        ctx,
      ),
      orderRefer: this.readDataset<RawCmsOrderReferRow>(
        {
          key: 'orderRefer',
          column: 'NPI',
          values: uniqueNpis,
          operation: 'cms.medicare.orderRefer',
          ...deadline,
        },
        ctx,
      ),
      optOuts: this.readDataset<RawCmsOptOutRow>(
        {
          key: 'optOuts',
          column: 'NPI',
          values: uniqueNpis,
          operation: 'cms.medicare.optOuts',
          ...deadline,
        },
        ctx,
      ),
      revocations: this.readDataset<RawCmsRevocationRow>(
        {
          key: 'revocations',
          column: 'NPI',
          values: uniqueNpis,
          operation: 'cms.medicare.revocations',
          ...deadline,
        },
        ctx,
      ),
    };
  }

  private assembleMedicareBatch(
    uniqueNpis: readonly string[],
    enrollmentsRes: DatasetReadResult<RawCmsEnrollmentRow>,
    orderReferRes: DatasetReadResult<RawCmsOrderReferRow>,
    optOutsRes: DatasetReadResult<RawCmsOptOutRow>,
    revocationsRes: DatasetReadResult<RawCmsRevocationRow>,
  ): MedicareBatchResult {
    const failedDatasets: MedicareDatasetKey[] = [];
    const cmsReleases: CmsReleases = {};

    if (!enrollmentsRes.ok) failedDatasets.push('enrollments');
    else if (enrollmentsRes.release !== undefined) cmsReleases.enrollments = enrollmentsRes.release;

    if (!orderReferRes.ok) failedDatasets.push('orderRefer');
    else if (orderReferRes.release !== undefined) cmsReleases.orderRefer = orderReferRes.release;

    if (!optOutsRes.ok) failedDatasets.push('optOuts');
    else if (optOutsRes.release !== undefined) cmsReleases.optOuts = optOutsRes.release;

    if (!revocationsRes.ok) failedDatasets.push('revocations');
    else if (revocationsRes.release !== undefined) cmsReleases.revocations = revocationsRes.release;

    const byNpi = new Map<string, MedicareStatus>();
    if (failedDatasets.length === MEDICARE_DATASET_KEYS.length) {
      return { byNpi, cmsReleases, failedDatasets };
    }

    const enrollmentNpiById = enrollmentsRes.ok
      ? buildEnrollmentNpiMap(enrollmentsRes.rows)
      : undefined;
    const enrollmentsByNpi = enrollmentsRes.ok
      ? groupByNpi(uniqueNpis, enrollmentsRes.rows, normalizeEnrollment)
      : undefined;

    const orderReferByNpi = new Map<string, MedicareOrderRefer | null>();
    if (orderReferRes.ok) {
      for (const npi of uniqueNpis) orderReferByNpi.set(npi, null);
      for (const row of orderReferRes.rows) {
        const npi = trimmed(row.NPI);
        if (npi && orderReferByNpi.get(npi) === null) {
          orderReferByNpi.set(npi, normalizeOrderRefer(row));
        }
      }
    }

    const optOutsByNpi = optOutsRes.ok
      ? groupByNpi(uniqueNpis, optOutsRes.rows, normalizeOptOut, optOutTupleKey)
      : undefined;
    const revocationsByNpi = revocationsRes.ok
      ? groupByNpi(uniqueNpis, revocationsRes.rows, normalizeRevocation, revocationTupleKey)
      : undefined;

    for (const npi of uniqueNpis) {
      const status: MedicareStatus = {};
      if (enrollmentsByNpi) status.enrollments = enrollmentsByNpi.get(npi) ?? [];
      if (orderReferRes.ok) status.orderRefer = orderReferByNpi.get(npi) ?? null;
      if (optOutsByNpi) status.optOuts = optOutsByNpi.get(npi) ?? [];
      if (revocationsByNpi) status.revocations = revocationsByNpi.get(npi) ?? [];
      byNpi.set(npi, status);
    }

    return {
      byNpi,
      cmsReleases,
      failedDatasets,
      ...(enrollmentNpiById ? { enrollmentNpiById } : {}),
    };
  }

  /**
   * Fetch all four Medicare participation datasets in parallel for a batch of `found` NPIs,
   * bounded by `deadlineAtMs`. Each dataset degrades independently: a failed dataset is
   * omitted from `byNpi` and `cmsReleases` and listed in `failedDatasets`. Caller
   * cancellation (`ctx.signal`) always rethrows untouched.
   */
  async fetchMedicareBatch(
    npis: readonly string[],
    ctx: Context,
    deadlineAtMs?: number,
  ): Promise<MedicareBatchResult> {
    ctx.signal.throwIfAborted();
    const uniqueNpis = uniqueNonEmpty(npis);
    if (uniqueNpis.length === 0) {
      return { byNpi: new Map(), cmsReleases: {}, failedDatasets: [] };
    }

    if (deadlineAtMs !== undefined && deadlineAtMs - this.now() <= 0) {
      return {
        byNpi: new Map(),
        cmsReleases: {},
        failedDatasets: [...MEDICARE_DATASET_KEYS],
      };
    }

    const reads = this.startMedicareReads(uniqueNpis, ctx, deadlineAtMs);
    const [enrollmentsRes, orderReferRes, optOutsRes, revocationsRes] = await Promise.all([
      reads.enrollments,
      reads.orderRefer,
      reads.optOuts,
      reads.revocations,
    ]);

    ctx.signal.throwIfAborted();
    return this.assembleMedicareBatch(
      uniqueNpis,
      enrollmentsRes,
      orderReferRes,
      optOutsRes,
      revocationsRes,
    );
  }

  private async resolveGroupsFromReassignments(
    uniqueNpis: readonly string[],
    reassignRes: DatasetReadResult<RawCmsReassignmentRow>,
    ctx: Context,
    options?: FetchGroupsBatchOptions,
  ): Promise<GroupBatchResult> {
    if (!reassignRes.ok) {
      return {
        byNpi: new Map(),
        cmsReleases: {},
        ppeJoinFailed: false,
        reassignmentFailed: true,
      };
    }

    const cmsReleases: CmsReleases = {};
    if (reassignRes.release !== undefined) {
      cmsReleases.reassignments = reassignRes.release;
    }

    // Deduplicate each clinician's groups by Group Enrollment ID, preserving distinct state enrollments.
    interface PendingGroup {
      groupEnrollmentId: string;
      name: string;
      reassignments?: number;
      state?: string;
    }
    const pendingByNpi = new Map<string, PendingGroup[]>();
    const seenGroupIdsByNpi = new Map<string, Set<string>>();
    const allGroupEnrollmentIds = new Set<string>();
    for (const npi of uniqueNpis) {
      pendingByNpi.set(npi, []);
      seenGroupIdsByNpi.set(npi, new Set());
    }

    for (const row of reassignRes.rows) {
      const indivNpi = trimmed(row['Individual NPI']);
      const groupEnrollmentId = trimmed(row['Group Enrollment ID']);
      const name = trimmed(row['Group Legal Business Name']);
      if (!indivNpi || !groupEnrollmentId || !name) continue;
      const seen = seenGroupIdsByNpi.get(indivNpi);
      if (!seen || seen.has(groupEnrollmentId)) continue;
      seen.add(groupEnrollmentId);
      allGroupEnrollmentIds.add(groupEnrollmentId);
      const state = trimmed(row['Group State Code']);
      const reassignments = parseNonNegativeInt(
        row['Group Reassignments and Physician Assistants'],
      );
      pendingByNpi.get(indivNpi)?.push({
        groupEnrollmentId,
        name,
        ...(state !== undefined ? { state } : {}),
        ...(reassignments !== undefined ? { reassignments } : {}),
      });
    }

    const enrollmentNpiById = new Map<string, string>(options?.knownEnrollmentNpiById);
    const missingIds = [...allGroupEnrollmentIds].filter((id) => !enrollmentNpiById.has(id));
    let ppeJoinFailed = false;

    if (allGroupEnrollmentIds.size > 0) {
      if (missingIds.length === 0) {
        if (options?.knownPpeRelease !== undefined) {
          cmsReleases.enrollments = options.knownPpeRelease;
        }
      } else if (options?.ppeUnavailable) {
        ppeJoinFailed = true;
      } else if (options?.deadlineAtMs !== undefined && options.deadlineAtMs - this.now() <= 0) {
        ppeJoinFailed = true;
        if (options.knownPpeRelease !== undefined) {
          cmsReleases.enrollments = options.knownPpeRelease;
        }
      } else {
        const [ppeJoinRes, ppeRelease] = await Promise.all([
          this.fetchEnrollmentsByIds(missingIds, ctx, options?.deadlineAtMs).then(
            (map) => ({ ok: true as const, map }),
            (err: unknown) => {
              if (ctx.signal.aborted) throw err;
              ctx.log.warning('CMS PPE ENRLMT_ID join failed for group practices.', {
                missingCount: missingIds.length,
                error: err instanceof Error ? err.message : String(err),
              });
              return { ok: false as const };
            },
          ),
          options?.knownPpeRelease !== undefined
            ? Promise.resolve(options.knownPpeRelease)
            : options?.ppeReleaseAttempted
              ? Promise.resolve(undefined)
              : this.getReleaseLabel(CMS_DATASET_IDS.enrollments, ctx, options?.deadlineAtMs),
        ]);
        ctx.signal.throwIfAborted();
        if (ppeJoinRes.ok) {
          for (const [id, npi] of ppeJoinRes.map) {
            if (!enrollmentNpiById.has(id)) enrollmentNpiById.set(id, npi);
          }
          if (ppeRelease !== undefined) cmsReleases.enrollments = ppeRelease;
        } else {
          ppeJoinFailed = true;
          if (options?.knownPpeRelease !== undefined) {
            cmsReleases.enrollments = options.knownPpeRelease;
          }
        }
      }
    }

    const byNpi = new Map<string, GroupPractice[]>();
    for (const [npi, pending] of pendingByNpi) {
      byNpi.set(
        npi,
        pending.map(({ groupEnrollmentId, name, state, reassignments }) => {
          const groupNpi = enrollmentNpiById.get(groupEnrollmentId);
          return {
            ...(groupNpi !== undefined ? { npi: groupNpi } : {}),
            name,
            ...(state !== undefined ? { state } : {}),
            ...(reassignments !== undefined ? { reassignments } : {}),
          };
        }),
      );
    }

    return {
      byNpi,
      cmsReleases,
      ppeJoinFailed,
      reassignmentFailed: false,
    };
  }

  /**
   * Fetch clinician -> group practice affiliations for a batch of individual NPIs.
   * Reuses any pre-fetched PPE `ENRLMT_ID` -> `NPI` mappings and queries PPE only for
   * missing `Group Enrollment ID`s. Degrades gracefully on Reassignment or PPE failure
   * while rethrowing `ctx.signal` aborts untouched.
   */
  async fetchGroupsBatch(
    individualNpis: readonly string[],
    ctx: Context,
    options?: FetchGroupsBatchOptions,
  ): Promise<GroupBatchResult> {
    ctx.signal.throwIfAborted();
    const uniqueNpis = uniqueNonEmpty(individualNpis);
    if (uniqueNpis.length === 0) {
      return { byNpi: new Map(), cmsReleases: {}, ppeJoinFailed: false, reassignmentFailed: false };
    }

    if (options?.deadlineAtMs !== undefined && options.deadlineAtMs - this.now() <= 0) {
      return { byNpi: new Map(), cmsReleases: {}, ppeJoinFailed: false, reassignmentFailed: true };
    }

    const reassignRes = await this.readDataset<RawCmsReassignmentRow>(
      {
        key: 'reassignments',
        column: 'Individual NPI',
        values: uniqueNpis,
        operation: 'cms.reassignments.byIndividualNpi',
        ...(options?.deadlineAtMs !== undefined ? { deadlineAtMs: options.deadlineAtMs } : {}),
      },
      ctx,
    );
    return this.resolveGroupsFromReassignments(uniqueNpis, reassignRes, ctx, options);
  }

  /**
   * Fetch both Medicare participation (all 4 datasets) and clinician group affiliations
   * under one shared deadline. Runs the 4 Medicare datasets AND Reassignment in parallel,
   * then runs the PPE `ENRLMT_ID` join as soon as PPE and Reassignment settle (without
   * waiting on other Medicare datasets), reusing every `ENRLMT_ID` already present in PPE.
   */
  async fetchMedicareAndGroupsBatch(
    allNpis: readonly string[],
    individualNpis: readonly string[],
    ctx: Context,
    deadlineAtMs?: number,
  ): Promise<{ groups: GroupBatchResult; medicare: MedicareBatchResult }> {
    ctx.signal.throwIfAborted();
    const uniqueAll = uniqueNonEmpty(allNpis);
    const uniqueIndivs = uniqueNonEmpty(individualNpis);

    if (deadlineAtMs !== undefined && deadlineAtMs - this.now() <= 0) {
      return {
        medicare: {
          byNpi: new Map(),
          cmsReleases: {},
          failedDatasets: uniqueAll.length > 0 ? [...MEDICARE_DATASET_KEYS] : [],
        },
        groups: {
          byNpi: new Map(),
          cmsReleases: {},
          ppeJoinFailed: false,
          reassignmentFailed: uniqueIndivs.length > 0,
        },
      };
    }

    if (uniqueAll.length === 0) {
      const groups = await this.fetchGroupsBatch(
        uniqueIndivs,
        ctx,
        deadlineAtMs !== undefined ? { deadlineAtMs } : undefined,
      );
      return { medicare: { byNpi: new Map(), cmsReleases: {}, failedDatasets: [] }, groups };
    }

    const reads = this.startMedicareReads(uniqueAll, ctx, deadlineAtMs);
    const groupsP: Promise<GroupBatchResult> =
      uniqueIndivs.length > 0
        ? Promise.all([
            this.readDataset<RawCmsReassignmentRow>(
              {
                key: 'reassignments',
                column: 'Individual NPI',
                values: uniqueIndivs,
                operation: 'cms.reassignments.byIndividualNpi',
                ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
              },
              ctx,
            ),
            reads.enrollments,
          ]).then(([reassignRes, enrollRes]) => {
            const knownEnrollmentNpiById = enrollRes.ok
              ? buildEnrollmentNpiMap(enrollRes.rows)
              : undefined;
            const knownPpeRelease = enrollRes.ok ? enrollRes.release : undefined;
            return this.resolveGroupsFromReassignments(uniqueIndivs, reassignRes, ctx, {
              ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
              ...(knownEnrollmentNpiById ? { knownEnrollmentNpiById } : {}),
              ...(knownPpeRelease !== undefined ? { knownPpeRelease } : {}),
              ppeUnavailable: !enrollRes.ok,
              ppeReleaseAttempted: true,
            });
          })
        : Promise.resolve({
            byNpi: new Map(),
            cmsReleases: {},
            ppeJoinFailed: false,
            reassignmentFailed: false,
          });

    const [enrollmentsRes, orderReferRes, optOutsRes, revocationsRes, groups] = await Promise.all([
      reads.enrollments,
      reads.orderRefer,
      reads.optOuts,
      reads.revocations,
      groupsP,
    ]);

    ctx.signal.throwIfAborted();
    return {
      medicare: this.assembleMedicareBatch(
        uniqueAll,
        enrollmentsRes,
        orderReferRes,
        optOutsRes,
        revocationsRes,
      ),
      groups,
    };
  }

  /**
   * Backfill missing `cmsReleases` entries on a warm cached roster when `/dataset-resources/`
   * failed during its cold load. Reads `releaseCache` first so warm hits stay zero-request
   * once labels resolve, and never fetches `reassignments` metadata when only PPE was queried.
   */
  private async backfillRosterReleases(
    roster: GroupRosterResult,
    ctx: Context,
    deadlineAtMs: number,
  ): Promise<GroupRosterResult> {
    const needEnrollments = roster.cmsReleases.enrollments === undefined;
    const needReassignments =
      roster.kind === 'roster' && roster.cmsReleases.reassignments === undefined;
    if (!needEnrollments && !needReassignments) return roster;

    const [enrollments, reassignments] = await Promise.all([
      needEnrollments
        ? this.getReleaseLabel(CMS_DATASET_IDS.enrollments, ctx, deadlineAtMs)
        : Promise.resolve(roster.cmsReleases.enrollments),
      needReassignments
        ? this.getReleaseLabel(CMS_DATASET_IDS.reassignments, ctx, deadlineAtMs)
        : Promise.resolve(roster.cmsReleases.reassignments),
    ]);
    ctx.signal.throwIfAborted();

    if (
      enrollments === roster.cmsReleases.enrollments &&
      reassignments === roster.cmsReleases.reassignments
    ) {
      return roster;
    }

    const cmsReleases: Pick<CmsReleases, 'enrollments' | 'reassignments'> = {
      ...(enrollments !== undefined ? { enrollments } : {}),
      ...(reassignments !== undefined ? { reassignments } : {}),
    };
    return { ...roster, cmsReleases };
  }

  /**
   * Fetch and cache (30 min TTL in `BoundedCache`) the deduplicated clinician roster for
   * a group practice NPI. Queries PPE for `O*` enrollments, then Revalidation Reassignment
   * (`Group Enrollment ID IN (...)`, chunked <=100 IDs/URL, `size=5000` + `offset`), bounded
   * by a 52 s total deadline so hanging CMS calls settle under MCP's 60 s default timeout.
   * Upstream CMS failures throw typed errors and are never cached; caller `ctx.signal`
   * cancellation is isolated across concurrent callers waiting on the same load.
   */
  fetchGroupRoster(
    groupNpi: string,
    ctx: Context,
    deadlineAtMs?: number,
  ): Promise<GroupRosterResult> {
    ctx.signal.throwIfAborted();
    const effectiveDeadlineAtMs = deadlineAtMs ?? this.now() + CMS_ROSTER_BUDGET_MS;
    const cached = this.groupRosterCache.get(groupNpi);
    if (cached !== undefined) {
      return this.backfillRosterReleases(cached, ctx, effectiveDeadlineAtMs);
    }

    return this.groupRosterCache.getOrLoad(
      groupNpi,
      async (loadSignal) => {
        const loadDeadlineAtMs = deadlineAtMs ?? this.now() + CMS_ROSTER_BUDGET_MS;
        const [ppeRows, ppeRelease] = await Promise.all([
          this.queryByColumnValues<RawCmsEnrollmentRow>(
            {
              datasetId: CMS_DATASET_IDS.enrollments,
              column: 'NPI',
              values: [groupNpi],
              operation: 'cms.groupRoster.ppe',
              deadlineAtMs: loadDeadlineAtMs,
              signal: loadSignal,
            },
            ctx,
          ),
          this.getReleaseLabel(CMS_DATASET_IDS.enrollments, ctx, loadDeadlineAtMs, loadSignal),
        ]);

        const cmsReleases: Pick<CmsReleases, 'enrollments' | 'reassignments'> =
          ppeRelease !== undefined ? { enrollments: ppeRelease } : {};

        if (ppeRows.length === 0) {
          return { kind: 'not_found', cmsReleases };
        }

        const orgEnrollmentIds: string[] = [];
        const seenOrgIds = new Set<string>();
        for (const row of ppeRows) {
          const id = trimmed(row.ENRLMT_ID);
          if (id?.startsWith('O') && !seenOrgIds.has(id)) {
            seenOrgIds.add(id);
            orgEnrollmentIds.push(id);
          }
        }

        if (orgEnrollmentIds.length === 0) {
          return { kind: 'individual_only', cmsReleases };
        }

        const [reassignRows, reassignRelease] = await Promise.all([
          this.queryByColumnValues<RawCmsReassignmentRow>(
            {
              datasetId: CMS_DATASET_IDS.reassignments,
              column: 'Group Enrollment ID',
              values: orgEnrollmentIds,
              pageSize: this.reassignmentPageSize,
              operation: 'cms.groupRoster.reassignments',
              deadlineAtMs: loadDeadlineAtMs,
              signal: loadSignal,
            },
            ctx,
          ),
          this.getReleaseLabel(CMS_DATASET_IDS.reassignments, ctx, loadDeadlineAtMs, loadSignal),
        ]);

        if (reassignRelease !== undefined) {
          cmsReleases.reassignments = reassignRelease;
        }

        interface SortableClinicianRow {
          firstName: string;
          firstUpper: string;
          groupEnrollmentId: string;
          individualEnrollmentId: string;
          lastName: string;
          lastUpper: string;
          npi: string;
          specialty?: string;
          state?: string;
        }

        const parsedRows: SortableClinicianRow[] = [];
        for (const row of reassignRows) {
          const npi = trimmed(row['Individual NPI']);
          if (!npi) continue;
          const firstName = trimmed(row['Individual First Name']) ?? '';
          const lastName = trimmed(row['Individual Last Name']) ?? '';
          const specialty = trimmed(row['Individual Specialty Description']);
          const state = trimmed(row['Individual State Code']);
          parsedRows.push({
            npi,
            firstName,
            lastName,
            firstUpper: firstName.toUpperCase(),
            lastUpper: lastName.toUpperCase(),
            groupEnrollmentId: trimmed(row['Group Enrollment ID']) ?? '',
            individualEnrollmentId: trimmed(row['Individual Enrollment ID']) ?? '',
            ...(specialty !== undefined ? { specialty } : {}),
            ...(state !== undefined ? { state } : {}),
          });
        }

        parsedRows.sort(
          (a, b) =>
            compareAscii(a.lastUpper, b.lastUpper) ||
            compareAscii(a.firstUpper, b.firstUpper) ||
            compareAscii(a.npi, b.npi) ||
            compareAscii(a.groupEnrollmentId, b.groupEnrollmentId) ||
            compareAscii(a.individualEnrollmentId, b.individualEnrollmentId),
        );

        const clinicians: GroupClinician[] = [];
        const seenNpis = new Set<string>();
        for (const row of parsedRows) {
          if (seenNpis.has(row.npi)) continue;
          seenNpis.add(row.npi);
          const name = [row.firstName, row.lastName].filter(Boolean).join(' ') || `NPI ${row.npi}`;
          clinicians.push({
            npi: row.npi,
            name,
            ...(row.specialty !== undefined ? { specialty: row.specialty } : {}),
            ...(row.state !== undefined ? { state: row.state } : {}),
          });
        }

        return {
          kind: 'roster',
          clinicians,
          rawRowCount: parsedRows.length,
          enrollmentCount: orgEnrollmentIds.length,
          cmsReleases,
        };
      },
      { signal: ctx.signal },
    );
  }
}

// --- Init / accessor pattern ---

let _service: CmsDataService | undefined;

/** Initialize the CMS Data API service. Call from `setup()` in createApp. */
export function initCmsDataService(
  baseUrl: string = CMS_DATA_API_BASE_URL,
  timeoutMs: number = getServerConfig().timeoutMs,
  options?: CmsDataServiceOptions,
): void {
  _service = new CmsDataService(baseUrl, timeoutMs, options);
}

/** Get the initialized CMS Data API service. Throws if not initialized. */
export function getCmsDataService(): CmsDataService {
  if (!_service) {
    throw new Error('CmsDataService not initialized — call initCmsDataService() in setup()');
  }
  return _service;
}
