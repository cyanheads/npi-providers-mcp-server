/**
 * @fileoverview Exercise the CMS index, nested ZIPs, workbook validation, failure causes and shared
 * refresh, and the weekly files read on top of the monthly report.
 * @module tests/services/nppes/deactivation-report.test
 */
import { setImmediate } from 'node:timers/promises';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findDeactivation } from '@/services/nppes/deactivation-evidence.js';
import {
  DeactivationReport,
  type DeactivationReportResult,
} from '@/services/nppes/deactivation-report.js';
import { parseDeactivationReport } from '@/services/nppes/deactivation-workbook.js';
import {
  CMS_INDEX as index,
  monthlyArchive,
  nppesFixture,
  numberedNpi,
  WEEKLY_HEADER,
  weeklyArchive,
  weeklyRow,
} from '../../helpers/cms-files.js';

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

it('leaves the event loop turning while it reads a long monthly report (#81)', async () => {
  const rows = Array.from({ length: 20_000 }, (_, i) => [numberedNpi(i), '12/14/2026'] as const);
  // Inflating takes turns too, over a thousand here. A stored member takes none, so every turn
  // counted below is one the reader gave up.
  const stored = (archive: Uint8Array): Buffer => {
    const members = Object.entries(unzipSync(archive)).map(([name, body]) => [
      name,
      name.endsWith('.xlsx') ? stored(body) : body,
    ]);
    return Buffer.from(zipSync(Object.fromEntries(members), { level: 0 }));
  };
  const archive = stored(monthlyArchive(rows));
  let turns = 0;
  let reading = true;
  const counting = (async () => {
    while (reading) {
      await setImmediate();
      turns++;
    }
  })();
  const { dates } = await parseDeactivationReport(archive, '121426', signal);
  reading = false;
  await counting;
  expect(dates.size).toBe(20_000);
  expect(dates.get(numberedNpi(19_999))).toBe('2026-12-14');
  // 40,000 strings and 20,000 rows, each read 4,096 to a turn.
  expect(turns).toBeGreaterThanOrEqual(13);
});

describe('weekly files on top of the monthly report (#81)', () => {
  const W51 = 'NPPES_Data_Dissemination_121426_122026_Weekly_V2.zip';
  const W52 = 'NPPES_Data_Dissemination_122126_122726_Weekly_V2.zip';
  const archives: Record<string, Buffer> = {
    [filename]: monthlyArchive([
      ['1407028269', '11/08/2026'],
      ['1659123131', '12/14/2026'],
      ['1285439166', '02/19/2025'],
      ['1588497796', '08/28/2026'],
    ]),
    [W51]: weeklyArchive('20261214-20261220', nppesFixture('npidata_pfile_20261214-20261220.csv')),
    [W52]: weeklyArchive('20261221-20261227', nppesFixture('npidata_pfile_20261221-20261227.csv')),
  };
  const realIndex = nppesFixture('NPI_Files.html.txt');
  const links = (...names: string[]) =>
    [filename, ...names].map((name) => `<a href='./${name}'>${name}</a>`).join('\n');

  type Respond = (init: RequestInit) => Promise<Response>;
  /** Serve the index and the archives, `overrides` first. Unknown files answer 404, as CMS does. */
  function serveFiles(page = realIndex, overrides: Record<string, Respond> = {}) {
    const mock = vi.fn(async (url: string, init: RequestInit) => {
      const name = url.slice(url.lastIndexOf('/') + 1);
      if (overrides[name]) return overrides[name](init);
      if (url === index) return new Response(page);
      const body = archives[name];
      return body ? new Response(new Uint8Array(body)) : new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', mock);
    return mock;
  }
  const requested = (mock: ReturnType<typeof serveFiles>) =>
    mock.mock.calls.map(([url]) => url.slice(url.lastIndexOf('/') + 1));
  /** A response that never settles on its own, only with its request's abort. */
  const stall: Respond = ({ signal: request }) =>
    new Promise((_, reject) => {
      request?.addEventListener('abort', () => reject(request.reason));
    });

  function ok(result: DeactivationReportResult) {
    if (result.status !== 'ok') throw new Error(`failed: ${result.cause}`);
    const { snapshot, weeks } = result;
    return {
      dated: (npi: string) => findDeactivation(npi, snapshot, weeks),
      weeks: weeks.map((week) =>
        week.status === 'applied'
          ? `${week.from} to ${week.through}`
          : `${week.from} to ${week.through}: ${week.cause}`,
      ),
    };
  }
  const BOTH = ['2026-12-14 to 2026-12-20', '2026-12-21 to 2026-12-27'];

  /** Turn the event loop, where inflation runs, until `report` holds the first week. */
  async function untilFirstWeekIsRead(report: DeactivationReport) {
    const first = async () => {
      const result = await report.read(signal, 0);
      return result.status === 'ok' && result.weeks[0]?.status === 'applied';
    };
    while (!(await first())) await setImmediate();
  }

  beforeEach(() => {
    vi.useFakeTimers({
      now: new Date('2026-12-28T12:00:00Z'),
      toFake: ['Date', 'setTimeout', 'clearTimeout'],
    });
  });

  it('applies each later week in date order and requests every file once', async () => {
    const mock = serveFiles();
    const report = new DeactivationReport();
    const results = await Promise.all(Array.from({ length: 20 }, () => report.read(signal)));
    const { dated, weeks } = ok(results[19]!);
    expect(weeks).toEqual(BOTH);
    expect(dated('1821795782')).toMatchObject({ on: '2026-12-21', source: 'weekly' });
    expect(dated('1982834875')).toMatchObject({ on: '2026-12-21', source: 'weekly' });
    expect(dated('1285439166')).toMatchObject({ on: '2026-12-15', source: 'weekly' });
    expect(dated('1659123131')).toMatchObject({ on: '2026-12-14', source: 'monthly' });
    expect(dated('1407028269')).toMatchObject({ on: '2026-11-08', source: 'monthly' });
    expect(dated('1790852820')).toMatchObject({ on: '2026-12-23', source: 'weekly' });
    // In the monthly report, then active in W51; deactivated in W51, then active in W52.
    expect(dated('1588497796')).toBeUndefined();
    expect(dated('1427985977')).toBeUndefined();
    // The week that ended before the report and the monthly dissemination file are both listed.
    expect(requested(mock)).toEqual(['NPI_Files.html', filename, W51, W52]);
    for (const [, init] of mock.mock.calls) expect(init).toMatchObject({ redirect: 'error' });

    await report.read(signal);
    vi.setSystemTime(Date.now() + 86_399_000);
    await report.read(signal, 0);
    expect(mock).toHaveBeenCalledTimes(4);
    vi.setSystemTime(Date.now() + 1_000);
    await report.read(signal);
    expect(mock).toHaveBeenCalledTimes(8);
  });

  it('reads out-of-order responses in date order', async () => {
    const late = Promise.withResolvers<void>();
    serveFiles(realIndex, {
      [W51]: async () => {
        await late.promise;
        return new Response(new Uint8Array(archives[W51]!));
      },
      [W52]: async () => {
        late.resolve();
        return new Response(new Uint8Array(archives[W52]!));
      },
    });
    const { dated } = ok(await new DeactivationReport().read(signal));
    expect(dated('1427985977')).toBeUndefined();
    expect(dated('1790852820')).toMatchObject({ on: '2026-12-23' });
  });

  it.each([
    ['no later file', ['120726_121326_Weekly_V2']],
    ['only V.1 and monthly files', ['122126_122726_Weekly', 'December_2026_V2']],
    ['only a file that has not ended', ['122826_010327_Weekly_V2']],
    ['only an impossible week', ['133226_134026_Weekly_V2']],
  ])('requests no weekly file when the index lists %s', async (_, files) => {
    const page = links(...files.map((file) => `NPPES_Data_Dissemination_${file}.zip`));
    const mock = serveFiles(page);
    const { dated, weeks } = ok(await new DeactivationReport().read(signal));
    expect(weeks).toEqual([]);
    expect(dated('1285439166')).toEqual({ on: '2025-02-19', source: 'monthly', unsettled: false });
    expect(requested(mock)).toEqual(['NPI_Files.html', filename]);
  });

  it.each([
    ['absolute', `<a href="https://download.cms.gov/nppes/${W52}">`],
    ['bare', `<A HREF = ${W52}>`],
    ['on another host', `<a href="https://other.test/${W52}?v=1">`],
    ['listed twice', links(W52, W52)],
  ])('asks CMS once for a file whose link is %s', async (_, link) => {
    const mock = serveFiles(`${links(W51)}\n${link}`);
    expect(ok(await new DeactivationReport().read(signal)).weeks).toEqual(BOTH);
    expect(mock.mock.calls.map(([url]) => url).filter((url) => url.includes(W52))).toEqual([
      `https://download.cms.gov/nppes/${W52}`,
    ]);
  });

  it('names a week the index skips, without requesting it', async () => {
    const mock = serveFiles(links(W52));
    const { dated, weeks } = ok(await new DeactivationReport().read(signal));
    expect(weeks).toEqual(['2026-12-14 to 2026-12-20: not_listed', '2026-12-21 to 2026-12-27']);
    expect(dated('1285439166')).toEqual({ on: '2025-02-19', source: 'monthly', unsettled: true });
    expect(dated('1821795782')).toMatchObject({ on: '2026-12-21', unsettled: false });
    expect(requested(mock)).toEqual(['NPI_Files.html', filename, W52]);
  });

  const answer =
    (body: ConstructorParameters<typeof Response>[0], status = 200) =>
    async () =>
      new Response(body, { status });
  const brokenBody = async () =>
    new Response(
      new ReadableStream({
        start: (controller) => {
          controller.enqueue(new Uint8Array(9));
          controller.error(new TypeError('connection reset'));
        },
      }),
    );
  const refused = async () => Promise.reject(new TypeError('refused'));
  it.each([
    ['HTTP 404', answer(null, 404), 'download_failed'],
    ['HTTP 403', answer('denied', 403), 'download_failed'],
    ['HTTP 429', answer('slow down', 429), 'download_failed'],
    ['HTTP 503', answer('busy', 503), 'download_failed'],
    ['a refused connection', refused, 'download_failed'],
    ['a broken body', brokenBody, 'download_failed'],
    ['an HTML page', answer('<html><title>Maintenance</title></html>'), 'unreadable'],
    ['a truncated archive', answer(new Uint8Array(archives[W51]!.subarray(0, 900))), 'unreadable'],
    ['another week’s archive', answer(new Uint8Array(archives[W52]!)), 'unreadable'],
    ['an archive over 32 MiB', answer(new Uint8Array((32 << 20) + 1)), 'unreadable'],
  ] as const)('loses one file to %s, then asks only for it', async (_, respond, cause) => {
    const mock = serveFiles(realIndex, { [W51]: respond });
    const warning = vi.fn();
    const report = new DeactivationReport();
    const reads = [1, 2, 3].map(() => report.read(signal, undefined, { warning }));
    const monthly = { on: '2026-11-08', source: 'monthly' };
    for (const result of await Promise.all(reads)) {
      const { dated, weeks } = ok(result);
      expect(weeks).toEqual([`2026-12-14 to 2026-12-20: ${cause}`, '2026-12-21 to 2026-12-27']);
      expect(dated('1407028269')).toEqual({ ...monthly, unsettled: true });
      expect(dated('1821795782')).toEqual({ on: '2026-12-21', source: 'weekly', unsettled: false });
    }
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      'CMS weekly file could not be read.',
      expect.objectContaining({ cause, url: `https://download.cms.gov/nppes/${W51}` }),
    );
    expect(requested(mock)).toEqual(['NPI_Files.html', filename, W51, W52]);

    const recovered = serveFiles();
    const { dated, weeks } = ok(await report.read(signal));
    expect(weeks).toEqual(BOTH);
    expect(dated('1407028269')).toEqual({ ...monthly, unsettled: false });
    expect(requested(recovered)).toEqual([W51]);
  });

  it('makes no weekly request when the monthly report fails', async () => {
    const mock = serveFiles(realIndex, { [filename]: answer(null, 503) });
    expect(await new DeactivationReport().read(signal)).toEqual({
      status: 'failed',
      cause: 'download_failed',
    });
    expect(requested(mock)).toEqual(['NPI_Files.html', filename]);
  });

  it('gives the weekly set 30 seconds of its own and keeps what arrived', async () => {
    let stopped: unknown;
    const mock = serveFiles(realIndex, {
      [W52]: (init) => {
        init.signal?.addEventListener('abort', () => {
          stopped = init.signal?.reason;
        });
        return stall(init);
      },
    });
    const warning = vi.fn();
    const report = new DeactivationReport();
    const read = report.read(signal, 52_000, { warning });
    await untilFirstWeekIsRead(report);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(stopped).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    const { dated, weeks } = ok(await read);
    expect(weeks).toEqual(['2026-12-14 to 2026-12-20', '2026-12-21 to 2026-12-27: timeout']);
    expect(dated('1285439166')).toEqual({ on: '2026-12-15', source: 'weekly', unsettled: true });
    expect(dated('1821795782')).toBeUndefined();
    expect(stopped).toBeDefined();
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      'CMS weekly file could not be read.',
      expect.objectContaining({ cause: 'timeout' }),
    );
    expect(requested(mock)).toEqual(['NPI_Files.html', filename, W51, W52]);
  });

  it('gives a caller out of time what is read so far, and leaves the load to the others', async () => {
    const late = Promise.withResolvers<Response>();
    const mock = serveFiles(realIndex, { [W52]: () => late.promise });
    const warning = vi.fn();
    const report = new DeactivationReport();
    const short = report.read(signal, 1_000, { warning });
    const long = report.read(signal, 20_000, { warning });
    await untilFirstWeekIsRead(report);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ok(await short).weeks).toEqual([
      '2026-12-14 to 2026-12-20',
      '2026-12-21 to 2026-12-27: timeout',
    ]);
    late.resolve(new Response(new Uint8Array(archives[W52]!)));
    expect(ok(await long).weeks).toEqual(BOTH);
    expect(warning).not.toHaveBeenCalled();
    expect(requested(mock)).toEqual(['NPI_Files.html', filename, W51, W52]);
  });

  it('sends nothing for a caller with no time left, whatever is cached', async () => {
    const mock = serveFiles(realIndex, { [W52]: answer(null, 404) });
    const report = new DeactivationReport();
    await report.read(signal);
    mock.mockClear();
    const { dated, weeks } = ok(await report.read(signal, 0));
    expect(weeks).toEqual(['2026-12-14 to 2026-12-20', '2026-12-21 to 2026-12-27: timeout']);
    expect(dated('1285439166')).toMatchObject({ on: '2026-12-15' });
    expect(mock).not.toHaveBeenCalled();
  });

  it('lets one caller cancel without touching the others, and logs nothing', async () => {
    const late = Promise.withResolvers<Response>();
    const mock = serveFiles(realIndex, { [W52]: () => late.promise });
    const warning = vi.fn();
    const report = new DeactivationReport();
    const caller = new AbortController();
    const reason = new DOMException('Caller cancelled', 'AbortError');
    const leaving = report.read(caller.signal, undefined, { warning });
    const staying = report.read(signal, undefined, { warning });
    await untilFirstWeekIsRead(report);
    caller.abort(reason);
    await expect(leaving).rejects.toBe(reason);
    late.resolve(new Response(new Uint8Array(archives[W52]!)));
    expect(ok(await staying).weeks).toEqual(BOTH);
    expect(warning).not.toHaveBeenCalled();
    expect(mock).toHaveBeenCalledTimes(4);
  });

  it('stops the downloads when the last caller cancels, keeping the week already read', async () => {
    const stopped = Promise.withResolvers<void>();
    serveFiles(realIndex, {
      [W52]: (init) => stall(init).finally(() => stopped.resolve()),
    });
    const warning = vi.fn();
    const report = new DeactivationReport();
    const caller = new AbortController();
    const reason = new DOMException('Caller cancelled', 'AbortError');
    const read = report.read(caller.signal, undefined, { warning });
    await untilFirstWeekIsRead(report);
    caller.abort(reason);
    await expect(read).rejects.toBe(reason);
    await stopped.promise;
    expect(warning).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const retry = serveFiles();
    expect(ok(await report.read(signal)).weeks).toEqual(BOTH);
    expect(requested(retry)).toEqual([W52]);
  });

  it('reads a list longer than four files, across a year end, at most four at a time', async () => {
    vi.setSystemTime(new Date('2027-01-25T12:00:00Z'));
    const stamps = [
      ['121426', '122026'],
      ['122126', '122726'],
      ['122826', '010327'],
      ['010427', '011027'],
      ['011127', '011727'],
      ['011827', '012427'],
    ] as const;
    const long = (stamp: string) => `20${stamp.slice(4)}${stamp.slice(0, 4)}`;
    let open = 0;
    let most = 0;
    const overrides: Record<string, Respond> = {};
    for (const [from, through] of stamps) {
      const date = `${through.slice(0, 2)}/${through.slice(2, 4)}/20${through.slice(4)}`;
      const row = weeklyRow('1821795782', { 'NPI Deactivation Date': date });
      const body = weeklyArchive(`${long(from)}-${long(through)}`, `${WEEKLY_HEADER}\n${row}\n`);
      overrides[`NPPES_Data_Dissemination_${from}_${through}_Weekly_V2.zip`] = async () => {
        most = Math.max(most, ++open);
        await setImmediate();
        open--;
        return new Response(new Uint8Array(body));
      };
    }
    const mock = serveFiles(links(...Object.keys(overrides)), overrides);
    const { dated, weeks } = ok(await new DeactivationReport().read(signal));
    expect(weeks).toHaveLength(6);
    expect(weeks[2]).toBe('2026-12-28 to 2027-01-03');
    expect(dated('1821795782')).toEqual({ on: '2027-01-24', source: 'weekly', unsettled: false });
    expect(most).toBe(4);
    expect(mock).toHaveBeenCalledTimes(8);
  });
});
