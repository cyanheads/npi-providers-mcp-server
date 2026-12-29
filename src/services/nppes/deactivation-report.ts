/**
 * @fileoverview Lazy process-wide cache of public CMS deactivation evidence: the monthly report and
 * the weekly files CMS lists after it. No NPI leaves for CMS downloads.
 * @module services/nppes/deactivation-report
 */
import { isoDate } from '@/utils/iso-date.js';
import { CmsFileError, downloadCmsFile, readCmsFile } from './cms-file.js';
import {
  type DeactivationReportFailureCause,
  type MonthlyReport,
  type UnlistedDays,
  type WeekReading,
  weeksAfter,
} from './deactivation-evidence.js';
import { parseDeactivationReport } from './deactivation-workbook.js';
import { LOAD_ABANDONED, LOAD_TIMED_OUT, type LoadLogger, SharedLoad } from './shared-load.js';
import { parseWeeklyFile, type WeeklyFile, type WeeklyUpdate } from './weekly-file.js';

const INDEX_URL = 'https://download.cms.gov/nppes/NPI_Files.html';
const REFRESH_TIMEOUT_MS = 10_000;
/** The weekly set is about ten times the size of the report, so it has its own limit. */
const WEEKLY_TIMEOUT_MS = 30_000;
const CACHE_TTL_MS = 86_400_000;
const WEEKLY_ARCHIVE_LIMIT_BYTES = 32 << 20;
/** On CMS's schedule at most four weekly files follow a report. A longer list takes turns. */
const WEEKLY_CONCURRENCY = 4;

/** Result of consulting the CMS deactivation evidence. Without the monthly report there is none. */
export type DeactivationReportResult =
  | { snapshot: MonthlyReport; status: 'ok'; weeks: WeekReading[] }
  | { cause: DeactivationReportFailureCause; status: 'failed' };

interface WeeklyLoad {
  /** Files this load gave up on. A later load asks for them again. */
  failures: Map<string, DeactivationReportFailureCause>;
  shared: SharedLoad<void>;
}

/** Everything read from one fetch of the index, kept until the monthly report expires. */
interface Evidence {
  expiresAtMs: number;
  snapshot: MonthlyReport;
  /** Weekly files read so far, by file name. */
  updates: Map<string, WeeklyUpdate>;
  weeklyLoad?: WeeklyLoad;
  weeks: (WeeklyFile | UnlistedDays)[];
}

/** Name why a load failed and log it once, unless it only stopped because every caller had left. */
function recordFailure(
  message: string,
  error: unknown,
  limitMs: number,
  signal: AbortSignal,
  log: LoadLogger,
): DeactivationReportFailureCause {
  if (signal.reason === LOAD_ABANDONED) return 'timeout';
  if (signal.reason === LOAD_TIMED_OUT) {
    log.warning(message, { cause: 'timeout', detail: `Timed out after ${limitMs} ms.` });
    return 'timeout';
  }
  const cause = error instanceof CmsFileError ? error.failureCause : 'unreadable';
  log.warning(message, {
    cause,
    detail: error instanceof Error ? error.message : String(error),
    ...(error instanceof CmsFileError ? { url: error.url } : {}),
    ...(error instanceof CmsFileError && error.httpStatus !== undefined
      ? { httpStatus: error.httpStatus }
      : {}),
  });
  return cause;
}

/** The ISO date of the `MMDDYY` stamp in a CMS file name. */
function dateFromStamp(stamp: string): string | undefined {
  return isoDate(`20${stamp.slice(4)}`, stamp.slice(0, 2), stamp.slice(2, 4));
}

/**
 * The V.2 weekly files the index names, wherever and however it links them. Each is requested by
 * name from CMS's own directory, so a link in a new form is still read or reported missing.
 */
function listWeeklyFiles(html: string): WeeklyFile[] {
  const files = new Map<string, WeeklyFile>();
  for (const [name, first = '', last = ''] of html.matchAll(
    /NPPES_Data_Dissemination_(\d{6})_(\d{6})_Weekly_V2\.zip/g,
  )) {
    const from = dateFromStamp(first);
    const through = dateFromStamp(last);
    if (from && through) files.set(name, { from, name, through });
  }
  return [...files.values()];
}

async function loadEvidence(signal: AbortSignal): Promise<Evidence> {
  const html = (await downloadCmsFile(INDEX_URL, 1 << 20, signal)).toString('utf8');
  const link = /\bhref=['"]\.\/(NPPES_Deactivated_NPI_Report_(\d{6})_V2\.zip)['"]/.exec(html);
  const [, name, stamp] = link ?? [];
  if (!name || !stamp) {
    throw new CmsFileError('unreadable', 'CMS V.2 report missing from index.', { url: INDEX_URL });
  }
  const url = new URL(name, INDEX_URL).href;
  const archive = await downloadCmsFile(url, 16 << 20, signal);
  const snapshot = await readCmsFile(url, signal, () =>
    parseDeactivationReport(archive, stamp, signal),
  );
  signal.throwIfAborted();
  const today = new Date().toISOString().slice(0, 10);
  return {
    expiresAtMs: Date.now() + CACHE_TTL_MS,
    snapshot,
    updates: new Map(),
    weeks: weeksAfter(snapshot.asOf, listWeeklyFiles(html), today),
  };
}

/** Read `files` into `evidence`, each on its own: one that fails leaves the rest in place. */
function startWeeklyLoad(evidence: Evidence, files: readonly WeeklyFile[]): WeeklyLoad {
  const failures: WeeklyLoad['failures'] = new Map();
  const queue = [...files];
  const readInTurn = async (signal: AbortSignal, log: LoadLogger) => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const file = next;
      const url = new URL(file.name, INDEX_URL).href;
      try {
        const archive = await downloadCmsFile(url, WEEKLY_ARCHIVE_LIMIT_BYTES, signal);
        const update = await readCmsFile(url, signal, () => parseWeeklyFile(archive, file, signal));
        evidence.updates.set(file.name, update);
      } catch (error) {
        const message = 'CMS weekly file could not be read.';
        failures.set(file.name, recordFailure(message, error, WEEKLY_TIMEOUT_MS, signal, log));
      }
    }
  };
  const shared = new SharedLoad<void>(WEEKLY_TIMEOUT_MS, async (signal, log) => {
    const readers = Math.min(WEEKLY_CONCURRENCY, files.length);
    await Promise.all(Array.from({ length: readers }, () => readInTurn(signal, log)));
  });
  return { failures, shared };
}

/** Every week after the report, waiting up to `waitMs` for those not read yet. */
async function readWeeks(
  evidence: Evidence,
  signal: AbortSignal,
  waitMs: number | undefined,
  log: LoadLogger | undefined,
): Promise<WeekReading[]> {
  const unread = evidence.weeks.filter(
    (week): week is WeeklyFile => week.name !== undefined && !evidence.updates.has(week.name),
  );
  let failures: WeeklyLoad['failures'] | undefined;
  if (unread.length > 0 && (waitMs === undefined || waitMs > 0)) {
    if (!evidence.weeklyLoad?.shared.joinable) {
      evidence.weeklyLoad = startWeeklyLoad(evidence, unread);
    }
    failures = evidence.weeklyLoad.failures;
    await evidence.weeklyLoad.shared.wait(signal, waitMs, log);
  }
  return evidence.weeks.map(({ from, name, through }): WeekReading => {
    if (name === undefined) return { status: 'missing', from, through, cause: 'not_listed' };
    const update = evidence.updates.get(name);
    return update
      ? { status: 'applied', from, through, update }
      : { status: 'missing', from, through, cause: failures?.get(name) ?? 'timeout' };
  });
}

/** Concurrent misses share each load. A failed one is never cached, so the next miss retries it. */
export class DeactivationReport {
  private evidence?: Evidence;
  private refresh?: SharedLoad<Evidence | DeactivationReportFailureCause>;

  private startRefresh(): SharedLoad<Evidence | DeactivationReportFailureCause> {
    return new SharedLoad(REFRESH_TIMEOUT_MS, async (signal, log) => {
      try {
        const evidence = await loadEvidence(signal);
        this.evidence = evidence;
        return evidence;
      } catch (error) {
        const message = 'CMS deactivation report refresh failed.';
        return recordFailure(message, error, REFRESH_TIMEOUT_MS, signal, log);
      }
    });
  }

  private async readEvidence(
    signal: AbortSignal,
    waitMs: number | undefined,
    log: LoadLogger | undefined,
  ): Promise<Evidence | DeactivationReportFailureCause> {
    if (this.evidence && this.evidence.expiresAtMs > Date.now()) return this.evidence;
    if (waitMs !== undefined && waitMs <= 0) return 'timeout';
    if (!this.refresh?.joinable) this.refresh = this.startRefresh();
    return (await this.refresh.wait(signal, waitMs, log)) ?? 'timeout';
  }

  /**
   * The monthly report with every later weekly file, within `waitMs` for both. A caller with no
   * time left still gets what is cached. A week that could not be read is named in `weeks` while
   * the rest apply. Cancellation rejects independently of other callers.
   */
  async read(
    signal: AbortSignal,
    waitMs?: number,
    log?: LoadLogger,
  ): Promise<DeactivationReportResult> {
    const deadlineMs = waitMs === undefined ? undefined : Date.now() + waitMs;
    const remainingMs = () => (deadlineMs === undefined ? undefined : deadlineMs - Date.now());
    signal.throwIfAborted();
    const evidence = await this.readEvidence(signal, remainingMs(), log);
    if (typeof evidence === 'string') return { status: 'failed', cause: evidence };
    signal.throwIfAborted();
    const weeks = await readWeeks(evidence, signal, remainingMs(), log);
    return { status: 'ok', snapshot: evidence.snapshot, weeks };
  }
}

/** Shared by the provider batch tool across requests, populated on its first confirmed miss. */
export const deactivationReport = new DeactivationReport();
