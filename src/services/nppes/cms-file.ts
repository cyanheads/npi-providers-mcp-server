/**
 * @fileoverview Download public files from the CMS NPI index, and name why one could not be read.
 * No NPI is ever part of a request.
 * @module services/nppes/cms-file
 */
import type { DeactivationReportFailureCause } from './deactivation-evidence.js';

/** A CMS file that could not be downloaded or read. */
export class CmsFileError extends Error {
  readonly failureCause: DeactivationReportFailureCause;
  readonly httpStatus: number | undefined;
  readonly url: string;

  constructor(
    failureCause: DeactivationReportFailureCause,
    message: string,
    options: { cause?: unknown; httpStatus?: number; url: string },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.failureCause = failureCause;
    this.httpStatus = options.httpStatus;
    this.url = options.url;
  }
}

/** The body of `url`, up to `limitBytes`. Rejects with the signal's reason once it aborts. */
export async function downloadCmsFile(
  url: string,
  limitBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'error', signal });
  } catch (cause) {
    signal.throwIfAborted();
    throw new CmsFileError('download_failed', 'CMS file download failed.', { url, cause });
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new CmsFileError(
      'download_failed',
      `CMS file download failed with HTTP ${response.status}.`,
      { url, httpStatus: response.status },
    );
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limitBytes) {
        throw new CmsFileError('unreadable', 'CMS file download exceeds size limit.', { url });
      }
      chunks.push(chunk);
    }
  } catch (cause) {
    if (cause instanceof CmsFileError) throw cause;
    signal.throwIfAborted();
    throw new CmsFileError('download_failed', 'CMS file download stream failed.', { url, cause });
  }
  return Buffer.concat(chunks, size);
}

/** Run a reader over a downloaded file, naming any format error it throws `unreadable`. */
export async function readCmsFile<T>(
  url: string,
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    signal.throwIfAborted();
    throw new CmsFileError('unreadable', cause instanceof Error ? cause.message : String(cause), {
      url,
      cause,
    });
  }
}
