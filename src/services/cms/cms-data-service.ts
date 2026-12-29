/**
 * @fileoverview Keyless CMS Data API v1 client (`https://data.cms.gov/data-api/v1`)
 * with shared IN-filter URL chunking (<=100 IDs, <8,192 chars), size/offset pagination,
 * mandatory client-side column verification, deadline-clamped parallel Medicare and group
 * batches, and cached group rosters. Enrollments are found by the NPI CMS prints and, through the
 * companion files, by the others an enrollment lists.
 * @module services/cms/cms-data-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { enrollmentsListing } from './additional-npis.js';
import { trimmed } from './cell-text.js';
import { parseCmsJson } from './cms-json.js';
import { DatasetResourceReader, type ReadBounds } from './dataset-resources.js';
import { assembleMedicareBatch, buildEnrollmentNpiMap } from './medicare-status.js';
import { assembleRoster, collectGroups, estimateRosterBytes } from './reassignments.js';
import {
  type AdditionalReadResult,
  CMS_DATASET_IDS,
  type CmsDataServiceOptions,
  type CmsDatasetKey,
  type CmsInQueryOptions,
  type CmsReleases,
  type CompanionDatasetKey,
  type DatasetReadResult,
  type FetchGroupsBatchOptions,
  type GroupBatchResult,
  type GroupRosterResult,
  MEDICARE_DATASET_KEYS,
  type MedicareBatchResult,
  type MedicareDatasetKey,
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

function uniqueNonEmpty(values: readonly string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter((v) => v.length > 0))];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/** One dataset, read by the values of one column. */
interface DatasetQuery {
  column: string;
  deadlineAtMs?: number;
  key: CmsDatasetKey;
  operation: string;
  /** Defaults to `ctx.signal`. */
  signal?: AbortSignal;
  values: readonly string[];
}

function boundsOf(deadlineAtMs: number | undefined): ReadBounds {
  return deadlineAtMs === undefined ? {} : { deadlineAtMs };
}

/** A Medicare batch with nothing in it: no NPI was asked about, or no time was left to read. */
function unreadMedicareBatch(failedDatasets: readonly MedicareDatasetKey[]): MedicareBatchResult {
  return {
    additionalNpiGaps: [],
    byNpi: new Map(),
    cmsReleases: {},
    failedDatasets: [...failedDatasets],
    undatedDatasets: [],
  };
}

/** A groups batch with nothing in it: no NPI was asked about, or Reassignment was not read. */
function unreadGroupBatch(reassignmentFailed: boolean): GroupBatchResult {
  return {
    byNpi: new Map(),
    cmsReleases: {},
    ppeJoinFailed: false,
    reassignmentFailed,
    undatedDatasets: [],
  };
}

/** Keyless CMS Data API service for Medicare participation and group-practice lookups. */
export class CmsDataService {
  private readonly baseUrl: string;
  private readonly defaultPageSize: number;
  private readonly groupRosterCache: BoundedCache<GroupRosterResult>;
  private readonly now: () => number;
  private readonly reassignmentPageSize: number;
  private readonly resources: DatasetResourceReader;

  constructor(
    baseUrl: string = CMS_DATA_API_BASE_URL,
    private readonly timeoutMs: number = 15_000,
    options?: CmsDataServiceOptions,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.defaultPageSize = options?.pageSize ?? CMS_DEFAULT_PAGE_SIZE;
    this.reassignmentPageSize = options?.reassignmentPageSize ?? CMS_REASSIGNMENT_PAGE_SIZE;
    this.now = options?.now ?? (() => Date.now());
    this.resources = new DatasetResourceReader(this.baseUrl, timeoutMs, this.now);
    this.groupRosterCache = new BoundedCache<GroupRosterResult>({
      name: 'cms-group-rosters',
      maxBytes: GROUP_ROSTER_CACHE_MAX_BYTES,
      maxEntries: GROUP_ROSTER_CACHE_MAX_ENTRIES,
      // A roster that lacks what a file or a row would have given is not kept, so the next call can.
      ttlMs: (roster) =>
        roster.companionUnread || (roster.kind === 'roster' && roster.printedNpisUnread)
          ? 0
          : GROUP_ROSTER_CACHE_TTL_MS,
      sizeOf: estimateRosterBytes,
      now: this.now,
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
   * Fetch `ENRLMT_ID` -> `NPI` mappings from Public Provider Enrollment (chunked <=100 IDs/URL).
   * Reusable by group-practice joins (`Group Enrollment ID` -> organization NPI).
   */
  async fetchEnrollmentsByIds(
    enrollmentIds: readonly string[],
    ctx: Context,
    bounds: ReadBounds = {},
  ): Promise<Map<string, string>> {
    const rows = await this.queryByColumnValues<RawCmsEnrollmentRow>(
      {
        datasetId: CMS_DATASET_IDS.enrollments,
        column: 'ENRLMT_ID',
        values: enrollmentIds,
        operation: 'cms.ppe.byEnrollmentId',
        ...bounds,
      },
      ctx,
    );
    return buildEnrollmentNpiMap(rows);
  }

  /** Rows and release label of one dataset, read together. */
  private async readDataset<T extends Record<string, unknown>>(
    query: DatasetQuery,
    ctx: Context,
  ): Promise<DatasetReadResult<T>> {
    const [rows, release] = await Promise.all([
      this.tryQuery<T>(query, ctx),
      this.resources.release(query.key, ctx, boundsOf(query.deadlineAtMs)),
    ]);
    ctx.signal.throwIfAborted();
    if (!rows) return { ok: false };
    return { ok: true, rows, ...(release !== undefined ? { release } : {}) };
  }

  /** Rows an answer can be given without: `undefined` when they can't be read in time. */
  private async tryQuery<T extends Record<string, unknown>>(
    { key, ...query }: DatasetQuery,
    ctx: Context,
  ): Promise<T[] | undefined> {
    const datasetId = CMS_DATASET_IDS[key];
    try {
      return await this.queryByColumnValues<T>({ datasetId, ...query }, ctx);
    } catch (err) {
      if ((query.signal ?? ctx.signal).aborted) throw err;
      ctx.log.warning('CMS dataset lookup failed.', {
        dataset: key,
        datasetId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * The enrollments that list each NPI as an additional one, by the dataset's companion file.
   * `undefined` when that file can't be read in time.
   */
  private async findAdditionalEnrollments(
    key: CompanionDatasetKey,
    npis: readonly string[],
    ctx: Context,
    bounds: ReadBounds,
  ): Promise<Map<string, string[]> | undefined> {
    const file = await this.resources.additionalNpis(key, ctx, bounds);
    return file && enrollmentsListing(file, npis);
  }

  /** Rows of those enrollments, read by ID. Nothing is requested when no NPI is listed. */
  private async readAdditionalRows<T extends Record<string, unknown>>(
    key: CompanionDatasetKey,
    npis: readonly string[],
    ctx: Context,
    deadlineAtMs?: number,
  ): Promise<AdditionalReadResult<T>> {
    const bounds = boundsOf(deadlineAtMs);
    const idsByNpi = await this.findAdditionalEnrollments(key, npis, ctx, bounds);
    if (!idsByNpi) return { ok: false };
    const rows = await this.tryQuery<T>(
      {
        key,
        column: 'ENRLMT_ID',
        values: [...idsByNpi.values()].flat(),
        operation: `cms.medicare.${key}.byEnrollmentId`,
        ...bounds,
      },
      ctx,
    );
    return rows ? { ok: true, idsByNpi, rows } : { ok: false, idsByNpi };
  }

  /**
   * Start every read of a Medicare batch. `enrollments` settles with the rows that print an NPI,
   * without waiting for the companion file, so a groups join can reuse them at once.
   */
  private startMedicareBatch(npis: readonly string[], ctx: Context, deadlineAtMs?: number) {
    const read = <T extends Record<string, unknown>>(key: MedicareDatasetKey) =>
      this.readDataset<T>(
        {
          key,
          column: 'NPI',
          values: npis,
          operation: `cms.medicare.${key}`,
          ...boundsOf(deadlineAtMs),
        },
        ctx,
      );
    const enrollments = read<RawCmsEnrollmentRow>('enrollments');
    const batch = Promise.all([
      enrollments,
      read<RawCmsOrderReferRow>('orderRefer'),
      read<RawCmsOptOutRow>('optOuts'),
      read<RawCmsRevocationRow>('revocations'),
      this.readAdditionalRows<RawCmsEnrollmentRow>('enrollments', npis, ctx, deadlineAtMs),
      this.readAdditionalRows<RawCmsRevocationRow>('revocations', npis, ctx, deadlineAtMs),
    ]).then(([printed, orderRefer, optOuts, revocations, moreEnrollments, moreRevocations]) =>
      assembleMedicareBatch(npis, {
        enrollments: printed,
        orderRefer,
        optOuts,
        revocations,
        additional: { enrollments: moreEnrollments, revocations: moreRevocations },
      }),
    );
    return { batch, enrollments };
  }

  /**
   * Fetch all four Medicare participation datasets in parallel for a batch of `found` NPIs,
   * bounded by `deadlineAtMs`. Each dataset degrades independently: a failed dataset is
   * omitted from `byNpi` and `cmsReleases` and listed in `failedDatasets`. Enrollments and
   * revocations that list an NPI as an additional one are included, and `additionalNpiGaps` names
   * what could not be checked. Caller cancellation (`ctx.signal`) always rethrows untouched.
   */
  async fetchMedicareBatch(
    npis: readonly string[],
    ctx: Context,
    deadlineAtMs?: number,
  ): Promise<MedicareBatchResult> {
    ctx.signal.throwIfAborted();
    const uniqueNpis = uniqueNonEmpty(npis);
    if (uniqueNpis.length === 0) return unreadMedicareBatch([]);
    if (deadlineAtMs !== undefined && deadlineAtMs - this.now() <= 0) {
      return unreadMedicareBatch(MEDICARE_DATASET_KEYS);
    }

    const batch = await this.startMedicareBatch(uniqueNpis, ctx, deadlineAtMs).batch;
    ctx.signal.throwIfAborted();
    return batch;
  }

  private async resolveGroupsFromReassignments(
    uniqueNpis: readonly string[],
    reassignRes: DatasetReadResult<RawCmsReassignmentRow>,
    ctx: Context,
    options?: FetchGroupsBatchOptions,
  ): Promise<GroupBatchResult> {
    if (!reassignRes.ok) return unreadGroupBatch(true);

    const cmsReleases: CmsReleases = {};
    const undatedDatasets: CmsDatasetKey[] = [];
    if (reassignRes.release !== undefined) {
      cmsReleases.reassignments = reassignRes.release;
    } else {
      undatedDatasets.push('reassignments');
    }

    const byNpi = collectGroups(uniqueNpis, reassignRes.rows);
    const allGroupEnrollmentIds = new Set([...byNpi.values()].flat().map((g) => g.enrollmentId));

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
          this.fetchEnrollmentsByIds(missingIds, ctx, boundsOf(options?.deadlineAtMs)).then(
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
              : this.resources.release('enrollments', ctx, boundsOf(options?.deadlineAtMs)),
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
      if (!ppeJoinFailed && cmsReleases.enrollments === undefined) {
        undatedDatasets.push('enrollments');
      }
    }

    for (const group of [...byNpi.values()].flat()) {
      const groupNpi = enrollmentNpiById.get(group.enrollmentId);
      if (groupNpi !== undefined) group.npi = groupNpi;
    }

    return {
      byNpi,
      cmsReleases,
      ppeJoinFailed,
      reassignmentFailed: false,
      undatedDatasets,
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
    if (uniqueNpis.length === 0) return unreadGroupBatch(false);
    if (options?.deadlineAtMs !== undefined && options.deadlineAtMs - this.now() <= 0) {
      return unreadGroupBatch(true);
    }

    const reassignRes = await this.readAffiliations(uniqueNpis, ctx, options?.deadlineAtMs);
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
        medicare: unreadMedicareBatch(uniqueAll.length > 0 ? MEDICARE_DATASET_KEYS : []),
        groups: unreadGroupBatch(uniqueIndivs.length > 0),
      };
    }

    if (uniqueAll.length === 0) {
      const groups = await this.fetchGroupsBatch(uniqueIndivs, ctx, boundsOf(deadlineAtMs));
      return { medicare: unreadMedicareBatch([]), groups };
    }

    const { batch, enrollments } = this.startMedicareBatch(uniqueAll, ctx, deadlineAtMs);
    const resolveGroups = async (): Promise<GroupBatchResult> => {
      if (uniqueIndivs.length === 0) return unreadGroupBatch(false);
      const [reassignRes, enrollRes] = await Promise.all([
        this.readAffiliations(uniqueIndivs, ctx, deadlineAtMs),
        enrollments,
      ]);
      return this.resolveGroupsFromReassignments(uniqueIndivs, reassignRes, ctx, {
        ...boundsOf(deadlineAtMs),
        ...(enrollRes.ok ? { knownEnrollmentNpiById: buildEnrollmentNpiMap(enrollRes.rows) } : {}),
        ...(enrollRes.ok && enrollRes.release !== undefined
          ? { knownPpeRelease: enrollRes.release }
          : {}),
        ppeUnavailable: !enrollRes.ok,
        ppeReleaseAttempted: true,
      });
    };

    const [medicare, groups] = await Promise.all([batch, resolveGroups()]);
    ctx.signal.throwIfAborted();
    return { medicare, groups };
  }

  /** Each individual NPI's reassignment rows. */
  private readAffiliations(npis: readonly string[], ctx: Context, deadlineAtMs?: number) {
    return this.readDataset<RawCmsReassignmentRow>(
      {
        key: 'reassignments',
        column: 'Individual NPI',
        values: npis,
        operation: 'cms.reassignments.byIndividualNpi',
        ...boundsOf(deadlineAtMs),
      },
      ctx,
    );
  }

  /**
   * Backfill missing `cmsReleases` entries on a warm cached roster when `/dataset-resources/`
   * failed during its cold load. Labels are cached on their own, so warm hits stay zero-request
   * once they resolve, and never fetches `reassignments` metadata when only PPE was queried.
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
        ? this.resources.release('enrollments', ctx, { deadlineAtMs })
        : Promise.resolve(roster.cmsReleases.enrollments),
      needReassignments
        ? this.resources.release('reassignments', ctx, { deadlineAtMs })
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
   * Read a roster from every `O*` enrollment that prints `groupNpi` or, by PPE's companion file,
   * lists it as an additional NPI. The printed ones are read at once, without waiting for that
   * file, so a slow one can delay the rest of the roster and never use up its time. The NPI printed
   * on a listed enrollment only says whose it is, so a roster is given without it too.
   */
  private async loadRoster(
    groupNpi: string,
    ctx: Context,
    bounds: Required<ReadBounds>,
  ): Promise<GroupRosterResult> {
    // Half the time at most, so that a slow companion file leaves enough to read what it lists,
    // and a roster doesn't wait out the budget for the NPIs printed on those enrollments.
    const companionBounds = {
      ...bounds,
      deadlineAtMs: (this.now() + bounds.deadlineAtMs) / 2,
    };
    let reassignRelease: Promise<string | undefined> | undefined;
    const readReassignments = async (groupEnrollmentIds: readonly string[]) => {
      if (groupEnrollmentIds.length === 0) return [];
      reassignRelease ??= this.resources.release('reassignments', ctx, bounds);
      const [rows] = await Promise.all([
        this.queryByColumnValues<RawCmsReassignmentRow>(
          {
            datasetId: CMS_DATASET_IDS.reassignments,
            column: 'Group Enrollment ID',
            values: groupEnrollmentIds,
            pageSize: this.reassignmentPageSize,
            operation: 'cms.groupRoster.reassignments',
            ...bounds,
          },
          ctx,
        ),
        reassignRelease,
      ]);
      return rows;
    };
    const organizationOnly = (ids: readonly string[]) => ids.filter((id) => id.startsWith('O'));

    const printed = this.queryByColumnValues<RawCmsEnrollmentRow>(
      {
        datasetId: CMS_DATASET_IDS.enrollments,
        column: 'NPI',
        values: [groupNpi],
        operation: 'cms.groupRoster.ppe',
        ...bounds,
      },
      ctx,
    ).then((rows) => {
      const ids = uniqueNonEmpty(rows.map((row) => row.ENRLMT_ID ?? ''));
      return { ids, organizationIds: organizationOnly(ids), rowCount: rows.length };
    });
    const listed = Promise.all([
      this.findAdditionalEnrollments('enrollments', [groupNpi], ctx, companionBounds),
      printed,
    ]).then(([listing, { ids: printedIds }]) => {
      const ids = (listing?.get(groupNpi) ?? []).filter((id) => !printedIds.includes(id));
      return { ids, organizationIds: organizationOnly(ids), companionRead: listing !== undefined };
    });

    const [own, additional, ppeRelease, ownRows, additionalRows, listedRows] = await Promise.all([
      printed,
      listed,
      this.resources.release('enrollments', ctx, bounds),
      printed.then(({ organizationIds }) => readReassignments(organizationIds)),
      listed.then(({ organizationIds }) => readReassignments(organizationIds)),
      listed.then(({ organizationIds }) =>
        this.tryQuery<RawCmsEnrollmentRow>(
          {
            key: 'enrollments',
            column: 'ENRLMT_ID',
            values: organizationIds,
            operation: 'cms.groupRoster.ppeByEnrollmentId',
            ...companionBounds,
          },
          ctx,
        ),
      ),
    ]);
    const npiById = buildEnrollmentNpiMap(listedRows ?? []);

    const source = {
      cmsReleases: ppeRelease !== undefined ? { enrollments: ppeRelease } : {},
      ...(additional.companionRead ? {} : { companionUnread: true as const }),
    };
    const enrollmentCount = own.organizationIds.length + additional.organizationIds.length;
    if (enrollmentCount === 0) {
      if (own.rowCount > 0) return { kind: 'individual_only', ...source };
      return additional.ids.length > 0
        ? { kind: 'individual_only', additionalOnly: true, ...source }
        : { kind: 'not_found', ...source };
    }

    const release = await reassignRelease;
    return {
      kind: 'roster',
      ...assembleRoster([...ownRows, ...additionalRows], npiById),
      additionalEnrollments: additional.organizationIds.map((enrollmentId) => {
        const listedUnderNpi = npiById.get(enrollmentId);
        return { enrollmentId, ...(listedUnderNpi !== undefined ? { listedUnderNpi } : {}) };
      }),
      enrollmentCount,
      ...(listedRows ? {} : { printedNpisUnread: true as const }),
      ...source,
      cmsReleases: {
        ...source.cmsReleases,
        ...(release !== undefined ? { reassignments: release } : {}),
      },
    };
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
      (signal) =>
        this.loadRoster(groupNpi, ctx, {
          deadlineAtMs: deadlineAtMs ?? this.now() + CMS_ROSTER_BUDGET_MS,
          signal,
        }),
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
