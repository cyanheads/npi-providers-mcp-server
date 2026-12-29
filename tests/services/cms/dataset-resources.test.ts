/**
 * @fileoverview Tests for a dataset's release label and companion file: both from one
 * `/dataset-resources/{id}` reply, cached for 6 hours, shared by concurrent callers, and given up
 * on without failing the answer.
 * @module tests/services/cms/dataset-resources.test
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enrollmentsListing } from '@/services/cms/additional-npis.js';
import { DatasetResourceReader } from '@/services/cms/dataset-resources.js';
import { CMS_DATASET_IDS, type CmsDatasetKey } from '@/services/cms/types.js';
import {
  companionCsv,
  companionResponse,
  isCompanionUrl,
} from '../../helpers/cms-additional-npis.js';

const datasetResources = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../fixtures/cms/dataset-resources.json'), 'utf8'),
) as Record<CmsDatasetKey, { data: { name: string; [field: string]: unknown }[] }>;

const HOUR_MS = 60 * 60 * 1000;
const PPE_LABEL = 'Medicare FFS Public Provider Enrollment Q4 2026';
const LISTED = new Map([['1003001066', ['O20040730000639']]]);

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const readerOf = (now: () => number = Date.now, timeoutMs = 5000) =>
  new DatasetResourceReader('https://cms.test/data-api/v1', timeoutMs, now);

type Answer = (init: RequestInit | undefined) => Response | Promise<Response>;

/** Answer both kinds of request, and record each in order. */
function stub({ reply, file }: { file?: Answer; reply?: (key: CmsDatasetKey) => unknown } = {}) {
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (isCompanionUrl(url)) {
        requests.push('file');
        return file ? file(init) : (companionResponse(url) as Response);
      }
      const id = url.split('/').at(-1);
      const key = (Object.keys(CMS_DATASET_IDS) as CmsDatasetKey[]).find(
        (k) => CMS_DATASET_IDS[k] === id,
      );
      if (!key) throw new Error(`Unexpected URL ${url}`);
      requests.push(key);
      const answer = reply?.(key) ?? datasetResources[key];
      return answer instanceof Response ? answer : json(answer);
    }),
  );
  return requests;
}

/** A body that never ends, failing as `fetch` does once its request is aborted. */
const stalled: Answer = (init) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ENRLMT_ID,NPI\r\n'));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
          once: true,
        });
      },
    }),
  );

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DatasetResourceReader release labels', () => {
  it('caches /dataset-resources/{id} -> data[0].name for 6 hours and makes 0 warm requests', async () => {
    let now = 1_700_000_000_000;
    const requests = stub();
    const reader = readerOf(() => now);
    const ctx = createMockContext();

    expect(await reader.release('enrollments', ctx)).toBe(PPE_LABEL);
    expect(requests).toEqual(['enrollments']);

    // Warm hit 1 hour later -> 0 HTTP requests.
    now += HOUR_MS;
    expect(await reader.release('enrollments', ctx)).toBe(PPE_LABEL);
    expect(requests).toHaveLength(1);

    // Expired after 6 hours -> re-fetches.
    now += 5 * HOUR_MS + 1;
    expect(await reader.release('enrollments', ctx)).toBe(PPE_LABEL);
    expect(requests).toHaveLength(2);
  });

  it('returns undefined gracefully on metadata failure and does not cache the failure', async () => {
    let fail = true;
    stub({ reply: () => (fail ? new Response('not found', { status: 404 }) : undefined) });
    const reader = readerOf();
    const ctx = createMockContext();

    expect(await reader.release('optOuts', ctx)).toBeUndefined();
    fail = false;
    expect(await reader.release('optOuts', ctx)).toBe('Opt Out Affidavits Oct 2026');
  });

  it.each<[string, unknown]>([
    ['has no entries', { data: [] }],
    ['names no first entry', { data: [{ fileSize: 1 }] }],
    ['has a blank first name', { data: [{ name: '  ' }] }],
    ['is not an object', []],
    ['is null', new Response('null')],
  ])('gives no label when the reply %s, and asks again on the next call (#76)', async (_, body) => {
    let answer: unknown = body;
    const requests = stub({ reply: () => answer });
    const reader = readerOf();
    expect(await reader.release('orderRefer', createMockContext())).toBeUndefined();
    answer = undefined;
    expect(await reader.release('orderRefer', createMockContext())).toBe(
      'Order and Referring Dec 22, 2026',
    );
    expect(requests).toEqual(['orderRefer', 'orderRefer']);
  });
});

describe('DatasetResourceReader companion files (#71)', () => {
  const listing = async (reader: DatasetResourceReader, ctx = createMockContext(), bounds = {}) => {
    const file = await reader.additionalNpis('enrollments', ctx, bounds);
    return file && enrollmentsListing(file, ['1003001066', '1083346050']);
  };

  it('reads the label and the file from one reply, and only downloads when asked for the file', async () => {
    const requests = stub();
    const reader = readerOf();
    const ctx = createMockContext();
    await reader.release('enrollments', ctx);
    expect(requests).toEqual(['enrollments']);

    const fresh = readerOf();
    requests.length = 0;
    const [label, listed] = await Promise.all([fresh.release('enrollments', ctx), listing(fresh)]);
    expect(label).toBe(PPE_LABEL);
    expect(listed).toEqual(LISTED);
    expect(requests).toEqual(['enrollments', 'file']);
  });

  it('downloads once in 6 hours for any number of callers, then again', async () => {
    let now = 1_700_000_000_000;
    const requests = stub();
    const reader = readerOf(() => now);
    expect(await Promise.all([listing(reader), listing(reader), listing(reader)])).toEqual([
      LISTED,
      LISTED,
      LISTED,
    ]);
    now += 6 * HOUR_MS - 1;
    expect(await listing(reader)).toEqual(LISTED);
    expect(requests).toEqual(['enrollments', 'file']);

    now += 1;
    expect(await listing(reader)).toEqual(LISTED);
    expect(requests).toEqual(['enrollments', 'file', 'enrollments', 'file']);
  });

  it('never puts a new release label beside the file of the release before', async () => {
    let now = 1_700_000_000_000;
    let release = 'Q4 2026';
    let failFirst = true;
    const requests = stub({
      reply: () => ({
        data: [
          { name: `PPE ${release}` },
          {
            name: `Additional NPIs Sub-File ${release}`,
            downloadURL: `https://data.cms.gov/${release.replaceAll(' ', '-')}/PPEF_Additional_NPIs_2026.09.29.csv`,
          },
        ],
      }),
      file: () => {
        if (failFirst) return new Response('', { status: 404 });
        return new Response(
          release === 'Q4 2026'
            ? companionCsv('enrollments')
            : 'ENRLMT_ID,NPI\r\nO20270101000001,1083346050\r\n',
        );
      },
    });
    const reader = readerOf(() => now);
    expect(await listing(reader)).toBeUndefined();
    // The first download that works comes 5 hours after the label.
    failFirst = false;
    now += 5 * HOUR_MS;
    expect(await listing(reader)).toEqual(LISTED);
    release = 'Q1 2027';
    now += HOUR_MS;
    expect(await reader.release('enrollments', createMockContext())).toBe('PPE Q1 2027');
    expect(await listing(reader)).toEqual(new Map([['1083346050', ['O20270101000001']]]));
    expect(requests).toEqual(['enrollments', 'file', 'file', 'enrollments', 'file']);
  });

  const cut =
    (bytes: number): Answer =>
    () =>
      new Response(companionCsv('enrollments').slice(0, bytes));
  const status =
    (code: number): Answer =>
    () =>
      new Response('no', { status: code });
  const replyStatus = (code: number) => ({ reply: () => new Response('no', { status: code }) });

  it.each<[string, Parameters<typeof stub>[0], string[]]>([
    ['the reply is a 404', replyStatus(404), ['enrollments']],
    ['the reply is a 403', replyStatus(403), ['enrollments']],
    ['the reply is a 429', replyStatus(429), ['enrollments', 'enrollments']],
    ['the reply is a 503', replyStatus(503), ['enrollments', 'enrollments']],
    [
      'the reply lists no companion',
      { reply: () => ({ data: [{ name: PPE_LABEL }] }) },
      ['enrollments'],
    ],
    ['the file is a 404', { file: status(404) }, ['enrollments', 'file']],
    ['the file is a 403', { file: status(403) }, ['enrollments', 'file']],
    ['the file is a 429', { file: status(429) }, ['enrollments', 'file', 'file']],
    ['the file is a 503', { file: status(503) }, ['enrollments', 'file', 'file']],
    [
      'the connection fails',
      {
        file: () => {
          throw new TypeError('fetch failed');
        },
      },
      ['enrollments', 'file', 'file'],
    ],
    ['the file is cut after a whole row', { file: cut(43) }, ['enrollments', 'file', 'file']],
    ['the file is cut inside a row', { file: cut(290) }, ['enrollments', 'file', 'file']],
    ['the file is empty', { file: cut(0) }, ['enrollments', 'file', 'file']],
    [
      'the file is an HTML page',
      { file: () => new Response(`<!DOCTYPE html>${' '.repeat(500)}`) },
      ['enrollments', 'file'],
    ],
    [
      'a column is renamed',
      { file: () => new Response(companionCsv('enrollments').replace('NPI', 'NPI_NUMBER')) },
      ['enrollments', 'file'],
    ],
  ])('gives nothing when %s, and asks again on the next call', async (_, answers, requested) => {
    vi.useFakeTimers();
    const requests = stub(answers);
    const reader = readerOf();
    const first = listing(reader);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await first).toBeUndefined();
    expect(requests).toEqual(requested);

    stub();
    expect(await listing(reader)).toEqual(LISTED);
  });

  it('reads a file longer than the size CMS lists for it', async () => {
    stub({ file: () => new Response(`${companionCsv('enrollments')}O20260101000001,1083346050`) });
    expect(await listing(readerOf())).toEqual(
      new Map([...LISTED, ['1083346050', ['O20260101000001']]]),
    );
  });

  it('gives up on a stalled file after one timeout, headers or body', async () => {
    vi.useFakeTimers();
    for (const file of [
      stalled,
      (init: RequestInit | undefined) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    ]) {
      const requests = stub({ file });
      let settled: unknown = 'waiting';
      const pending = listing(readerOf()).then((value) => {
        settled = value;
      });
      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toBeUndefined();
      expect(requests).toEqual(['enrollments', 'file']);
    }
  });

  it('ends each caller’s wait by its own deadline or signal while the shared download goes on', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<Response>();
    const requests = stub({ file: () => gate.promise });
    const reader = readerOf();
    const cancelled = new AbortController();
    const short = listing(reader, createMockContext(), { deadlineAtMs: Date.now() + 1000 });
    const leaving = listing(reader, createMockContext({ signal: cancelled.signal }));
    const staying = listing(reader, createMockContext(), { deadlineAtMs: Date.now() + 60_000 });
    const left = expect(leaving).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Caller cancelled',
    });

    await vi.advanceTimersByTimeAsync(500);
    cancelled.abort(new DOMException('Caller cancelled', 'AbortError'));
    await left;
    await vi.advanceTimersByTimeAsync(500);
    expect(await short).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    gate.resolve(companionResponse('/PPEF_Additional_NPIs_2026.09.29.csv') as Response);
    expect(await staying).toEqual(LISTED);
    expect(requests).toEqual(['enrollments', 'file']);
  });

  it('stops the download when its only caller cancels, and starts another for the next', async () => {
    const cancelled = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    stub({
      file: (init) => {
        started.resolve(init?.signal as AbortSignal);
        return stalled(init);
      },
    });
    const reader = readerOf();
    const pending = listing(reader, createMockContext({ signal: cancelled.signal }));
    const downloading = await started.promise;
    cancelled.abort(new DOMException('Caller cancelled', 'AbortError'));
    await expect(pending).rejects.toBe(cancelled.signal.reason);
    expect(downloading.aborted).toBe(true);

    stub();
    expect(await listing(reader)).toEqual(LISTED);
  });

  it('sends nothing at or past the deadline, and still answers from the cache', async () => {
    const now = 1_700_000_000_000;
    const requests = stub();
    const reader = readerOf(() => now);
    const expired = { deadlineAtMs: now };
    expect(await listing(reader, createMockContext(), expired)).toBeUndefined();
    expect(requests).toEqual([]);
    await listing(reader);
    expect(await listing(reader, createMockContext(), expired)).toEqual(LISTED);
  });
});
