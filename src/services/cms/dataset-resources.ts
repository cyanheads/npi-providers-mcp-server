/**
 * @fileoverview What CMS publishes beside a dataset: its release label and, for two of them, the
 * companion file of additional NPIs. Both come from one `/dataset-resources/{id}` reply, are
 * cached for 6 hours and are shared by concurrent callers. An answer can be given without either,
 * so a read that fails or runs out of time gives `undefined`.
 * @module services/cms/dataset-resources
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import {
  type AdditionalNpis,
  type CompanionFile,
  findCompanionFile,
  parseAdditionalNpis,
} from './additional-npis.js';
import { trimmed } from './cell-text.js';
import { parseCmsJson } from './cms-json.js';
import {
  CMS_DATASET_IDS,
  type CmsDatasetKey,
  COMPANION_DATASET_KEYS,
  type CompanionDatasetKey,
} from './types.js';

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/** The enrollment companion takes 3 MiB. Room for both files through a release change, and growth. */
const COMPANION_CACHE_MAX_BYTES = 32 * 1024 * 1024;

/** What ends one caller's wait. Neither ends a load that another caller still waits on. */
export interface ReadBounds {
  /** Epoch milliseconds. */
  deadlineAtMs?: number;
  /** Defaults to `ctx.signal`. */
  signal?: AbortSignal;
}

interface DatasetResources {
  companion?: CompanionFile;
  /** What the reply should have had. Such a reply is not kept, so the next call asks again. */
  missing: ('companion file' | 'release label')[];
  release?: string;
}

function readResources(parsed: unknown, key: CmsDatasetKey, baseUrl: string): DatasetResources {
  const { data } = (parsed ?? {}) as { data?: unknown };
  const entries: unknown[] = Array.isArray(data) ? data : [];
  const release = trimmed((entries[0] as { name?: unknown } | null | undefined)?.name);
  const companion = findCompanionFile(entries, baseUrl);
  const expectsCompanion = (COMPANION_DATASET_KEYS as readonly CmsDatasetKey[]).includes(key);
  return {
    ...(companion ? { companion } : {}),
    missing: [
      ...(release === undefined ? (['release label'] as const) : []),
      ...(expectsCompanion && !companion ? (['companion file'] as const) : []),
    ],
    ...(release !== undefined ? { release } : {}),
  };
}

/** Reads and caches release labels and companion files. Rejects only with the caller's cancellation. */
export class DatasetResourceReader {
  private readonly baseUrl: string;
  private readonly companions: BoundedCache<AdditionalNpis>;
  private readonly now: () => number;
  private readonly resources: BoundedCache<DatasetResources>;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, timeoutMs: number, now: () => number) {
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.resources = new BoundedCache<DatasetResources>({
      name: 'cms-dataset-releases',
      maxBytes: 256 * 1024,
      maxEntries: 64,
      ttlMs: ({ missing }) => (missing.length === 0 ? CACHE_TTL_MS : 0),
      now,
    });
    this.companions = new BoundedCache<AdditionalNpis>({
      name: 'cms-additional-npis',
      maxBytes: COMPANION_CACHE_MAX_BYTES,
      ttlMs: CACHE_TTL_MS,
      now,
    });
  }

  /** The dataset's release label, `data[0].name`. */
  async release(
    key: CmsDatasetKey,
    ctx: Context,
    bounds: ReadBounds = {},
  ): Promise<string | undefined> {
    return (await this.readReply(key, ctx, bounds))?.release;
  }

  /**
   * The dataset's additional NPIs, `undefined` also when CMS lists no companion file. Keyed by the
   * file's URL, which changes with each release, so a new label never sits beside an old file.
   */
  async additionalNpis(
    key: CompanionDatasetKey,
    ctx: Context,
    bounds: ReadBounds = {},
  ): Promise<AdditionalNpis | undefined> {
    const file = (await this.readReply(key, ctx, bounds))?.companion;
    return (
      file &&
      this.readShared(
        this.companions,
        file.url,
        (loadSignal) => this.download(file, ctx, loadSignal),
        'CMS additional NPI file could not be read.',
        ctx,
        bounds,
      )
    );
  }

  private readReply(
    key: CmsDatasetKey,
    ctx: Context,
    bounds: ReadBounds,
  ): Promise<DatasetResources | undefined> {
    const datasetId = CMS_DATASET_IDS[key];
    return this.readShared(
      this.resources,
      datasetId,
      async (loadSignal) => {
        const parsed = await this.fetchOnceMore(
          `${this.baseUrl}/dataset-resources/${encodeURIComponent(datasetId)}`,
          `cms.datasetResources.${datasetId}`,
          async (response) => parseCmsJson(await response.text(), 'dataset-resources'),
          ctx,
          loadSignal,
        );
        const resources = readResources(parsed, key, this.baseUrl);
        if (resources.missing.length > 0) {
          ctx.log.warning('CMS dataset release metadata is incomplete.', {
            datasetId,
            missing: resources.missing,
          });
        }
        return resources;
      },
      'CMS dataset release metadata lookup failed.',
      ctx,
      bounds,
    );
  }

  private download(file: CompanionFile, ctx: Context, signal: AbortSignal) {
    return this.fetchOnceMore(
      file.url,
      'cms.additionalNpis',
      async (response) => {
        const csv = Buffer.from(await response.arrayBuffer());
        if (file.sizeBytes !== undefined && csv.length < file.sizeBytes) {
          throw serviceUnavailable(
            `CMS additional NPI file ended after ${csv.length} of ${file.sizeBytes} bytes.`,
          );
        }
        try {
          return parseAdditionalNpis(csv);
        } catch (cause) {
          // The same bytes come back on a retry.
          throw serviceUnavailable(
            'CMS additional NPI file is not in the published format.',
            { retryable: false },
            { cause },
          );
        }
      },
      ctx,
      signal,
    );
  }

  /** Request `url` and read its body, once more after a transient failure, all within one timeout. */
  private fetchOnceMore<T>(
    url: string,
    operation: string,
    read: (response: Response) => Promise<T>,
    ctx: Context,
    signal: AbortSignal,
  ): Promise<T> {
    return withRetry(
      async ({ signal: attemptSignal, remainingMs }) => {
        if (remainingMs <= 0) {
          throw timeout('CMS request exceeded its time budget.', {
            reason: 'cms_deadline_exceeded',
            operation,
          });
        }
        return read(await fetchWithTimeout(url, remainingMs, ctx, { signal: attemptSignal }));
      },
      {
        operation,
        context: ctx,
        baseDelayMs: 250,
        maxRetries: 1,
        signal,
        deadlineMs: this.timeoutMs,
      },
    );
  }

  /** The cached value or one shared load of it, waited on under this caller's own bounds. */
  private async readShared<V extends object>(
    cache: BoundedCache<V>,
    key: string,
    load: (signal: AbortSignal) => Promise<V>,
    failure: string,
    ctx: Context,
    { deadlineAtMs, signal = ctx.signal }: ReadBounds,
  ): Promise<V | undefined> {
    signal.throwIfAborted();
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    const deadline = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (deadlineAtMs !== undefined) {
      const remainingMs = deadlineAtMs - this.now();
      if (remainingMs <= 0) return undefined;
      timer = setTimeout(
        () => deadline.abort(new DOMException('CMS metadata timeout', 'TimeoutError')),
        remainingMs,
      );
    }
    try {
      return await cache.getOrLoad(key, load, {
        signal: AbortSignal.any([signal, deadline.signal]),
      });
    } catch (err) {
      signal.throwIfAborted();
      ctx.log.warning(failure, { key, error: err instanceof Error ? err.message : String(err) });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
