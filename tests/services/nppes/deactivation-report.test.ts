/**
 * @fileoverview Exercise the CMS index, nested ZIPs, workbook validation, failure causes and shared refresh.
 * @module tests/services/nppes/deactivation-report.test
 */
import { strToU8, zipSync } from 'fflate';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DeactivationReport,
  type DeactivationReportResult,
} from '@/services/nppes/deactivation-report.js';

const index = 'https://download.cms.gov/nppes/NPI_Files.html';
const filename = 'NPPES_Deactivated_NPI_Report_121426_V2.zip';
const html = `<a href='./${filename}'>Monthly</a>`;
const names = [
  'NPPES Deactivated Records as of Dec 14 2026',
  'NPI',
  'NPPES Deactivation Date',
  '1407028269',
  '11/08/2026',
  '1659123131',
  '12/14/2026',
];
const strings = `<sst count="7" uniqueCount="7">${names.map((name) => `<si><t>${name}</t></si>`).join('')}</sst>`;
const sheet = `<worksheet><dimension ref="A1:B4"/><sheetData>${[[0], [1, 2], [3, 4], [5, 6]].map((cells, i) => `<row r="${i + 1}">${cells.map((cell, j) => `<c r="${j ? 'B' : 'A'}${i + 1}" t="s" s="0"><v>${cell}</v></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`;
function archive(sst = strings, xml = sheet, prefix = '') {
  return zipSync({
    [`${prefix}NPPES Deactivated NPI Report 20261214.xlsx`]: zipSync({
      'xl/sharedStrings.xml': strToU8(sst),
      'xl/worksheets/sheet1.xml': strToU8(xml),
    }),
  });
}
const signal = new AbortController().signal;
function serve() {
  const mock = vi.fn(async (url: string) =>
    url === index ? new Response(html) : new Response(archive()),
  );
  vi.stubGlobal('fetch', mock);
  return mock;
}
function snapshotOf(res: DeactivationReportResult) {
  expect(res.status).toBe('ok');
  return res.status === 'ok' ? res.snapshot : undefined;
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('shares one validated snapshot, refreshes after 24 hours and discards failures', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const mock = serve();
  const report = new DeactivationReport();
  const results = await Promise.all(Array.from({ length: 20 }, () => report.read(signal)));
  const first = snapshotOf(results[0]!);
  expect(first?.dates.get('1407028269')).toBe('2026-11-08');
  expect(first?.dates.get('1659123131')).toBe('2026-12-14');
  expect(first?.asOf).toBe('2026-12-14');
  expect(mock.mock.calls).toEqual([
    [index, expect.objectContaining({ redirect: 'error' })],
    [new URL(filename, index).href, expect.objectContaining({ redirect: 'error' })],
  ]);
  vi.setSystemTime(Date.now() + 86_399_999);
  expect(snapshotOf(await report.read(signal))).toBe(first);
  vi.setSystemTime(Date.now() + 1);
  mock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect(await report.read(signal)).toEqual({ status: 'failed', cause: 'download_failed' });
  expect(snapshotOf(await report.read(signal))?.dates.size).toBe(2);
  expect(mock).toHaveBeenCalledTimes(5);
});

it('uses the worksheet title for the report date independently of the download filename', async () => {
  serve()
    .mockResolvedValueOnce(new Response(html))
    .mockResolvedValueOnce(new Response(archive(strings.replace('Dec 14', 'Dec 15'))));
  expect(snapshotOf(await new DeactivationReport().read(signal))?.asOf).toBe('2026-12-15');
});

it('rejects excessive workbook expansion before parsing entries', async () => {
  const data = archive();
  const directory = Buffer.from(data).lastIndexOf(Buffer.from([80, 75, 1, 2]));
  expect(directory).toBeGreaterThan(0);
  new DataView(data.buffer, data.byteOffset).setUint32(directory + 24, (16 << 20) + 1, true);
  serve().mockResolvedValueOnce(new Response(html)).mockResolvedValueOnce(new Response(data));
  expect(await new DeactivationReport().read(signal)).toEqual({
    status: 'failed',
    cause: 'unreadable',
  });
});

it.each([
  ['bad title', archive(strings.replace('Dec', 'Foo'))],
  ['bad headers', archive(strings.replace('Date', 'Day'))],
  ['bad day', archive(strings.replace('12/14', '02/30'))],
  ['after report', archive(strings.replace('12/14', '12/15'))],
  ['bad NPI', archive(strings.replace('1659123131', '1659123132'))],
  ['duplicate', archive(strings.replace('1659123131', '1407028269'))],
  ['missing row', archive(strings, sheet.replace('r="4"', 'r="5"'))],
  ['missing cell', archive(strings, sheet.replace('B4" t', 'A4" t'))],
  ['bad index', archive(strings, sheet.replace('>6<', '>9<'))],
  ['truncated worksheet', archive(strings, sheet.slice(0, -1))],
  ['wrong counts', archive(strings.replace('count="7"', 'count="6"'))],
  ['missing shared string', archive(strings.replace('uniqueCount="7"', 'uniqueCount="8"'))],
  ['no worksheet rows', archive(strings, sheet.replace('A1:B4', 'A1:B2'))],
  ['truncated shared strings', archive(strings.slice(0, -1))],
  ['unparsed row', archive(strings, sheet.replace('</sheetData>', '<row/></sheetData>'))],
  ['missing workbook', archive(strings, sheet, 'other')],
  ['unexpected path', archive(strings, sheet, '../')],
  ['invalid zip', strToU8('invalid')],
] as const)(
  'rejects the entire report on %s as unreadable and retries next time',
  async (_, bad) => {
    const mock = serve();
    mock.mockResolvedValueOnce(new Response(html)).mockResolvedValueOnce(new Response(bad));
    const report = new DeactivationReport();
    expect(await report.read(signal)).toEqual({ status: 'failed', cause: 'unreadable' });
    expect(snapshotOf(await report.read(signal))?.dates.size).toBe(2);
    expect(mock).toHaveBeenCalledTimes(4);
  },
);

it.each(
  [
    html.replace('./', 'https://other.test/'),
    html.replace('V2', 'V1'),
    'x'.repeat((1 << 20) + 1),
  ].map((body, i) => ({ body, i })),
)('stops on an invalid index ($i) as unreadable', async ({ body }) => {
  const mock = serve().mockResolvedValueOnce(new Response(body));
  expect(await new DeactivationReport().read(signal)).toEqual({
    status: 'failed',
    cause: 'unreadable',
  });
  expect(mock).toHaveBeenCalledTimes(1);
});

it('shares a refresh across different wait budgets and serves cached evidence without waiting', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending = Promise.withResolvers<Response>();
  const mock = serve().mockReturnValueOnce(pending.promise);
  const report = new DeactivationReport();
  const expired = report.read(signal, 0);
  expect(mock).not.toHaveBeenCalled();
  expect(await expired).toEqual({ status: 'failed', cause: 'timeout' });
  const late = report.read(signal, 100);
  const fresh = report.read(signal);
  await vi.advanceTimersByTimeAsync(100);
  expect(await late).toEqual({ status: 'failed', cause: 'timeout' });
  pending.resolve(new Response(html));
  expect(snapshotOf(await fresh)?.dates.size).toBe(2);
  expect(snapshotOf(await report.read(signal, 0))?.asOf).toBe('2026-12-14');
  expect(mock).toHaveBeenCalledTimes(2);
});

it('keeps the refresh alive for another waiter', async () => {
  const pending = Promise.withResolvers<Response>();
  const mock = serve().mockReturnValueOnce(pending.promise);
  const report = new DeactivationReport();
  const caller = new AbortController();
  const first = report.read(caller.signal);
  const second = report.read(signal);
  caller.abort();
  await expect(first).rejects.toBe(caller.signal.reason);
  pending.resolve(new Response(html));
  expect(snapshotOf(await second)?.dates.size).toBe(2);
  expect(mock).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  'aborts the download on last cancellation or timeout (caller abort %s)',
  async (cancel) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const caller = new AbortController();
    const warn = vi.fn();
    const log = { warning: warn };
    const mock = serve();
    let aborted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, { signal }: RequestInit) =>
          new Promise<Response>((_, reject) => {
            signal?.addEventListener('abort', () => {
              aborted = true;
              reject(signal.reason);
            });
          }),
      ),
    );
    const report = new DeactivationReport();
    const read = report.read(caller.signal, undefined, log);
    if (cancel) {
      caller.abort();
      await expect(read).rejects.toBe(caller.signal.reason);
      await expect(report.read(caller.signal, undefined, log)).rejects.toBe(caller.signal.reason);
      // Caller cancellation is not an upstream refresh failure.
      expect(warn).not.toHaveBeenCalled();
    } else {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await read).toEqual({ status: 'failed', cause: 'timeout' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[1]).toMatchObject({ cause: 'timeout' });
    }
    expect(aborted).toBe(true);
    vi.stubGlobal('fetch', mock);
    expect(snapshotOf(await report.read(signal))?.dates.size).toBe(2);
  },
);

it('distinguishes HTTP/network download failures and unreadable reports while logging once per failed refresh (#65)', async () => {
  const warn = vi.fn();
  const log = { warning: warn };
  const report = new DeactivationReport();

  // 403 on index — 3 concurrent waiters log once.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 403 })),
  );
  const concurrent = await Promise.all([
    report.read(signal, undefined, log),
    report.read(signal, undefined, log),
    report.read(signal, undefined, log),
  ]);
  for (const res of concurrent) {
    expect(res).toEqual({ status: 'failed', cause: 'download_failed' });
  }
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[1]).toMatchObject({ cause: 'download_failed', httpStatus: 403 });

  // Network error on fetch → download_failed, logged once.
  warn.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Promise.reject(new TypeError('network down'))),
  );
  expect(await report.read(signal, undefined, log)).toEqual({
    status: 'failed',
    cause: 'download_failed',
  });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[1]).toMatchObject({ cause: 'download_failed' });

  // Unreadable workbook format → unreadable, logged once.
  warn.mockClear();
  serve()
    .mockResolvedValueOnce(new Response(html))
    .mockResolvedValueOnce(new Response(strToU8('not-a-zip')));
  expect(await report.read(signal, undefined, log)).toEqual({
    status: 'failed',
    cause: 'unreadable',
  });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[1]).toMatchObject({ cause: 'unreadable' });
});
