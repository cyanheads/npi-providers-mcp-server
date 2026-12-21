/**
 * @fileoverview Lazy process-wide cache of public CMS deactivation dates. No NPI leaves for CMS downloads.
 * @module services/nppes/deactivation-report
 */
import { parseDeactivationReport } from './deactivation-workbook.js';

const index = 'https://download.cms.gov/nppes/NPI_Files.html';
type Snapshot = Awaited<ReturnType<typeof parseDeactivationReport>>;

async function download(url: string, limitBytes: number, signal: AbortSignal) {
  const response = await fetch(url, { redirect: 'error', signal });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('CMS report download failed.');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limitBytes) throw new Error('CMS report download exceeds size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function load(signal: AbortSignal) {
  const html = (await download(index, 1 << 20, signal)).toString('utf8');
  const link = /\bhref=['"]\.\/(NPPES_Deactivated_NPI_Report_(\d{6})_V2\.zip)['"]/.exec(html);
  if (!link?.[1] || !link[2]) throw new Error('CMS V.2 report missing from index.');
  const archive = await download(new URL(link[1], index).href, 16 << 20, signal);
  signal.throwIfAborted();
  return parseDeactivationReport(archive, link[2], signal);
}

/** The last departing waiter owns cancellation. A failed refresh never displaces a retry. */
export class DeactivationReport {
  private cached?: { snapshot: Snapshot; expiresAtMs: number };
  private pending:
    | { controller: AbortController; promise: Promise<Snapshot | undefined>; waiters: number }
    | undefined;

  private refresh() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const promise = load(controller.signal)
      .then(
        (snapshot) => {
          if (controller.signal.aborted) return;
          this.cached = { snapshot, expiresAtMs: Date.now() + 86_400_000 };
          return snapshot;
        },
        () => undefined,
      )
      .finally(() => {
        clearTimeout(timer);
        if (this.pending?.controller === controller) this.pending = undefined;
      });
    return { controller, promise, waiters: 0 };
  }

  /** A caller with no time left can still use cached evidence. Cancellation rejects independently. */
  async read(signal: AbortSignal, waitMs?: number) {
    signal.throwIfAborted();
    if (this.cached && this.cached.expiresAtMs > Date.now()) return this.cached.snapshot;
    if (waitMs !== undefined && waitMs <= 0) return;
    this.pending ??= this.refresh();
    const pending = this.pending;
    pending.waiters++;
    const stop = Promise.withResolvers<undefined>();
    const abort = () => stop.reject(signal.reason);
    const timer =
      waitMs === undefined ? undefined : setTimeout(() => stop.resolve(undefined), waitMs);
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([pending.promise, stop.promise]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (--pending.waiters === 0 && this.pending === pending) {
        this.pending = undefined;
        pending.controller.abort();
      }
    }
  }
}

/** Shared by the provider batch tool across requests, populated on its first confirmed miss. */
export const deactivationReport = new DeactivationReport();
