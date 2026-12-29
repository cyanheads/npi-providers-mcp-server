/**
 * @fileoverview Unit tests for the keyless CMS Data API service — URL building,
 * IN-filter chunking (<=100 IDs / <8,192 chars), size/offset pagination, client-side
 * column verification, BoundedCache release-label caching, all four Medicare datasets,
 * ENRLMT_ID reuse helpers, per-dataset degradation, deadline clamping, and cancellation.
 * Global `fetch` is stubbed with verified live CMS fixtures.
 * @module tests/services/cms/cms-data-service.test
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCmsInQueryUrl,
  CMS_DATA_API_BASE_URL,
  CMS_MAX_IN_VALUES,
  CMS_MAX_URL_LENGTH,
  CmsDataService,
  chunkInQueryValues,
  getCmsDataService,
  initCmsDataService,
} from '@/services/cms/cms-data-service.js';
import { CMS_DATASET_IDS, type CmsDatasetKey } from '@/services/cms/types.js';
import {
  ADDITIONAL_NPI_ROWS,
  companionCsv,
  companionResponse,
  isCompanionUrl,
} from '../../helpers/cms-additional-npis.js';

const FIXTURES_DIR = resolve(import.meta.dirname, '../../fixtures/cms');

function loadFixture<T>(filename: string): T {
  return JSON.parse(readFileSync(resolve(FIXTURES_DIR, filename), 'utf8')) as T;
}

const datasetResources = loadFixture<Record<CmsDatasetKey, unknown>>('dataset-resources.json');
const spokanePpe = loadFixture<Record<string, string>[]>('spokane-ppe.json');
const spokaneOrderRefer = loadFixture<Record<string, string>[]>('spokane-order-refer.json');
const spokaneOptOut = loadFixture<Record<string, string>[]>('spokane-opt-out.json');
const optOutMultiRow = loadFixture<Record<string, string>[]>('opt-out-multi-row.json');
const ppeType33 = loadFixture<Record<string, string>[]>('ppe-type-33-sample.json');
const revokedSample = loadFixture<Record<string, string>[]>('revoked-sample.json');
const badColPpe = loadFixture<Record<string, string>[]>('ppe-unfiltered-bad-col.json');
const ppeOrgs = loadFixture<Record<string, string>[]>('ppe-orgs-sample.json');
const spokaneReassignment = loadFixture<Record<string, string>[]>('spokane-reassignment.json');
const spokaneGroupsPpe = loadFixture<Record<string, string>[]>('spokane-groups-ppe.json');
const arthritisReassignment = loadFixture<Record<string, string>[]>('arthritis-reassignment.json');
const providencePpe = loadFixture<Record<string, string>[]>('providence-ppe-enrollments.json');
const providenceReassignment = loadFixture<Record<string, string>[]>(
  'providence-reassignment-subset.json',
);
const recentUnjoined = loadFixture<Record<string, string>[]>('reassign-recent-unjoined.json');
const kaiserSubset = loadFixture<Record<string, string>[]>('kaiser-reassignment-subset.json');
const badColReassignment = loadFixture<Record<string, string>[]>(
  'reassignment-unfiltered-bad-col.json',
);

const REASSIGNMENTS_ID = 'e1f1fa9a-d6b4-417e-948a-c72dead8a41c';

const TEST_BASE_URL = 'https://cms.test/data-api/v1';

/** NPI 1912261025's one group affiliation, without the organization NPI the PPE join adds. */
const SCRIPPS_AFFILIATION = {
  enrollmentId: 'O20031124000822',
  name: 'Scripps Health',
  state: 'CA',
  reassignments: 1826,
  revalidationDue: 'TBD',
  individualEnrollments: [{ enrollmentId: 'I20240506003582', revalidationDue: 'TBD' }],
};

/** PPE's `/dataset-resources` response with its companion file listed under a label of `name`. */
function ppeReply(name: string): Response {
  const { data } = datasetResources.enrollments as { data: { name: string }[] };
  const companion = data.find((entry) => entry.name.startsWith('Additional NPIs'));
  return new Response(JSON.stringify({ data: [{ name }, companion] }), { status: 200 });
}

interface StubCmsOptions {
  /** Answers a companion file's request in place of the recorded file. */
  companion?: (init: RequestInit | undefined) => Response | Promise<Response>;
  dataByDataset?: Partial<Record<string, Record<string, unknown>[] | (() => Response)>>;
  resourcesByDataset?: Partial<Record<string, unknown | (() => Response)>>;
}

/**
 * Stub global fetch for CMS data and dataset-resources endpoints and the companion files.
 * Filters fixture rows by the requested IN values (just as CMS does) unless a custom
 * Response factory is provided for that dataset.
 */
function stubCms(options: StubCmsOptions = {}) {
  const defaultData: Record<string, Record<string, unknown>[]> = {
    [CMS_DATASET_IDS.enrollments]: [
      ...spokanePpe,
      ...ppeType33,
      ...ppeOrgs,
      ...spokaneGroupsPpe,
      ...providencePpe,
    ],
    [CMS_DATASET_IDS.orderRefer]: spokaneOrderRefer,
    [CMS_DATASET_IDS.optOuts]: [...spokaneOptOut, ...optOutMultiRow],
    [CMS_DATASET_IDS.revocations]: revokedSample,
    [REASSIGNMENTS_ID]: [
      ...spokaneReassignment,
      ...arthritisReassignment,
      ...providenceReassignment,
      ...recentUnjoined,
      ...kaiserSubset,
    ],
  };
  const defaultResources: Record<string, unknown> = {
    [CMS_DATASET_IDS.enrollments]: datasetResources.enrollments,
    [CMS_DATASET_IDS.orderRefer]: datasetResources.orderRefer,
    [CMS_DATASET_IDS.optOuts]: datasetResources.optOuts,
    [CMS_DATASET_IDS.revocations]: datasetResources.revocations,
    [REASSIGNMENTS_ID]: datasetResources.reassignments,
  };

  const companionCalls: string[] = [];
  const dataCalls: string[] = [];
  const metadataCalls: string[] = [];

  const fetchSpy = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (isCompanionUrl(url)) {
      companionCalls.push(url.pathname.split('/').at(-1) as string);
      return options.companion?.(init) ?? (companionResponse(url) as Response);
    }
    const resourceMatch = /\/dataset-resources\/([^/]+)$/.exec(url.pathname);
    if (resourceMatch?.[1]) {
      const id = decodeURIComponent(resourceMatch[1]);
      metadataCalls.push(id);
      const override = options.resourcesByDataset?.[id];
      if (typeof override === 'function') return override();
      const body = override ?? defaultResources[id];
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    const dataMatch = /\/dataset\/([^/]+)\/data$/.exec(url.pathname);
    if (dataMatch?.[1]) {
      const id = decodeURIComponent(dataMatch[1]);
      dataCalls.push(id);
      const override = options.dataByDataset?.[id];
      if (typeof override === 'function') return override();
      const rows = override ?? defaultData[id] ?? [];
      const col = url.searchParams.get('filter[q][condition][path]') ?? '';
      const values = new Set(url.searchParams.getAll('filter[q][condition][value][]'));
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const size = Number(url.searchParams.get('size') ?? '1000');
      const filtered = rows.filter((row) => {
        const val = row[col];
        return typeof val === 'string' && values.has(val.trim());
      });
      const page = filtered.slice(offset, offset + size);
      return new Response(JSON.stringify(page), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    throw new Error(`Unexpected URL in CMS stub: ${url.href}`);
  });

  vi.stubGlobal('fetch', fetchSpy);
  return { fetchSpy, companionCalls, dataCalls, metadataCalls };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('buildCmsInQueryUrl & chunkInQueryValues', () => {
  it('builds a valid Drupal JSON:API IN filter URL and omits offset when 0', () => {
    const url0 = buildCmsInQueryUrl(
      CMS_DATA_API_BASE_URL,
      CMS_DATASET_IDS.enrollments,
      'NPI',
      ['1912261025', '1679565014'],
      1000,
      0,
    );
    expect(url0.origin + url0.pathname).toBe(
      `https://data.cms.gov/data-api/v1/dataset/${CMS_DATASET_IDS.enrollments}/data`,
    );
    expect(url0.searchParams.get('filter[q][condition][path]')).toBe('NPI');
    expect(url0.searchParams.get('filter[q][condition][operator]')).toBe('IN');
    expect(url0.searchParams.getAll('filter[q][condition][value][]')).toEqual([
      '1912261025',
      '1679565014',
    ]);
    expect(url0.searchParams.get('size')).toBe('1000');
    expect(url0.searchParams.has('offset')).toBe(false);

    const urlPage2 = buildCmsInQueryUrl(
      CMS_DATA_API_BASE_URL,
      CMS_DATASET_IDS.enrollments,
      'NPI',
      ['1912261025'],
      1000,
      1000,
    );
    expect(urlPage2.searchParams.get('offset')).toBe('1000');
  });

  it('chunks >100 IDs into <=100-item chunks all strictly under 8,192 chars', () => {
    const ids = Array.from({ length: 150 }, (_, i) => `O20240101${String(i).padStart(6, '0')}`);
    const chunks = chunkInQueryValues(
      CMS_DATA_API_BASE_URL,
      CMS_DATASET_IDS.enrollments,
      'Group Enrollment ID',
      ids,
      5000,
    );
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(CMS_MAX_IN_VALUES);
    expect(chunks[1]).toHaveLength(50);
    for (const chunk of chunks) {
      const url = buildCmsInQueryUrl(
        CMS_DATA_API_BASE_URL,
        CMS_DATASET_IDS.enrollments,
        'Group Enrollment ID',
        chunk,
        5000,
        10000,
      );
      expect(url.href.length).toBeLessThan(CMS_MAX_URL_LENGTH);
    }
  });

  it('deduplicates, trims, drops blanks, and splits before exceeding 8,192 chars for long values', () => {
    const longValues = Array.from({ length: 60 }, (_, i) => `${'X'.repeat(160)}-${i}`);
    const chunks = chunkInQueryValues(
      CMS_DATA_API_BASE_URL,
      CMS_DATASET_IDS.enrollments,
      'ENRLMT_ID',
      ['', '   ', ...longValues, longValues[0] as string],
      1000,
    );
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat()).toHaveLength(60);
    for (const chunk of chunks) {
      const url = buildCmsInQueryUrl(
        CMS_DATA_API_BASE_URL,
        CMS_DATASET_IDS.enrollments,
        'ENRLMT_ID',
        chunk,
        1000,
        99999,
      );
      expect(url.href.length).toBeLessThan(CMS_MAX_URL_LENGTH);
    }
  });
});

describe('CmsDataService queryByColumnValues', () => {
  it('paginates across multiple pages until a short page is returned', async () => {
    const rows = [
      { NPI: '1912261025', STATE_CD: 'CA' },
      { NPI: '1912261025', STATE_CD: 'WA' },
      { NPI: '1912261025', STATE_CD: 'OR' },
      { NPI: '1912261025', STATE_CD: 'ID' },
      { NPI: '1912261025', STATE_CD: 'NV' },
    ];
    const offsets: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const size = Number(url.searchParams.get('size') ?? '2');
        offsets.push(offset);
        return new Response(JSON.stringify(rows.slice(offset, offset + size)), { status: 200 });
      }),
    );

    const service = new CmsDataService(TEST_BASE_URL, 5000, { pageSize: 2 });
    const result = await service.queryByColumnValues(
      {
        datasetId: CMS_DATASET_IDS.enrollments,
        column: 'NPI',
        values: ['1912261025'],
        operation: 'cms.test.paginate',
      },
      createMockContext(),
    );

    expect(offsets).toEqual([0, 2, 4]);
    expect(result).toHaveLength(5);
  });

  it('chunks requests when given >100 values and combines verified rows across chunks', async () => {
    const ids = Array.from({ length: 105 }, (_, i) => `O20240101${String(i).padStart(6, '0')}`);
    const chunkSizes: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        const vals = url.searchParams.getAll('filter[q][condition][value][]');
        chunkSizes.push(vals.length);
        return new Response(
          JSON.stringify(vals.map((id) => ({ ENRLMT_ID: id, NPI: '1194099390' }))),
          { status: 200 },
        );
      }),
    );

    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const map = await service.fetchEnrollmentsByIds(ids, createMockContext());
    expect(chunkSizes).toEqual([100, 5]);
    expect(map.size).toBe(105);
    expect(map.get(ids[0] as string)).toBe('1194099390');
    expect(map.get(ids[104] as string)).toBe('1194099390');
  });

  it('drops unfiltered unknown-column rows and blank-NPI rows via client-side verification', async () => {
    // Return raw bad-column fixture + a real blank-NPI revoked row without server-side filtering.
    const mixedRows = [
      ...badColPpe,
      revokedSample.find((r) => r.NPI === '')!,
      { ...spokanePpe[5] }, // 1912261025 (matches!)
    ];
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        return new Response(JSON.stringify(mixedRows), { status: 200 });
      }),
    );

    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const rows = await service.queryByColumnValues(
      {
        datasetId: CMS_DATASET_IDS.enrollments,
        column: 'NPI',
        values: ['1912261025'],
        operation: 'cms.test.verify',
      },
      createMockContext(),
    );

    expect(calls).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.NPI).toBe('1912261025');
  });

  it('stops paginating immediately if a full page has zero matching rows (ignored filter guard)', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        return new Response(JSON.stringify(badColPpe.slice(0, 2)), { status: 200 });
      }),
    );

    const service = new CmsDataService(TEST_BASE_URL, 5000, { pageSize: 2 });
    const rows = await service.queryByColumnValues(
      {
        datasetId: CMS_DATASET_IDS.enrollments,
        column: 'NPI',
        values: ['1912261025'],
        operation: 'cms.test.unfilteredFullPage',
      },
      createMockContext(),
    );

    expect(calls).toBe(1);
    expect(rows).toEqual([]);
  });

  it('rejects non-array JSON bodies as ServiceUnavailable rather than returning []', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'unexpected' }), { status: 200 })),
    );

    const service = new CmsDataService(TEST_BASE_URL, 5000);
    await expect(
      service.queryByColumnValues(
        {
          datasetId: CMS_DATASET_IDS.enrollments,
          column: 'NPI',
          values: ['1912261025'],
          operation: 'cms.test.badBody',
          deadlineAtMs: Date.now() + 10_000,
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/malformed|array/i) });
  });

  it('makes zero fetches when deadlineAtMs is already expired', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const now = 1_700_000_000_000;
    const service = new CmsDataService(TEST_BASE_URL, 5000, { now: () => now });
    await expect(
      service.queryByColumnValues(
        {
          datasetId: CMS_DATASET_IDS.enrollments,
          column: 'NPI',
          values: ['1912261025'],
          operation: 'cms.test.expired',
          deadlineAtMs: now,
        },
        createMockContext(),
      ),
    ).rejects.toThrow(/deadline|budget|timed out/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('CmsDataService fetchMedicareBatch', () => {
  it('makes 0 fetches when npis is empty', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const service = new CmsDataService(TEST_BASE_URL, 5000);

    const res = await service.fetchMedicareBatch([], createMockContext());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.byNpi.size).toBe(0);
    expect(res.cmsReleases).toEqual({});
    expect(res.failedDatasets).toEqual([]);
  });

  it('maps all four datasets, withholds Opt Out street/ZIP, deduplicates tuples, and uses 4 data + 0 metadata warm', async () => {
    const { dataCalls, metadataCalls } = stubCms();
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const ctx = createMockContext();

    const batchNpis = [
      '1912261025', // CA-only PPE + O&R
      '1124482716', // WA + ND PPE + O&R
      '1679565014', // Opted out WA + O&R YYYYY, absent from PPE
      '1336106301', // 3-row multi-state Opt Out (IN, KY, FL) + O&R
      '1073758348', // 2 identical Opt Out rows -> deduped to 1
      '1073710620', // PPE type 33-01 -> canBill: false
      '1669420568', // Revoked with semicolon CFR reasons
      '1043201981', // Revoked in CA + OH (2 distinct rows)
      '1417051921', // Mixed O&R flags (N/Y/N/Y/N)
      '1497711311', // In none of the 4 files
    ];

    const cold = await service.fetchMedicareBatch(batchNpis, ctx, Date.now() + 30_000);
    expect(dataCalls).toHaveLength(4);
    expect(metadataCalls).toHaveLength(4);
    expect(cold.failedDatasets).toEqual([]);
    expect(cold.cmsReleases).toEqual({
      enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026',
      orderRefer: 'Order and Referring Dec 22, 2026',
      optOuts: 'Opt Out Affidavits Oct 2026',
      revocations: 'Revoked Medicare Providers and Suppliers Q3 2026',
    });

    // PPE reuse map for #68
    expect(cold.enrollmentNpiById?.get('I20240506003582')).toBe('1912261025');
    expect(cold.enrollmentNpiById?.get('I20110418000435')).toBe('1073710620');

    // CA-only enrolled rheumatologist
    expect(cold.byNpi.get('1912261025')).toEqual({
      enrollments: [{ state: 'CA', type: 'PRACTITIONER - RHEUMATOLOGY', canBill: true }],
      orderRefer: { partB: true, dme: true, homeHealth: true, powerMobility: true, hospice: true },
      optOuts: [],
      revocations: [],
    });

    // Multi-state enrollment preserved
    expect(cold.byNpi.get('1124482716')?.enrollments).toEqual([
      { state: 'WA', type: 'PRACTITIONER - RHEUMATOLOGY', canBill: true },
      { state: 'ND', type: 'PRACTITIONER - RHEUMATOLOGY', canBill: true },
    ]);

    // Opted out yet eligible in O&R; absent from PPE
    expect(cold.byNpi.get('1679565014')).toEqual({
      enrollments: [],
      orderRefer: { partB: true, dme: true, homeHealth: true, powerMobility: true, hospice: true },
      optOuts: [
        {
          state: 'WA',
          specialty: 'Rheumatology',
          effectiveDate: '2025-08-29',
          endDate: '2027-08-29',
          eligibleToOrderRefer: true,
          lastUpdated: '2025-10-15',
        },
      ],
      revocations: [],
    });

    // 3-row multi-state opt-out preserved verbatim without street/city/ZIP
    expect(cold.byNpi.get('1336106301')?.optOuts).toEqual([
      {
        state: 'IN',
        specialty: 'Urology',
        effectiveDate: '2024-10-18',
        endDate: '2028-10-18',
        eligibleToOrderRefer: false,
        lastUpdated: '2026-12-03',
      },
      {
        state: 'KY',
        specialty: 'Urology',
        effectiveDate: '2024-10-18',
        endDate: '2028-10-18',
        eligibleToOrderRefer: true,
        lastUpdated: '2026-12-03',
      },
      {
        state: 'FL',
        specialty: 'Urology',
        effectiveDate: '2025-01-01',
        endDate: '2027-01-01',
        eligibleToOrderRefer: true,
        lastUpdated: '2024-12-15',
      },
    ]);

    // Exact duplicate opt-out rows deduplicated (2 -> 1)
    expect(cold.byNpi.get('1073758348')?.optOuts).toHaveLength(1);

    // Privacy: zero street/city/ZIP strings from Opt Out fixtures anywhere in normalized output
    const serialized = JSON.stringify(Object.fromEntries(cold.byNpi));
    for (const leaked of [
      '100 N HOWARD',
      '992010508',
      'SPOKANE',
      '101 HOSPITAL BLVD',
      '471303769',
      'JEFFERSONVLLE',
      '7901 4TH ST',
      '33702',
    ]) {
      expect(serialized).not.toContain(leaked);
    }

    // Type 33-* -> canBill: false
    expect(cold.byNpi.get('1073710620')?.enrollments).toEqual([
      {
        state: 'AZ',
        type: 'ORDER AND REFERRING ONLY - GENERAL PRACTICE',
        canBill: false,
      },
    ]);

    // Revoked single & multi-row
    expect(cold.byNpi.get('1669420568')?.revocations).toEqual([
      {
        state: 'CA',
        type: 'PRACTITIONER - CERTIFIED REGISTERED NURSE ANESTHETIST (CRNA)',
        reason:
          '424.535(A)(9) Failure To Report;424.535(A)(12) Other Program Termination (Medicaid)',
        effectiveDate: '2023-02-17',
        barEndDate: '2028-03-18',
      },
    ]);
    expect(cold.byNpi.get('1043201981')?.revocations).toHaveLength(2);

    // Mixed O&R booleans
    expect(cold.byNpi.get('1417051921')?.orderRefer).toEqual({
      partB: false,
      dme: true,
      homeHealth: false,
      powerMobility: true,
      hospice: false,
    });

    // Non-enrolled NPI -> empty arrays + orderRefer: null
    expect(cold.byNpi.get('1497711311')).toEqual({
      enrollments: [],
      orderRefer: null,
      optOuts: [],
      revocations: [],
    });

    // Warm second call -> 4 data calls, 0 new metadata calls
    const warm = await service.fetchMedicareBatch(['1912261025'], ctx, Date.now() + 30_000);
    expect(dataCalls).toHaveLength(8);
    expect(metadataCalls).toHaveLength(4);
    expect(warm.cmsReleases).toEqual(cold.cmsReleases);
  });

  it('preserves sparsity when PROVIDER_TYPE_CD, O&R flags, Specialty, or revocation dates are blank and deduplicates identical revocations', async () => {
    stubCms({
      dataByDataset: {
        [CMS_DATASET_IDS.enrollments]: [
          {
            NPI: '1912261025',
            ENRLMT_ID: 'I1',
            STATE_CD: 'CA',
            PROVIDER_TYPE_CD: '',
            PROVIDER_TYPE_DESC: '',
          },
        ],
        [CMS_DATASET_IDS.orderRefer]: [
          { NPI: '1912261025', PARTB: 'Y', DME: '', HHA: 'NA', PMD: 'N', HOSPICE: ' ' },
        ],
        [CMS_DATASET_IDS.optOuts]: [
          {
            NPI: '1912261025',
            'State Code': 'CA',
            Specialty: '',
            'Optout Effective Date': '2025-01-01',
            'Optout End Date': '',
            'Eligible to Order and Refer': '',
            'Last Updated': '',
          },
        ],
        [CMS_DATASET_IDS.revocations]: [
          {
            NPI: '1912261025',
            STATE_CD: 'CA',
            PROVIDER_TYPE_DESC: 'PRACTITIONER',
            REVOCATION_RSN: '424.535(A)(3)',
            REVOCATION_EFCTV_DT: '',
            REENROLLMENT_BAR_EXPRTN_DT: '',
          },
          {
            NPI: '1912261025',
            STATE_CD: 'CA',
            PROVIDER_TYPE_DESC: 'PRACTITIONER',
            REVOCATION_RSN: '424.535(A)(3)',
            REVOCATION_EFCTV_DT: '',
            REENROLLMENT_BAR_EXPRTN_DT: '',
          },
        ],
      },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const res = await service.fetchMedicareBatch(['1912261025'], createMockContext());
    const status = res.byNpi.get('1912261025');
    expect(status?.enrollments).toEqual([{ state: 'CA' }]);
    expect(status?.enrollments?.[0]).not.toHaveProperty('canBill');
    expect(status?.enrollments?.[0]).not.toHaveProperty('type');
    expect(status?.orderRefer).toEqual({ partB: true, powerMobility: false });
    expect(status?.optOuts).toEqual([{ state: 'CA', effectiveDate: '2025-01-01' }]);
    expect(status?.revocations).toEqual([
      { state: 'CA', type: 'PRACTITIONER', reason: '424.535(A)(3)' },
    ]);
  });

  it('degrades per dataset on failure: omits only failed dataset field and release label', async () => {
    stubCms({
      dataByDataset: {
        [CMS_DATASET_IDS.revocations]: () => new Response('bad request', { status: 400 }),
      },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const res = await service.fetchMedicareBatch(['1912261025'], createMockContext());

    expect(res.failedDatasets).toEqual(['revocations']);
    expect(res.cmsReleases).toEqual({
      enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026',
      orderRefer: 'Order and Referring Dec 22, 2026',
      optOuts: 'Opt Out Affidavits Oct 2026',
    });
    expect(res.cmsReleases).not.toHaveProperty('revocations');
    const rec = res.byNpi.get('1912261025');
    expect(rec).toEqual({
      enrollments: [{ state: 'CA', type: 'PRACTITIONER - RHEUMATOLOGY', canBill: true }],
      orderRefer: { partB: true, dme: true, homeHealth: true, powerMobility: true, hospice: true },
      optOuts: [],
    });
    expect(rec).not.toHaveProperty('revocations');
  });

  it('keeps valid data rows when metadata lookup fails without marking dataset as failed', async () => {
    stubCms({
      resourcesByDataset: {
        [CMS_DATASET_IDS.enrollments]: () => new Response('missing', { status: 404 }),
      },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const res = await service.fetchMedicareBatch(['1912261025'], createMockContext());

    expect(res.failedDatasets).toEqual([]);
    expect(res.cmsReleases).not.toHaveProperty('enrollments');
    expect(res.cmsReleases.orderRefer).toBe('Order and Referring Dec 22, 2026');
    expect(res.byNpi.get('1912261025')?.enrollments).toEqual([
      { state: 'CA', type: 'PRACTITIONER - RHEUMATOLOGY', canBill: true },
    ]);
  });

  it('omits all datasets and makes 0 requests when remaining deadline is already exhausted', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const now = 1_700_000_000_000;
    const service = new CmsDataService(TEST_BASE_URL, 5000, { now: () => now });

    const res = await service.fetchMedicareBatch(['1912261025'], createMockContext(), now);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.byNpi.size).toBe(0);
    expect(res.cmsReleases).toEqual({});
    expect(res.failedDatasets).toEqual(['enrollments', 'orderRefer', 'optOuts', 'revocations']);
  });

  it('bounds a stalled dataset to the remaining deadlineAtMs and keeps readable datasets', async () => {
    vi.useFakeTimers();
    const { fetchSpy } = stubCms();
    const baseFetch = fetchSpy.getMockImplementation()!;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) => {
        if (String(input).includes(`/dataset/${CMS_DATASET_IDS.optOuts}/data`)) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return baseFetch(input);
      }),
    );

    const service = new CmsDataService(TEST_BASE_URL, 15_000);
    const pending = service.fetchMedicareBatch(
      ['1912261025'],
      createMockContext(),
      Date.now() + 2_000,
    );
    await vi.advanceTimersByTimeAsync(2_500);
    const res = await pending;

    expect(res.failedDatasets).toEqual(['optOuts']);
    expect(res.byNpi.get('1912261025')).toEqual({
      enrollments: [{ state: 'CA', type: 'PRACTITIONER - RHEUMATOLOGY', canBill: true }],
      orderRefer: { partB: true, dme: true, homeHealth: true, powerMobility: true, hospice: true },
      revocations: [],
    });
    expect(res.byNpi.get('1912261025')).not.toHaveProperty('optOuts');
    expect(res.cmsReleases).not.toHaveProperty('optOuts');
  });

  it('rethrows ctx.signal abort untouched instead of degrading into failedDatasets', async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string | URL, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
            controller.abort(new DOMException('Caller cancelled', 'AbortError'));
          }),
      ),
    );

    const service = new CmsDataService(TEST_BASE_URL, 5000);
    await expect(
      service.fetchMedicareBatch(
        ['1912261025'],
        createMockContext({ signal: controller.signal }),
        Date.now() + 30_000,
      ),
    ).rejects.toThrow();
  });

  it('supports initCmsDataService / getCmsDataService lifecycle', () => {
    initCmsDataService(TEST_BASE_URL, 5000);
    expect(getCmsDataService()).toBeInstanceOf(CmsDataService);
  });
});

describe('CmsDataService fetchGroupsBatch (#68)', () => {
  it('registers the Revalidation Reassignment dataset UUID', () => {
    expect(CMS_DATASET_IDS.reassignments).toBe(REASSIGNMENTS_ID);
  });

  it('resolves clinician groups with PPE NPI join, preserves multi-state groups, and deduplicates by Group Enrollment ID', async () => {
    const { dataCalls, metadataCalls } = stubCms();
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const ctx = createMockContext();

    const res = await service.fetchGroupsBatch(
      ['1912261025', '1124482716', '1588058879', '1588848428', '1497711311'],
      ctx,
      { deadlineAtMs: Date.now() + 30_000 },
    );

    expect(res.reassignmentFailed).toBe(false);
    expect(res.ppeJoinFailed).toBe(false);
    expect(dataCalls).toEqual([REASSIGNMENTS_ID, CMS_DATASET_IDS.enrollments]);
    expect(metadataCalls).toEqual([REASSIGNMENTS_ID, CMS_DATASET_IDS.enrollments]);
    expect(res.cmsReleases).toEqual({
      reassignments: 'Revalidation Clinic Group Practice Reassignment Dec 2026',
      enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026',
    });

    // Spokane clinician -> Scripps Health CA
    expect(res.byNpi.get('1912261025')).toEqual([{ npi: '1275899072', ...SCRIPPS_AFFILIATION }]);

    // Multi-group clinician preserves all 3 distinct groups
    expect(res.byNpi.get('1124482716')).toEqual([
      {
        npi: '1396810701',
        enrollmentId: 'O20031112000454',
        name: 'Kaiser Foundation Health Plan Of Washington',
        state: 'WA',
        reassignments: 3130,
        revalidationDue: 'TBD',
        individualEnrollments: [{ enrollmentId: 'I20211012003538', revalidationDue: 'TBD' }],
      },
      {
        npi: '1811941172',
        enrollmentId: 'O20031105000403',
        name: 'Sanford Bismarck',
        state: 'ND',
        reassignments: 853,
        revalidationDue: 'TBD',
        individualEnrollments: [{ enrollmentId: 'I20260825003352', revalidationDue: 'TBD' }],
      },
      {
        npi: '1194099390',
        enrollmentId: 'O20040311001453',
        name: 'Providence Health & Services Washington',
        state: 'WA',
        reassignments: 996,
        revalidationDue: 'TBD',
        individualEnrollments: [{ enrollmentId: 'I20211012003538', revalidationDue: 'TBD' }],
      },
    ]);

    // Two Individual Enrollment IDs under ONE Group Enrollment ID -> 1 entry listing both
    expect(res.byNpi.get('1588058879')).toEqual([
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

    // Multi-state Group Enrollment IDs for same org preserved with distinct states & counts
    expect(res.byNpi.get('1588848428')).toEqual([
      {
        npi: '1194099390',
        enrollmentId: 'O20151222000687',
        name: 'Providence Health & Services Washington',
        state: 'MT',
        reassignments: 7,
        revalidationDue: '2024-03-31',
        individualEnrollments: [{ enrollmentId: 'I20160401001358', revalidationDue: 'TBD' }],
      },
      {
        npi: '1194099390',
        enrollmentId: 'O20151217001381',
        name: 'Providence Health & Services Washington',
        state: 'ID',
        reassignments: 11,
        revalidationDue: '2024-02-29',
        individualEnrollments: [{ enrollmentId: 'I20180312002101', revalidationDue: 'TBD' }],
      },
      {
        npi: '1194099390',
        enrollmentId: 'O20040311001453',
        name: 'Providence Health & Services Washington',
        state: 'WA',
        reassignments: 996,
        revalidationDue: 'TBD',
        individualEnrollments: [{ enrollmentId: 'I20130905000157', revalidationDue: 'TBD' }],
      },
    ]);

    // Unlisted clinician gets [] (read, none listed)
    expect(res.byNpi.get('1497711311')).toEqual([]);
  });

  it('omits npi without dropping groups on PPE lag, omits non-numeric reassignments, and skips malformed rows', async () => {
    stubCms({
      dataByDataset: {
        [REASSIGNMENTS_ID]: [
          ...recentUnjoined,
          {
            'Group Enrollment ID': 'O20261001000099',
            'Group Legal Business Name': 'Sparse Practice',
            'Group State Code': '',
            'Group Reassignments and Physician Assistants': 'N/A',
            'Individual NPI': '1689019911',
          },
          {
            'Group Enrollment ID': '',
            'Group Legal Business Name': 'Missing Enrollment ID',
            'Individual NPI': '1689019911',
          },
          {
            'Group Enrollment ID': 'O20261001000098',
            'Group Legal Business Name': '   ',
            'Individual NPI': '1689019911',
          },
        ],
      },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const res = await service.fetchGroupsBatch(['1689019911'], createMockContext());

    expect(res.reassignmentFailed).toBe(false);
    expect(res.ppeJoinFailed).toBe(false);
    expect(res.byNpi.get('1689019911')).toEqual([
      {
        enrollmentId: 'O20261001000035',
        name: 'Companian Care Medical Group Pa',
        state: 'FL',
        reassignments: 1,
        revalidationDue: 'TBD',
        individualEnrollments: [{ enrollmentId: 'I20260326000594', revalidationDue: 'TBD' }],
      },
      { enrollmentId: 'O20261001000099', name: 'Sparse Practice' },
    ]);
    expect(res.byNpi.get('1689019911')?.[0]).not.toHaveProperty('npi');
    expect(res.byNpi.get('1689019911')?.[1]).not.toHaveProperty('reassignments');
    expect(res.byNpi.get('1689019911')?.[1]).not.toHaveProperty('state');
  });

  it('reuses knownEnrollmentNpiById and queries PPE only for missing Group Enrollment IDs', async () => {
    const queriedPpeIds: string[][] = [];
    const { fetchSpy, dataCalls } = stubCms();
    const baseFetch = fetchSpy.getMockImplementation()!;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        if (
          url.pathname.endsWith(`/dataset/${CMS_DATASET_IDS.enrollments}/data`) &&
          url.searchParams.get('filter[q][condition][path]') === 'ENRLMT_ID'
        ) {
          queriedPpeIds.push(url.searchParams.getAll('filter[q][condition][value][]'));
        }
        return baseFetch(input);
      }),
    );

    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const ctx = createMockContext();

    // All Group Enrollment IDs already known -> 0 PPE data calls
    const allKnown = await service.fetchGroupsBatch(['1912261025'], ctx, {
      knownEnrollmentNpiById: new Map([['O20031124000822', '1275899072']]),
      knownPpeRelease: 'Medicare FFS Public Provider Enrollment Q4 2026',
    });
    expect(queriedPpeIds).toEqual([]);
    expect(dataCalls).toEqual([REASSIGNMENTS_ID]);
    expect(allKnown.byNpi.get('1912261025')?.[0]?.npi).toBe('1275899072');
    expect(allKnown.cmsReleases.enrollments).toBe(
      'Medicare FFS Public Provider Enrollment Q4 2026',
    );

    // Partially known -> queries PPE ONLY for missing ID
    const partial = await service.fetchGroupsBatch(['1780754671'], ctx, {
      knownEnrollmentNpiById: new Map([['O20040317000253', '1558408104']]),
    });
    expect(queriedPpeIds).toEqual([['O20181004002759']]);
    expect(partial.byNpi.get('1780754671')).toEqual([
      {
        npi: '1558408104',
        enrollmentId: 'O20040317000253',
        name: 'Arthritis Northwest Pllc',
        state: 'WA',
        reassignments: 14,
        revalidationDue: 'TBD',
        individualEnrollments: [{ enrollmentId: 'I20100416000609', revalidationDue: 'TBD' }],
      },
      {
        npi: '1407335367',
        enrollmentId: 'O20181004002759',
        name: 'Beacon Cancer Care Pllc',
        state: 'ID',
        reassignments: 31,
        revalidationDue: '2024-10-31',
        individualEnrollments: [{ enrollmentId: 'I20260702003687', revalidationDue: 'TBD' }],
      },
    ]);
  });

  it('makes 0 PPE calls and omits cmsReleases.enrollments when no individual has reassignment rows', async () => {
    const { dataCalls, metadataCalls } = stubCms();
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const res = await service.fetchGroupsBatch(['1497711311'], createMockContext());

    expect(dataCalls).toEqual([REASSIGNMENTS_ID]);
    expect(metadataCalls).toEqual([REASSIGNMENTS_ID]);
    expect(res.byNpi.get('1497711311')).toEqual([]);
    expect(res.cmsReleases).toEqual({
      reassignments: 'Revalidation Clinic Group Practice Reassignment Dec 2026',
    });
    expect(res.cmsReleases).not.toHaveProperty('enrollments');
  });

  it('degrades on Reassignment failure vs PPE-join failure and drops unfiltered unknown-column rows', async () => {
    stubCms({
      dataByDataset: {
        [REASSIGNMENTS_ID]: () => new Response('bad', { status: 400 }),
      },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const failedReassign = await service.fetchGroupsBatch(['1912261025'], createMockContext());
    expect(failedReassign.reassignmentFailed).toBe(true);
    expect(failedReassign.ppeJoinFailed).toBe(false);
    expect(failedReassign.byNpi.size).toBe(0);
    expect(failedReassign.cmsReleases).not.toHaveProperty('reassignments');

    stubCms({
      dataByDataset: {
        [CMS_DATASET_IDS.enrollments]: () => new Response('bad', { status: 400 }),
      },
    });
    const failedPpe = await new CmsDataService(TEST_BASE_URL, 5000).fetchGroupsBatch(
      ['1912261025'],
      createMockContext(),
    );
    expect(failedPpe.reassignmentFailed).toBe(false);
    expect(failedPpe.ppeJoinFailed).toBe(true);
    expect(failedPpe.byNpi.get('1912261025')).toEqual([SCRIPPS_AFFILIATION]);
    expect(failedPpe.cmsReleases).toEqual({
      reassignments: 'Revalidation Clinic Group Practice Reassignment Dec 2026',
    });

    // Bad-column unfiltered response dropped client-side
    stubCms({
      dataByDataset: {
        [REASSIGNMENTS_ID]: () => new Response(JSON.stringify(badColReassignment), { status: 200 }),
      },
    });
    const filtered = await new CmsDataService(TEST_BASE_URL, 5000).fetchGroupsBatch(
      ['1912261025'],
      createMockContext(),
    );
    expect(filtered.byNpi.get('1912261025')).toEqual([]);
  });

  it('rethrows ctx.signal abort untouched and makes 0 fetches when deadline is expired', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const now = 1_700_000_000_000;
    const expired = await new CmsDataService(TEST_BASE_URL, 5000, {
      now: () => now,
    }).fetchGroupsBatch(['1912261025'], createMockContext(), { deadlineAtMs: now });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(expired.reassignmentFailed).toBe(true);

    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string | URL, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
            controller.abort(new DOMException('Caller cancelled', 'AbortError'));
          }),
      ),
    );
    await expect(
      new CmsDataService(TEST_BASE_URL, 5000).fetchGroupsBatch(
        ['1912261025'],
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toThrow();
  });

  it('fetchMedicareAndGroupsBatch runs Medicare + Reassignment in parallel and reuses PPE rows without waiting on slow datasets', async () => {
    vi.useFakeTimers();
    const { fetchSpy, dataCalls } = stubCms();
    const baseFetch = fetchSpy.getMockImplementation()!;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) => {
        if (String(input).includes(`/dataset/${CMS_DATASET_IDS.optOuts}/data`)) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return baseFetch(input);
      }),
    );

    const service = new CmsDataService(TEST_BASE_URL, 15_000);
    // Batch includes clinician 1912261025 AND their org 1275899072 -> PPE row O20031124000822 reused!
    const pending = service.fetchMedicareAndGroupsBatch(
      ['1912261025', '1275899072'],
      ['1912261025'],
      createMockContext(),
      Date.now() + 2_000,
    );
    await vi.advanceTimersByTimeAsync(2_500);
    const { medicare, groups } = await pending;

    expect(medicare.failedDatasets).toEqual(['optOuts']);
    expect(groups.reassignmentFailed).toBe(false);
    expect(groups.ppeJoinFailed).toBe(false);
    expect(groups.byNpi.get('1912261025')).toEqual([{ npi: '1275899072', ...SCRIPPS_AFFILIATION }]);
    // Exactly 1 PPE data call total (no second ENRLMT_ID call because 1275899072 was in the batch!)
    expect(dataCalls.filter((id) => id === CMS_DATASET_IDS.enrollments)).toHaveLength(1);
  });
});

describe('CmsDataService fetchGroupRoster (#68)', () => {
  it('returns not_found with 0 Reassignment calls when PPE has 0 rows', async () => {
    const { dataCalls } = stubCms();
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const res = await service.fetchGroupRoster('1497711311', createMockContext());

    expect(res).toEqual({
      kind: 'not_found',
      cmsReleases: { enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026' },
    });
    expect(dataCalls).toEqual([CMS_DATASET_IDS.enrollments]);
  });

  it('returns individual_only with 0 Reassignment calls when PPE has only I* enrollments', async () => {
    const { dataCalls } = stubCms();
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const res = await service.fetchGroupRoster('1912261025', createMockContext());

    expect(res).toEqual({
      kind: 'individual_only',
      cmsReleases: { enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026' },
    });
    expect(dataCalls).toEqual([CMS_DATASET_IDS.enrollments]);
  });

  it('fetches Arthritis Northwest roster (14 clinicians) and caches warm hits in BoundedCache for 30 min', async () => {
    let now = 1_700_000_000_000;
    const { dataCalls, metadataCalls } = stubCms({
      dataByDataset: { [REASSIGNMENTS_ID]: arthritisReassignment },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000, { now: () => now });
    const ctx = createMockContext();

    const cold = await service.fetchGroupRoster('1558408104', ctx);
    expect(cold.kind).toBe('roster');
    if (cold.kind !== 'roster') return;
    expect(cold.clinicians).toHaveLength(14);
    expect(cold.rawRowCount).toBe(14);
    expect(cold.enrollmentCount).toBe(1);
    expect(cold.cmsReleases).toEqual({
      enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026',
      reassignments: 'Revalidation Clinic Group Practice Reassignment Dec 2026',
    });
    expect(cold.clinicians[0]).toEqual({
      npi: '1083346050',
      name: 'Austin Brekke',
      specialty: 'Nurse Practitioner',
      state: 'WA',
      individualEnrollments: [{ enrollmentId: 'I20220824000157', revalidationDue: 'TBD' }],
    });
    expect(dataCalls).toEqual([CMS_DATASET_IDS.enrollments, REASSIGNMENTS_ID]);
    expect(metadataCalls).toEqual([CMS_DATASET_IDS.enrollments, REASSIGNMENTS_ID]);

    // Warm hit 10 minutes later -> 0 HTTP requests
    now += 10 * 60 * 1000;
    const warm = await service.fetchGroupRoster('1558408104', ctx);
    expect(warm).toEqual(cold);
    expect(dataCalls).toHaveLength(2);
    expect(metadataCalls).toHaveLength(2);

    // Expired after 30 minutes -> re-fetches data (metadata still warm within 6 h!)
    now += 20 * 60 * 1000 + 1;
    const refreshed = await service.fetchGroupRoster('1558408104', ctx);
    expect(refreshed).toEqual(cold);
    expect(dataCalls).toHaveLength(4);
    expect(metadataCalls).toHaveLength(2);
  });

  it('sorts deterministically and deduplicates Providence multi-enrollment & duplicate rows, with NPI fallback when name is blank', async () => {
    stubCms({
      dataByDataset: {
        [REASSIGNMENTS_ID]: [
          ...providenceReassignment,
          {
            'Group Enrollment ID': 'O20040311001453',
            'Group Legal Business Name': 'Providence Health & Services Washington',
            'Individual Enrollment ID': 'I20250101000001',
            'Individual NPI': '1999999999',
            'Individual First Name': ' ',
            'Individual Last Name': '',
            'Individual Specialty Description': '',
            'Individual State Code': '',
          },
        ],
      },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const res = await service.fetchGroupRoster('1194099390', createMockContext());
    expect(res.kind).toBe('roster');
    if (res.kind !== 'roster') return;

    expect(res.enrollmentCount).toBe(4);
    expect(res.rawRowCount).toBe(9);
    expect(res.clinicians).toHaveLength(6);
    // Blank last/first sorts first, falls back to "NPI <npi>", omits blank specialty & state
    expect(res.clinicians[0]).toEqual({
      npi: '1999999999',
      name: 'NPI 1999999999',
      individualEnrollments: [
        { enrollmentId: 'I20250101000001', groupEnrollmentIds: ['O20040311001453'] },
      ],
    });
    // Deterministic ordering by (lastUpper, firstUpper, npi, groupEnrollmentId, individualEnrollmentId)
    expect(res.clinicians.map((c) => c.name)).toEqual([
      'NPI 1999999999',
      'Samer Abdulkhalek',
      'Jamil Abou Harb',
      'Ann Abraham',
      'Juan Mejia',
      'Vidhya Sabapathy',
    ]);
    // Juan Mejia: O20040311001453 (WA) sorts ahead of ID and MT
    expect(res.clinicians[4]).toEqual({
      npi: '1588848428',
      name: 'Juan Mejia',
      specialty: 'General Surgery',
      state: 'WA',
      individualEnrollments: [
        {
          enrollmentId: 'I20130905000157',
          revalidationDue: 'TBD',
          state: 'WA',
          specialty: 'General Surgery',
          groupEnrollmentIds: ['O20040311001453'],
        },
        {
          enrollmentId: 'I20180312002101',
          revalidationDue: 'TBD',
          state: 'ID',
          specialty: 'General Surgery',
          groupEnrollmentIds: ['O20151217001381'],
        },
        {
          enrollmentId: 'I20160401001358',
          revalidationDue: 'TBD',
          state: 'MT',
          specialty: 'General Surgery',
          groupEnrollmentIds: ['O20151222000687'],
        },
      ],
    });
    // Vidhya Sabapathy: I20200603000768 (Infectious Disease) sorts ahead of I20260303003644 (Internal Medicine)
    expect(res.clinicians[5]).toEqual({
      npi: '1588058879',
      name: 'Vidhya Sabapathy',
      specialty: 'Infectious Disease',
      state: 'GA',
      individualEnrollments: [
        {
          enrollmentId: 'I20200603000768',
          revalidationDue: 'TBD',
          state: 'GA',
          specialty: 'Infectious Disease',
          groupEnrollmentIds: ['O20200824003406'],
        },
        {
          enrollmentId: 'I20260303003644',
          revalidationDue: 'TBD',
          state: 'GA',
          specialty: 'Internal Medicine',
          groupEnrollmentIds: ['O20200824003406'],
        },
      ],
    });
  });

  it('chunks >100 O* enrollment IDs, paginates Reassignment, and drops unknown-column rows client-side', async () => {
    const manyOrgIds = Array.from(
      { length: 105 },
      (_, i) => `O20240101${String(i).padStart(6, '0')}`,
    );
    const reassignChunkSizes: number[] = [];
    const reassignOffsets: number[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        if (url.pathname.includes('/dataset-resources/')) {
          const id = url.pathname.split('/').pop()!;
          const body =
            id === CMS_DATASET_IDS.enrollments
              ? datasetResources.enrollments
              : datasetResources.reassignments;
          return new Response(JSON.stringify(body), { status: 200 });
        }
        if (url.pathname.includes(`/dataset/${CMS_DATASET_IDS.enrollments}/data`)) {
          return new Response(
            JSON.stringify(manyOrgIds.map((id) => ({ NPI: '1558408104', ENRLMT_ID: id }))),
            { status: 200 },
          );
        }
        if (url.pathname.includes(`/dataset/${REASSIGNMENTS_ID}/data`)) {
          const vals = url.searchParams.getAll('filter[q][condition][value][]');
          const offset = Number(url.searchParams.get('offset') ?? '0');
          const size = Number(url.searchParams.get('size') ?? '5000');
          expect(url.href.length).toBeLessThan(CMS_MAX_URL_LENGTH);
          if (offset === 0) reassignChunkSizes.push(vals.length);
          reassignOffsets.push(offset);
          const allForChunk =
            vals.length === 100
              ? [
                  {
                    'Group Enrollment ID': vals[0],
                    'Individual Enrollment ID': 'I1',
                    'Individual NPI': '1000000001',
                    'Individual First Name': 'Alice',
                    'Individual Last Name': 'Adams',
                    'Individual Specialty Description': 'Internal Medicine',
                    'Individual State Code': 'WA',
                  },
                  {
                    'Group Enrollment ID': vals[1],
                    'Individual Enrollment ID': 'I2',
                    'Individual NPI': '1000000002',
                    'Individual First Name': 'Bob',
                    'Individual Last Name': 'Brown',
                    'Individual Specialty Description': 'Cardiology',
                    'Individual State Code': 'WA',
                  },
                  // Unfiltered bogus row (must be dropped client-side)
                  ...badColReassignment.slice(0, 1),
                ]
              : [
                  {
                    'Group Enrollment ID': vals[0],
                    'Individual Enrollment ID': 'I3',
                    'Individual NPI': '1000000003',
                    'Individual First Name': 'Cara',
                    'Individual Last Name': 'Clark',
                    'Individual Specialty Description': 'Neurology',
                    'Individual State Code': 'WA',
                  },
                ];
          return new Response(JSON.stringify(allForChunk.slice(offset, offset + size)), {
            status: 200,
          });
        }
        throw new Error(`Unexpected URL ${url.href}`);
      }),
    );

    const service = new CmsDataService(TEST_BASE_URL, 5000, { reassignmentPageSize: 2 });
    const res = await service.fetchGroupRoster('1558408104', createMockContext());
    expect(res.kind).toBe('roster');
    if (res.kind !== 'roster') return;
    expect(reassignChunkSizes).toEqual([100, 5]);
    expect(reassignOffsets).toEqual([0, 2, 0]);
    expect(res.enrollmentCount).toBe(105);
    expect(res.clinicians.map((c) => c.npi)).toEqual(['1000000001', '1000000002', '1000000003']);
  });

  it('throws on upstream failure without caching it, and isolates caller ctx.signal aborts across shared in-flight loads', async () => {
    let fail = true;
    stubCms({
      dataByDataset: {
        [REASSIGNMENTS_ID]: () =>
          fail
            ? new Response('bad request', { status: 400 })
            : new Response(JSON.stringify(arthritisReassignment), { status: 200 }),
      },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    await expect(service.fetchGroupRoster('1558408104', createMockContext())).rejects.toThrow();

    // Failure was NOT cached: next call succeeds
    fail = false;
    const recovered = await service.fetchGroupRoster('1558408104', createMockContext());
    expect(recovered.kind).toBe('roster');

    // Concurrent caller abort isolation on shared in-flight load
    const { promise: gate, resolve: releaseReassign } = Promise.withResolvers<void>();
    const { fetchSpy } = stubCms();
    const baseFetch = fetchSpy.getMockImplementation()!;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        if (String(input).includes(`/dataset/${REASSIGNMENTS_ID}/data`)) {
          await gate;
        }
        return baseFetch(input);
      }),
    );

    const freshService = new CmsDataService(TEST_BASE_URL, 5000);
    const controllerA = new AbortController();
    const controllerB = new AbortController();

    const callA = freshService.fetchGroupRoster(
      '1558408104',
      createMockContext({ signal: controllerA.signal }),
    );
    const callB = freshService.fetchGroupRoster(
      '1558408104',
      createMockContext({ signal: controllerB.signal }),
    );

    // Caller A cancels while shared load is in flight
    controllerA.abort(new DOMException('Caller A cancelled', 'AbortError'));
    await expect(callA).rejects.toThrow(/Caller A cancelled/);

    // Release upstream -> Caller B still gets the full roster!
    releaseReassign();
    const resB = await callB;
    expect(resB.kind).toBe('roster');
    if (resB.kind === 'roster') expect(resB.clinicians).toHaveLength(14);
  });

  it('bounds cold fetchGroupRoster under a 52 s total deadline so hanging CMS settles before 60 s', async () => {
    vi.useFakeTimers();
    try {
      const startMs = Date.now();
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL, init?: RequestInit) => {
          const u = String(input);
          if (u.includes('/dataset-resources/')) {
            return Promise.resolve(
              new Response(JSON.stringify({ data: [{ name: 'Rel 2026' }] }), { status: 200 }),
            );
          }
          return new Promise<Response>((_, reject) => {
            const sig = init?.signal;
            if (sig?.aborted) {
              reject(sig.reason ?? new DOMException('Aborted', 'AbortError'));
              return;
            }
            sig?.addEventListener(
              'abort',
              () => reject(sig.reason ?? new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }),
      );

      // Default 15 s per-attempt timeout would otherwise take ~63 s across 4 attempts
      const service = new CmsDataService(TEST_BASE_URL, 15_000);
      const pending = service.fetchGroupRoster('1558408104', createMockContext());
      const settled = pending.then(
        () => ({ ok: true as const, elapsed: Date.now() - startMs }),
        (err: unknown) => ({ ok: false as const, err, elapsed: Date.now() - startMs }),
      );

      await vi.advanceTimersByTimeAsync(70_000);
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      expect(outcome.elapsed).toBeLessThanOrEqual(53_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not re-query PPE data or PPE metadata in combined fetchMedicareAndGroupsBatch after PPE already failed', async () => {
    vi.useFakeTimers();
    try {
      // Case A: PPE data returns 503 (retryable) -> should NOT retry a second time for ENRLMT_ID join
      let ppeDataCalls = 0;
      stubCms({
        dataByDataset: {
          [CMS_DATASET_IDS.enrollments]: () => {
            ppeDataCalls++;
            return new Response('unavailable', { status: 503 });
          },
          [CMS_DATASET_IDS.orderRefer]: () => new Response('[]', { status: 200 }),
          [CMS_DATASET_IDS.optOuts]: () => new Response('[]', { status: 200 }),
          [CMS_DATASET_IDS.revocations]: () => new Response('[]', { status: 200 }),
          [REASSIGNMENTS_ID]: () =>
            new Response(
              JSON.stringify([
                {
                  'Individual NPI': '1912261025',
                  'Group Enrollment ID': 'O20040510001709',
                  'Group Legal Business Name': 'ACME GROUP',
                },
              ]),
              { status: 200 },
            ),
        },
      });
      const serviceA = new CmsDataService(TEST_BASE_URL, 1000);
      const pendingA = serviceA.fetchMedicareAndGroupsBatch(
        ['1912261025'],
        ['1912261025'],
        createMockContext(),
      );
      await vi.advanceTimersByTimeAsync(20_000);
      const resA = await pendingA;
      expect(resA.medicare.failedDatasets).toContain('enrollments');
      expect(resA.groups.ppeJoinFailed).toBe(true);
      expect(ppeDataCalls).toBeLessThanOrEqual(4);

      // Case B: PPE data succeeds (for individual NPI only, not group enrollment ID),
      // but PPE /dataset-resources/ fails with 500 -> should not retry metadata a second time.
      let ppeMetaCalls = 0;
      stubCms({
        resourcesByDataset: {
          [CMS_DATASET_IDS.enrollments]: () => {
            ppeMetaCalls++;
            return new Response('meta error', { status: 500 });
          },
        },
        dataByDataset: {
          [CMS_DATASET_IDS.enrollments]: () =>
            new Response(
              JSON.stringify([
                { NPI: '1912261025', ENRLMT_ID: 'I1', STATE_CD: 'WA', PROVIDER_TYPE_CD: '14-66' },
              ]),
              { status: 200 },
            ),
          [CMS_DATASET_IDS.orderRefer]: () => new Response('[]', { status: 200 }),
          [CMS_DATASET_IDS.optOuts]: () => new Response('[]', { status: 200 }),
          [CMS_DATASET_IDS.revocations]: () => new Response('[]', { status: 200 }),
          [REASSIGNMENTS_ID]: () =>
            new Response(
              JSON.stringify([
                {
                  'Individual NPI': '1912261025',
                  'Group Enrollment ID': 'O20040510001709',
                  'Group Legal Business Name': 'ACME GROUP',
                },
              ]),
              { status: 200 },
            ),
        },
      });
      const serviceB = new CmsDataService(TEST_BASE_URL, 1000);
      const pendingB = serviceB.fetchMedicareAndGroupsBatch(
        ['1912261025'],
        ['1912261025'],
        createMockContext(),
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await pendingB;
      expect(ppeMetaCalls).toBeLessThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('backfills missing cmsReleases on warm groupRosterCache hits once metadata recovers without extra calls thereafter', async () => {
    let metaDown = true;
    let ppeDataCalls = 0;
    let reassignDataCalls = 0;
    let metaCalls = 0;

    stubCms({
      resourcesByDataset: {
        // Without a companion file the roster would not be cached, so only the label is missing.
        [CMS_DATASET_IDS.enrollments]: () => {
          metaCalls++;
          return ppeReply(metaDown ? '' : 'Recovered PPE Q4 2026');
        },
        [REASSIGNMENTS_ID]: () => {
          metaCalls++;
          return metaDown
            ? new Response('meta down', { status: 500 })
            : new Response(
                JSON.stringify({ data: [{ name: 'Recovered Reassignment Dec 2026' }] }),
                {
                  status: 200,
                },
              );
        },
      },
      dataByDataset: {
        [CMS_DATASET_IDS.enrollments]: () => {
          ppeDataCalls++;
          return new Response(
            JSON.stringify([
              { NPI: '1558408104', ENRLMT_ID: 'O1', STATE_CD: 'WA', PROVIDER_TYPE_CD: '14-70' },
            ]),
            { status: 200 },
          );
        },
        [REASSIGNMENTS_ID]: () => {
          reassignDataCalls++;
          return new Response(
            JSON.stringify([
              {
                'Group Enrollment ID': 'O1',
                'Individual NPI': '1912261025',
                'Individual First Name': 'JANE',
                'Individual Last Name': 'DOE',
              },
            ]),
            { status: 200 },
          );
        },
      },
    });

    const service = new CmsDataService(TEST_BASE_URL, 1000);

    // Cold load while metadata is failing -> data cached, releases absent
    const r1 = await service.fetchGroupRoster('1558408104', createMockContext());
    expect(r1.kind).toBe('roster');
    expect(r1.cmsReleases).toEqual({});
    expect(ppeDataCalls).toBe(1);
    expect(reassignDataCalls).toBe(1);

    // Metadata recovers -> warm roster hit makes 0 data calls and backfills both release labels
    metaDown = false;
    metaCalls = 0;
    const r2 = await service.fetchGroupRoster('1558408104', createMockContext());
    expect(r2.kind).toBe('roster');
    expect(r2.cmsReleases).toEqual({
      enrollments: 'Recovered PPE Q4 2026',
      reassignments: 'Recovered Reassignment Dec 2026',
    });
    expect(ppeDataCalls).toBe(1);
    expect(reassignDataCalls).toBe(1);
    expect(metaCalls).toBe(2);

    // Subsequent warm hit makes 0 data AND 0 metadata calls (served from the label cache)
    const r3 = await service.fetchGroupRoster('1558408104', createMockContext());
    expect(r3.cmsReleases).toEqual({
      enrollments: 'Recovered PPE Q4 2026',
      reassignments: 'Recovered Reassignment Dec 2026',
    });
    expect(metaCalls).toBe(2);

    // Not-found warm hit never fetches reassignments metadata
    let notFoundReassignMeta = 0;
    stubCms({
      resourcesByDataset: {
        [CMS_DATASET_IDS.enrollments]: () => ppeReply('Recovered PPE Q4 2026'),
        [REASSIGNMENTS_ID]: () => {
          notFoundReassignMeta++;
          return new Response(JSON.stringify({ data: [{ name: 'Should Not Fetch' }] }), {
            status: 200,
          });
        },
      },
      dataByDataset: {
        [CMS_DATASET_IDS.enrollments]: () => new Response('[]', { status: 200 }),
      },
    });
    const nfService = new CmsDataService(TEST_BASE_URL, 1000);
    await nfService.fetchGroupRoster('1043036643', createMockContext());
    const nfWarm = await nfService.fetchGroupRoster('1043036643', createMockContext());
    expect(nfWarm.kind).toBe('not_found');
    expect(nfWarm.cmsReleases).toEqual({ enrollments: 'Recovered PPE Q4 2026' });
    expect(notFoundReassignMeta).toBe(0);
  });
});

describe('CmsDataService additional NPIs (#71)', () => {
  const { enrollments: listedPpe, reassignments: listedReassignment } = ADDITIONAL_NPI_ROWS;
  const listedRevoked = ADDITIONAL_NPI_ROWS.revocations;
  const listedData = {
    [CMS_DATASET_IDS.enrollments]: [...spokanePpe, ...providencePpe, ...listedPpe],
    [CMS_DATASET_IDS.revocations]: [...revokedSample, ...listedRevoked],
    [REASSIGNMENTS_ID]: [...arthritisReassignment, ...listedReassignment],
  };
  const stubListed = (options: StubCmsOptions = {}) =>
    stubCms({ ...options, dataByDataset: { ...listedData, ...options.dataByDataset } });
  const serviceOf = (timeoutMs = 5000) => new CmsDataService(TEST_BASE_URL, timeoutMs);
  const bad = () => new Response('bad request', { status: 400 });

  /** Each `ENRLMT_ID` read as its dataset and the IDs asked for. */
  function idReads({ fetchSpy }: ReturnType<typeof stubCms>): [string, string[]][] {
    return fetchSpy.mock.calls.flatMap(([input]) => {
      const url = new URL(String(input));
      if (url.searchParams.get('filter[q][condition][path]') !== 'ENRLMT_ID') return [];
      const datasetId = url.pathname.split('/').at(-2) as string;
      return [[datasetId, url.searchParams.getAll('filter[q][condition][value][]')]];
    });
  }

  /** Answer an `ENRLMT_ID` read of `datasetId` with `answer`, and everything else as `stub` does. */
  function onIdRead(
    stub: ReturnType<typeof stubCms>,
    datasetId: string,
    answer: (init: RequestInit | undefined) => Response | Promise<Response>,
  ) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        return url.pathname.includes(datasetId) &&
          url.searchParams.get('filter[q][condition][path]') === 'ENRLMT_ID'
          ? answer(init)
          : stub.fetchSpy(input, init);
      }),
    );
  }

  /** A response that never comes, failing as `fetch` does once its request is aborted. */
  const never = (init: RequestInit | undefined) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });

  const OAKTREE = {
    state: 'SC',
    type: 'PART B SUPPLIER - CLINIC/GROUP PRACTICE',
    reason: '424.535(A)(3) Felonies',
    effectiveDate: '2021-12-07',
    barEndDate: '2031-12-08',
  };
  const CLINIC = { type: 'PART B SUPPLIER - CLINIC/GROUP PRACTICE', canBill: true };

  describe('fetchMedicareBatch', () => {
    it('answers for each NPI alike whichever others are in the batch, in either order', async () => {
      const stub = stubListed();
      const service = serviceOf();
      const expected = {
        '1154308617': [OAKTREE],
        '1548247018': [{ ...OAKTREE, listedUnderNpi: '1154308617' }],
        '1083346050': [],
      };
      for (const npis of [
        ['1154308617'],
        ['1548247018'],
        ['1154308617', '1548247018'],
        ['1548247018', '1154308617'],
        ['1083346050', '1548247018', '1154308617'],
      ] as (keyof typeof expected)[][]) {
        const res = await service.fetchMedicareBatch(npis, createMockContext());
        for (const npi of npis) {
          expect(res.byNpi.get(npi)?.revocations).toEqual(expected[npi]);
          expect(res.byNpi.get(npi)?.enrollments).toEqual([]);
        }
        expect(res.additionalNpiGaps).toEqual([]);
        expect(res.failedDatasets).toEqual([]);
      }
      expect(stub.companionCalls).toHaveLength(2);
      expect(idReads(stub)).toEqual(
        Array.from({ length: 4 }, () => [CMS_DATASET_IDS.revocations, ['O20031103000265']]),
      );
    });

    it('adds enrollments CMS prints under another organization or person after the NPI’s own', async () => {
      const stub = stubListed();
      const res = await serviceOf().fetchMedicareBatch(
        ['1003001066', '1114453883', '1922062512', '1922074434'],
        createMockContext(),
      );
      expect(res.byNpi.get('1003001066')?.enrollments).toEqual([
        { state: 'GA', ...CLINIC },
        { state: 'TN', ...CLINIC, listedUnderNpi: '1619983285' },
      ]);
      expect(res.byNpi.get('1114453883')?.enrollments).toEqual(
        ['MN', 'AZ', 'FL'].map((state) => ({ state, ...CLINIC, listedUnderNpi: '1891701637' })),
      );
      expect(res.byNpi.get('1922062512')?.enrollments).toEqual([
        {
          state: 'LA',
          type: 'PRACTITIONER - CARDIOVASCULAR DISEASE (CARDIOLOGY)',
          canBill: true,
          listedUnderNpi: '1093779522',
        },
      ]);
      // The printed NPI's own answer names no other NPI.
      expect(res.byNpi.get('1922074434')?.enrollments).toEqual([{ state: 'MN', ...CLINIC }]);
      expect(stub.dataCalls).toHaveLength(5);
      // The rows read by ID are not taken for rows of a requested NPI.
      expect(res.enrollmentNpiById?.has('O20031104000408')).toBe(false);
    });

    it('reads nothing by enrollment ID when no NPI is in a companion file, cold or warm', async () => {
      const stub = stubListed();
      const service = serviceOf();
      await service.fetchMedicareBatch(['1912261025', '1124482716'], createMockContext());
      await service.fetchMedicareBatch(['1912261025'], createMockContext());
      expect(stub.companionCalls).toHaveLength(2);
      expect(stub.metadataCalls).toHaveLength(4);
      expect(stub.dataCalls).toHaveLength(8);
      expect(idReads(stub)).toEqual([]);
    });

    it('names an enrollment the companion lists and the dataset has no row for', async () => {
      stubListed();
      const res = await serviceOf().fetchMedicareBatch(
        ['1225763881', '1003001066'],
        createMockContext(),
      );
      expect(res.byNpi.get('1225763881')?.enrollments).toEqual([]);
      expect(res.additionalNpiGaps).toEqual([
        {
          dataset: 'enrollments',
          enrollmentIds: ['O20040720000122'],
          npi: '1225763881',
          reason: 'not_in_release',
        },
      ]);
    });

    it('keeps revocations that differ only in listedUnderNpi, and one of two alike', async () => {
      const row = listedRevoked[0] as Record<string, string>;
      stubListed({
        dataByDataset: {
          [CMS_DATASET_IDS.revocations]: [
            row,
            { ...row, NPI: '1548247018', ENRLMT_ID: 'O20990101000001' },
            { ...row, NPI: '1548247018', ENRLMT_ID: 'O20990101000002' },
          ],
        },
      });
      const res = await serviceOf().fetchMedicareBatch(['1548247018'], createMockContext());
      expect(res.byNpi.get('1548247018')?.revocations).toEqual([
        OAKTREE,
        { ...OAKTREE, listedUnderNpi: '1154308617' },
      ]);
    });

    it('takes an enrollment that prints the NPI once when the companion lists it there too', async () => {
      const row = listedRevoked[0] as Record<string, string>;
      stubListed({
        dataByDataset: { [CMS_DATASET_IDS.revocations]: [{ ...row, NPI: '1548247018' }] },
      });
      const res = await serviceOf().fetchMedicareBatch(['1548247018'], createMockContext());
      expect(res.byNpi.get('1548247018')?.revocations).toEqual([OAKTREE]);
      expect(res.additionalNpiGaps).toEqual([]);
    });

    it('keeps every row found by NPI when a companion file is unread, and says which', async () => {
      const stub = stubListed({ companion: () => new Response('gone', { status: 404 }) });
      const res = await serviceOf().fetchMedicareBatch(
        ['1003001066', '1154308617', '1548247018'],
        createMockContext(),
      );
      expect(res.byNpi.get('1003001066')?.enrollments).toEqual([{ state: 'GA', ...CLINIC }]);
      expect(res.byNpi.get('1154308617')?.revocations).toEqual([OAKTREE]);
      expect(res.byNpi.get('1548247018')?.revocations).toEqual([]);
      expect(res.failedDatasets).toEqual([]);
      expect(res.undatedDatasets).toEqual([]);
      expect(res.additionalNpiGaps).toEqual([
        { dataset: 'enrollments', reason: 'companion_unread' },
        { dataset: 'revocations', reason: 'companion_unread' },
      ]);
      expect(idReads(stub)).toEqual([]);
    });

    it('names what the companion lists when reading it by ID fails, and nothing for other NPIs', async () => {
      const stub = stubListed();
      onIdRead(stub, CMS_DATASET_IDS.revocations, bad);
      const res = await serviceOf().fetchMedicareBatch(
        ['1154308617', '1548247018'],
        createMockContext(),
      );
      expect(res.byNpi.get('1154308617')?.revocations).toEqual([OAKTREE]);
      expect(res.byNpi.get('1548247018')?.revocations).toEqual([]);
      expect(res.failedDatasets).toEqual([]);
      expect(res.additionalNpiGaps).toEqual([
        {
          dataset: 'revocations',
          enrollmentIds: ['O20031103000265'],
          npi: '1548247018',
          reason: 'rows_unread',
        },
      ]);
    });

    it('says nothing about a companion file when its own dataset is unread', async () => {
      stubListed({
        companion: () => new Response('gone', { status: 404 }),
        dataByDataset: { [CMS_DATASET_IDS.revocations]: bad },
      });
      const res = await serviceOf().fetchMedicareBatch(['1548247018'], createMockContext());
      expect(res.failedDatasets).toEqual(['revocations']);
      expect(res.additionalNpiGaps).toEqual([
        { dataset: 'enrollments', reason: 'companion_unread' },
      ]);
    });

    it('waits one timeout for a stalled companion file and then answers with the rest', async () => {
      vi.useFakeTimers();
      stubListed({ companion: never });
      let settled = false;
      const pending = serviceOf(5000)
        .fetchMedicareBatch(['1003001066'], createMockContext(), Date.now() + 52_000)
        .finally(() => {
          settled = true;
        });
      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const res = await pending;
      expect(res.byNpi.get('1003001066')?.enrollments).toEqual([{ state: 'GA', ...CLINIC }]);
      expect(res.additionalNpiGaps.map((gap) => gap.reason)).toEqual([
        'companion_unread',
        'companion_unread',
      ]);
    });

    it('asks for nothing by ID once a late companion file has used up the time', async () => {
      vi.useFakeTimers();
      const stub = stubListed({
        companion: () =>
          new Promise((settle) => {
            setTimeout(() => settle(new Response(companionCsv('enrollments'))), 2000);
          }),
        resourcesByDataset: { [CMS_DATASET_IDS.revocations]: { data: [{ name: 'Revoked' }] } },
      });
      const pending = serviceOf(5000).fetchMedicareBatch(
        ['1003001066'],
        createMockContext(),
        Date.now() + 2000,
      );
      await vi.advanceTimersByTimeAsync(2000);
      const res = await pending;
      expect(res.byNpi.get('1003001066')?.enrollments).toEqual([{ state: 'GA', ...CLINIC }]);
      expect(res.additionalNpiGaps).toHaveLength(2);
      expect(idReads(stub)).toEqual([]);
    });

    it('names what the companion lists when the time runs out on reading it by ID', async () => {
      vi.useFakeTimers();
      onIdRead(stubListed(), CMS_DATASET_IDS.revocations, never);
      const pending = serviceOf(5000).fetchMedicareBatch(
        ['1548247018'],
        createMockContext(),
        Date.now() + 2000,
      );
      await vi.advanceTimersByTimeAsync(2000);
      const res = await pending;
      expect(res.byNpi.get('1548247018')?.revocations).toEqual([]);
      expect(res.additionalNpiGaps).toEqual([
        expect.objectContaining({ npi: '1548247018', reason: 'rows_unread' }),
      ]);
    });

    it('rethrows the caller’s cancellation during the download', async () => {
      const controller = new AbortController();
      const reason = new DOMException('Caller cancelled', 'AbortError');
      let downloading: AbortSignal | null | undefined;
      stubListed({
        companion: (init) => {
          downloading = init?.signal;
          queueMicrotask(() => controller.abort(reason));
          return never(init);
        },
      });
      await expect(
        serviceOf().fetchMedicareBatch(
          ['1548247018'],
          createMockContext({ signal: controller.signal }),
          Date.now() + 52_000,
        ),
      ).rejects.toBe(reason);
      expect(downloading?.aborted).toBe(true);
    });
  });

  describe('group affiliations', () => {
    it('downloads no companion file for groups alone', async () => {
      const stub = stubCms();
      await serviceOf().fetchGroupsBatch(['1912261025'], createMockContext());
      expect(stub.companionCalls).toEqual([]);
    });

    it('joins groups while a companion file stalls, within a budget that file uses up', async () => {
      vi.useFakeTimers();
      const stub = stubCms({ companion: never });
      const pending = serviceOf(120_000).fetchMedicareAndGroupsBatch(
        ['1912261025'],
        ['1912261025'],
        createMockContext(),
        Date.now() + 52_000,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(idReads(stub)).toEqual([[CMS_DATASET_IDS.enrollments, ['O20031124000822']]]);
      await vi.advanceTimersByTimeAsync(52_000);
      const { groups, medicare } = await pending;
      expect(groups.ppeJoinFailed).toBe(false);
      expect(groups.byNpi.get('1912261025')).toEqual([
        { npi: '1275899072', ...SCRIPPS_AFFILIATION },
      ]);
      expect(medicare.failedDatasets).toEqual([]);
      expect(medicare.additionalNpiGaps).toHaveLength(2);
    });
  });

  describe('fetchGroupRoster', () => {
    const listedClinicians = async (npi: string, stub = stubListed(), service = serviceOf()) => {
      const res = await service.fetchGroupRoster(npi, createMockContext());
      if (res.kind !== 'roster') throw new Error(`Expected a roster, got ${res.kind}`);
      return { res, stub, npis: res.clinicians.map((c) => c.npi) };
    };

    it('covers an enrollment that prints the NPI and one that lists it', async () => {
      const { npis, res, stub } = await listedClinicians('1003001066');
      expect(npis).toEqual(['1003880493', '1063974186', '1700878139', '1932220514']);
      expect(res.enrollmentCount).toBe(2);
      expect(res.rawRowCount).toBe(5);
      expect(res.groupEnrollments).toEqual([
        {
          enrollmentId: 'O20040730000639',
          state: 'TN',
          revalidationDue: 'TBD',
          listedUnderNpi: '1619983285',
        },
        { enrollmentId: 'O20040819001179', state: 'GA', revalidationDue: '2025-11-30' },
      ]);
      expect(res.additionalEnrollments).toEqual([
        { enrollmentId: 'O20040730000639', listedUnderNpi: '1619983285' },
      ]);
      expect(res).not.toHaveProperty('companionUnread');
      // Roberts reassigns to both enrollments.
      expect(
        res.clinicians
          .find((c) => c.npi === '1700878139')
          ?.individualEnrollments?.map((e) => e.groupEnrollmentIds),
      ).toEqual([['O20040730000639'], ['O20040819001179']]);

      expect(idReads(stub)).toEqual([[CMS_DATASET_IDS.enrollments, ['O20040730000639']]]);
      expect(stub.companionCalls).toEqual(['PPEF_Additional_NPIs_2026.09.29.csv']);
      expect(stub.metadataCalls).toEqual([CMS_DATASET_IDS.enrollments, REASSIGNMENTS_ID]);
      // By NPI and by ID from PPE, then the printed and the listed enrollment's rows.
      expect(stub.dataCalls).toHaveLength(4);
    });

    it('finds a roster only through the companion file, also when PPE lacks the enrollment', async () => {
      const { npis, res } = await listedClinicians('1225763881');
      expect(npis).toEqual(['1922020767', '1750160370', '1447239561']);
      expect(res.enrollmentCount).toBe(1);
      expect(res.groupEnrollments).toEqual([
        { enrollmentId: 'O20040720000122', state: 'DC', revalidationDue: 'TBD' },
      ]);
      expect(res.additionalEnrollments).toEqual([{ enrollmentId: 'O20040720000122' }]);
    });

    it('takes an NPI listed only on an individual enrollment for no organization', async () => {
      const stub = stubListed();
      expect(await serviceOf().fetchGroupRoster('1922062512', createMockContext())).toEqual({
        kind: 'individual_only',
        additionalOnly: true,
        cmsReleases: { enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026' },
      });
      expect(stub.dataCalls).toEqual([CMS_DATASET_IDS.enrollments]);
    });

    it('requests nothing by ID and one Reassignment page for an unlisted NPI, and nothing warm', async () => {
      const service = serviceOf();
      const { npis, res, stub } = await listedClinicians('1558408104', stubListed(), service);
      expect(npis).toHaveLength(14);
      expect(res.additionalEnrollments).toEqual([]);
      expect(stub.dataCalls).toEqual([CMS_DATASET_IDS.enrollments, REASSIGNMENTS_ID]);
      expect(idReads(stub)).toEqual([]);
      const requests = stub.fetchSpy.mock.calls.length;
      await service.fetchGroupRoster('1558408104', createMockContext());
      expect(stub.fetchSpy.mock.calls).toHaveLength(requests);
    });

    it('marks a roster that may lack enrollments and does not cache it', async () => {
      let gone = true;
      const stub = stubListed({
        companion: () =>
          gone ? new Response('gone', { status: 404 }) : new Response(companionCsv('enrollments')),
      });
      const service = serviceOf();
      const partial = await listedClinicians('1003001066', stub, service);
      expect(partial.npis).toEqual(['1700878139', '1932220514']);
      expect(partial.res.companionUnread).toBe(true);
      expect(partial.res.enrollmentCount).toBe(1);
      expect(await service.fetchGroupRoster('1225763881', createMockContext())).toEqual({
        kind: 'not_found',
        companionUnread: true,
        cmsReleases: { enrollments: 'Medicare FFS Public Provider Enrollment Q4 2026' },
      });

      gone = false;
      expect((await listedClinicians('1003001066', stub, service)).npis).toHaveLength(4);
      expect((await listedClinicians('1225763881', stub, service)).npis).toHaveLength(3);
    });

    it('gives the roster without the printed NPIs when they cannot be read, and does not cache it', async () => {
      const stub = stubListed();
      const service = serviceOf();
      onIdRead(stub, CMS_DATASET_IDS.enrollments, bad);
      const { npis, res } = await listedClinicians('1003001066', stub, service);
      expect(npis).toHaveLength(4);
      expect(res.additionalEnrollments).toEqual([{ enrollmentId: 'O20040730000639' }]);
      expect(res.printedNpisUnread).toBe(true);

      vi.stubGlobal('fetch', stub.fetchSpy);
      const retried = await listedClinicians('1003001066', stub, service);
      expect(retried.res.additionalEnrollments).toEqual([
        { enrollmentId: 'O20040730000639', listedUnderNpi: '1619983285' },
      ]);
      expect(retried.res).not.toHaveProperty('printedNpisUnread');
    });

    it('waits half the budget at most for the printed NPIs', async () => {
      vi.useFakeTimers();
      onIdRead(stubListed(), CMS_DATASET_IDS.enrollments, never);
      const pending = serviceOf(120_000).fetchGroupRoster('1003001066', createMockContext());
      await vi.advanceTimersByTimeAsync(26_000);
      expect(await pending).toMatchObject({ enrollmentCount: 2, printedNpisUnread: true });
    });

    it('throws when reading the clinicians of a listed enrollment fails, and caches nothing', async () => {
      const stub = stubListed();
      const service = serviceOf();
      let failing = true;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL, init?: RequestInit) => {
          const listed = String(input).includes('O20040730000639');
          return failing && listed && String(input).includes(REASSIGNMENTS_ID)
            ? bad()
            : stub.fetchSpy(input, init);
        }),
      );
      await expect(service.fetchGroupRoster('1003001066', createMockContext())).rejects.toThrow();
      failing = false;
      expect((await listedClinicians('1003001066', stub, service)).npis).toHaveLength(4);
    });

    it('answers for the printed enrollments when a companion file stalls through the budget', async () => {
      vi.useFakeTimers();
      const stub = stubListed({ companion: never });
      let settled = false;
      const pending = serviceOf(120_000)
        .fetchGroupRoster('1003001066', createMockContext())
        .finally(() => {
          settled = true;
        });
      await vi.advanceTimersByTimeAsync(0);
      expect(stub.dataCalls).toEqual([CMS_DATASET_IDS.enrollments, REASSIGNMENTS_ID]);
      // Half of the 52 s budget, which leaves the other half to read what a late file lists.
      await vi.advanceTimersByTimeAsync(25_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ companionUnread: true, enrollmentCount: 1 });
    });

    it('rethrows one caller’s cancellation during the download and finishes for another', async () => {
      const gate = Promise.withResolvers<Response>();
      stubListed({ companion: () => gate.promise });
      const service = serviceOf();
      const controller = new AbortController();
      const reason = new DOMException('Caller cancelled', 'AbortError');
      const leaving = service.fetchGroupRoster(
        '1003001066',
        createMockContext({ signal: controller.signal }),
      );
      const staying = service.fetchGroupRoster('1003001066', createMockContext());
      controller.abort(reason);
      await expect(leaving).rejects.toBe(reason);
      gate.resolve(new Response(companionCsv('enrollments')));
      expect(await staying).toMatchObject({ kind: 'roster', enrollmentCount: 2 });
    });

    it('keeps the roster for a waiting caller when the one who started it cancels and the printed NPIs then fail', async () => {
      const gate = Promise.withResolvers<Response>();
      onIdRead(stubListed(), CMS_DATASET_IDS.enrollments, () => gate.promise);
      const service = serviceOf();
      const controller = new AbortController();
      const reason = new DOMException('Caller cancelled', 'AbortError');
      const leaving = service.fetchGroupRoster(
        '1003001066',
        createMockContext({ signal: controller.signal }),
      );
      const staying = service.fetchGroupRoster('1003001066', createMockContext());
      controller.abort(reason);
      await expect(leaving).rejects.toBe(reason);
      gate.resolve(bad());
      expect(await staying).toMatchObject({ enrollmentCount: 2, printedNpisUnread: true });
    });
  });
});

describe('CmsDataService undated datasets (#76)', () => {
  const missing = () => new Response('missing', { status: 404 });
  const without = (...keys: CmsDatasetKey[]): StubCmsOptions => ({
    resourcesByDataset: Object.fromEntries(keys.map((key) => [CMS_DATASET_IDS[key], missing])),
  });
  const EVERY = ['enrollments', 'orderRefer', 'optOuts', 'revocations', 'reassignments'] as const;
  const both = (npi: string) =>
    new CmsDataService(TEST_BASE_URL, 5000).fetchMedicareAndGroupsBatch(
      [npi],
      [npi],
      createMockContext(),
    );

  it('names each dataset that was read without a label, zero rows included', async () => {
    stubCms(without(...EVERY));
    const res = await both('1497711311');
    expect(res.medicare.undatedDatasets).toEqual([
      'enrollments',
      'orderRefer',
      'optOuts',
      'revocations',
    ]);
    // No affiliation, so the groups lookup never consulted PPE.
    expect(res.groups.undatedDatasets).toEqual(['reassignments']);
    expect(res.medicare.failedDatasets).toEqual([]);

    stubCms();
    const dated = await both('1912261025');
    expect(dated.medicare.undatedDatasets).toEqual([]);
    expect(dated.groups.undatedDatasets).toEqual([]);
  });

  it('leaves out a dataset whose rows were not read', async () => {
    const bad = () => new Response('bad', { status: 400 });
    stubCms({
      ...without(...EVERY),
      dataByDataset: { [CMS_DATASET_IDS.optOuts]: bad, [REASSIGNMENTS_ID]: bad },
    });
    const res = await both('1912261025');
    expect(res.medicare.failedDatasets).toEqual(['optOuts']);
    expect(res.medicare.undatedDatasets).toEqual(['enrollments', 'orderRefer', 'revocations']);
    expect(res.groups.undatedDatasets).toEqual([]);
  });

  it('tells an undated PPE join from one that failed or never ran', async () => {
    const groups = (npi: string) =>
      new CmsDataService(TEST_BASE_URL, 5000).fetchGroupsBatch([npi], createMockContext());
    stubCms(without('enrollments', 'reassignments'));
    expect((await groups('1912261025')).undatedDatasets).toEqual(['reassignments', 'enrollments']);
    expect((await groups('1497711311')).undatedDatasets).toEqual(['reassignments']);

    stubCms({
      ...without('enrollments', 'reassignments'),
      dataByDataset: { [CMS_DATASET_IDS.enrollments]: () => new Response('', { status: 400 }) },
    });
    const failed = await groups('1912261025');
    expect(failed.ppeJoinFailed).toBe(true);
    expect(failed.undatedDatasets).toEqual(['reassignments']);
  });

  it('counts a label read that runs out of time as missing', async () => {
    vi.useFakeTimers();
    const { fetchSpy } = stubCms();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) =>
        String(input).endsWith(`/dataset-resources/${CMS_DATASET_IDS.optOuts}`)
          ? new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                once: true,
              });
            })
          : fetchSpy(input, init),
      ),
    );
    const pending = new CmsDataService(TEST_BASE_URL, 5000).fetchMedicareBatch(
      ['1912261025'],
      createMockContext(),
      Date.now() + 2000,
    );
    await vi.advanceTimersByTimeAsync(2000);
    const res = await pending;
    expect(res.undatedDatasets).toEqual(['optOuts']);
    expect(res.byNpi.get('1912261025')?.optOuts).toEqual([]);
  });
});

describe('CmsDataService enrollments and revalidation dates (#72, #83)', () => {
  /** Every reassignment row of organization NPI 1932725215: 26 under each of two enrollments. */
  const mezaReassignment = loadFixture<Record<string, string>[]>('meza-reassignment.json');
  const severalReassignment = loadFixture<Record<string, string>[]>(
    'several-enrollments-reassignment.json',
  );
  const severalPpe = loadFixture<Record<string, string>[]>('several-enrollments-ppe.json');

  async function roster(groupNpi: string, rows: Record<string, unknown>[]) {
    stubCms({
      dataByDataset: { [CMS_DATASET_IDS.enrollments]: severalPpe, [REASSIGNMENTS_ID]: rows },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const res = await service.fetchGroupRoster(groupNpi, createMockContext());
    if (res.kind !== 'roster') throw new Error(`Expected a roster, got ${res.kind}`);
    return res;
  }

  it('characterization: keeps one row per NPI at its first sorted position and drops a row with a blank Individual NPI', async () => {
    const [kepner] = severalReassignment.filter((r) => r['Individual NPI'] === '1477709996');
    const row = (npi: string, first: string, last: string, enrollment: string) => ({
      ...kepner,
      'Individual NPI': npi,
      'Individual First Name': first,
      'Individual Last Name': last,
      'Individual Enrollment ID': enrollment,
    });
    const res = await roster('1003257189', [
      row('1000000002', 'Bea', 'Moss', 'I20250101000002'),
      row('1000000001', 'Ann', 'Zed', 'I20250101000003'),
      row('1000000001', 'Ann', 'Able', 'I20250101000001'),
      row(' ', 'No', 'Number', 'I20250101000004'),
    ]);
    expect(res.clinicians.map((c) => [c.npi, c.name])).toEqual([
      ['1000000001', 'Ann Able'],
      ['1000000002', 'Bea Moss'],
    ]);
    expect(res.rawRowCount).toBe(3);
  });

  it('lists both enrollments of the 18 clinicians who reassign to both Meza enrollments', async () => {
    const res = await roster('1932725215', mezaReassignment);

    expect(res.clinicians).toHaveLength(34);
    expect(res.rawRowCount).toBe(52);
    expect(res.groupEnrollments).toEqual([
      { enrollmentId: 'O20200715002977', state: 'ID', revalidationDue: '2026-07-31' },
      { enrollmentId: 'O20230324002606', state: 'WA', revalidationDue: 'TBD' },
    ]);

    const states = res.clinicians.map((c) =>
      (c.individualEnrollments ?? []).map((e) => e.state ?? c.state).join('+'),
    );
    expect(states.filter((s) => s === 'ID+WA')).toHaveLength(18);
    expect(states.filter((s) => s === 'ID')).toHaveLength(8);
    expect(states.filter((s) => s === 'WA')).toHaveLength(8);

    const byNpi = new Map(res.clinicians.map((c) => [c.npi, c]));
    expect(byNpi.get('1083346050')).toEqual({
      npi: '1083346050',
      name: 'Austin Brekke',
      specialty: 'Nurse Practitioner',
      state: 'ID',
      individualEnrollments: [
        {
          enrollmentId: 'I20250523002229',
          revalidationDue: 'TBD',
          state: 'ID',
          specialty: 'Nurse Practitioner',
          groupEnrollmentIds: ['O20200715002977'],
        },
        {
          enrollmentId: 'I20220824000157',
          revalidationDue: 'TBD',
          state: 'WA',
          specialty: 'Nurse Practitioner',
          groupEnrollmentIds: ['O20230324002606'],
        },
      ],
    });
    expect(byNpi.get('1770370314')?.individualEnrollments).toEqual([
      {
        enrollmentId: 'I20250528003552',
        revalidationDue: 'TBD',
        state: 'ID',
        specialty: 'Physician Assistant',
        groupEnrollmentIds: ['O20200715002977'],
      },
      {
        enrollmentId: 'I20250910004763',
        revalidationDue: 'TBD',
        state: 'WA',
        specialty: 'Physician Assistant',
        groupEnrollmentIds: ['O20230324002606'],
      },
    ]);
    // Megan Beaudin holds one enrollment, so its state and specialty stay on the row alone.
    expect(byNpi.get('1992492805')).toEqual({
      npi: '1992492805',
      name: 'Megan Beaudin',
      specialty: 'Nurse Practitioner',
      state: 'ID',
      individualEnrollments: [
        {
          enrollmentId: 'I20230621002213',
          revalidationDue: 'TBD',
          groupEnrollmentIds: ['O20200715002977'],
        },
      ],
    });
  });

  it('gives state and specialty on every listed enrollment when either differs, and on none when they agree', async () => {
    // One state, two specialties, under one group enrollment.
    const kepner = await roster('1003257189', severalReassignment);
    expect(kepner.groupEnrollments).toEqual([
      { enrollmentId: 'O20131202001249', state: 'FL', revalidationDue: '2025-06-30' },
    ]);
    expect(kepner.clinicians).toEqual([
      {
        npi: '1477709996',
        name: 'Marc Kepner',
        specialty: 'Psychologist Billing Independently',
        state: 'FL',
        individualEnrollments: [
          {
            enrollmentId: 'I20131202001362',
            revalidationDue: 'TBD',
            state: 'FL',
            specialty: 'Psychologist Billing Independently',
          },
          {
            enrollmentId: 'I20200625002158',
            revalidationDue: 'TBD',
            state: 'FL',
            specialty: 'Clinical Psychologist',
          },
        ],
      },
    ]);

    // Two enrollments that agree on both.
    const salgado = await roster('1295962835', severalReassignment);
    expect(salgado.clinicians).toEqual([
      {
        npi: '1245058239',
        name: 'Aimee Nikka Salgado',
        specialty: 'Physical Therapist In Private Practice',
        state: 'NJ',
        individualEnrollments: [
          { enrollmentId: 'I20251017002059', revalidationDue: 'TBD' },
          { enrollmentId: 'I20251030001578', revalidationDue: 'TBD' },
        ],
      },
    ]);

    // Three enrollments, the last two alike: all three carry both values.
    const diaz = await roster('1326261249', severalReassignment);
    expect(diaz.clinicians[0]?.individualEnrollments).toEqual([
      {
        enrollmentId: 'I20060428000524',
        revalidationDue: 'TBD',
        state: 'TX',
        specialty: 'Pulmonary Disease',
        groupEnrollmentIds: ['O20120703000105'],
      },
      {
        enrollmentId: 'I20121109000322',
        revalidationDue: 'TBD',
        state: 'NM',
        specialty: 'Sleep Medicine',
        groupEnrollmentIds: ['O20190520001832'],
      },
      {
        enrollmentId: 'I20190520001959',
        revalidationDue: 'TBD',
        state: 'NM',
        specialty: 'Sleep Medicine',
        groupEnrollmentIds: ['O20190520001832'],
      },
    ]);
  });

  it('lists an individual enrollment once with each group enrollment it reassigns to, and only group enrollments that have rows', async () => {
    const res = await roster('1841693215', severalReassignment);
    // PPE lists five organization enrollments; O20210630001480 (VA) has no reassignment rows.
    expect(res.enrollmentCount).toBe(5);
    expect(res.groupEnrollments).toEqual([
      { enrollmentId: 'O20150401001576', state: 'TN', revalidationDue: '2025-07-31' },
      { enrollmentId: 'O20201015002427', state: 'TN', revalidationDue: '2025-11-30' },
      { enrollmentId: 'O20230605001204', state: 'NM', revalidationDue: 'TBD' },
      { enrollmentId: 'O20230814003548', state: 'NC', revalidationDue: 'TBD' },
    ]);
    expect(res.rawRowCount).toBe(4);
    expect(res.clinicians).toHaveLength(1);
    expect(res.clinicians[0]?.individualEnrollments).toEqual([
      {
        enrollmentId: 'I20131118000429',
        revalidationDue: 'TBD',
        state: 'TN',
        specialty: 'Psychiatry',
        groupEnrollmentIds: ['O20150401001576', 'O20201015002427'],
      },
      {
        enrollmentId: 'I20230801003534',
        revalidationDue: 'TBD',
        state: 'NM',
        specialty: 'Psychiatry',
        groupEnrollmentIds: ['O20230605001204'],
      },
      {
        enrollmentId: 'I20230831001134',
        revalidationDue: 'TBD',
        state: 'NC',
        specialty: 'Psychiatry',
        groupEnrollmentIds: ['O20230814003548'],
      },
    ]);
  });

  it('caches a roster the size of the largest live one, 21,146 clinicians', async () => {
    const [kepner] = severalReassignment.filter((r) => r['Individual NPI'] === '1477709996');
    const { dataCalls } = stubCms({
      dataByDataset: {
        [CMS_DATASET_IDS.enrollments]: severalPpe,
        [REASSIGNMENTS_ID]: Array.from({ length: 21_146 }, (_, i) => ({
          ...kepner,
          'Individual NPI': String(1_000_000_000 + i),
          'Individual Enrollment ID': `I20250101${String(i).padStart(6, '0')}`,
        })),
      },
    });
    const service = new CmsDataService(TEST_BASE_URL, 5000);
    const cold = await service.fetchGroupRoster('1003257189', createMockContext());
    // One PPE page, then 21,146 rows at 5,000 a page.
    expect(dataCalls).toHaveLength(1 + 5);
    expect(await service.fetchGroupRoster('1003257189', createMockContext())).toBe(cold);
    expect(dataCalls).toHaveLength(1 + 5);
  });

  it('keeps each date with its own enrollment on clinician-to-group affiliations, without another request', async () => {
    const { dataCalls } = stubCms({
      dataByDataset: {
        [CMS_DATASET_IDS.enrollments]: [...severalPpe, ...spokaneGroupsPpe],
        [REASSIGNMENTS_ID]: severalReassignment,
      },
    });
    const res = await new CmsDataService(TEST_BASE_URL, 5000).fetchGroupsBatch(
      ['1083346050', '1275769465', '1003027319'],
      createMockContext(),
    );
    expect(dataCalls).toEqual([REASSIGNMENTS_ID, CMS_DATASET_IDS.enrollments]);

    const wa = [{ enrollmentId: 'I20220824000157', revalidationDue: 'TBD' }];
    const id = [{ enrollmentId: 'I20250523002229', revalidationDue: 'TBD' }];
    expect(
      res.byNpi
        .get('1083346050')
        ?.map((g) => [g.npi, g.enrollmentId, g.revalidationDue, g.individualEnrollments]),
    ).toEqual([
      ['1326005851', 'O20040212000971', '2027-01-31', wa],
      ['1861867426', 'O20250630001014', 'TBD', id],
      ['1932725215', 'O20200715002977', '2026-07-31', id],
      ['1932725215', 'O20230324002606', 'TBD', wa],
      ['1558408104', 'O20040317000253', 'TBD', wa],
    ]);

    const carter = [{ enrollmentId: 'I20130924000002', revalidationDue: '2023-09-30' }];
    expect(
      res.byNpi
        .get('1275769465')
        ?.map((g) => [g.enrollmentId, g.revalidationDue, g.individualEnrollments]),
    ).toEqual([
      ['O20040407001159', '2024-08-31', carter],
      ['O20160802001226', 'TBD', carter],
      ['O20031215000499', 'TBD', carter],
    ]);

    // Two individual enrollments under O20031119000948, with different specialties.
    expect(res.byNpi.get('1003027319')).toEqual([
      {
        npi: '1902350846',
        enrollmentId: 'O20161025002830',
        name: 'Silversage Physician Services Of Hawaii, Professional Corporation',
        state: 'HI',
        reassignments: 11,
        revalidationDue: '2023-10-31',
        individualEnrollments: [{ enrollmentId: 'I20070801000544', revalidationDue: 'TBD' }],
      },
      {
        npi: '1063515567',
        enrollmentId: 'O20031119000948',
        name: 'Kaiser Foundation Health Plan Inc',
        state: 'HI',
        reassignments: 203,
        revalidationDue: 'TBD',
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
      },
    ]);
  });
});
