/**
 * @fileoverview Lazy process-wide cache of public CMS deactivation dates. No NPI leaves for CMS downloads.
 * @module services/nppes/deactivation-report
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { parseDeactivationReport } from './deactivation-workbook.js';

const index = 'https://download.cms.gov/nppes/NPI_Files.html';
const REFRESH_TIMEOUT_MS = 10_000;
const REFRESH_TIMEOUT = Symbol('deactivation-report-timeout');
const WAITERS_GONE = Symbol('deactivation-report-waiters-gone');

type Snapshot = Awaited<ReturnType<typeof parseDeactivationReport>>;
type ReportLogger = Pick<Context['log'], 'warning'>;

/** Why a monthly CMS deactivation report read could not return a snapshot. */
export type DeactivationReportFailureCause = 'timeout' | 'download_failed' | 'unreadable';

/** Result of consulting the monthly CMS deactivation report cache. */
export type DeactivationReportResult =
  | { status: 'ok'; snapshot: Snapshot }
  | { status: 'failed'; cause: DeactivationReportFailureCause };

class DeactivationReportError extends Error {
  readonly failureCause: DeactivationReportFailureCause;
  readonly httpStatus: number | undefined;
  readonly url: string;

  constructor(
    failureCause: DeactivationReportFailureCause,
    message: string,
    options: { url: string; httpStatus?: number; cause?: unknown },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.failureCause = failureCause;
    this.httpStatus = options.httpStatus;
    this.url = options.url;
  }
}

async function download(url: string, limitBytes: number, signal: AbortSignal) {
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'error', signal });
  } catch (cause) {
    if (signal.aborted) throw signal.reason;
    throw new DeactivationReportError('download_failed', 'CMS report download failed.', {
      url,
      cause,
    });
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new DeactivationReportError(
      'download_failed',
      `CMS report download failed with HTTP ${response.status}.`,
      { url, httpStatus: response.status },
    );
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limitBytes) {
        await response.body.cancel().catch(() => {});
        throw new DeactivationReportError('unreadable', 'CMS report download exceeds size limit.', {
          url,
        });
      }
      chunks.push(chunk);
    }
  } catch (cause) {
    if (cause instanceof DeactivationReportError) throw cause;
    if (signal.aborted) throw signal.reason;
    throw new DeactivationReportError('download_failed', 'CMS report download stream failed.', {
      url,
      cause,
    });
  }
  return Buffer.concat(chunks, size);
}

async function load(signal: AbortSignal) {
  const html = (await download(index, 1 << 20, signal)).toString('utf8');
  const link = /\bhref=['"]\.\/(NPPES_Deactivated_NPI_Report_(\d{6})_V2\.zip)['"]/.exec(html);
  if (!link?.[1] || !link[2]) {
    throw new DeactivationReportError('unreadable', 'CMS V.2 report missing from index.', {
      url: index,
    });
  }
  const archiveUrl = new URL(link[1], index).href;
  const archive = await download(archiveUrl, 16 << 20, signal);
  signal.throwIfAborted();
  try {
    return await parseDeactivationReport(archive, link[2], signal);
  } catch (cause) {
    if (signal.aborted) throw signal.reason;
    throw new DeactivationReportError(
      'unreadable',
      cause instanceof Error ? cause.message : String(cause),
      { url: archiveUrl, cause },
    );
  }
}

interface PendingRefresh {
  controller: AbortController;
  fallbackLog: ReportLogger | undefined;
  loggers: Set<ReportLogger>;
  promise: Promise<DeactivationReportResult>;
  waiters: number;
}

/** The last departing waiter owns cancellation. A failed refresh never displaces a retry. */
export class DeactivationReport {
  private cached?: { snapshot: Snapshot; expiresAtMs: number };
  private pending: PendingRefresh | undefined;

  private refresh(initialLog: ReportLogger | undefined): PendingRefresh {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(REFRESH_TIMEOUT), REFRESH_TIMEOUT_MS);
    const state: PendingRefresh = {
      controller,
      fallbackLog: initialLog,
      loggers: new Set(),
      promise: Promise.resolve({ status: 'failed', cause: 'timeout' }),
      waiters: 0,
    };

    const logFailure = (
      cause: DeactivationReportFailureCause,
      detail: string,
      extra?: { httpStatus?: number; url?: string },
    ) => {
      const log = state.loggers.values().next().value ?? state.fallbackLog;
      log?.warning('CMS deactivation report refresh failed.', {
        cause,
        detail,
        ...(extra?.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
        ...(extra?.url ? { url: extra.url } : {}),
      });
    };

    state.promise = load(controller.signal)
      .then(
        (snapshot): DeactivationReportResult => {
          if (controller.signal.aborted) {
            if (controller.signal.reason === REFRESH_TIMEOUT) {
              logFailure(
                'timeout',
                `CMS deactivation report refresh timed out after ${REFRESH_TIMEOUT_MS} ms.`,
              );
            }
            return { status: 'failed', cause: 'timeout' };
          }
          this.cached = { snapshot, expiresAtMs: Date.now() + 86_400_000 };
          return { status: 'ok', snapshot };
        },
        (error: unknown): DeactivationReportResult => {
          if (controller.signal.reason === WAITERS_GONE) {
            return { status: 'failed', cause: 'timeout' };
          }
          if (controller.signal.reason === REFRESH_TIMEOUT || error === REFRESH_TIMEOUT) {
            logFailure(
              'timeout',
              `CMS deactivation report refresh timed out after ${REFRESH_TIMEOUT_MS} ms.`,
            );
            return { status: 'failed', cause: 'timeout' };
          }
          if (error instanceof DeactivationReportError) {
            logFailure(error.failureCause, error.message, {
              ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
              url: error.url,
            });
            return { status: 'failed', cause: error.failureCause };
          }
          const detail = error instanceof Error ? error.message : String(error);
          logFailure('unreadable', detail);
          return { status: 'failed', cause: 'unreadable' };
        },
      )
      .finally(() => {
        clearTimeout(timer);
        if (this.pending === state) this.pending = undefined;
      });

    return state;
  }

  /** A caller with no time left can still use cached evidence. Cancellation rejects independently. */
  async read(
    signal: AbortSignal,
    waitMs?: number,
    log?: ReportLogger,
  ): Promise<DeactivationReportResult> {
    signal.throwIfAborted();
    if (this.cached && this.cached.expiresAtMs > Date.now()) {
      return { status: 'ok', snapshot: this.cached.snapshot };
    }
    if (waitMs !== undefined && waitMs <= 0) {
      return { status: 'failed', cause: 'timeout' };
    }
    this.pending ??= this.refresh(log);
    const pending = this.pending;
    if (log) {
      pending.fallbackLog ??= log;
      pending.loggers.add(log);
    }
    pending.waiters++;
    const stop = Promise.withResolvers<DeactivationReportResult>();
    const abort = () => stop.reject(signal.reason);
    const timer =
      waitMs === undefined
        ? undefined
        : setTimeout(() => stop.resolve({ status: 'failed', cause: 'timeout' }), waitMs);
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([pending.promise, stop.promise]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (log) pending.loggers.delete(log);
      if (--pending.waiters === 0 && this.pending === pending) {
        this.pending = undefined;
        pending.controller.abort(WAITERS_GONE);
      }
    }
  }
}

/** Shared by the provider batch tool across requests, populated on its first confirmed miss. */
export const deactivationReport = new DeactivationReport();
