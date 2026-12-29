/**
 * @fileoverview Exercise how each failed CMS download is named.
 * @module tests/services/nppes/cms-file.test
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadCmsFile, readCmsFile } from '@/services/nppes/cms-file.js';

const URL_UNDER_TEST = 'https://download.cms.gov/nppes/file.zip';
const live = new AbortController().signal;

const serve = (respond: (init: RequestInit) => Promise<Response>) => {
  const mock = vi.fn((_url: string, init: RequestInit) => respond(init));
  vi.stubGlobal('fetch', mock);
  return mock;
};

/** A body that sends one chunk and then either fails or never ends, honoring the request's signal. */
const body = (signal: AbortSignal | null | undefined, fail?: Error) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(8));
      if (fail) controller.error(fail);
      signal?.addEventListener('abort', () => controller.error(signal.reason));
    },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CMS file download (#81)', () => {
  it('returns the body and refuses to follow a redirect', async () => {
    const mock = serve(async () => new Response('bytes'));
    expect((await downloadCmsFile(URL_UNDER_TEST, 5, live)).toString()).toBe('bytes');
    expect(mock).toHaveBeenCalledExactlyOnceWith(URL_UNDER_TEST, {
      redirect: 'error',
      signal: live,
    });
  });

  it.each([403, 404, 429, 500, 503])('names HTTP %i a failed download', async (status) => {
    serve(async () => new Response('no', { status }));
    await expect(downloadCmsFile(URL_UNDER_TEST, 5, live)).rejects.toMatchObject({
      failureCause: 'download_failed',
      httpStatus: status,
      url: URL_UNDER_TEST,
    });
  });

  it('names a refused connection and a broken body failed downloads', async () => {
    const cause = new TypeError('connection reset');
    serve(async () => Promise.reject(cause));
    await expect(downloadCmsFile(URL_UNDER_TEST, 99, live)).rejects.toMatchObject({
      failureCause: 'download_failed',
      cause,
    });
    serve(async ({ signal }) => new Response(body(signal, cause)));
    await expect(downloadCmsFile(URL_UNDER_TEST, 99, live)).rejects.toMatchObject({
      failureCause: 'download_failed',
      cause,
    });
  });

  it('names a body over the limit unreadable, without waiting for its end', async () => {
    serve(async ({ signal }) => new Response(body(signal)));
    await expect(downloadCmsFile(URL_UNDER_TEST, 7, live)).rejects.toMatchObject({
      failureCause: 'unreadable',
    });
  });

  it('rejects with the abort reason during a stalled body, and sends nothing once aborted', async () => {
    const caller = new AbortController();
    const reason = new DOMException('Caller cancelled', 'AbortError');
    const mock = serve(async ({ signal }) => new Response(body(signal)));
    const download = downloadCmsFile(URL_UNDER_TEST, 99, caller.signal);
    caller.abort(reason);
    await expect(download).rejects.toBe(reason);
    mock.mockClear();
    await expect(downloadCmsFile(URL_UNDER_TEST, 99, caller.signal)).rejects.toBe(reason);
    expect(mock).not.toHaveBeenCalled();
  });

  it('names a reader’s error unreadable, and leaves an abort alone', async () => {
    const cause = new Error('Unexpected format.');
    const fail = async () => Promise.reject(cause);
    await expect(readCmsFile(URL_UNDER_TEST, live, fail)).rejects.toMatchObject({
      failureCause: 'unreadable',
      message: 'Unexpected format.',
      cause,
    });
    const reason = new DOMException('Caller cancelled', 'AbortError');
    await expect(readCmsFile(URL_UNDER_TEST, AbortSignal.abort(reason), fail)).rejects.toBe(reason);
  });
});
