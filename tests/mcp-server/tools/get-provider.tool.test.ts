/**
 * @fileoverview Tests for the npi_get_provider tool — single/batch fan-out,
 * partial success (found/notFound), none_found contract, and format() parity.
 * The global `fetch` is stubbed (keyed by the `number=` query param) so no live
 * API is hit.
 * @module tests/mcp-server/tools/get-provider.tool.test
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, type McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGetProviderTool,
  getProviderTool,
} from '@/mcp-server/tools/definitions/get-provider.tool.js';
import { CmsDataService, initCmsDataService } from '@/services/cms/cms-data-service.js';
import { CMS_DATASET_IDS } from '@/services/cms/types.js';
import { DeactivationReport, deactivationReport } from '@/services/nppes/deactivation-report.js';
import { initNppesService, NppesService } from '@/services/nppes/nppes-service.js';
import type { ProviderRecord } from '@/services/nppes/types.js';
import { initTaxonomyService } from '@/services/taxonomy/taxonomy-service.js';
import { ADDITIONAL_NPI_ROWS, companionResponse } from '../../helpers/cms-additional-npis.js';
import { monthlyArchive, nppesFixture, weeklyArchive } from '../../helpers/cms-files.js';
import {
  blockTypes,
  expectReadsBack,
  PRESETS,
  readLines,
  readMarkdown,
} from '../../helpers/markdown-readback.js';

beforeAll(() => {
  initTaxonomyService();
  initNppesService();
});

const ctx = () => createMockContext({ errors: getProviderTool.errors });

beforeEach(() => {
  vi.spyOn(deactivationReport, 'read').mockResolvedValue({
    status: 'ok',
    snapshot: {
      asOf: '2026-12-14',
      dates: new Map([['1407028269', '2026-11-08']]),
    },
    weeks: [],
  });
});

function recordFor(npi: string) {
  return {
    number: Number(npi),
    enumeration_type: 'NPI-1',
    basic: { first_name: 'TEST', last_name: 'PROVIDER', status: 'A' },
    taxonomies: [{ code: '207R00000X', desc: 'Internal Medicine', primary: true }],
    addresses: [{ address_purpose: 'LOCATION', city: 'Seattle', state: 'WA' }],
  };
}

/** Stub fetch so specific NPIs resolve and others return empty results. */
function stubByNpi(knownNpis: Set<string>): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const number = new URL(String(url)).searchParams.get('number') ?? '';
      const results = knownNpis.has(number) ? [recordFor(number)] : [];
      return new Response(JSON.stringify({ result_count: results.length, results }), {
        status: 200,
      });
    }),
  );
}

/**
 * Stub fetch keyed by the `number=` param: a raw result answers with that record,
 * `null` answers with a confirmed miss, and any other NPI rejects — so an NPI the
 * handler should never look up surfaces as a failure, and nothing reaches the live registry.
 */
function stubRaw(byNpi: Record<string, unknown>): ReturnType<typeof vi.fn> {
  const fetchSpy = vi.fn(async (url: string | URL) => {
    const number = new URL(String(url)).searchParams.get('number') ?? '';
    if (!(number in byNpi)) throw new Error('unmocked fetch');
    const raw = byNpi[number];
    const results = raw === null ? [] : [raw];
    return new Response(JSON.stringify({ result_count: results.length, results }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchSpy);
  return fetchSpy;
}

function requestedNpis(fetchSpy: ReturnType<typeof vi.fn>): string[] {
  return fetchSpy.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('number') ?? '');
}

function textOf(blocks: ReturnType<NonNullable<typeof getProviderTool.format>>): string {
  return blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
}

/** Ten distinct NPIs with valid check digits. */
const TEN_VALID_NPIS = [
  '1720034408',
  '1720034416',
  '1720034424',
  '1720034432',
  '1720034440',
  '1720034457',
  '1720034465',
  '1720034473',
  '1720034481',
  '1720034499',
];

const MAILING = {
  address_purpose: 'MAILING',
  address_1: '123 PRIVATE HOME LANE',
  city: 'SEATTLE',
  state: 'WA',
  postal_code: '981010000',
  telephone_number: '206-555-0101',
};
const LOCATION = {
  address_purpose: 'LOCATION',
  address_1: '500 CLINIC AVE',
  city: 'SEATTLE',
  state: 'WA',
  postal_code: '981020000',
  telephone_number: '206-555-0102',
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getProviderTool', () => {
  it('returns dated CMS matches alongside unresolved registry misses (#60)', async () => {
    stubByNpi(new Set());
    const result = await runToolContract(getProviderTool, { npis: ['1407028269', '1234567893'] });
    expect(result.structuredContent).toMatchObject({
      found: [],
      notFound: [
        { npi: '1407028269', reason: 'deactivated', deactivatedOn: '2026-11-08' },
        { npi: '1234567893', reason: 'No record in the NPPES registry for this NPI.' },
      ],
      deactivationReportDate: '2026-12-14',
      errored: [],
      invalid: [],
      totalCount: 0,
    });
    for (const value of ['1407028269', '1234567893', '2026-11-08', '2026-12-14', 'unknown'])
      expect(textOf(result.content)).toContain(value);
  });
  it('prefers the live registry record even when a different miss consults CMS', async () => {
    stubByNpi(new Set(['1407028269']));
    const result = await runToolContract(getProviderTool, { npis: ['1407028269', '1234567893'] });
    expect(result.structuredContent).toMatchObject({
      found: [{ npi: '1407028269', status: 'active' }],
      notFound: [{ npi: '1234567893' }],
      totalCount: 1,
      deactivationReportDate: '2026-12-14',
    });
    expect(textOf(result.content)).toContain('2026-12-14');
    expect(JSON.stringify(result)).not.toMatch(/deactivatedOn|2026-11-08/);
  });

  it('retains report evidence on a registry failure with no hits', async () => {
    vi.spyOn(NppesService.prototype, 'getByNumber').mockImplementation(async (npi) => {
      if (npi === '1407028269') return null;
      throw serviceUnavailable('Registry unavailable', {
        reason: 'upstream_probe',
        retryable: true,
      });
    });
    const result = await runToolContract(getProviderTool, { npis: ['1407028269', '1720034424'] });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'upstream_probe',
          retryable: true,
          deactivationReportDate: '2026-12-14',
          notFound: [{ npi: '1407028269', reason: 'deactivated', deactivatedOn: '2026-11-08' }],
        },
      },
    });
    for (const value of ['Registry unavailable', '1407028269', '2026-11-08', '2026-12-14'])
      expect(textOf(result.content)).toContain(value);
  });

  it('retains the report date on none_found', async () => {
    stubByNpi(new Set());
    const result = await runToolContract(getProviderTool, { npis: '1234567893' });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'none_found',
          deactivationReportDate: '2026-12-14',
          notFound: [{ npi: '1234567893' }],
        },
      },
    });
    for (const value of ['1234567893', 'unknown', '2026-12-14'])
      expect(textOf(result.content)).toContain(value);
    expect(JSON.stringify(result)).not.toContain('deactivatedOn');
  });

  it.each([
    ['timeout', true, 'timed out'],
    ['timeout', false, 'timed out'],
    ['download_failed', true, 'could not be downloaded'],
    ['download_failed', false, 'could not be downloaded'],
    ['unreadable', true, 'could not be read due to an unexpected format'],
    ['unreadable', false, 'could not be read due to an unexpected format'],
  ] as const)(
    'reports distinct %s cause without report fields during a CMS failure (hit %s) (#65)',
    async (cause, hit, phrase) => {
      stubByNpi(new Set(['1720034424']));
      vi.mocked(deactivationReport.read).mockResolvedValue({ status: 'failed', cause });
      const result = await runToolContract(getProviderTool, {
        npis: hit ? ['1720034424', '1407028269'] : ['1407028269'],
      });
      const evidence = {
        notice: expect.stringContaining(phrase),
        notFound: [{ npi: '1407028269' }],
      };
      expect(result.structuredContent).toMatchObject(
        hit
          ? { ...evidence, errored: [], totalCount: 1 }
          : { error: { data: { ...evidence, reason: 'none_found' } } },
      );
      const rendered = textOf(result.content);
      expect(rendered).toContain(phrase);
      if (cause !== 'timeout') {
        expect(rendered).not.toMatch(/time budget|timed out/i);
      }
      expect(JSON.stringify(result)).not.toMatch(
        /deactivationReportDate|deactivatedOn|2026-12-14|2026-11-08/,
      );
    },
  );

  it('skips report access for active, invalid, failed and unprocessed NPIs', async () => {
    stubByNpi(new Set(TEN_VALID_NPIS));
    const result = await runToolContract(getProviderTool, {
      npis: [...TEN_VALID_NPIS, '1407028269', '1720034425'],
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 10,
      unprocessed: ['1407028269'],
      invalid: [{ npi: '1720034425' }],
    });
    vi.spyOn(NppesService.prototype, 'getByNumber').mockRejectedValue(
      serviceUnavailable('Registry unavailable'),
    );
    expect((await runToolContract(getProviderTool, { npis: '1407028269' })).isError).toBe(true);
    expect(deactivationReport.read).not.toHaveBeenCalled();
  });

  it('honors cancellation while waiting for CMS', async () => {
    stubByNpi(new Set());
    const controller = new AbortController();
    vi.mocked(deactivationReport.read).mockImplementation(async (signal) => {
      controller.abort();
      signal.throwIfAborted();
      throw new Error('CMS did not receive the caller signal');
    });
    const result = await runToolContract(
      getProviderTool,
      { npis: '1407028269' },
      { context: { signal: controller.signal } },
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(textOf(result.content)).toMatch(/aborted/i);
  });

  it.each([13_000, 14_000])(
    'keeps a registry success after two retries (%i ms per attempt)',
    async (delayMs) => {
      vi.useFakeTimers();
      let attempts = 0;
      vi.stubGlobal(
        'fetch',
        (_url: string, { signal }: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => {
              attempts++;
              resolve(
                attempts < 3
                  ? new Response(null, { status: 503 })
                  : Response.json({ result_count: 1, results: [recordFor('1720034408')] }),
              );
            }, delayMs);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      );
      const pending = runToolContract(getProviderTool, { npis: '1720034408' });
      await vi.advanceTimersByTimeAsync(45_000);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        found: [{ npi: '1720034408' }],
        totalCount: 1,
      });
      expect(textOf(result.content)).toContain('1720034408');
      expect(attempts).toBe(3);
      expect(deactivationReport.read).not.toHaveBeenCalled();
    },
  );

  it('bounds registry retries across a full batch and preserves the timeout', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, { signal }: RequestInit) =>
          new Promise<Response>((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason));
          }),
      ),
    );
    const result = runToolContract(getProviderTool, { npis: TEN_VALID_NPIS });
    await vi.advanceTimersByTimeAsync(65_000);
    expect((await result).structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Timeout,
        message: expect.stringContaining('failed after 4 attempts'),
      },
    });
    expect(deactivationReport.read).not.toHaveBeenCalled();
  });

  it('characterizes confirmed misses separately from operational failures', async () => {
    vi.spyOn(NppesService.prototype, 'getByNumber').mockImplementation(async (npi) => {
      if (npi === '1720034424') return null;
      throw serviceUnavailable('Registry unavailable', {
        reason: 'upstream_probe',
        retryable: true,
      });
    });
    const result = await runToolContract(getProviderTool, { npis: ['1720034424', '1999999984'] });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_probe', retryable: true },
        },
      },
    });
    expect(textOf(result.content)).toContain('Registry unavailable');
  });
  it('decodes a single NPI', async () => {
    stubByNpi(new Set(['1720034424']));
    const input = getProviderTool.input.parse({ npis: '1720034424' });
    const c = ctx();
    const result = await getProviderTool.handler(input, c);
    expect(result.found).toHaveLength(1);
    expect(result.found[0]?.npi).toBe('1720034424');
    expect(result.notFound).toEqual([]);
    expect(getEnrichment(c)).toMatchObject({ totalCount: 1 });
  });

  it('reports partial success: some found, some not', async () => {
    stubByNpi(new Set(['1720034424']));
    const input = getProviderTool.input.parse({ npis: ['1720034424', '1234567893'] });
    const c = ctx();
    const result = await getProviderTool.handler(input, c);
    expect(result.found).toHaveLength(1);
    expect(result.notFound).toHaveLength(1);
    expect(result.notFound[0]?.npi).toBe('1234567893');
    expect(getEnrichment(c).notice).toBeDefined();
  });

  it('throws none_found only when every NPI is a confirmed miss (result_count 0)', async () => {
    stubByNpi(new Set());
    const input = getProviderTool.input.parse({ npis: ['1234567893', '1111111112'] });
    await expect(getProviderTool.handler(input, ctx())).rejects.toMatchObject({
      data: { reason: 'none_found' },
    });
  });

  it('surfaces the real upstream error, not none_found, when every lookup fails (#8)', async () => {
    vi.spyOn(NppesService.prototype, 'getByNumber').mockRejectedValue(
      serviceUnavailable('NPPES registry unavailable — connection refused.'),
    );
    const input = getProviderTool.input.parse({ npis: ['1720034424', '1999999984'] });
    const err = (await Promise.resolve(getProviderTool.handler(input, ctx())).catch(
      (error: unknown) => error,
    )) as McpError;
    // An operational failure must never masquerade as a confirmed miss.
    expect(err?.data?.reason).not.toBe('none_found');
    expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(String(err?.message)).toContain('unavailable');
  });

  it('returns found records and surfaces failed NPIs in errored on a mixed batch (#8)', async () => {
    vi.spyOn(NppesService.prototype, 'getByNumber').mockImplementation(async (npi: string) => {
      if (npi === '1720034424') {
        return {
          npi,
          type: 'individual',
          status: 'active',
          name: 'TEST PROVIDER',
          taxonomies: [],
          addresses: [],
          practiceLocations: [],
          identifiers: [],
          otherNames: [],
          endpoints: [],
        } satisfies ProviderRecord;
      }
      throw serviceUnavailable('NPPES registry timed out.');
    });
    const input = getProviderTool.input.parse({ npis: ['1720034424', '1999999984'] });
    const c = ctx();
    const result = await getProviderTool.handler(input, c);
    expect(result.found).toHaveLength(1);
    expect(result.found[0]?.npi).toBe('1720034424');
    // The failed NPI is surfaced honestly — not silently dropped, not a confirmed miss.
    expect(result.notFound).toEqual([]);
    expect(result.errored).toHaveLength(1);
    expect(result.errored[0]?.npi).toBe('1999999984');
    expect(result.errored[0]?.reason).toContain('timed out');
    expect(getEnrichment(c).notice).toBeDefined();
  });

  it('de-duplicates repeated NPIs', async () => {
    const fetchSpy = vi.fn(async (url: string | URL) => {
      const number = new URL(String(url)).searchParams.get('number') ?? '';
      return new Response(JSON.stringify({ result_count: 1, results: [recordFor(number)] }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const input = getProviderTool.input.parse({ npis: ['1720034424', '1720034424'] });
    const result = await getProviderTool.handler(input, ctx());
    expect(result.found).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects a malformed NPI at the schema boundary (before any call)', () => {
    expect(() => getProviderTool.input.parse({ npis: '123' })).toThrow();
    expect(() => getProviderTool.input.parse({ npis: ['1720034424', 'abc'] })).toThrow();
  });

  it('deduplicates eleven raw copies before limiting lookups', async () => {
    const fetchSpy = stubRaw({ '1720034424': recordFor('1720034424') });
    const result = await runToolContract(getProviderTool, { npis: Array(11).fill('1720034424') });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ found: [{ npi: '1720034424' }] });
    expect(result.structuredContent).not.toHaveProperty('unprocessed');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('partitions invalid NPIs before limiting ten distinct valid lookups', async () => {
    const fetchSpy = stubRaw(Object.fromEntries(TEN_VALID_NPIS.map((n) => [n, recordFor(n)])));
    const result = await runToolContract(getProviderTool, {
      npis: ['1720034425', ...TEN_VALID_NPIS, '1548603301', '1234567893', '1720034423'],
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      found: expect.any(Array),
      invalid: [{ npi: '1720034425' }, { npi: '1720034423' }],
      unprocessed: ['1548603301', '1234567893'],
    });
    expect(requestedNpis(fetchSpy)).toEqual(TEN_VALID_NPIS);
    const text = textOf(result.content);
    for (const npi of ['1548603301', '1234567893', '1720034425', '1720034423'])
      expect(text).toContain(npi);
    expect(text).toContain('Unprocessed');
  });

  it('keeps invalid and unprocessed identifiers on both none_found error surfaces', async () => {
    const fetchSpy = stubRaw(Object.fromEntries(TEN_VALID_NPIS.map((n) => [n, null])));
    const result = await runToolContract(getProviderTool, {
      npis: [...TEN_VALID_NPIS, '1548603301', '1720034425'],
    });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'none_found',
            invalid: [{ npi: '1720034425' }],
            unprocessed: ['1548603301'],
            recovery: { hint: expect.any(String) },
          },
        },
      },
    });
    expect(textOf(result.content)).toContain('1548603301');
    expect(textOf(result.content)).toContain('1720034425');
    expect(requestedNpis(fetchSpy)).toEqual(TEN_VALID_NPIS);
  });

  it('preserves upstream classification, recovery and cause with invalids and overflow', async () => {
    const failure = serviceUnavailable('Registry unavailable', {
      reason: 'upstream_probe',
      retryable: true,
      recovery: { hint: 'Retry the registry later.' },
    });
    const lookup = vi
      .spyOn(NppesService.prototype, 'getByNumber')
      .mockImplementation(async (npi) => {
        if (npi === TEN_VALID_NPIS[0]) throw failure;
        return null;
      });
    const input = { npis: [...TEN_VALID_NPIS, '1548603301', '1720034425'] };
    const caught = await Promise.resolve(
      getProviderTool.handler(getProviderTool.input.parse(input), ctx()),
    ).catch((error: unknown) => error);
    expect(caught).toMatchObject({
      code: failure.code,
      cause: failure,
      data: {
        reason: 'upstream_probe',
        retryable: true,
        recovery: failure.data?.recovery,
        invalid: [{ npi: '1720034425' }],
        unprocessed: ['1548603301'],
      },
    });
    const result = await runToolContract(getProviderTool, input);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: failure.code,
          data: { reason: 'upstream_probe', retryable: true, recovery: failure.data?.recovery },
        },
      },
    });
    for (const value of [
      'Registry unavailable',
      '1720034425',
      '1548603301',
      'Retry the registry later.',
    ])
      expect(textOf(result.content)).toContain(value);
    expect(lookup).toHaveBeenCalledTimes(20);
  });

  it('retains every partial-success partition alongside the unprocessed remainder', async () => {
    vi.spyOn(NppesService.prototype, 'getByNumber').mockImplementation(async (npi) => {
      if (npi === TEN_VALID_NPIS[0]) throw serviceUnavailable('Unavailable');
      if (npi === TEN_VALID_NPIS[1]) return null;
      return {
        npi,
        type: 'individual',
        status: 'active',
        name: 'TEST',
        taxonomies: [],
        addresses: [],
        practiceLocations: [],
        identifiers: [],
        otherNames: [],
        endpoints: [],
      };
    });
    const result = await runToolContract(getProviderTool, {
      npis: [...TEN_VALID_NPIS, '1548603301', '1720034425'],
    });
    expect(result.structuredContent).toMatchObject({
      found: expect.any(Array),
      notFound: [{ npi: TEN_VALID_NPIS[1] }],
      errored: [{ npi: TEN_VALID_NPIS[0] }],
      invalid: [{ npi: '1720034425' }],
      unprocessed: ['1548603301'],
    });
    const text = textOf(result.content);
    for (const value of [...TEN_VALID_NPIS, '1548603301', '1720034425', 'Attempted 10'])
      expect(text).toContain(value);
  });

  it('enforces raw-entry boundaries and restores the ten-entry opt-out schema', () => {
    expect(getProviderTool.input.safeParse({ npis: Array(100).fill('1720034424') }).success).toBe(
      true,
    );
    for (const npis of [[], Array(101).fill('1720034424'), ['bad']])
      expect(getProviderTool.input.safeParse({ npis }).success).toBe(false);
    const strict = createGetProviderTool(false);
    expect(strict.input.safeParse({ npis: Array(10).fill('1720034424') }).success).toBe(true);
    expect(strict.input.safeParse({ npis: Array(11).fill('1720034424') }).success).toBe(false);
  });

  it('logs only actual valid overflow using distinct-valid and attempted counts', async () => {
    stubRaw(Object.fromEntries(TEN_VALID_NPIS.map((npi) => [npi, recordFor(npi)])));
    const overflow = ctx();
    const overflowLog = vi.spyOn(overflow.log, 'notice');
    await getProviderTool.handler(
      getProviderTool.input.parse({
        npis: ['1720034425', ...TEN_VALID_NPIS, '1548603301', '1548603301'],
      }),
      overflow,
    );
    expect(overflowLog).toHaveBeenCalledExactlyOnceWith('Tool limit clamped.', {
      tool: 'npi_get_provider',
      requested: 11,
      applied: 10,
    });
    for (const npis of [
      Array(11).fill(TEN_VALID_NPIS[0]),
      [...TEN_VALID_NPIS, '1720034425', '1720034423'],
    ]) {
      const context = ctx();
      const notice = vi.spyOn(context.log, 'notice');
      await getProviderTool.handler(getProviderTool.input.parse({ npis }), context);
      expect(notice).not.toHaveBeenCalled();
    }
  });

  it('format: renders the full record, new fields, and not-found/errored sections', () => {
    const blocks = getProviderTool.format!({
      found: [
        {
          npi: '1972944437',
          type: 'individual',
          status: 'active',
          name: 'KATHERINE SMITH',
          createdEpoch: 1373654494000,
          lastUpdatedEpoch: 1767735851000,
          taxonomies: [{ code: '207R00000X', description: 'Internal Medicine', primary: true }],
          addresses: [{ purpose: 'LOCATION', city: 'Seattle', state: 'WA' }],
          practiceLocations: [],
          practiceLocationsPage: { total: 0, skip: 0 },
          identifiers: [],
          otherNames: [
            { type: 'Former Name', firstName: 'KATHERINE', middleName: 'ANN', lastName: 'SMITH' },
          ],
          endpoints: [
            {
              endpoint: 'katherine@example.com',
              endpointType: 'DIRECT',
              useDescription: 'Health Information Exchange (HIE)',
              affiliationName: 'FAMILY PRACTICE CENTER, PC',
              addressType: 'DOM',
              line1: '225 N Front St',
              city: 'Steelton',
              state: 'PA',
              postalCode: '171132240',
              countryName: 'United States',
            },
          ],
        },
        {
          npi: '1111111112',
          type: 'organization',
          status: 'active',
          name: 'MINIMAL CLINIC',
          authorizedOfficial: {},
          taxonomies: [],
          addresses: [],
          practiceLocations: [],
          practiceLocationsPage: { total: 0, skip: 0 },
          identifiers: [],
          otherNames: [],
          endpoints: [],
        },
      ],
      notFound: [{ npi: '1234567893', reason: 'No record in the NPPES registry for this NPI.' }],
      errored: [
        { npi: '1999999984', reason: 'NPPES registry unavailable (failed after 4 attempts)' },
      ],
      invalid: [],
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('1972944437');
    expect(text).toContain('Internal Medicine');
    // #9 new fields render (format-parity)
    expect(text).toContain('1373654494000'); // createdEpoch
    expect(text).toContain('ANN'); // other-name middle name
    expect(text).toContain('Health Information Exchange (HIE)'); // endpoint useDescription
    expect(text).toContain('225 N Front St'); // endpoint address line1
    expect(text).toContain('FAMILY PRACTICE CENTER, PC'); // endpoint affiliationName
    // Confirmed-miss partition
    expect(text).toContain('Not found');
    expect(text).toContain('1234567893');
    // #8 errored partition renders, distinct from not-found
    expect(text).toContain('Errored');
    expect(text).toContain('1999999984');
  });

  it('format: renders organization identity and every populated professional record section', () => {
    const blocks = getProviderTool.format!({
      found: [
        {
          npi: '1234567893',
          type: 'organization',
          status: 'active',
          name: 'EXAMPLE HEALTH SYSTEM',
          organizationName: 'EXAMPLE HEALTH SYSTEM LLC',
          soleProprietor: 'NO',
          organizationalSubpart: 'YES',
          enumerationDate: '2006-05-23',
          lastUpdated: '2026-01-01',
          certificationDate: '2026-01-02',
          authorizedOfficial: {
            namePrefix: 'Dr.',
            firstName: 'ALEX',
            middleName: 'Q',
            lastName: 'ADMIN',
            nameSuffix: 'Jr.',
            credential: 'MD',
            title: 'DIRECTOR',
            telephoneNumber: '206-555-0100',
          },
          taxonomies: [
            {
              code: '193200000X',
              description: 'Multi-Specialty',
              primary: false,
              license: 'ORG-123',
              state: 'WA',
              taxonomyGroup: '193200000X MULTI-SPECIALTY GROUP',
            },
          ],
          addresses: [
            {
              purpose: 'LOCATION',
              addressType: 'DOM',
              line1: '500 CLINIC AVE',
              line2: 'SUITE 200',
              city: 'SEATTLE',
              state: 'WA',
              postalCode: '98102',
              countryCode: 'US',
              countryName: 'United States',
              telephoneNumber: '206-555-0101',
              faxNumber: '206-555-0102',
            },
          ],
          practiceLocations: [
            {
              purpose: 'LOCATION',
              line1: '600 SATELLITE WAY',
              city: 'BELLEVUE',
              state: 'WA',
            },
          ],
          practiceLocationsPage: { total: 1, skip: 0 },
          identifiers: [
            {
              code: '05',
              description: 'MEDICAID',
              identifier: 'WA-999',
              issuer: 'Washington HCA',
              state: 'WA',
            },
          ],
          otherNames: [
            {
              type: 'Former Legal Business Name',
              organizationName: 'EXAMPLE CLINIC',
              credential: 'DBA',
            },
          ],
          endpoints: [
            {
              endpoint: 'https://example.test/fhir',
              endpointType: 'FHIR',
              endpointTypeDescription: 'FHIR URL',
              use: 'HIE',
              useDescription: 'Health Information Exchange',
              contentType: 'FHIR',
              contentTypeDescription: 'FHIR R4',
              affiliation: 'Y',
              affiliationName: 'EXAMPLE HEALTH SYSTEM',
              addressType: 'DOM',
              line1: '500 CLINIC AVE',
              city: 'SEATTLE',
              state: 'WA',
              postalCode: '98102',
              countryCode: 'US',
              countryName: 'United States',
            },
          ],
        },
      ],
      notFound: [],
      errored: [],
      invalid: [],
    });
    const text = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    for (const expected of [
      'EXAMPLE HEALTH SYSTEM LLC',
      'Dr. ALEX Q ADMIN Jr.',
      'ORG-123',
      'SUITE 200',
      'Washington HCA',
      'EXAMPLE CLINIC',
      'FHIR R4',
      'United States',
    ]) {
      expect(text).toContain(expected);
    }
  });

  it('returns the reported parent on both surfaces, following its own field (#79)', async () => {
    // Live basic fields (2026-12-28): the flag predicts the parent for neither of the last two.
    const organizations = {
      '1043229594': {
        organization_name: 'BECKLEY TREATMENT CENTER, LLC',
        organizational_subpart: 'YES',
        parent_organization_legal_business_name: 'ACADIA HEALTHCARE COMPANY, INC.',
      },
      '1922504364': {
        organization_name: "ST LUKE'S MEDICAL GROUP OF LOUISIANA, LLC",
        organizational_subpart: 'NO',
        parent_organization_legal_business_name: 'WOODLAKE MANAGEMENT, LLC',
      },
      '1093985699': { organization_name: 'OXYOASIS, LLC', organizational_subpart: 'YES' },
    };
    stubRaw({
      ...Object.fromEntries(
        Object.entries(organizations).map(([number, basic]) => [
          number,
          { number, enumeration_type: 'NPI-2', basic: { ...basic, status: 'A' } },
        ]),
      ),
      '1720034424': recordFor('1720034424'),
    });
    const result = await runToolContract(getProviderTool, {
      npis: [...Object.keys(organizations), '1720034424'],
    });
    const { found } = result.structuredContent as unknown as {
      found: { npi: string; parentOrganizationLegalBusinessName?: string }[];
    };
    expect(
      Object.fromEntries(found.map((r) => [r.npi, r.parentOrganizationLegalBusinessName])),
    ).toEqual({
      '1043229594': 'ACADIA HEALTHCARE COMPANY, INC.',
      '1922504364': 'WOODLAKE MANAGEMENT, LLC',
      '1093985699': undefined,
      '1720034424': undefined,
    });
    const text = textOf(result.content);
    expect(text).toContain(
      '**Organizational subpart:** YES\n**Parent organization:** ACADIA HEALTHCARE COMPANY, INC.',
    );
    expect(text).toContain(
      '**Organizational subpart:** NO\n**Parent organization:** WOODLAKE MANAGEMENT, LLC',
    );
    expect(text.match(/\*\*Parent organization:\*\*/g)).toHaveLength(2);
  });

  it('retains secondary locations without a purpose and organization mailing data', async () => {
    stubRaw({
      '1720034424': {
        ...recordFor('1720034424'),
        practiceLocations: [{ address_1: '600 SATELLITE WAY' }],
      },
      '1234567893': {
        number: '1234567893',
        enumeration_type: 'NPI-2',
        basic: { organization_name: 'TEST CLINIC', status: 'A' },
        practiceLocations: [{ ...MAILING, address_1: 'PO BOX 100' }],
      },
    });
    const result = await runToolContract(getProviderTool, { npis: ['1720034424', '1234567893'] });
    expect(result.structuredContent).toMatchObject({
      found: [
        { practiceLocations: [{ line1: '600 SATELLITE WAY' }] },
        { practiceLocations: [{ purpose: 'MAILING', line1: 'PO BOX 100' }] },
      ],
    });
    for (const value of ['600 SATELLITE WAY', 'PO BOX 100'])
      expect(textOf(result.content)).toContain(value);
  });

  it('withholds an explicit secondary mailing address for an individual', async () => {
    stubRaw({
      '1720034424': {
        ...recordFor('1720034424'),
        practiceLocations: [{ ...MAILING, address_purpose: ' mailing ' }, LOCATION],
      },
    });
    const result = await runToolContract(getProviderTool, { npis: '1720034424' });
    expect(result.structuredContent).toMatchObject({
      found: [{ practiceLocations: [{ line1: '500 CLINIC AVE' }] }],
    });
    expect(textOf(result.content)).toContain('500 CLINIC AVE');
    for (const value of ['PRIVATE HOME LANE', '206-555-0101', '981010000']) {
      expect(JSON.stringify(result.structuredContent)).not.toContain(value);
      expect(textOf(result.content)).not.toContain(value);
    }
  });

  it('keeps an organization MAILING row in structuredContent and the rendered text (#14)', async () => {
    stubRaw({
      '1234567893': {
        number: '1234567893',
        enumeration_type: 'NPI-2',
        basic: { organization_name: 'EXAMPLE HEALTH SYSTEM', status: 'A' },
        addresses: [
          { ...MAILING, address_1: 'PO BOX 100' },
          { ...LOCATION, address_1: '800 HOSPITAL DRIVE' },
        ],
      },
    });
    const result = await getProviderTool.handler(
      getProviderTool.input.parse({ npis: '1234567893' }),
      ctx(),
    );
    expect(result.found[0]?.addresses.map((a) => a.purpose)).toEqual(['MAILING', 'LOCATION']);
    const text = textOf(getProviderTool.format!(result));
    expect(text).toContain('- MAILING: PO BOX 100, SEATTLE WA 981010000 — tel 206-555-0101');
    expect(text).toContain('- LOCATION: 800 HOSPITAL DRIVE');
  });

  it('withholds an individual MAILING row from structuredContent and the rendered text (#14)', async () => {
    stubRaw({
      '1720034424': {
        number: '1720034424',
        enumeration_type: 'NPI-1',
        basic: { first_name: 'CASEY', last_name: 'CLINICIAN', status: 'A' },
        addresses: [MAILING, LOCATION],
        practiceLocations: [{ address_purpose: 'LOCATION', address_1: '600 SATELLITE WAY' }],
      },
    });
    const result = await getProviderTool.handler(
      getProviderTool.input.parse({ npis: '1720034424' }),
      ctx(),
    );
    const record = result.found[0];
    expect(record?.addresses).toEqual([
      {
        purpose: 'LOCATION',
        line1: '500 CLINIC AVE',
        city: 'SEATTLE',
        state: 'WA',
        postalCode: '981020000',
        telephoneNumber: '206-555-0102',
      },
    ]);
    expect(record?.practiceLocations).toEqual([
      { purpose: 'LOCATION', line1: '600 SATELLITE WAY' },
    ]);
    const text = textOf(getProviderTool.format!(result));
    for (const leaked of ['MAILING', 'PRIVATE HOME LANE', '206-555-0101', '981010000']) {
      expect(text).not.toContain(leaked);
      expect(JSON.stringify(result)).not.toContain(leaked);
    }
    expect(text).toContain('- LOCATION: 500 CLINIC AVE, SEATTLE WA 981020000 — tel 206-555-0102');
    expect(text).toContain('600 SATELLITE WAY');
  });

  it('carries endpoint descriptions and line2 to structuredContent and the rendered text (#9)', async () => {
    stubRaw({
      '1790935419': {
        number: '1790935419',
        enumeration_type: 'NPI-2',
        basic: { organization_name: 'EXAMPLE HIE MEMBER', status: 'A' },
        endpoints: [
          {
            endpoint: 'https://carequality.example/fhir',
            endpointType: 'FHIR',
            endpointDescription: 'Carequality',
            contentType: 'OTHER',
            contentTypeDescription: 'Other',
            contentOtherDescription: 'C-CDA',
            address_1: '1 MAIN ST',
            address_2: 'Anesthesia',
            city: 'SEATTLE',
          },
          {
            endpoint: 'esmd@example.test',
            endpointType: 'DIRECT',
            use: 'OTHER',
            useDescription: 'Other',
            useOtherDescription: 'CMS esMD eMDR',
            endpointDescription: '',
          },
        ],
      },
    });
    const result = await getProviderTool.handler(
      getProviderTool.input.parse({ npis: '1790935419' }),
      ctx(),
    );
    const [first, second] = result.found[0]?.endpoints ?? [];
    expect(first).toMatchObject({
      endpointDescription: 'Carequality',
      contentOtherDescription: 'C-CDA',
      line1: '1 MAIN ST',
      line2: 'Anesthesia',
    });
    expect(first).not.toHaveProperty('useOtherDescription');
    expect(second).toMatchObject({ use: 'OTHER', useOtherDescription: 'CMS esMD eMDR' });
    expect(second).not.toHaveProperty('endpointDescription');
    expect(second).not.toHaveProperty('line2');
    const text = textOf(getProviderTool.format!(result));
    for (const expected of ['Carequality', 'C-CDA', 'Anesthesia', 'CMS esMD eMDR']) {
      expect(text).toContain(expected);
    }
    expect(text).toContain('1 MAIN ST, Anesthesia, SEATTLE');
  });

  it('reports a check-digit failure in invalid and resolves the rest without looking it up (#13)', async () => {
    const fetchSpy = stubRaw({ '1720034424': recordFor('1720034424') });
    const c = ctx();
    const result = await getProviderTool.handler(
      getProviderTool.input.parse({ npis: ['1720034424', '1720034425'] }),
      c,
    );
    expect(result.found.map((r) => r.npi)).toEqual(['1720034424']);
    expect(result.invalid).toEqual([
      { npi: '1720034425', reason: expect.stringMatching(/check digit/i) },
    ]);
    expect(result.notFound).toEqual([]);
    expect(result.errored).toEqual([]);
    expect(requestedNpis(fetchSpy)).toEqual(['1720034424']);
    expect(getEnrichment(c).notice).toMatch(/1 of 2 NPI\(s\) failed the NPI check digit/);
    expect(getEnrichment(c).notice).not.toMatch(/deactivated/);
    const text = textOf(getProviderTool.format!(result));
    expect(text).toMatch(/## Invalid/);
    expect(text).toContain('**1720034425**');
  });

  it.each([
    ['a single invalid NPI', '1720034425'],
    ['an all-invalid batch', ['1720034425', '1720034423']],
  ])('throws invalid_npi_format without any lookup for %s (#13)', async (_label, npis) => {
    const fetchSpy = stubRaw({});
    // runToolContract applies the declared-recovery fill the production factory does.
    const result = await runToolContract(getProviderTool, { npis });
    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: {
        code: number;
        message: string;
        data: { reason: string; recovery?: { hint: string } };
      };
    };
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_npi_format',
        recovery: { hint: expect.stringMatching(/check digit/i) },
      },
    });
    expect(error.message).toContain('1720034425');
    const distinct = [...new Set(Array.isArray(npis) ? npis : [npis])];
    expect(error).toMatchObject({ data: { invalid: distinct.map((npi) => ({ npi })) } });
    for (const npi of distinct) expect(textOf(result.content)).toContain(npi);
    expect(error.data).not.toHaveProperty('unprocessed');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws none_found, naming the invalid NPIs, when the rest are confirmed misses (#13)', async () => {
    const fetchSpy = stubRaw({ '1234567893': null });
    const err = (await Promise.resolve(
      getProviderTool.handler(
        getProviderTool.input.parse({ npis: ['1720034425', '1234567893'] }),
        ctx(),
      ),
    ).catch((error: unknown) => error)) as McpError;
    expect(err).toMatchObject({ code: JsonRpcErrorCode.NotFound, data: { reason: 'none_found' } });
    expect(err.message).toContain('1720034425');
    expect(requestedNpis(fetchSpy)).toEqual(['1234567893']);
  });

  it('keeps a check-digit-valid NPI with no record in notFound (#13)', async () => {
    stubRaw({ '1720034424': recordFor('1720034424'), '1234567893': null });
    const result = await getProviderTool.handler(
      getProviderTool.input.parse({ npis: ['1720034424', '1234567893'] }),
      ctx(),
    );
    expect(result.notFound.map((n) => n.npi)).toEqual(['1234567893']);
    expect(result.invalid).toEqual([]);
  });

  it('resolves a full 10-NPI batch, and skips only the invalid member of a capped batch (#13)', async () => {
    const fetchSpy = stubRaw(Object.fromEntries(TEN_VALID_NPIS.map((n) => [n, recordFor(n)])));
    const full = await getProviderTool.handler(
      getProviderTool.input.parse({ npis: TEN_VALID_NPIS }),
      ctx(),
    );
    expect(full.found).toHaveLength(10);
    expect(full.invalid).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(10);

    fetchSpy.mockClear();
    const withTypo = [...TEN_VALID_NPIS.slice(0, 9), '1720034425'];
    const partial = await getProviderTool.handler(
      getProviderTool.input.parse({ npis: withTypo }),
      ctx(),
    );
    expect(partial.found).toHaveLength(9);
    expect(partial.invalid.map((i) => i.npi)).toEqual(['1720034425']);
    expect(requestedNpis(fetchSpy)).not.toContain('1720034425');
    expect(fetchSpy).toHaveBeenCalledTimes(9);
  });

  it('format: renders invalid rows alongside found records (#13)', () => {
    const text = textOf(
      getProviderTool.format!({
        found: [],
        notFound: [],
        errored: [],
        invalid: [{ npi: '1720034425', reason: 'Fails the NPI check digit.' }],
      }),
    );
    expect(text).toContain('**1720034425**: Fails the NPI check digit.');
  });

  describe('malformed registry bodies (#15)', () => {
    /** Settle a handler call whose retry backoff is driven by fake timers. */
    async function settle<T>(run: () => Promise<T> | T) {
      vi.useFakeTimers();
      const outcome = Promise.resolve(run()).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await vi.runAllTimersAsync();
      return outcome;
    }

    const MALFORMED = {
      number: '1999999984',
      enumeration_type: 'NPI-1',
      basic: { last_name: 'X' },
    };

    it('lands a malformed lookup in errored, never notFound', async () => {
      stubRaw({ '1720034424': recordFor('1720034424'), '1999999984': MALFORMED });
      const outcome = await settle(() =>
        getProviderTool.handler(
          getProviderTool.input.parse({ npis: ['1720034424', '1999999984'] }),
          ctx(),
        ),
      );
      const result = (outcome as { value: Awaited<ReturnType<typeof getProviderTool.handler>> })
        .value;
      expect(result.found.map((r) => r.npi)).toEqual(['1720034424']);
      expect(result.notFound).toEqual([]);
      expect(result.errored).toEqual([
        { npi: '1999999984', reason: expect.stringMatching(/malformed/i) },
      ]);
    });

    it('propagates the upstream error for an all-malformed batch, not none_found', async () => {
      stubRaw({ '1999999984': MALFORMED });
      const outcome = await settle(() =>
        getProviderTool.handler(getProviderTool.input.parse({ npis: '1999999984' }), ctx()),
      );
      expect(outcome).toMatchObject({
        error: { code: JsonRpcErrorCode.ServiceUnavailable },
      });
      expect((outcome as { error: McpError }).error.data?.reason).not.toBe('none_found');
    });
  });
});

// ── #43: taxonomy descriptions the registry serves blank ─────────────────────
// https://github.com/cyanheads/npi-providers-mcp-server/issues/43

describe('getProviderTool taxonomy descriptions the registry leaves blank (#43)', () => {
  const NPI = '1073637286';

  /** Look `NPI` up through the public contract with one primary taxonomy; return both surfaces. */
  async function decodeTaxonomy(code: string, desc: string | null) {
    stubRaw({
      [NPI]: {
        number: NPI,
        enumeration_type: 'NPI-1',
        basic: { first_name: 'VASCULAR', last_name: 'SURGEON', status: 'A' },
        taxonomies: [{ code, desc, primary: true, license: 'MD61452023', state: 'WA' }],
      },
    });
    const result = await runToolContract(getProviderTool, { npis: NPI });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as { found: ProviderRecord[] };
    return {
      taxonomy: structured.found[0]?.taxonomies[0],
      text: result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
    };
  }

  it('decodes a null-desc taxonomy from NUCC on both surfaces, naming the source', async () => {
    const { taxonomy, text } = await decodeTaxonomy('2086S0129X', null);
    expect(taxonomy).toEqual({
      code: '2086S0129X',
      description: 'Surgery, Vascular Surgery',
      descriptionSource: 'nucc',
      primary: true,
      license: 'MD61452023',
      state: 'WA',
    });
    expect(text).toContain(
      '- Surgery, Vascular Surgery (2086S0129X) — primary, description from NUCC, license MD61452023, state WA',
    );
  });

  it('renders a registry-served description unmarked (characterization)', async () => {
    const { taxonomy, text } = await decodeTaxonomy('208600000X', 'Surgery');
    expect(taxonomy).toEqual({
      code: '208600000X',
      description: 'Surgery',
      primary: true,
      license: 'MD61452023',
      state: 'WA',
    });
    expect(text).toContain('- Surgery (208600000X) — primary, license MD61452023, state WA');
    expect(text).not.toContain('description from NUCC');
  });

  it('reads Unknown for a blank code the bundled set lacks (characterization)', async () => {
    const { taxonomy, text } = await decodeTaxonomy('207RX9999X', null);
    expect(taxonomy).toEqual({
      code: '207RX9999X',
      primary: true,
      license: 'MD61452023',
      state: 'WA',
    });
    expect(text).toContain('- Unknown (207RX9999X) — primary, license MD61452023, state WA');
  });
});

// ── #82: the bundled NUCC release ────────────────────────────────────────────
// https://github.com/cyanheads/npi-providers-mcp-server/issues/82

describe('getProviderTool NUCC release (#82)', () => {
  const LINE = '**NUCC release:** 26.1 (published 2026-07)';
  /** The registry serves no description for 2086S0129X, so its text comes from the bundled set. */
  const VASCULAR = { code: '2086S0129X', desc: null, primary: false };
  const SURGERY = { code: '208600000X', desc: 'Surgery', primary: true };
  const UNKNOWN = { code: '207RX9999X', desc: null, primary: true };
  const record = (npi: string, taxonomies: unknown[]) => ({ ...recordFor(npi), taxonomies });

  it.each([
    ['one of two records', { '1720034424': [SURGERY, VASCULAR], '1053388736': [SURGERY] }, true],
    ['both records', { '1720034424': [VASCULAR], '1053388736': [SURGERY, VASCULAR] }, true],
    ['no record', { '1720034424': [SURGERY], '1053388736': [] }, false],
    ['no record, one code being unknown to NUCC', { '1720034424': [UNKNOWN] }, false],
  ])(
    'with NUCC text on %s, names the release at the root once or not at all',
    async (_, byNpi, present) => {
      stubRaw(
        Object.fromEntries(Object.entries(byNpi).map(([npi, taxes]) => [npi, record(npi, taxes)])),
      );
      const result = await runToolContract(getProviderTool, { npis: Object.keys(byNpi) });
      expect(result.isError).not.toBe(true);
      const structured = result.structuredContent as { found: unknown[]; nuccRelease?: unknown };
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(structured.found).toHaveLength(Object.keys(byNpi).length);
      expect(structured.nuccRelease).toEqual(
        present ? { version: '26.1', published: '2026-07' } : undefined,
      );
      expect(JSON.stringify(structured).split('nuccRelease')).toHaveLength(present ? 2 : 1);
      expect(text.split('\n').filter((line) => line === LINE)).toHaveLength(present ? 1 : 0);
      expect(text.split('NUCC release')).toHaveLength(present ? 2 : 1);
    },
  );

  it('a result with no found record names no release', async () => {
    stubRaw({ '1407028269': null });
    const result = await runToolContract(getProviderTool, { npis: '1407028269' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ found: [] });
    expect(result.structuredContent).not.toHaveProperty('nuccRelease');
  });
});

// ── #55: registry text in content[] reads back as CommonMark ─────────────────
// https://github.com/cyanheads/npi-providers-mcp-server/issues/55

type GetOutput = z.infer<typeof getProviderTool.output>;

const renderGet = (output: GetOutput) => textOf(getProviderTool.format!(output));

describe('getProviderTool content[] Markdown read-back (#55)', () => {
  /**
   * Look `raw` up through the public contract; return the output structuredContent
   * carries (enrichment aside) and the format() block content[] carries for it.
   */
  async function lookUp(raw: { number: string } & Record<string, unknown>) {
    stubRaw({ [raw.number]: raw });
    const result = await runToolContract(getProviderTool, { npis: raw.number });
    expect(result.isError).not.toBe(true);
    const {
      totalCount: _total,
      notice: _notice,
      ...output
    } = result.structuredContent as GetOutput & {
      notice?: string;
      totalCount?: number;
    };
    const [rendered] = result.content;
    expect(rendered).toEqual(getProviderTool.format!(output)[0]);
    return { output, text: rendered?.type === 'text' ? rendered.text : '' };
  }

  const organization = (basic: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    number: '1234567893',
    enumeration_type: 'NPI-2',
    basic: { status: 'A', ...basic },
    ...extra,
  });

  it('reads back Markdown in an organization name, and an identifier code with no description', async () => {
    const { output, text } = await lookUp(
      organization(
        { organization_name: 'A*B*C [X](y) _Z_' },
        { identifiers: [{ code: '05', identifier: '123456789' }] },
      ),
    );
    // structuredContent carries the registry's text as served.
    expect(output.found[0]?.organizationName).toBe('A*B*C [X](y) _Z_');
    expect(output.found[0]?.identifiers).toEqual([{ identifier: '123456789', code: '05' }]);
    for (const preset of PRESETS) {
      const lines = readLines(text, preset);
      expect(lines).toContain('A*B*C [X](y) _Z_');
      expect(lines).toContain('⟨strong⟩Organization:⟨/strong⟩ A*B*C [X](y) _Z_');
      expect(lines).toContain('(05): 123456789');
    }
    expectReadsBack(getProviderTool.output, output, renderGet);
  });

  it('opens no ordered list when a value ends in a line of digits before an authored )', async () => {
    const { output, text } = await lookUp({
      number: '1720034424',
      enumeration_type: 'NPI-1',
      basic: { first_name: 'JANE', last_name: 'DOE', status: 'A' },
      other_names: [{ type: 'x\n1', first_name: 'JANE', last_name: 'ROE' }],
    });
    expect(output.found[0]?.otherNames).toEqual([
      { type: 'x\n1', firstName: 'JANE', lastName: 'ROE' },
    ]);
    for (const preset of PRESETS) {
      expect(blockTypes(text, preset)).not.toContain('ordered_list_open');
      expect(readLines(text, preset)).toContain('JANE ROE (x\n1)');
    }
    expectReadsBack(getProviderTool.output, output, renderGet);
  });

  it('reads &amp; back as written, not as an entity', async () => {
    const { output, text } = await lookUp(organization({ organization_name: 'AT&amp;T' }));
    expect(output.found[0]?.organizationName).toBe('AT&amp;T');
    for (const preset of PRESETS) {
      expect(readLines(text, preset)).toContain('⟨strong⟩Organization:⟨/strong⟩ AT&amp;T');
    }
  });

  it('collapses a line-broken name to one heading line and keeps the break elsewhere', async () => {
    const { output, text } = await lookUp(organization({ organization_name: 'ACME\nHEALTH' }));
    expect(output.found[0]?.name).toBe('ACME\nHEALTH');
    for (const preset of PRESETS) {
      const headings = readMarkdown(text, preset).filter((n) => n.kind === 'text' && n.heading);
      expect(headings).toEqual([{ kind: 'text', text: 'ACME HEALTH', heading: true }]);
      expect(readLines(text, preset)).toContain('⟨strong⟩Organization:⟨/strong⟩ ACME\nHEALTH');
    }
    expectReadsBack(getProviderTool.output, output, renderGet);
  });

  it('leaves a value with no Markdown-active character unchanged, with no added backslash', async () => {
    const { text } = await lookUp({
      number: '1720034424',
      enumeration_type: 'NPI-1',
      basic: { first_name: 'JANE', last_name: 'DOE', credential: 'MD', status: 'A' },
      taxonomies: [{ code: '207R00000X', desc: 'Internal Medicine', primary: true }],
      other_names: [{ type: 'snake_case', first_name: 'JANE', last_name: 'ROE' }],
      endpoints: [{ endpoint: 'jane_doe@direct.example.org', endpointType: 'DIRECT' }],
    });
    for (const literal of [
      '## JANE DOE, MD',
      '**NPI:** 1720034424 |',
      '- Internal Medicine (207R00000X) — primary',
      '- JANE ROE (snake_case)',
      '- jane_doe@direct.example.org — DIRECT',
    ]) {
      expect(text).toContain(literal);
    }
    expect(text).not.toContain('\\');
  });

  it('reads back upstream error text in an errored reason', async () => {
    const message = '*Registry* <b>down</b>\n- retry [later](x)';
    vi.spyOn(NppesService.prototype, 'getByNumber').mockImplementation(async (npi) => {
      if (npi === '1720034424') throw serviceUnavailable(message);
      return {
        npi,
        type: 'organization',
        status: 'active',
        name: 'EXAMPLE CLINIC',
        taxonomies: [],
        addresses: [],
        practiceLocations: [],
        identifiers: [],
        otherNames: [],
        endpoints: [],
      };
    });
    const result = await getProviderTool.handler(
      getProviderTool.input.parse({ npis: ['1720034424', '1234567893'] }),
      ctx(),
    );
    expect(result.errored).toEqual([{ npi: '1720034424', reason: message }]);
    const text = renderGet(result);
    for (const preset of PRESETS) {
      expect(readLines(text, preset)).toContain(`⟨strong⟩1720034424⟨/strong⟩: ${message}`);
    }
    expectReadsBack(getProviderTool.output, result, renderGet);
  });
});

// ── #81: weekly CMS files checked on top of the monthly deactivation report ──
// https://github.com/cyanheads/npi-providers-mcp-server/issues/81

describe('getProviderTool weekly deactivations (#81)', () => {
  const FILES = 'https://download.cms.gov/nppes/';
  const REPORT = 'NPPES_Deactivated_NPI_Report_121426_V2.zip';
  const W51 = 'NPPES_Data_Dissemination_121426_122026_Weekly_V2.zip';
  const W52 = 'NPPES_Data_Dissemination_122126_122726_Weekly_V2.zip';
  const archives: Record<string, Buffer> = {
    [REPORT]: monthlyArchive([
      ['1407028269', '11/08/2026'],
      ['1659123131', '12/14/2026'],
      ['1285439166', '02/19/2025'],
      ['1588497796', '08/28/2026'],
    ]),
    [W51]: weeklyArchive('20261214-20261220', nppesFixture('npidata_pfile_20261214-20261220.csv')),
    [W52]: weeklyArchive('20261221-20261227', nppesFixture('npidata_pfile_20261221-20261227.csv')),
  };

  /**
   * Serve the registry, where only `known` has a record, and the CMS files but `absent`, through a
   * report cache of the test's own. Returns the CMS files requested, in order.
   */
  function serve({ absent = [], known = [] }: { absent?: string[]; known?: string[] } = {}) {
    const report = new DeactivationReport();
    vi.mocked(deactivationReport.read).mockImplementation((...args) => report.read(...args));
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (!url.startsWith(FILES)) {
          const npi = new URL(url).searchParams.get('number') ?? '';
          const results = known.includes(npi) ? [recordFor(npi)] : [];
          return Response.json({ result_count: results.length, results });
        }
        const name = url.slice(FILES.length);
        requested.push(name);
        if (name === 'NPI_Files.html') return new Response(nppesFixture('NPI_Files.html.txt'));
        const body = absent.includes(name) ? undefined : archives[name];
        return body ? new Response(new Uint8Array(body)) : new Response(null, { status: 404 });
      }),
    );
    return requested;
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-28T12:00:00Z'), toFake: ['Date'] });
  });

  it('dates NPIs deactivated since the monthly report, on both surfaces', async () => {
    serve();
    const result = await runToolContract(getProviderTool, { npis: ['1821795782', '1982834875'] });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      found: [],
      notFound: ['1821795782', '1982834875'].map((npi) => ({
        npi,
        reason: 'deactivated',
        deactivatedOn: '2026-12-21',
        deactivationSource: 'weekly',
      })),
      deactivationReportDate: '2026-12-14',
      weeklyUpdatesThrough: '2026-12-27',
      errored: [],
      invalid: [],
      totalCount: 0,
      notice:
        '2 of 2 NPI(s) returned no record. Status is unknown for registry misses without a reported deactivation date. Found 0.',
    });
    const lines = readLines(textOf(result.content));
    expect(lines).toContain(
      'CMS deactivation report as of 2026-12-14, weekly files applied through 2026-12-27',
    );
    for (const npi of ['1821795782', '1982834875'])
      expect(lines).toContain(
        `⟨strong⟩${npi}⟨/strong⟩: deactivated on 2026-12-21 (weekly CMS file)`,
      );
  });

  it('lets the latest file decide each miss, and a live record decide a hit', async () => {
    serve({ known: ['1427985977'] });
    const result = await runToolContract(getProviderTool, {
      npis: ['1285439166', '1659123131', '1790852820', '1588497796', '1407028269', '1427985977'],
    });
    expect(result.structuredContent).toMatchObject({
      found: [{ npi: '1427985977', status: 'active' }],
      notFound: [
        { npi: '1285439166', deactivatedOn: '2026-12-15', deactivationSource: 'weekly' },
        { npi: '1659123131', deactivatedOn: '2026-12-14', deactivationSource: 'monthly' },
        { npi: '1790852820', deactivatedOn: '2026-12-23', deactivationSource: 'weekly' },
        { npi: '1588497796', reason: 'No record in the NPPES registry for this NPI.' },
        { npi: '1407028269', deactivatedOn: '2026-11-08', deactivationSource: 'monthly' },
      ],
    });
    const text = textOf(result.content);
    expect(text).toContain('**1659123131**: deactivated on 2026-12-14 (monthly CMS report)');
    // 1285439166's superseded monthly date, and the date a later active row cleared.
    expect(JSON.stringify(result)).not.toMatch(/2025-02-19|2026-08-28/);
  });

  it('leaves a miss unknown when a later file shows it active', async () => {
    serve();
    const result = await runToolContract(getProviderTool, { npis: ['1588497796', '1427985977'] });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'none_found',
          deactivationReportDate: '2026-12-14',
          weeklyUpdatesThrough: '2026-12-27',
          notFound: [
            { npi: '1588497796', reason: 'No record in the NPPES registry for this NPI.' },
            { npi: '1427985977', reason: 'No record in the NPPES registry for this NPI.' },
          ],
        },
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/deactivatedOn|deactivationSource|2026-08-28/);
    expect(textOf(result.content)).toContain('weekly files applied through 2026-12-27');
  });

  it('keeps the registry error and carries the weekly evidence with it', async () => {
    serve();
    vi.spyOn(NppesService.prototype, 'getByNumber').mockImplementation(async (npi) => {
      if (npi === '1821795782') return null;
      throw serviceUnavailable('Registry unavailable', { reason: 'upstream_probe' });
    });
    const result = await runToolContract(getProviderTool, { npis: ['1821795782', '1720034424'] });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message:
          'Registry unavailable CMS deactivation report as of 2026-12-14, weekly files applied through 2026-12-27. 1821795782: deactivated on 2026-12-21 (weekly CMS file). Status is unknown for registry misses without a reported deactivation date.',
        data: {
          reason: 'upstream_probe',
          weeklyUpdatesThrough: '2026-12-27',
          notFound: [
            { npi: '1821795782', deactivatedOn: '2026-12-21', deactivationSource: 'weekly' },
          ],
        },
      },
    });
    expect(textOf(result.content)).toContain('1821795782: deactivated on 2026-12-21 (weekly CMS');
  });

  it('names a week it could not read beside other guidance, then asks only for that week', async () => {
    const requested = serve({ absent: [W51] });
    const npis = ['1285439166', '1821795782', '1720034425'];
    const partial = await runToolContract(getProviderTool, { npis });
    const notice =
      '1 of 3 NPI(s) failed the NPI check digit — not valid NPIs (usually a typo) and not looked up. 2 of 3 NPI(s) returned no record. Status is unknown for registry misses without a reported deactivation date. No weekly CMS file was applied for these dates: 2026-12-14 to 2026-12-20 (could not be downloaded). Deactivations and reactivations from those dates are missing here. Retry the call to request the failed files again. The deactivation reported for 1285439166 comes from a file older than the missing dates, so it could since have been reversed or given a newer date. Found 0.';
    expect(partial.structuredContent).toMatchObject({
      notFound: [
        { npi: '1285439166', deactivatedOn: '2025-02-19', deactivationSource: 'monthly' },
        { npi: '1821795782', deactivatedOn: '2026-12-21', deactivationSource: 'weekly' },
      ],
      weeklyUpdatesThrough: '2026-12-27',
      notice,
    });
    expect(textOf(partial.content)).toContain(notice);
    expect(requested).toEqual(['NPI_Files.html', REPORT, W51, W52]);

    requested.length = 0;
    await runToolContract(getProviderTool, { npis });
    expect(requested).toEqual([W51]);
  });

  it('carries the missing week on none_found', async () => {
    serve({ absent: [W51, W52] });
    const result = await runToolContract(getProviderTool, { npis: '1821795782' });
    const gaps =
      'No weekly CMS file was applied for these dates: 2026-12-14 to 2026-12-20 (could not be downloaded), 2026-12-21 to 2026-12-27 (could not be downloaded).';
    expect(result.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining(gaps),
        data: { reason: 'none_found', notice: expect.stringContaining(gaps) },
      },
    });
    expect(textOf(result.content)).toContain(gaps);
    expect(JSON.stringify(result)).not.toContain('weeklyUpdatesThrough');
  });

  it('requests no CMS file without a registry miss', async () => {
    const requested = serve({ known: ['1821795782'] });
    const result = await runToolContract(getProviderTool, { npis: ['1821795782', '1720034425'] });
    expect(result.structuredContent).toMatchObject({ found: [{ npi: '1821795782' }] });
    expect(JSON.stringify(result)).not.toMatch(/deactivationReportDate|weeklyUpdatesThrough/);
    expect(requested).toEqual([]);
  });
});

// ── #78: practiceLocations paged per record ──────────────────────────────────
// https://github.com/cyanheads/npi-providers-mcp-server/issues/78

describe('getProviderTool practice location pages (#78)', () => {
  const LONG = '1265929723';
  const SHORT = '1234567893';
  /** `count` practices whose every tenth row repeats the one before it, as the registry's do. */
  const practices = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      address_purpose: 'LOCATION',
      address_1: `${i % 10 === 9 ? i : i + 1} CLINIC WAY`,
    }));
  const organization = (npi: string, count: number) => ({
    number: npi,
    enumeration_type: 'NPI-2',
    basic: { organization_name: `CLINIC ${npi}`, status: 'A' },
    addresses: [
      { ...MAILING, address_1: 'PO BOX 100' },
      { ...LOCATION, address_1: '1 PRIMARY PLAZA' },
    ],
    practiceLocations: practices(count),
  });

  type Args = Partial<z.input<typeof getProviderTool.input>>;
  type Surface = GetOutput & { totalCount: number; notice?: string };
  async function page(args: Args, tool = getProviderTool) {
    const result = await runToolContract(tool, { npis: LONG, ...args });
    expect(result.isError).not.toBe(true);
    return { ...(result.structuredContent as Surface), text: textOf(result.content) };
  }
  const rowsIn = (text: string) => readLines(text).filter((line) => line.includes('CLINIC WAY'));

  it('returns the first 20 rows with the total and the next call', async () => {
    stubRaw({ [LONG]: organization(LONG, 187) });
    const { found, text, totalCount } = await page({});
    expect(found[0]?.practiceLocations).toHaveLength(20);
    expect(found[0]?.practiceLocations[0]).toEqual({ purpose: 'LOCATION', line1: '1 CLINIC WAY' });
    expect(found[0]?.practiceLocations[19]).toMatchObject({ line1: '19 CLINIC WAY' });
    expect(found[0]?.practiceLocationsPage).toEqual({ total: 187, skip: 0, nextSkip: 20 });
    expect(found[0]?.addresses).toHaveLength(2);
    expect(totalCount).toBe(1);
    const lines = readLines(text);
    expect(lines).toContain('⟨strong⟩Practice locations (1–20 of 187):⟨/strong⟩');
    expect(rowsIn(text)).toHaveLength(20);
    expect(lines).toContain(
      `Next: npi_get_provider with npis "${LONG}", practice_location_skip 20, practice_location_limit 20`,
    );
  });

  it.each([
    [187, 10, 7],
    [40, 2, 20],
    [41, 3, 1],
    [20, 1, 20],
  ])('pages %i rows back to the full list, repeats included', async (count, pages, last) => {
    const raw = organization(LONG, count);
    stubRaw({ [LONG]: raw });
    const collected: unknown[] = [];
    const rendered: string[] = [];
    let skip: number | undefined = 0;
    let calls = 0;
    let size = 0;
    while (skip !== undefined) {
      const { found, text } = await page({ practice_location_skip: skip });
      const [record] = found;
      calls++;
      size = record?.practiceLocations.length ?? 0;
      collected.push(...(record?.practiceLocations ?? []));
      rendered.push(...rowsIn(text));
      expect(text.includes('Next: ')).toBe(record?.practiceLocationsPage.nextSkip !== undefined);
      skip = record?.practiceLocationsPage.nextSkip;
    }
    expect({ calls, last: size }).toEqual({ calls: pages, last });
    const expected = raw.practiceLocations.map(({ address_1 }) => address_1);
    expect(collected).toEqual(expected.map((line1) => ({ purpose: 'LOCATION', line1 })));
    expect(rendered).toEqual(expected.map((line1) => `LOCATION: ${line1}`));
  });

  it.each([true, false])('returns a whole list for a limit past it (clamp %s)', async (clamp) => {
    stubRaw({ [LONG]: organization(LONG, 187) });
    const tool = createGetProviderTool(clamp);
    const context = createMockContext({ errors: tool.errors });
    const notice = vi.spyOn(context.log, 'notice');
    const input = tool.input.parse({ npis: LONG, practice_location_limit: 400 });
    const { found } = await tool.handler(input, context);
    expect(found[0]?.practiceLocations).toHaveLength(187);
    expect(found[0]?.practiceLocationsPage).toEqual({ total: 187, skip: 0 });
    expect(notice).not.toHaveBeenCalled();
  });

  it('pages each record of a batch on its own and continues only its own NPI', async () => {
    stubRaw({
      [LONG]: organization(LONG, 187),
      [SHORT]: organization(SHORT, 5),
      '1720034424': organization('1720034424', 60),
      '1407028269': null,
    });
    const { found, notFound, text } = await page({
      npis: [LONG, SHORT, '1720034424', '1407028269'],
      practice_location_skip: 20,
    });
    expect(found.map((r) => r.practiceLocationsPage)).toEqual([
      { total: 187, skip: 20, nextSkip: 40 },
      { total: 5, skip: 20 },
      { total: 60, skip: 20, nextSkip: 40 },
    ]);
    expect(found.map((r) => r.practiceLocations.length)).toEqual([20, 0, 20]);
    expect(found[0]?.practiceLocations[0]).toMatchObject({ line1: '21 CLINIC WAY' });
    expect(notFound).toHaveLength(1);
    const lines = readLines(text);
    expect(lines).toContain('⟨strong⟩Practice locations (21–40 of 187, skip 20):⟨/strong⟩');
    expect(lines).toContain('⟨strong⟩Practice locations:⟨/strong⟩ none at skip 20 (5 total)');
    expect(text).not.toContain('None listed');
    const sections = text.split('\n## ');
    for (const npi of [LONG, '1720034424']) {
      const own = sections.find((section) => section.includes(`**NPI:** ${npi}`)) ?? '';
      expect(own.match(/Next: .*/g)).toEqual([
        `Next: npi_get_provider with npis "${npi}", practice_location_skip 40, practice_location_limit 20`,
      ]);
    }
    expect(text.match(/Next: /g)).toHaveLength(2);
  });

  it('counts no row it withholds for an individual', async () => {
    stubRaw({
      '1720034424': {
        ...recordFor('1720034424'),
        practiceLocations: [MAILING, ...practices(2), { ...MAILING, address_purpose: ' mailing ' }],
      },
      '1720034416': { ...recordFor('1720034416'), practiceLocations: [MAILING] },
    });
    const first = await page({ npis: ['1720034424', '1720034416'], practice_location_limit: 1 });
    expect(first.found.map((r) => r.practiceLocationsPage)).toEqual([
      { total: 2, skip: 0, nextSkip: 1 },
      { total: 0, skip: 0 },
    ]);
    expect(first.found[0]?.practiceLocations).toEqual([
      { purpose: 'LOCATION', line1: '1 CLINIC WAY' },
    ]);
    expect(JSON.stringify(first)).not.toContain('PRIVATE HOME LANE');
    const second = await page({
      npis: '1720034424',
      practice_location_limit: 1,
      practice_location_skip: 1,
    });
    expect(second.found[0]?.practiceLocationsPage).toEqual({ total: 2, skip: 1 });
    expect(second.found[0]?.practiceLocations).toEqual([
      { purpose: 'LOCATION', line1: '2 CLINIC WAY' },
    ]);
  });

  it('says a record lists no further practices without hiding the one it has', async () => {
    const bare = { ...organization(SHORT, 0), addresses: [] };
    stubRaw({ [LONG]: organization(LONG, 0), [SHORT]: bare });
    const { text } = await page({ npis: [LONG, SHORT], practice_location_skip: 20 });
    const lines = readLines(text).filter((line) => line.includes('Practice locations'));
    expect(lines).toEqual([
      '⟨strong⟩Practice locations:⟨/strong⟩ None listed beyond the addresses above',
      '⟨strong⟩Practice locations:⟨/strong⟩ None listed',
    ]);
  });

  it('ends the list before the next call, so it reads as no row’s text', async () => {
    stubRaw({ [LONG]: organization(LONG, 3) });
    const { found, text } = await page({ practice_location_limit: 2 });
    for (const preset of PRESETS) {
      const blocks = blockTypes(text, preset);
      expect(blocks.lastIndexOf('paragraph_open')).toBeGreaterThan(
        blocks.lastIndexOf('bullet_list_close'),
      );
    }
    const output = { found, notFound: [], errored: [], invalid: [] };
    expectReadsBack(getProviderTool.output, output, renderGet);
  });

  it('leaves include results as they are on any page', async () => {
    stubRaw({ [LONG]: organization(LONG, 30) });
    initCmsDataService();
    const medicare = { enrollments: [], optOuts: [], orderRefer: null, revocations: [] };
    const batch = vi.spyOn(CmsDataService.prototype, 'fetchMedicareBatch').mockResolvedValue({
      additionalNpiGaps: [],
      byNpi: new Map([[LONG, medicare]]),
      cmsReleases: {},
      failedDatasets: [],
      undatedDatasets: [],
    });
    for (const practice_location_skip of [0, 20, 40]) {
      const { found } = await page({ include: ['medicare'], practice_location_skip });
      expect(found[0]?.medicare).toEqual(medicare);
      expect(found[0]?.practiceLocationsPage.total).toBe(30);
    }
    expect(batch.mock.calls.map(([npis]) => npis)).toEqual([[LONG], [LONG], [LONG]]);
  });

  it.each([
    { practice_location_limit: 0 },
    { practice_location_limit: 1.5 },
    { practice_location_skip: -1 },
    { practice_location_skip: 0.5 },
  ])('rejects %o before any lookup', async (args) => {
    const fetchSpy = stubRaw({});
    const result = await runToolContract(getProviderTool, { npis: LONG, ...args });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    { practiceLocationLimit: 2, practiceLocationSkip: 2 },
    { practiceLocationLimit: '2', practiceLocationOffset: '2' },
    { practice_location_limit: 2, practice_location_offset: 2 },
  ])('reads the paging arguments as %o', async (args) => {
    stubRaw({ [LONG]: organization(LONG, 5) });
    const { found } = await page(args as Args);
    expect(found[0]?.practiceLocationsPage).toEqual({ total: 5, skip: 2, nextSkip: 4 });
  });
});

// ── #56: npi and npi_numbers reach npis ──────────────────────────────────────
// https://github.com/cyanheads/npi-providers-mcp-server/issues/56

describe('getProviderTool input aliases (#56)', () => {
  /** Run `args` as a client sends them, past the typed input the aliases rewrite into. */
  const call = (clamp: boolean, args: Record<string, unknown>) =>
    runToolContract(createGetProviderTool(clamp), args as never);

  const RECORDS = {
    '1053388736': recordFor('1053388736'),
    '1720034424': recordFor('1720034424'),
    '1720034416': null,
  };

  it.each([true, false])(
    'answers npi and npi_numbers as it answers npis (NPI_CLAMP_LIMITS %s)',
    async (clamp) => {
      for (const [args, canonical] of [
        [{ npi: '1053388736' }, '1053388736'],
        [{ npi: ['1053388736'] }, ['1053388736']],
        [{ npi_numbers: ['1053388736', '1720034424'] }, ['1053388736', '1720034424']],
        [
          { npi_numbers: ['1053388736', '1720034416', '1053388737'] },
          ['1053388736', '1720034416', '1053388737'],
        ],
      ] as const) {
        stubRaw(RECORDS);
        const viaAlias = await call(clamp, args);
        stubRaw(RECORDS);
        const viaNpis = await call(clamp, { npis: canonical });
        expect(viaAlias.isError).not.toBe(true);
        expect(viaAlias.structuredContent).toEqual(viaNpis.structuredContent);
        expect(viaAlias.content).toEqual(viaNpis.content);
      }
      stubRaw(RECORDS);
      const mixed = await call(clamp, { npi_numbers: ['1053388736', '1720034416', '1053388737'] });
      expect(mixed.structuredContent).toMatchObject({
        found: [{ npi: '1053388736' }],
        notFound: [{ npi: '1720034416' }],
        invalid: [{ npi: '1053388737' }],
      });
    },
  );

  it('still validates the check digit and the NPI format under npi', async () => {
    stubRaw(RECORDS);
    const badDigit = await call(true, { npi: '1053388737' });
    expect(badDigit).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_npi_format' },
        },
      },
    });
    const short = await call(true, { npi: '105338873' });
    expect(short).toMatchObject({
      isError: true,
      structuredContent: { error: { code: JsonRpcErrorCode.InvalidParams } },
    });
    expect(textOf(short.content)).toContain('npis');
  });

  it.each([
    [
      { npi: '1053388736', npis: ['1720034424'] },
      'npi is an alias of npis; send one of them, not both.',
    ],
    [
      { npi: '1053388736', npi_numbers: ['1720034424'] },
      'npi and npi_numbers are aliases of npis; send one of them, not both.',
    ],
  ])('rejects an alias sent beside another key for npis: %o', async (args, hint) => {
    const fetchSpy = stubRaw(RECORDS);
    const result = await call(true, args);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: JsonRpcErrorCode.InvalidParams } },
    });
    expect(textOf(result.content)).toContain(hint);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ── #67: characterization of baseline npi_get_provider behavior (no include) ──

describe('getProviderTool baseline characterization (#67)', () => {
  it('makes exactly one NPPES call and zero data.cms.gov calls when include is omitted', async () => {
    const fetchSpy = stubRaw({ '1912261025': recordFor('1912261025') });
    const result = await runToolContract(getProviderTool, { npis: '1912261025' });
    expect(result.isError).not.toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const urls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(urls.every((u) => new URL(u).hostname !== 'data.cms.gov')).toBe(true);
    expect(result.structuredContent).not.toHaveProperty('cmsReleases');
    const structured = result.structuredContent as { found: Record<string, unknown>[] };
    expect(structured.found).toHaveLength(1);
    expect(structured.found[0]).not.toHaveProperty('medicare');
    const rendered = textOf(result.content);
    expect(rendered).toContain('## TEST PROVIDER');
    expect(rendered).not.toContain('Medicare');
    expect(rendered).not.toContain('CMS dataset releases');
  });
});

// ── #67: optional Medicare status enrichment (include: ["medicare"]) ─────────

describe('getProviderTool Medicare enrichment (#67)', () => {
  beforeEach(() => {
    // Fresh CMS service per test so BoundedCache cold/warm request counts are deterministic.
    initCmsDataService();
  });

  const cmsFixturesDir = resolve(import.meta.dirname, '../../fixtures/cms');
  const loadCms = <T>(file: string): T =>
    JSON.parse(readFileSync(resolve(cmsFixturesDir, file), 'utf8')) as T;

  const cmsResources = loadCms<Record<string, unknown>>('dataset-resources.json');
  const cmsPpe = [
    ...loadCms<Record<string, string>[]>('spokane-ppe.json'),
    ...loadCms<Record<string, string>[]>('ppe-type-33-sample.json'),
  ];
  const cmsOr = loadCms<Record<string, string>[]>('spokane-order-refer.json');
  const cmsOptOut = [
    ...loadCms<Record<string, string>[]>('spokane-opt-out.json'),
    ...loadCms<Record<string, string>[]>('opt-out-multi-row.json'),
  ];
  const cmsRevoked = loadCms<Record<string, string>[]>('revoked-sample.json');

  interface StubNppesAndCmsOptions {
    cmsData?: Partial<Record<string, Record<string, unknown>[] | (() => Response)>>;
    cmsMeta?: Partial<Record<string, unknown | (() => Response)>>;
    nppesByNpi?: Record<string, unknown>;
  }

  function stubNppesAndCms(options: StubNppesAndCmsOptions = {}) {
    const defaultData: Record<string, Record<string, unknown>[]> = {
      [CMS_DATASET_IDS.enrollments]: cmsPpe,
      [CMS_DATASET_IDS.orderRefer]: cmsOr,
      [CMS_DATASET_IDS.optOuts]: cmsOptOut,
      [CMS_DATASET_IDS.revocations]: cmsRevoked,
    };
    const defaultMeta: Record<string, unknown> = {
      [CMS_DATASET_IDS.enrollments]: cmsResources.enrollments,
      [CMS_DATASET_IDS.orderRefer]: cmsResources.orderRefer,
      [CMS_DATASET_IDS.optOuts]: cmsResources.optOuts,
      [CMS_DATASET_IDS.revocations]: cmsResources.revocations,
    };

    let nppesCalls = 0;
    let cmsDataCalls = 0;
    let cmsMetaCalls = 0;

    const fetchSpy = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === 'data.cms.gov') {
        const companion = companionResponse(url);
        if (companion) return companion;
        const resMatch = /\/dataset-resources\/([^/]+)$/.exec(url.pathname);
        if (resMatch?.[1]) {
          cmsMetaCalls++;
          const id = decodeURIComponent(resMatch[1]);
          const override = options.cmsMeta?.[id];
          if (typeof override === 'function') return override();
          return new Response(JSON.stringify(override ?? defaultMeta[id]), { status: 200 });
        }
        const dataMatch = /\/dataset\/([^/]+)\/data$/.exec(url.pathname);
        if (dataMatch?.[1]) {
          cmsDataCalls++;
          const id = decodeURIComponent(dataMatch[1]);
          const override = options.cmsData?.[id];
          if (typeof override === 'function') return override();
          const rows = override ?? defaultData[id] ?? [];
          const col = url.searchParams.get('filter[q][condition][path]') ?? '';
          const vals = new Set(url.searchParams.getAll('filter[q][condition][value][]'));
          const offset = Number(url.searchParams.get('offset') ?? '0');
          const size = Number(url.searchParams.get('size') ?? '1000');
          const filtered = rows.filter(
            (r) => typeof r[col] === 'string' && vals.has((r[col] as string).trim()),
          );
          return new Response(JSON.stringify(filtered.slice(offset, offset + size)), {
            status: 200,
          });
        }
      }
      nppesCalls++;
      const npi = url.searchParams.get('number') ?? '';
      const raw =
        options.nppesByNpi && npi in options.nppesByNpi ? options.nppesByNpi[npi] : recordFor(npi);
      const results = raw === null ? [] : [raw];
      return new Response(JSON.stringify({ result_count: results.length, results }), {
        status: 200,
      });
    });

    vi.stubGlobal('fetch', fetchSpy);
    return {
      fetchSpy,
      counts: () => ({ nppesCalls, cmsDataCalls, cmsMetaCalls }),
    };
  }

  it('makes 0 CMS calls when include is [] and matches omitted output verbatim', async () => {
    const first = stubNppesAndCms();
    const omitted = await runToolContract(getProviderTool, { npis: '1912261025' });
    expect(first.counts()).toEqual({ nppesCalls: 1, cmsDataCalls: 0, cmsMetaCalls: 0 });

    const second = stubNppesAndCms();
    const emptyInclude = await runToolContract(getProviderTool, {
      npis: '1912261025',
      include: [],
    });
    expect(emptyInclude.isError).not.toBe(true);
    expect(second.counts()).toEqual({ nppesCalls: 1, cmsDataCalls: 0, cmsMetaCalls: 0 });
    expect(emptyInclude.structuredContent).toEqual(omitted.structuredContent);
    expect(emptyInclude.content).toEqual(omitted.content);
  });

  it('rejects an invalid include value at the schema boundary with 0 fetches', async () => {
    const spy = stubNppesAndCms();
    const result = await runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['medicaid'],
    } as never);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: JsonRpcErrorCode.InvalidParams } },
    });
    expect(textOf(result.content)).toContain('medicare');
    expect(spy.counts()).toEqual({ nppesCalls: 0, cmsDataCalls: 0, cmsMetaCalls: 0 });
  });

  it('makes 0 CMS Data API calls when found is empty (notFound deactivation report + include: ["medicare"])', async () => {
    const spy = stubNppesAndCms({ nppesByNpi: { '1407028269': null } });
    const result = await runToolContract(getProviderTool, {
      npis: '1407028269',
      include: ['medicare'],
    });
    expect(result.isError).not.toBe(true);
    expect(spy.counts()).toEqual({ nppesCalls: 1, cmsDataCalls: 0, cmsMetaCalls: 0 });
    expect(result.structuredContent).toMatchObject({
      found: [],
      notFound: [{ npi: '1407028269', reason: 'deactivated', deactivatedOn: '2026-11-08' }],
      deactivationReportDate: '2026-12-14',
    });
    expect(result.structuredContent).not.toHaveProperty('cmsReleases');
  });

  it('enriches a multi-provider batch via include: ["medicare"] on both structuredContent and content[], caching metadata warm', async () => {
    const spy = stubNppesAndCms();
    const npis = [
      '1912261025',
      '1679565014',
      '1336106301',
      '1497711311',
      '1073710620',
      '1669420568',
    ];
    const result = await runToolContract(getProviderTool, {
      npis,
      include: ['medicare'],
    });
    expect(result.isError).not.toBe(true);
    expect(spy.counts()).toEqual({ nppesCalls: 6, cmsDataCalls: 4, cmsMetaCalls: 4 });

    const structured = result.structuredContent as {
      cmsReleases?: Record<string, string>;
      found: Array<{ npi: string; medicare?: Record<string, unknown> }>;
    };
    expect(structured.cmsReleases).toEqual({
      enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026',
      orderRefer: 'Order and Referring Dec 22, 2026',
      optOuts: 'Opt Out Affidavits Oct 2026',
      revocations: 'Revoked Medicare Providers and Suppliers Q3 2026',
    });

    const byNpi = new Map(structured.found.map((r) => [r.npi, r.medicare]));
    expect(byNpi.get('1912261025')).toEqual({
      enrollments: [{ state: 'CA', type: 'PRACTITIONER - RHEUMATOLOGY', canBill: true }],
      orderRefer: { partB: true, dme: true, homeHealth: true, powerMobility: true, hospice: true },
      optOuts: [],
      revocations: [],
    });
    expect(byNpi.get('1679565014')).toMatchObject({
      enrollments: [],
      orderRefer: { partB: true, dme: true, homeHealth: true, powerMobility: true, hospice: true },
      optOuts: [{ state: 'WA', specialty: 'Rheumatology', eligibleToOrderRefer: true }],
      revocations: [],
    });
    expect(byNpi.get('1336106301')?.optOuts).toHaveLength(3);
    expect(byNpi.get('1497711311')).toEqual({
      enrollments: [],
      orderRefer: null,
      optOuts: [],
      revocations: [],
    });
    expect(byNpi.get('1073710620')?.enrollments).toEqual([
      { state: 'AZ', type: 'ORDER AND REFERRING ONLY - GENERAL PRACTICE', canBill: false },
    ]);
    expect(byNpi.get('1669420568')?.revocations).toHaveLength(1);

    const rendered = textOf(result.content);
    for (const expectedText of [
      'PRACTITIONER - RHEUMATOLOGY',
      'ORDER AND REFERRING ONLY - GENERAL PRACTICE',
      'can bill: no',
      'Rheumatology',
      '2025-08-29',
      '2027-08-29',
      '424.535(A)(9) Failure To Report',
      'Not listed',
      'None listed',
      'Medicare FFS Public Provider Enrollment Q4 2026',
      'Order and Referring Dec 22, 2026',
      'Opt Out Affidavits Oct 2026',
      'Revoked Medicare Providers and Suppliers Q3 2026',
    ]) {
      expect(rendered).toContain(expectedText);
    }
    // Opt Out street/ZIP must not appear on either surface
    const fullSerialized = JSON.stringify(result);
    expect(fullSerialized).not.toContain('100 N HOWARD');
    expect(fullSerialized).not.toContain('992010508');
    expect(fullSerialized).not.toContain('101 HOSPITAL BLVD');

    // Warm second call makes 4 data calls and 0 metadata calls
    const warm = await runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['medicare'],
    });
    expect(warm.isError).not.toBe(true);
    expect(spy.counts()).toEqual({ nppesCalls: 7, cmsDataCalls: 8, cmsMetaCalls: 4 });
  });

  it('supports npi alias, mixed partitions, 10-NPI cap, and NPI_CLAMP_LIMITS=false with include: ["medicare"]', async () => {
    const spy = stubNppesAndCms({
      nppesByNpi: {
        ...Object.fromEntries(TEN_VALID_NPIS.map((n) => [n, recordFor(n)])),
        [TEN_VALID_NPIS[1] as string]: null,
      },
    });
    vi.spyOn(NppesService.prototype, 'getByNumber').mockImplementation(async (npi) => {
      if (npi === TEN_VALID_NPIS[0]) throw serviceUnavailable('NPPES blip');
      if (npi === TEN_VALID_NPIS[1]) return null;
      return {
        npi,
        type: 'individual',
        status: 'active',
        name: 'TEST PROVIDER',
        taxonomies: [],
        addresses: [],
        practiceLocations: [],
        identifiers: [],
        otherNames: [],
        endpoints: [],
      };
    });

    const mixed = await runToolContract(getProviderTool, {
      npi: [...TEN_VALID_NPIS, '1912261025', '1720034425'],
      include: ['medicare'],
    } as never);
    expect(mixed.isError).not.toBe(true);
    expect(mixed.structuredContent).toMatchObject({
      found: expect.any(Array),
      notFound: [{ npi: TEN_VALID_NPIS[1] }],
      errored: [{ npi: TEN_VALID_NPIS[0] }],
      invalid: [{ npi: '1720034425' }],
      unprocessed: ['1912261025'],
      cmsReleases: expect.objectContaining({
        enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026',
      }),
    });
    expect(spy.counts().cmsDataCalls).toBe(4);

    // NPI_CLAMP_LIMITS=false still accepts include: ["medicare"] within 10 entries
    const strictTool = createGetProviderTool(false);
    expect(
      strictTool.input.safeParse({ npis: TEN_VALID_NPIS, include: ['medicare'] }).success,
    ).toBe(true);
    expect(
      strictTool.input.safeParse({
        npis: [...TEN_VALID_NPIS, '1912261025'],
        include: ['medicare'],
      }).success,
    ).toBe(false);
  });

  it('degrades partially when one CMS dataset fails: omits only that field and release label, emits notice, keeps errored empty', async () => {
    stubNppesAndCms({
      cmsData: {
        [CMS_DATASET_IDS.revocations]: () => new Response('bad request', { status: 400 }),
      },
    });
    const result = await runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['medicare'],
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      cmsReleases?: Record<string, string>;
      errored: unknown[];
      found: Array<{ medicare?: Record<string, unknown> }>;
      notice?: string;
    };
    expect(structured.errored).toEqual([]);
    expect(structured.found[0]?.medicare).toEqual({
      enrollments: [{ state: 'CA', type: 'PRACTITIONER - RHEUMATOLOGY', canBill: true }],
      orderRefer: { partB: true, dme: true, homeHealth: true, powerMobility: true, hospice: true },
      optOuts: [],
    });
    expect(structured.found[0]?.medicare).not.toHaveProperty('revocations');
    expect(structured.cmsReleases).not.toHaveProperty('revocations');
    expect(structured.notice).toMatch(/revocations|Revoked Providers/i);
    expect(textOf(result.content)).toContain('Revoked Providers');
  });

  it('returns NPPES records with a notice when the 52 s deadline is exhausted before CMS runs', async () => {
    vi.useFakeTimers();
    const spy = stubNppesAndCms();
    vi.spyOn(NppesService.prototype, 'getByNumber').mockImplementation(
      (npi) =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              npi,
              type: 'individual',
              status: 'active',
              name: 'TEST PROVIDER',
              taxonomies: [],
              addresses: [],
              practiceLocations: [],
              identifiers: [],
              otherNames: [],
              endpoints: [],
            });
          }, 53_000);
        }),
    );

    const pending = runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['medicare'],
    });
    await vi.advanceTimersByTimeAsync(53_000);
    const result = await pending;

    expect(result.isError).not.toBe(true);
    expect(spy.counts().cmsDataCalls).toBe(0);
    expect(spy.counts().cmsMetaCalls).toBe(0);
    const structured = result.structuredContent as {
      cmsReleases?: unknown;
      errored: unknown[];
      found: Array<{ npi: string; medicare?: unknown }>;
      notice?: string;
    };
    expect(structured.found).toHaveLength(1);
    expect(structured.found[0]?.npi).toBe('1912261025');
    expect(structured.found[0]).not.toHaveProperty('medicare');
    expect(structured).not.toHaveProperty('cmsReleases');
    expect(structured.errored).toEqual([]);
    expect(structured.notice).toMatch(/enrollments/i);
  });

  it('rethrows ctx.signal cancellation during CMS Medicare fetch as RequestCancelled', async () => {
    const controller = new AbortController();
    stubNppesAndCms({
      cmsData: {
        [CMS_DATASET_IDS.enrollments]: () => {
          controller.abort(new DOMException('Caller cancelled', 'AbortError'));
          return new Response('[]', { status: 200 });
        },
      },
    });
    const result = await runToolContract(
      getProviderTool,
      { npis: '1912261025', include: ['medicare'] },
      { context: { signal: controller.signal } },
    );
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: JsonRpcErrorCode.RequestCancelled } },
    });
  });

  it('reads back Markdown-active characters in CMS Medicare fields and cmsReleases cleanly', async () => {
    stubNppesAndCms({
      cmsData: {
        [CMS_DATASET_IDS.enrollments]: [
          {
            NPI: '1912261025',
            ENRLMT_ID: 'I1',
            STATE_CD: 'CA',
            PROVIDER_TYPE_CD: '14-66',
            PROVIDER_TYPE_DESC: 'PRACTITIONER *A* &amp; [X](y)',
          },
        ],
        [CMS_DATASET_IDS.optOuts]: [
          {
            NPI: '1912261025',
            'State Code': 'CA',
            Specialty: 'Neuro *Ops* _Z_',
            'Optout Effective Date': '2025-01-01',
            'Optout End Date': '2027-01-01',
            'Eligible to Order and Refer': 'Y',
            'Last Updated': '2026-10-01',
          },
        ],
        [CMS_DATASET_IDS.revocations]: [
          {
            NPI: '1912261025',
            STATE_CD: 'CA',
            PROVIDER_TYPE_DESC: 'PRACTITIONER',
            REVOCATION_RSN: '424.535(A)(3) <b>Felonies</b>; line\n1',
            REVOCATION_EFCTV_DT: '2025-05-01',
            REENROLLMENT_BAR_EXPRTN_DT: '2035-05-01',
          },
        ],
      },
      cmsMeta: {
        [CMS_DATASET_IDS.enrollments]: {
          meta: { success: true },
          data: [{ name: 'Enrollment *Q4* [2026](x)' }],
        },
      },
    });
    const result = await runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['medicare'],
    });
    expect(result.isError).not.toBe(true);
    const {
      totalCount: _t,
      notice: _n,
      ...output
    } = result.structuredContent as Record<string, unknown>;
    const rendered = textOf(result.content);
    expectReadsBack(getProviderTool.output, output as z.infer<typeof getProviderTool.output>, (v) =>
      textOf(getProviderTool.format!(v)),
    );
    for (const preset of PRESETS) {
      expect(
        readMarkdown(rendered, preset).filter(
          (node) => node.kind === 'markup' && node.token.startsWith('html'),
        ),
      ).toEqual([]);
    }
  });
});

// ── #68: clinician group practice enrichment (include: ["groups"]) ───────────

describe('getProviderTool group practice enrichment (#68)', () => {
  beforeEach(() => {
    initCmsDataService();
  });

  const cmsFixturesDir = resolve(import.meta.dirname, '../../fixtures/cms');
  const loadCms = <T>(file: string): T =>
    JSON.parse(readFileSync(resolve(cmsFixturesDir, file), 'utf8')) as T;

  const cmsResources = loadCms<Record<string, unknown>>('dataset-resources.json');
  const cmsPpe = [
    ...loadCms<Record<string, string>[]>('spokane-ppe.json'),
    ...loadCms<Record<string, string>[]>('spokane-groups-ppe.json'),
    ...loadCms<Record<string, string>[]>('providence-ppe-enrollments.json'),
  ];
  const cmsOr = loadCms<Record<string, string>[]>('spokane-order-refer.json');
  const cmsOptOut = loadCms<Record<string, string>[]>('spokane-opt-out.json');
  const cmsRevoked = loadCms<Record<string, string>[]>('revoked-sample.json');
  const cmsReassign = [
    ...loadCms<Record<string, string>[]>('spokane-reassignment.json'),
    ...loadCms<Record<string, string>[]>('providence-reassignment-subset.json'),
    ...loadCms<Record<string, string>[]>('reassign-recent-unjoined.json'),
  ];

  /** NPI 1912261025's one group affiliation, without the organization NPI the PPE join adds. */
  const SCRIPPS_AFFILIATION = {
    enrollmentId: 'O20031124000822',
    name: 'Scripps Health',
    state: 'CA',
    reassignments: 1826,
    revalidationDue: 'TBD',
    individualEnrollments: [{ enrollmentId: 'I20240506003582', revalidationDue: 'TBD' }],
  };

  function orgRecordFor(npi: string, orgName: string) {
    return {
      number: Number(npi),
      enumeration_type: 'NPI-2',
      basic: { organization_name: orgName, status: 'A' },
      taxonomies: [{ code: '207RR0500X', desc: 'Rheumatology', primary: true }],
      addresses: [{ address_purpose: 'LOCATION', city: 'Spokane', state: 'WA' }],
    };
  }

  interface StubGroupsOptions {
    cmsData?: Partial<Record<string, Record<string, unknown>[] | (() => Response)>>;
    cmsMeta?: Partial<Record<string, unknown | (() => Response)>>;
    /** Answers both companion files in place of the recorded ones. */
    companion?: () => Response;
    nppesByNpi?: Record<string, unknown>;
  }

  function stubGroups(options: StubGroupsOptions = {}) {
    const defaultData: Record<string, Record<string, unknown>[]> = {
      [CMS_DATASET_IDS.enrollments]: cmsPpe,
      [CMS_DATASET_IDS.orderRefer]: cmsOr,
      [CMS_DATASET_IDS.optOuts]: cmsOptOut,
      [CMS_DATASET_IDS.revocations]: cmsRevoked,
      [CMS_DATASET_IDS.reassignments]: cmsReassign,
    };
    const defaultMeta: Record<string, unknown> = {
      [CMS_DATASET_IDS.enrollments]: cmsResources.enrollments,
      [CMS_DATASET_IDS.orderRefer]: cmsResources.orderRefer,
      [CMS_DATASET_IDS.optOuts]: cmsResources.optOuts,
      [CMS_DATASET_IDS.revocations]: cmsResources.revocations,
      [CMS_DATASET_IDS.reassignments]: cmsResources.reassignments,
    };

    let nppesCalls = 0;
    let companionCalls = 0;
    const cmsDataCalls: string[] = [];
    const cmsMetaCalls: string[] = [];

    const fetchSpy = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === 'data.cms.gov') {
        const companion = companionResponse(url);
        if (companion) {
          companionCalls++;
          return options.companion?.() ?? companion;
        }
        const resMatch = /\/dataset-resources\/([^/]+)$/.exec(url.pathname);
        if (resMatch?.[1]) {
          const id = decodeURIComponent(resMatch[1]);
          cmsMetaCalls.push(id);
          const override = options.cmsMeta?.[id];
          if (typeof override === 'function') return override();
          return new Response(JSON.stringify(override ?? defaultMeta[id]), { status: 200 });
        }
        const dataMatch = /\/dataset\/([^/]+)\/data$/.exec(url.pathname);
        if (dataMatch?.[1]) {
          const id = decodeURIComponent(dataMatch[1]);
          cmsDataCalls.push(id);
          const override = options.cmsData?.[id];
          if (typeof override === 'function') return override();
          const rows = override ?? defaultData[id] ?? [];
          const col = url.searchParams.get('filter[q][condition][path]') ?? '';
          const vals = new Set(url.searchParams.getAll('filter[q][condition][value][]'));
          const offset = Number(url.searchParams.get('offset') ?? '0');
          const size = Number(url.searchParams.get('size') ?? '1000');
          const filtered = rows.filter(
            (r) => typeof r[col] === 'string' && vals.has((r[col] as string).trim()),
          );
          return new Response(JSON.stringify(filtered.slice(offset, offset + size)), {
            status: 200,
          });
        }
      }
      nppesCalls++;
      const npi = url.searchParams.get('number') ?? '';
      const raw =
        options.nppesByNpi && npi in options.nppesByNpi ? options.nppesByNpi[npi] : recordFor(npi);
      const results = raw === null ? [] : [raw];
      return new Response(JSON.stringify({ result_count: results.length, results }), {
        status: 200,
      });
    });

    vi.stubGlobal('fetch', fetchSpy);
    return {
      fetchSpy,
      counts: () => ({
        nppesCalls,
        cmsDataCalls: cmsDataCalls.length,
        cmsMetaCalls: cmsMetaCalls.length,
        companionCalls,
        cmsDataIds: cmsDataCalls,
        cmsMetaIds: cmsMetaCalls,
      }),
    };
  }

  it('enriches an individual via include: ["groups"] with PPE join and full content[] parity', async () => {
    const spy = stubGroups();
    const result = await runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['groups'],
    });

    expect(result.isError).not.toBe(true);
    expect(spy.counts()).toMatchObject({ nppesCalls: 1, cmsDataCalls: 2, cmsMetaCalls: 2 });
    const structured = result.structuredContent as {
      cmsReleases?: Record<string, string>;
      found: Array<{ npi: string; groups?: unknown[] }>;
    };
    expect(structured.found[0]?.groups).toEqual([{ npi: '1275899072', ...SCRIPPS_AFFILIATION }]);
    expect(structured.cmsReleases).toEqual({
      enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026',
      reassignments: 'Revalidation Clinic Group Practice Reassignment Dec 2026',
    });

    const rendered = textOf(result.content);
    expect(rendered).toContain('**Medicare group practices:**');
    expect(rendered).toContain('Scripps Health — NPI 1275899072 — CA — 1826 reassignments');
    expect(rendered).toContain(
      'Group Reassignment: Revalidation Clinic Group Practice Reassignment Dec 2026',
    );
    expect(rendered).toContain('Enrollments: Medicare FFS Public Provider Enrollment Q4 2026');
  });

  it('makes 0 CMS calls for an org-only batch with include: ["groups"], omits groups, and points to group_npi', async () => {
    const spy = stubGroups({
      nppesByNpi: {
        '1558408104': orgRecordFor('1558408104', 'ARTHRITIS NORTHWEST PLLC'),
      },
    });
    const result = await runToolContract(getProviderTool, {
      npis: '1558408104',
      include: ['groups'],
    });

    expect(result.isError).not.toBe(true);
    expect(spy.counts()).toMatchObject({ nppesCalls: 1, cmsDataCalls: 0, cmsMetaCalls: 0 });
    const structured = result.structuredContent as {
      cmsReleases?: unknown;
      found: Array<Record<string, unknown>>;
      notice?: string;
    };
    expect(structured.found[0]).not.toHaveProperty('groups');
    expect(structured).not.toHaveProperty('cmsReleases');
    expect(structured.notice).toMatch(/npi_search_providers.*group_npi/i);
    expect(textOf(result.content)).toMatch(/group_npi/i);
  });

  it('handles mixed individual + organization batch: enriches individuals, omits on org, emits notice', async () => {
    const spy = stubGroups({
      nppesByNpi: {
        '1912261025': recordFor('1912261025'),
        '1558408104': orgRecordFor('1558408104', 'ARTHRITIS NORTHWEST PLLC'),
      },
    });
    const result = await runToolContract(getProviderTool, {
      npis: ['1912261025', '1558408104'],
      include: ['groups'],
    });

    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      found: Array<{ npi: string; type: string; groups?: unknown[] }>;
      notice?: string;
    };
    expect(structured.found[0]?.groups).toEqual([{ npi: '1275899072', ...SCRIPPS_AFFILIATION }]);
    expect(structured.found[1]).not.toHaveProperty('groups');
    expect(structured.notice).toMatch(/group_npi/i);
    expect(spy.counts().cmsDataCalls).toBe(2);
  });

  it('renders groups: [] as None listed with 0 PPE calls when an individual has no reassignment rows', async () => {
    const spy = stubGroups();
    const result = await runToolContract(getProviderTool, {
      npis: '1497711311',
      include: ['groups'],
    });

    expect(result.isError).not.toBe(true);
    expect(spy.counts()).toMatchObject({ nppesCalls: 1, cmsDataCalls: 1, cmsMetaCalls: 1 });
    const structured = result.structuredContent as {
      cmsReleases?: Record<string, string>;
      found: Array<{ groups?: unknown[] }>;
    };
    expect(structured.found[0]?.groups).toEqual([]);
    expect(structured.cmsReleases).toEqual({
      reassignments: 'Revalidation Clinic Group Practice Reassignment Dec 2026',
    });
    expect(textOf(result.content)).toContain('**Medicare group practices:** None listed');
  });

  it('combines include: ["medicare", "groups"] with PPE reuse and exact request counts', async () => {
    // Mixed batch containing clinician 1912261025 + their group org 1275899072 -> 0 extra PPE call!
    const spyMixed = stubGroups({
      nppesByNpi: {
        '1912261025': recordFor('1912261025'),
        '1275899072': orgRecordFor('1275899072', 'SCRIPPS HEALTH'),
      },
    });
    const mixed = await runToolContract(getProviderTool, {
      npis: ['1912261025', '1275899072'],
      include: ['medicare', 'groups'],
    });

    expect(mixed.isError).not.toBe(true);
    // 4 Medicare data + 1 Reassignment data = 5 (0 extra PPE ENRLMT_ID join call!)
    expect(spyMixed.counts()).toMatchObject({ nppesCalls: 2, cmsDataCalls: 5, cmsMetaCalls: 5 });
    const mixedStructured = mixed.structuredContent as {
      cmsReleases?: Record<string, string>;
      found: Array<{ npi: string; medicare?: unknown; groups?: unknown[] }>;
      notice?: string;
    };
    expect(mixedStructured.found[0]?.medicare).toBeDefined();
    expect(mixedStructured.found[0]?.groups).toEqual([
      { npi: '1275899072', ...SCRIPPS_AFFILIATION },
    ]);
    expect(mixedStructured.found[1]?.medicare).toBeDefined();
    expect(mixedStructured.found[1]).not.toHaveProperty('groups');
    expect(mixedStructured.cmsReleases).toEqual({
      enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026',
      orderRefer: 'Order and Referring Dec 22, 2026',
      optOuts: 'Opt Out Affidavits Oct 2026',
      revocations: 'Revoked Medicare Providers and Suppliers Q3 2026',
      reassignments: 'Revalidation Clinic Group Practice Reassignment Dec 2026',
    });

    // Two individuals (neither org in batch) -> 4 Medicare + 1 Reassignment + 1 PPE join = 6 data, 0 extra meta warm
    const spyIndivs = stubGroups();
    const indivs = await runToolContract(getProviderTool, {
      npis: ['1912261025', '1679565014'],
      include: ['medicare', 'groups'],
    });
    expect(indivs.isError).not.toBe(true);
    expect(spyIndivs.counts()).toMatchObject({ nppesCalls: 2, cmsDataCalls: 6, cmsMetaCalls: 0 });
  });

  it('deduplicates Group Enrollment IDs and omits npi on PPE lag without dropping groups', async () => {
    stubGroups();
    const result = await runToolContract(getProviderTool, {
      npis: ['1588058879', '1689019911'],
      include: ['groups'],
    });

    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      found: Array<{ npi: string; groups?: Array<Record<string, unknown>> }>;
    };
    // 1588058879 had 2 Individual Enrollment IDs under O20200824003406 -> 1 entry listing both
    expect(structured.found[0]?.groups).toEqual([
      {
        npi: '1194099390',
        enrollmentId: 'O20200824003406',
        name: 'Providence Health & Services Washington',
        state: 'GA',
        reassignments: 2,
        revalidationDue: '2026-02-28',
        individualEnrollments: [
          {
            enrollmentId: 'I20260303003644',
            revalidationDue: 'TBD',
            state: 'GA',
            specialty: 'Internal Medicine',
          },
          {
            enrollmentId: 'I20200603000768',
            revalidationDue: 'TBD',
            state: 'GA',
            specialty: 'Infectious Disease',
          },
        ],
      },
    ]);
    // 1689019911 has Oct-2026 O20261001000035 absent from Q4 PPE -> npi omitted, group kept
    expect(structured.found[1]?.groups).toEqual([
      {
        enrollmentId: 'O20261001000035',
        name: 'Companian Care Medical Group Pa',
        state: 'FL',
        reassignments: 1,
        revalidationDue: 'TBD',
        individualEnrollments: [{ enrollmentId: 'I20260326000594', revalidationDue: 'TBD' }],
      },
    ]);
    expect(structured.found[1]?.groups?.[0]).not.toHaveProperty('npi');
    expect(textOf(result.content)).toContain(
      'Companian Care Medical Group Pa — FL — 1 reassignment',
    );
  });

  it('distinguishes Reassignment failure (omits groups + notice) from PPE-join failure (keeps groups without npi + notice)', async () => {
    stubGroups({
      cmsData: {
        [CMS_DATASET_IDS.reassignments]: () => new Response('bad', { status: 400 }),
      },
    });
    const reassignFail = await runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['groups'],
    });
    expect(reassignFail.isError).not.toBe(true);
    expect(reassignFail.structuredContent).toMatchObject({
      errored: [],
      notice: expect.stringMatching(/Reassignment|group practice/i),
    });
    expect(
      (reassignFail.structuredContent as { found: Array<Record<string, unknown>> }).found[0],
    ).not.toHaveProperty('groups');

    initCmsDataService();
    stubGroups({
      cmsData: {
        [CMS_DATASET_IDS.enrollments]: () => new Response('bad', { status: 400 }),
      },
    });
    const ppeFail = await runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['groups'],
    });
    expect(ppeFail.isError).not.toBe(true);
    const ppeStructured = ppeFail.structuredContent as {
      errored: unknown[];
      found: Array<{ groups?: Array<Record<string, unknown>> }>;
      notice?: string;
    };
    expect(ppeStructured.errored).toEqual([]);
    expect(ppeStructured.found[0]?.groups).toEqual([SCRIPPS_AFFILIATION]);
    expect(ppeStructured.found[0]?.groups?.[0]).not.toHaveProperty('npi');
    expect(ppeStructured.notice).toMatch(/Public Provider Enrollment|group NPIs/i);
  });

  it('honors the 52 s deadline and rethrows ctx.signal abort as RequestCancelled on include: ["groups"]', async () => {
    vi.useFakeTimers();
    const spy = stubGroups();
    vi.spyOn(NppesService.prototype, 'getByNumber').mockImplementation(
      (npi) =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              npi,
              type: 'individual',
              status: 'active',
              name: 'TEST PROVIDER',
              taxonomies: [],
              addresses: [],
              practiceLocations: [],
              identifiers: [],
              otherNames: [],
              endpoints: [],
            });
          }, 53_000);
        }),
    );

    const pending = runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['groups'],
    });
    await vi.advanceTimersByTimeAsync(53_000);
    const timedOut = await pending;
    vi.useRealTimers();

    expect(timedOut.isError).not.toBe(true);
    expect(spy.counts().cmsDataCalls).toBe(0);
    expect(
      (timedOut.structuredContent as { found: Array<Record<string, unknown>> }).found[0],
    ).not.toHaveProperty('groups');
    expect((timedOut.structuredContent as { notice?: string }).notice).toMatch(
      /Reassignment|group practice/i,
    );

    vi.restoreAllMocks();
    vi.spyOn(deactivationReport, 'read').mockResolvedValue({
      status: 'ok',
      snapshot: { asOf: '2026-12-14', dates: new Map() },
      weeks: [],
    });
    initCmsDataService();
    const controller = new AbortController();
    stubGroups({
      cmsData: {
        [CMS_DATASET_IDS.reassignments]: () => {
          controller.abort(new DOMException('Caller cancelled', 'AbortError'));
          return new Response('[]', { status: 200 });
        },
      },
    });
    const aborted = await runToolContract(
      getProviderTool,
      { npis: '1912261025', include: ['groups'] },
      { context: { signal: controller.signal } },
    );
    expect(aborted).toMatchObject({
      isError: true,
      structuredContent: { error: { code: JsonRpcErrorCode.RequestCancelled } },
    });
  });

  it('reads back Markdown-active characters in groups fields and cmsReleases.reassignments', async () => {
    stubGroups({
      cmsData: {
        [CMS_DATASET_IDS.reassignments]: [
          {
            'Group Enrollment ID': 'O20031124000822',
            'Group Legal Business Name': 'Scripps *Health* &amp; [Clinic](x) _Z_',
            'Group State Code': 'CA',
            'Group Reassignments and Physician Assistants': '42',
            'Individual NPI': '1912261025',
          },
        ],
      },
      cmsMeta: {
        [CMS_DATASET_IDS.reassignments]: {
          meta: { success: true },
          data: [{ name: 'Reassignment *Dec* [2026](x)' }],
        },
      },
    });

    const result = await runToolContract(getProviderTool, {
      npis: '1912261025',
      include: ['groups'],
    });
    expect(result.isError).not.toBe(true);
    const {
      totalCount: _t,
      notice: _n,
      ...output
    } = result.structuredContent as Record<string, unknown>;
    expectReadsBack(getProviderTool.output, output as z.infer<typeof getProviderTool.output>, (v) =>
      textOf(getProviderTool.format!(v)),
    );
  });

  interface MedicareOutput {
    cmsReleases?: Record<string, string>;
    found: Array<{
      medicare?: { enrollments?: unknown[]; revocations?: unknown[] };
      npi: string;
    }>;
    notice?: string;
  }

  async function medicareOf(npis: string[], include: ('groups' | 'medicare')[] = ['medicare']) {
    const result = await runToolContract(getProviderTool, { npis, include });
    expect(result.isError).not.toBe(true);
    return {
      structured: result.structuredContent as unknown as MedicareOutput,
      text: textOf(result.content),
    };
  }

  describe('additional NPIs (#71)', () => {
    const listed = {
      [CMS_DATASET_IDS.enrollments]: [...cmsPpe, ...ADDITIONAL_NPI_ROWS.enrollments],
      [CMS_DATASET_IDS.revocations]: [...cmsRevoked, ...ADDITIONAL_NPI_ROWS.revocations],
    };
    const OAKTREE = {
      state: 'SC',
      type: 'PART B SUPPLIER - CLINIC/GROUP PRACTICE',
      reason: '424.535(A)(3) Felonies',
      effectiveDate: '2021-12-07',
      barEndDate: '2031-12-08',
    };
    const UNREAD =
      'CMS prints one NPI per enrollment and lists any others in a companion file, which could not be read for: Public Provider Enrollment (enrollments), Revoked Providers (revocations). Enrollments that list a requested NPI as an additional one may be missing from these results, so an empty result does not rule one out; retry the call.';

    const LISTED_UNDER =
      "Enrollments and revocations with listedUnderNpi are printed under that NPI, which can belong to a different organization or person; look it up with npi_get_provider before treating them as the requested provider's own.";

    it('gives a revocation to the NPI it is printed under and the one it lists, on both surfaces', async () => {
      stubGroups({ cmsData: listed });
      const { structured, text } = await medicareOf(['1154308617', '1548247018']);
      expect(structured.found.map((r) => r.medicare?.revocations)).toEqual([
        [OAKTREE],
        [{ ...OAKTREE, listedUnderNpi: '1154308617' }],
      ]);
      expect(structured.found.map((r) => r.medicare?.enrollments)).toEqual([[], []]);
      expect(structured.notice).toBe(`${LISTED_UNDER} Found 2.`);
      expect((await medicareOf(['1154308617'])).structured).not.toHaveProperty('notice');
      const line =
        '- SC — PART B SUPPLIER - CLINIC/GROUP PRACTICE — reason: 424.535(A)(3) Felonies — effective 2021-12-07 — bar ends 2031-12-08';
      expect(text.split('\n').filter((l) => l.startsWith('- SC'))).toEqual([
        line,
        `${line} — listed under NPI 1154308617`,
      ]);
    });

    it('shows the enrollment of another person that lists the NPI, on both surfaces', async () => {
      stubGroups({ cmsData: listed });
      const { structured, text } = await medicareOf(['1922062512']);
      expect(structured.found[0]?.medicare?.enrollments).toEqual([
        {
          state: 'LA',
          type: 'PRACTITIONER - CARDIOVASCULAR DISEASE (CARDIOLOGY)',
          canBill: true,
          listedUnderNpi: '1093779522',
        },
      ]);
      expect(text).toContain(
        '- LA — PRACTITIONER - CARDIOVASCULAR DISEASE (CARDIOLOGY) — can bill: yes — listed under NPI 1093779522',
      );
      expect(structured.notice).toBe(`${LISTED_UNDER} Found 1.`);
      expect(text).toContain(`> ${LISTED_UNDER} Found 1.`);
    });

    it('names both datasets whose companion file is unread, without calling either unreadable', async () => {
      stubGroups({ cmsData: listed, companion: () => new Response('gone', { status: 404 }) });
      const { structured, text } = await medicareOf(['1548247018']);
      expect(structured.found[0]?.medicare).toMatchObject({ enrollments: [], revocations: [] });
      expect(structured.notice).toBe(`${UNREAD} Found 1.`);
      expect(text).toContain(`> ${UNREAD} Found 1.`);
      expect(Object.keys(structured.cmsReleases ?? {})).toHaveLength(4);
    });

    it('names the enrollment whose details are missing, and why', async () => {
      const spy = stubGroups({ cmsData: listed });
      const missing = await medicareOf(['1225763881']);
      expect(missing.structured.found[0]?.medicare?.enrollments).toEqual([]);
      expect(missing.structured.notice).toBe(
        'CMS lists NPI 1225763881 as an additional NPI on enrollment(s) O20040720000122, but Public Provider Enrollment (enrollments) has no matching row, so the details are unknown. Found 1.',
      );
      expect(missing.text).toContain('on enrollment(s) O20040720000122, but Public Provider');

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) =>
          String(input).includes('ENRLMT_ID')
            ? new Response('bad', { status: 400 })
            : spy.fetchSpy(input),
        ),
      );
      const unread = await medicareOf(['1548247018', '1114453883']);
      expect(unread.structured.notice).toBe(
        'CMS lists NPI 1114453883 as an additional NPI on enrollment(s) O20031104000408, O20181001002845, O20181105001369 in Public Provider Enrollment (enrollments), but the details could not be read; retry the call. CMS lists NPI 1548247018 as an additional NPI on enrollment(s) O20031103000265 in Revoked Providers (revocations), but the details could not be read; retry the call. Found 2.',
      );
    });

    it('gives only the existing notice when the dataset itself is unread', async () => {
      stubGroups({
        cmsData: {
          ...listed,
          [CMS_DATASET_IDS.revocations]: () => new Response('', { status: 400 }),
        },
      });
      const { structured } = await medicareOf(['1548247018']);
      expect(structured.found[0]?.medicare).not.toHaveProperty('revocations');
      expect(structured.notice).toBe(
        'CMS Medicare data could not be read for: Revoked Providers (revocations). Omitted field(s) indicate unavailable data rather than absence; retry the call. Found 1.',
      );
    });

    it('downloads each companion file once for include: ["medicare"], and none otherwise', async () => {
      const spy = stubGroups({ cmsData: listed });
      await runToolContract(getProviderTool, { npis: '1912261025' });
      await runToolContract(getProviderTool, { npis: '1912261025', include: [] });
      await medicareOf(['1912261025'], ['groups']);
      expect(spy.counts().companionCalls).toBe(0);
      await medicareOf(['1912261025']);
      await medicareOf(['1912261025'], ['medicare', 'groups']);
      expect(spy.counts().companionCalls).toBe(2);
    });

    it('says a group can have other NPIs, where it gives the one CMS prints', () => {
      const described = (path: string) =>
        path
          .split('.')
          .reduce<{ [key: string]: unknown }>(
            (node, key) => node[key] as { [key: string]: unknown },
            z.toJSONSchema(getProviderTool.output) as { [key: string]: unknown },
          ).description;
      const record = 'properties.found.items.properties';
      const npi = described(`${record}.groups.items.properties.npi`);
      expect(npi).toContain('a different NPI does not rule this group out');
      expect(npi).toContain('group_npi checks one');
      expect(described('properties.cmsReleases')).toContain('named in the notice');
      for (const field of ['enrollments', 'revocations']) {
        const path = `${record}.medicare.properties.${field}`;
        expect(described(path)).toContain('unless the notice names this NPI');
        expect(described(`${path}.items.properties.listedUnderNpi`)).toContain(
          'can belong to a different organization or person',
        );
      }
    });
  });

  describe('undated datasets (#76)', () => {
    const NAMES = {
      enrollments: 'Public Provider Enrollment (enrollments)',
      orderRefer: 'Order and Referring (orderRefer)',
      optOuts: 'Opt Out Affidavits (optOuts)',
      revocations: 'Revoked Providers (revocations)',
      reassignments: 'Revalidation Reassignment (reassignments)',
    };
    type Key = keyof typeof NAMES;
    const undated = (...keys: Key[]) =>
      `CMS returned no release label for: ${keys.map((key) => NAMES[key]).join(', ')}. The results were read, but their release date is unknown; retry the call to get it.`;
    /** Every reply without its label, each companion file still listed. */
    const unlabeled = Object.fromEntries(
      (Object.keys(NAMES) as Key[]).map((key) => {
        const { data } = cmsResources[key] as { data: unknown[] };
        return [CMS_DATASET_IDS[key], { data: [{}, ...data.slice(1)] }];
      }),
    );
    const unread = () => new Response('bad', { status: 400 });

    it.each<
      [string, ('groups' | 'medicare')[], string, Partial<Record<Key, () => Response>>, string]
    >([
      [
        'medicare',
        ['medicare'],
        '1912261025',
        {},
        undated('enrollments', 'orderRefer', 'optOuts', 'revocations'),
      ],
      ['groups', ['groups'], '1912261025', {}, undated('enrollments', 'reassignments')],
      ['groups without affiliations', ['groups'], '1497711311', {}, undated('reassignments')],
      [
        'groups whose PPE join failed',
        ['groups'],
        '1912261025',
        { enrollments: unread },
        `CMS Public Provider Enrollment could not be read to resolve group NPIs; groups are returned without organization NPIs. Retry the call to resolve them. ${undated('reassignments')}`,
      ],
      [
        'both, PPE named once',
        ['medicare', 'groups'],
        '1912261025',
        {},
        undated('enrollments', 'orderRefer', 'optOuts', 'revocations', 'reassignments'),
      ],
      [
        'both, one dataset unread',
        ['medicare', 'groups'],
        '1912261025',
        { optOuts: unread },
        `CMS Medicare data could not be read for: Opt Out Affidavits (optOuts). Omitted field(s) indicate unavailable data rather than absence; retry the call. ${undated('enrollments', 'orderRefer', 'revocations', 'reassignments')}`,
      ],
    ])('names the datasets read without a label for %s', async (_, include, npi, data, notice) => {
      const cmsData = Object.fromEntries(
        Object.entries(data).map(([key, answer]) => [CMS_DATASET_IDS[key as Key], answer]),
      );
      stubGroups({ cmsMeta: unlabeled, cmsData });
      const { structured, text } = await medicareOf([npi], include);
      expect(structured).not.toHaveProperty('cmsReleases');
      expect(structured.notice).toBe(`${notice} Found 1.`);
      expect(text).toContain(`> ${notice} Found 1.`);
    });

    it('names only the dataset whose label is missing, and repeats until it resolves', async () => {
      const cmsMeta: Record<string, unknown> = {
        [CMS_DATASET_IDS.orderRefer]: () => new Response('missing', { status: 404 }),
      };
      stubGroups({ cmsMeta });
      for (let call = 0; call < 2; call++) {
        const { structured } = await medicareOf(['1912261025']);
        expect(structured.notice).toBe(`${undated('orderRefer')} Found 1.`);
        expect(Object.keys(structured.cmsReleases ?? {})).toEqual([
          'enrollments',
          'optOuts',
          'revocations',
        ]);
      }
      delete cmsMeta[CMS_DATASET_IDS.orderRefer];
      const { structured } = await medicareOf(['1912261025']);
      expect(structured.cmsReleases?.orderRefer).toBe('Order and Referring Dec 22, 2026');
      expect(structured).not.toHaveProperty('notice');
    });

    it('says nothing without a record or an include', async () => {
      stubGroups({ cmsMeta: unlabeled, nppesByNpi: { '1407028269': null } });
      const plain = await runToolContract(getProviderTool, { npis: '1912261025' });
      expect(plain.structuredContent).not.toHaveProperty('notice');
      const { structured } = await medicareOf(['1407028269'], ['medicare', 'groups']);
      expect(structured.found).toEqual([]);
      expect(structured.notice).not.toContain('release label');
    });
  });

  describe('enrollment IDs and revalidation dates (#72, #83)', () => {
    const DATE_NOTICE =
      'Each revalidation due date is the one CMS lists for that enrollment alone. Past dates stay listed, and CMS does not report whether the revalidation happened, so a past date shows neither a lapsed nor a completed revalidation.';
    const several = {
      [CMS_DATASET_IDS.enrollments]: [
        ...cmsPpe,
        ...loadCms<Record<string, string>[]>('several-enrollments-ppe.json'),
      ],
      [CMS_DATASET_IDS.reassignments]: loadCms<Record<string, string>[]>(
        'several-enrollments-reassignment.json',
      ),
    };

    /** The practices list as the text renders it, from its label to the next blank line. */
    function practices(text: string): string[] {
      const lines = text.split('\n');
      const start = lines.indexOf('**Medicare group practices:**');
      return lines.slice(start + 1, lines.indexOf('', start));
    }

    it('gives each affiliation its own enrollment IDs and dates on both surfaces, from the same requests', async () => {
      const spy = stubGroups({ cmsData: several });
      const result = await runToolContract(getProviderTool, {
        npis: '1083346050',
        include: ['groups'],
      });
      expect(result.isError).not.toBe(true);
      expect(spy.counts()).toMatchObject({ nppesCalls: 1, cmsDataCalls: 2, cmsMetaCalls: 2 });

      const structured = result.structuredContent as {
        found: Array<{ groups?: unknown[] }>;
        notice?: string;
      };
      const wa = [{ enrollmentId: 'I20220824000157', revalidationDue: 'TBD' }];
      const id = [{ enrollmentId: 'I20250523002229', revalidationDue: 'TBD' }];
      expect(structured.found[0]?.groups).toEqual([
        {
          npi: '1326005851',
          enrollmentId: 'O20040212000971',
          name: 'Community Health Association Of Spokane',
          state: 'WA',
          reassignments: 348,
          revalidationDue: '2027-01-31',
          individualEnrollments: wa,
        },
        {
          npi: '1861867426',
          enrollmentId: 'O20250630001014',
          name: 'Meza Consulting Llc',
          state: 'ID',
          reassignments: 26,
          revalidationDue: 'TBD',
          individualEnrollments: id,
        },
        {
          npi: '1932725215',
          enrollmentId: 'O20200715002977',
          name: 'Meza Post Acute And Long Term Care Pllc',
          state: 'ID',
          reassignments: 26,
          revalidationDue: '2026-07-31',
          individualEnrollments: id,
        },
        {
          npi: '1932725215',
          enrollmentId: 'O20230324002606',
          name: 'Meza Post Acute And Long Term Care Pllc',
          state: 'WA',
          reassignments: 26,
          revalidationDue: 'TBD',
          individualEnrollments: wa,
        },
        {
          npi: '1558408104',
          enrollmentId: 'O20040317000253',
          name: 'Arthritis Northwest Pllc',
          state: 'WA',
          reassignments: 14,
          revalidationDue: 'TBD',
          individualEnrollments: wa,
        },
      ]);
      expect(structured.notice).toBe(`${DATE_NOTICE} Found 1.`);

      const text = textOf(result.content);
      expect(practices(text)).toEqual([
        '- Community Health Association Of Spokane — NPI 1326005851 — WA — 348 reassignments — group enrollment O20040212000971 — revalidation due date 2027-01-31',
        '  - Individual enrollment I20220824000157 — revalidation due date TBD',
        '- Meza Consulting Llc — NPI 1861867426 — ID — 26 reassignments — group enrollment O20250630001014 — revalidation due date TBD',
        '  - Individual enrollment I20250523002229 — revalidation due date TBD',
        '- Meza Post Acute And Long Term Care Pllc — NPI 1932725215 — ID — 26 reassignments — group enrollment O20200715002977 — revalidation due date 2026-07-31',
        '  - Individual enrollment I20250523002229 — revalidation due date TBD',
        '- Meza Post Acute And Long Term Care Pllc — NPI 1932725215 — WA — 26 reassignments — group enrollment O20230324002606 — revalidation due date TBD',
        '  - Individual enrollment I20220824000157 — revalidation due date TBD',
        '- Arthritis Northwest Pllc — NPI 1558408104 — WA — 14 reassignments — group enrollment O20040317000253 — revalidation due date TBD',
        '  - Individual enrollment I20220824000157 — revalidation due date TBD',
      ]);
      expect(text).toContain(`> ${DATE_NOTICE} Found 1.`);
    });

    it('repeats one dated individual enrollment under each group, and lists two under one group', async () => {
      stubGroups({ cmsData: several });
      const result = await runToolContract(getProviderTool, {
        npis: ['1275769465', '1003027319'],
        include: ['groups'],
      });
      expect(result.isError).not.toBe(true);
      const { found } = result.structuredContent as {
        found: Array<{
          groups?: Array<{
            enrollmentId: string;
            individualEnrollments?: unknown[];
            revalidationDue?: string;
          }>;
        }>;
      };
      const carter = [{ enrollmentId: 'I20130924000002', revalidationDue: '2023-09-30' }];
      expect(
        found[0]?.groups?.map((g) => [g.enrollmentId, g.revalidationDue, g.individualEnrollments]),
      ).toEqual([
        ['O20040407001159', '2024-08-31', carter],
        ['O20160802001226', 'TBD', carter],
        ['O20031215000499', 'TBD', carter],
      ]);
      expect(found[1]?.groups).toHaveLength(2);
      expect(found[1]?.groups?.[1]).toMatchObject({
        enrollmentId: 'O20031119000948',
        individualEnrollments: [
          {
            enrollmentId: 'I20070801000544',
            revalidationDue: 'TBD',
            state: 'HI',
            specialty: 'Nurse Practitioner',
          },
          {
            enrollmentId: 'I20150827002629',
            revalidationDue: 'TBD',
            state: 'HI',
            specialty: 'Certified Clinical Nurse Specialist (Cns)',
          },
        ],
      });

      const lines = textOf(result.content).split('\n');
      expect(
        lines.filter(
          (l) =>
            l === '  - Individual enrollment I20130924000002 — revalidation due date 2023-09-30',
        ),
      ).toHaveLength(3);
      const kaiser = lines.findIndex((l) => l.startsWith('- Kaiser Foundation Health Plan Inc — '));
      expect(lines.slice(kaiser + 1, kaiser + 3)).toEqual([
        '  - Individual enrollment I20070801000544 — HI — Nurse Practitioner — revalidation due date TBD',
        '  - Individual enrollment I20150827002629 — HI — Certified Clinical Nurse Specialist (Cns) — revalidation due date TBD',
      ]);
    });

    it('adds the date caveat to other guidance, for an individual date alone too, and never for TBD or a blank', async () => {
      const spokane = loadCms<Record<string, string>[]>('spokane-reassignment.json');
      const [scripps] = spokane.filter((r) => r['Individual NPI'] === '1912261025');
      const noticeFor = async (cells: Record<string, string>, npis: string[]) => {
        initCmsDataService();
        stubGroups({
          nppesByNpi: { '1558408104': orgRecordFor('1558408104', 'ARTHRITIS NORTHWEST PLLC') },
          cmsData: { [CMS_DATASET_IDS.reassignments]: [{ ...scripps, ...cells }] },
        });
        const result = await runToolContract(getProviderTool, { npis, include: ['groups'] });
        expect(result.isError).not.toBe(true);
        return (result.structuredContent as { notice?: string }).notice;
      };

      expect(await noticeFor({ 'Individual Due Date': '09/30/2023' }, ['1912261025'])).toBe(
        `${DATE_NOTICE} Found 1.`,
      );
      const both = await noticeFor({ 'Group Due Date': '09/30/2023' }, [
        '1912261025',
        '1558408104',
      ]);
      expect(both).toContain('use npi_search_providers with group_npi');
      expect(both).toContain(DATE_NOTICE);
      expect(await noticeFor({}, ['1912261025'])).toBeUndefined();
      expect(
        await noticeFor({ 'Group Due Date': '', 'Individual Due Date': ' ' }, ['1912261025']),
      ).toBeUndefined();
    });
  });
});
