/**
 * @fileoverview Tests for the NPPES service — raw→domain normalization (full and
 * sparse payloads), the Errors[]-on-HTTP-200 detector and reason mapping, and
 * empty-result handling. The global `fetch` is stubbed so no live API is hit.
 * @module tests/services/nppes/nppes-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NppesService } from '@/services/nppes/nppes-service.js';
import { resolvedCodeSet, TaxonomyService } from '@/services/taxonomy/taxonomy-service.js';

const svc = new NppesService('https://npiregistry.cms.hhs.gov/api', 15000, new TaxonomyService());
const ctx = createMockContext();

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Stub global fetch to answer one call per body, in order, as HTTP 200. Any call
 * beyond the primed bodies rejects, so no test can reach the live registry.
 */
function primeFetch(...bodies: unknown[]): ReturnType<typeof vi.fn> {
  const fetchSpy = vi.fn().mockRejectedValue(new Error('unmocked fetch'));
  for (const body of bodies) fetchSpy.mockResolvedValueOnce(jsonResponse(body));
  vi.stubGlobal('fetch', fetchSpy);
  return fetchSpy;
}

/** Stub global fetch to return a single JSON body as an HTTP 200. */
function stubJson(body: unknown): ReturnType<typeof vi.fn> {
  return primeFetch(body);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// A reasonably complete individual record.
const FULL_INDIVIDUAL = {
  result_count: 1,
  results: [
    {
      number: 1720034424,
      enumeration_type: 'NPI-1',
      basic: {
        first_name: 'JOSEPH',
        last_name: 'ABATE',
        middle_name: 'A',
        credential: 'MD',
        sex: 'M',
        sole_proprietor: 'NO',
        status: 'A',
        enumeration_date: '2006-05-23',
        last_updated: '2021-02-10',
      },
      taxonomies: [
        {
          code: '207RC0000X',
          desc: 'Internal Medicine, Cardiovascular Disease',
          primary: true,
          license: '12345',
          state: 'WA',
          taxonomy_group: '',
        },
      ],
      addresses: [
        {
          address_purpose: 'LOCATION',
          address_type: 'DOM',
          address_1: '123 Main St',
          city: 'Seattle',
          state: 'WA',
          postal_code: '98101',
          country_code: 'US',
          country_name: 'United States',
          telephone_number: '206-555-0100',
        },
      ],
      identifiers: [{ code: '05', desc: 'MEDICAID', identifier: 'WA999', state: 'WA', issuer: '' }],
      other_names: [],
      endpoints: [],
    },
  ],
};

// A sparse record: many optional fields omitted entirely (the realistic norm).
const SPARSE_INDIVIDUAL = {
  result_count: 1,
  results: [
    {
      number: 1999999984,
      enumeration_type: 'NPI-1',
      basic: {
        first_name: 'JANE',
        last_name: 'DOE',
        status: 'A',
        // no middle_name, credential, sex, license, etc.
      },
      taxonomies: [
        { code: '101Y00000X', desc: 'Counselor', primary: true, license: null, state: null },
      ],
      addresses: [
        {
          address_purpose: 'LOCATION',
          address_1: '1 Elm St',
          city: 'Spokane',
          state: 'WA',
          postal_code: '99201',
          country_code: 'US',
          country_name: 'United States',
        },
      ],
      identifiers: [],
      other_names: [],
      endpoints: [],
    },
  ],
};

describe('NppesService.getByNumber', () => {
  it('normalizes a full individual record', async () => {
    stubJson(FULL_INDIVIDUAL);
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec).not.toBeNull();
    expect(rec?.npi).toBe('1720034424');
    expect(rec?.type).toBe('individual');
    expect(rec?.status).toBe('active');
    expect(rec?.name).toBe('JOSEPH A ABATE');
    expect(rec?.credential).toBe('MD');
    expect(rec?.taxonomies[0]).toMatchObject({
      code: '207RC0000X',
      primary: true,
      license: '12345',
      state: 'WA',
    });
    expect(rec?.addresses[0]).toMatchObject({
      city: 'Seattle',
      state: 'WA',
      telephoneNumber: '206-555-0100',
    });
    expect(rec?.identifiers[0]).toMatchObject({ identifier: 'WA999', description: 'MEDICAID' });
  });

  it('preserves absence on a sparse record (never fabricates)', async () => {
    stubJson(SPARSE_INDIVIDUAL);
    const rec = await svc.getByNumber('1999999984', ctx);
    expect(rec).not.toBeNull();
    // Omitted fields must be absent, not empty strings or null.
    expect(rec?.credential).toBeUndefined();
    expect(rec?.middleName).toBeUndefined();
    expect(rec?.sex).toBeUndefined();
    expect(rec?.taxonomies[0]?.license).toBeUndefined();
    expect(rec?.taxonomies[0]?.state).toBeUndefined();
    expect(rec?.identifiers).toEqual([]);
    expect(rec?.endpoints).toEqual([]);
    // Present fields still resolve.
    expect(rec?.name).toBe('JANE DOE');
    expect(rec?.status).toBe('active');
  });

  it('treats a non-A status as deactivated', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1111111111,
          enumeration_type: 'NPI-1',
          basic: { last_name: 'X', status: 'D' },
          taxonomies: [],
        },
      ],
    });
    const rec = await svc.getByNumber('1111111111', ctx);
    expect(rec?.status).toBe('deactivated');
  });

  it('returns null when the NPI has no record (result_count 0)', async () => {
    stubJson({ result_count: 0, results: [] });
    expect(await svc.getByNumber('1234567893', ctx)).toBeNull();
  });

  it('labels an identity-only record by its NPI and treats null arrays as empty', async () => {
    const fetchSpy = stubJson({
      result_count: 1,
      results: [
        {
          number: '1720034424',
          enumeration_type: 'NPI-1',
          basic: { status: 'A' },
          taxonomies: null,
          addresses: null,
          practiceLocations: null,
          identifiers: null,
          other_names: null,
          endpoints: null,
        },
      ],
    });
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec).toEqual({
      npi: '1720034424',
      type: 'individual',
      status: 'active',
      name: 'NPI 1720034424',
      taxonomies: [],
      addresses: [],
      practiceLocations: [],
      identifiers: [],
      otherNames: [],
      endpoints: [],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps both MAILING and LOCATION rows, in upstream order, on an organization record (#14)', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1234567893,
          enumeration_type: 'NPI-2',
          basic: { organization_name: 'SEATTLE CLINIC LLC', status: 'A' },
          addresses: [
            {
              address_purpose: 'MAILING',
              address_1: 'PO BOX 100',
              city: 'TACOMA',
              state: 'WA',
              telephone_number: '253-555-0100',
            },
            {
              address_purpose: 'LOCATION',
              address_1: '500 CLINIC AVE',
              city: 'SEATTLE',
              state: 'WA',
              telephone_number: '206-555-0102',
            },
          ],
          practiceLocations: [
            { address_purpose: 'LOCATION', address_1: '600 SATELLITE WAY', city: 'BELLEVUE' },
          ],
        },
      ],
    });
    const rec = await svc.getByNumber('1234567893', ctx);
    expect(rec?.addresses).toEqual([
      {
        purpose: 'MAILING',
        line1: 'PO BOX 100',
        city: 'TACOMA',
        state: 'WA',
        telephoneNumber: '253-555-0100',
      },
      {
        purpose: 'LOCATION',
        line1: '500 CLINIC AVE',
        city: 'SEATTLE',
        state: 'WA',
        telephoneNumber: '206-555-0102',
      },
    ]);
    expect(rec?.practiceLocations).toEqual([
      { purpose: 'LOCATION', line1: '600 SATELLITE WAY', city: 'BELLEVUE' },
    ]);
  });

  it('normalizes every practiceLocations row on an individual record', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1720034424,
          enumeration_type: 'NPI-1',
          basic: { first_name: 'JOSEPH', last_name: 'ABATE', status: 'A' },
          practiceLocations: [
            {
              address_purpose: 'LOCATION',
              address_1: '600 SATELLITE WAY',
              address_2: 'SUITE 3',
              city: 'BELLEVUE',
              state: 'WA',
              telephone_number: '425-555-0100',
            },
            { address_purpose: 'LOCATION', address_1: '700 OUTREACH ROAD', city: 'TACOMA' },
          ],
        },
      ],
    });
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec?.practiceLocations).toEqual([
      {
        purpose: 'LOCATION',
        line1: '600 SATELLITE WAY',
        line2: 'SUITE 3',
        city: 'BELLEVUE',
        state: 'WA',
        telephoneNumber: '425-555-0100',
      },
      { purpose: 'LOCATION', line1: '700 OUTREACH ROAD', city: 'TACOMA' },
    ]);
  });

  it('normalizes an organization record with an authorized official', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1234567890,
          enumeration_type: 'NPI-2',
          basic: {
            organization_name: 'SEATTLE CLINIC LLC',
            organizational_subpart: 'NO',
            authorized_official_first_name: 'PAT',
            authorized_official_last_name: 'SMITH',
            authorized_official_title_or_position: 'CEO',
            status: 'A',
          },
          taxonomies: [{ code: '193200000X', desc: 'Multi-Specialty', primary: true }],
          addresses: [],
        },
      ],
    });
    const rec = await svc.getByNumber('1234567890', ctx);
    expect(rec?.type).toBe('organization');
    expect(rec?.name).toBe('SEATTLE CLINIC LLC');
    expect(rec?.authorizedOfficial).toMatchObject({
      firstName: 'PAT',
      lastName: 'SMITH',
      title: 'CEO',
    });
  });

  it('omits malformed identifiers/endpoints and non-finite epoch values', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1720034424,
          enumeration_type: 'NPI-1',
          created_epoch: 'not-an-epoch',
          last_updated_epoch: Number.POSITIVE_INFINITY,
          basic: { first_name: 'JOSEPH', last_name: 'ABATE', status: 'A' },
          taxonomies: [],
          identifiers: [
            { identifier: '  ', desc: 'EMPTY' },
            { identifier: 'WA-123', desc: 'MEDICAID' },
          ],
          endpoints: [
            { endpoint: '  ', endpointType: 'FHIR' },
            { endpoint: 'https://example.test/fhir', endpointType: 'FHIR' },
          ],
        },
      ],
    });
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec?.createdEpoch).toBeUndefined();
    expect(rec?.lastUpdatedEpoch).toBeUndefined();
    expect(rec?.identifiers).toEqual([{ identifier: 'WA-123', description: 'MEDICAID' }]);
    expect(rec?.endpoints).toEqual([
      { endpoint: 'https://example.test/fhir', endpointType: 'FHIR' },
    ]);
  });

  it('drops the "--" placeholder on individual name prefix/suffix but keeps real values (#6)', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1720034424,
          enumeration_type: 'NPI-1',
          basic: {
            first_name: 'JOSEPH',
            last_name: 'ABATE',
            name_prefix: 'Dr.',
            name_suffix: '--',
            status: 'A',
          },
          taxonomies: [],
        },
      ],
    });
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec?.namePrefix).toBe('Dr.'); // real value preserved
    expect(rec?.nameSuffix).toBeUndefined(); // "--" sentinel treated as absence
  });

  it('preserves a real name suffix like "Jr." (#6 — exact-match guard, not a heuristic)', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1111111111,
          enumeration_type: 'NPI-1',
          basic: { first_name: 'JOHN', last_name: 'SMITH', name_suffix: 'Jr.', status: 'A' },
          taxonomies: [],
        },
      ],
    });
    const rec = await svc.getByNumber('1111111111', ctx);
    expect(rec?.nameSuffix).toBe('Jr.');
  });

  it('decodes top-level epochs, other-name parts, and full endpoint fields (#9)', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1972944437,
          enumeration_type: 'NPI-1',
          created_epoch: '1373654494000',
          last_updated_epoch: '1767735851000',
          basic: { first_name: 'KATHERINE', last_name: 'SMITH', status: 'A' },
          taxonomies: [],
          other_names: [
            {
              code: '1',
              first_name: 'KATHERINE',
              middle_name: 'ANN',
              last_name: 'SMITH',
              prefix: '--',
              suffix: '--',
              type: 'Former Name',
            },
          ],
          endpoints: [
            {
              endpoint: 'KatherineAbelPA@fpc.medentdirect.com',
              endpointType: 'DIRECT',
              endpointTypeDescription: 'Direct Messaging Address',
              endpointDescription: 'Carequality',
              use: 'HIE',
              useDescription: 'Health Information Exchange (HIE)',
              contentTypeDescription: '',
              contentOtherDescription: 'C-CDA',
              affiliation: 'Y',
              affiliationName: 'FAMILY PRACTICE CENTER, PC',
              address_1: '225 N Front St',
              address_2: 'Suite 100',
              address_type: 'DOM',
              city: 'Steelton',
              state: 'PA',
              postal_code: '171132240',
              country_code: 'US',
              country_name: 'United States',
            },
            {
              endpoint: 'esmd@example.test',
              endpointType: 'DIRECT',
              use: 'OTHER',
              useDescription: 'Other',
              useOtherDescription: 'CMS esMD eMDR',
            },
            {
              endpoint: 'https://example.test/fhir',
              endpointType: 'FHIR',
              endpointDescription: '',
              useOtherDescription: '  ',
              address_1: '1 Plain St',
            },
          ],
        },
      ],
    });
    const rec = await svc.getByNumber('1972944437', ctx);
    expect(rec?.createdEpoch).toBe(1373654494000);
    expect(rec?.lastUpdatedEpoch).toBe(1767735851000);
    expect(rec?.otherNames[0]).toMatchObject({
      firstName: 'KATHERINE',
      middleName: 'ANN',
      lastName: 'SMITH',
      type: 'Former Name',
    });
    // other_names prefix/suffix "--" placeholders dropped via the shared guard.
    expect(rec?.otherNames[0]?.prefix).toBeUndefined();
    expect(rec?.otherNames[0]?.suffix).toBeUndefined();
    expect(rec?.endpoints[0]).toMatchObject({
      endpoint: 'KatherineAbelPA@fpc.medentdirect.com',
      endpointType: 'DIRECT',
      endpointDescription: 'Carequality',
      use: 'HIE',
      useDescription: 'Health Information Exchange (HIE)',
      contentOtherDescription: 'C-CDA',
      line2: 'Suite 100',
      affiliation: 'Y',
      affiliationName: 'FAMILY PRACTICE CENTER, PC',
      addressType: 'DOM',
      line1: '225 N Front St',
      city: 'Steelton',
      state: 'PA',
      postalCode: '171132240',
      countryCode: 'US',
      countryName: 'United States',
    });
    // Empty contentTypeDescription is preserved as absence, never an empty string.
    expect(rec?.endpoints[0]?.contentTypeDescription).toBeUndefined();
    expect(rec?.endpoints[1]).toEqual({
      endpoint: 'esmd@example.test',
      endpointType: 'DIRECT',
      use: 'OTHER',
      useDescription: 'Other',
      useOtherDescription: 'CMS esMD eMDR',
    });
    // An endpoint without the description/second-line fields carries no such keys.
    expect(rec?.endpoints[2]).toEqual({
      endpoint: 'https://example.test/fhir',
      endpointType: 'FHIR',
      line1: '1 Plain St',
    });
  });

  it('decodes authorized-official name prefix/suffix and reuses the "--" guard (#6/#9)', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1234567890,
          enumeration_type: 'NPI-2',
          basic: {
            organization_name: 'SEATTLE CLINIC LLC',
            authorized_official_first_name: 'PAT',
            authorized_official_last_name: 'SMITH',
            authorized_official_name_prefix: '--',
            authorized_official_name_suffix: 'Jr.',
            authorized_official_title_or_position: 'CEO',
            status: 'A',
          },
          taxonomies: [],
        },
      ],
    });
    const rec = await svc.getByNumber('1234567890', ctx);
    expect(rec?.authorizedOfficial?.namePrefix).toBeUndefined(); // "--" dropped
    expect(rec?.authorizedOfficial?.nameSuffix).toBe('Jr.'); // real value kept
  });
});

describe('NppesService individual mailing-address withholding (#14)', () => {
  const MAILING = {
    address_purpose: 'MAILING',
    address_type: 'DOM',
    address_1: '123 PRIVATE HOME LANE',
    address_2: 'APT 4',
    city: 'SEATTLE',
    state: 'WA',
    postal_code: '981010000',
    telephone_number: '206-555-0101',
    fax_number: '206-555-0109',
  };
  const LOCATION = {
    address_purpose: 'LOCATION',
    address_type: 'DOM',
    address_1: '500 CLINIC AVE',
    city: 'SEATTLE',
    state: 'WA',
    postal_code: '981020000',
    telephone_number: '206-555-0102',
    fax_number: '206-555-0103',
  };
  const LOCATION_ROW = {
    purpose: 'LOCATION',
    addressType: 'DOM',
    line1: '500 CLINIC AVE',
    city: 'SEATTLE',
    state: 'WA',
    postalCode: '981020000',
    telephoneNumber: '206-555-0102',
    faxNumber: '206-555-0103',
  };

  function individual(addresses: unknown[]) {
    return {
      result_count: 1,
      results: [
        {
          number: '1720034424',
          enumeration_type: 'NPI-1',
          basic: { first_name: 'CASEY', last_name: 'CLINICIAN', status: 'A' },
          addresses,
          practiceLocations: [
            { address_purpose: 'LOCATION', address_1: '600 SATELLITE WAY', city: 'BELLEVUE' },
          ],
        },
      ],
    };
  }

  it.each([
    ['MAILING first', [MAILING, LOCATION]],
    ['LOCATION first', [LOCATION, MAILING]],
  ])('keeps only the LOCATION row of an individual (%s)', async (_order, addresses) => {
    stubJson(individual(addresses));
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec?.addresses).toEqual([LOCATION_ROW]);
    for (const leaked of [
      'PRIVATE HOME LANE',
      'APT 4',
      '981010000',
      '206-555-0101',
      '206-555-0109',
    ]) {
      expect(JSON.stringify(rec?.addresses)).not.toContain(leaked);
    }
    // practiceLocations are practice data and pass through unchanged.
    expect(rec?.practiceLocations).toEqual([
      { purpose: 'LOCATION', line1: '600 SATELLITE WAY', city: 'BELLEVUE' },
    ]);
  });

  it('withholds an individual address row whose purpose is not LOCATION', async () => {
    const { address_purpose: _purpose, ...unlabelled } = MAILING;
    stubJson(individual([unlabelled, LOCATION]));
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec?.addresses).toEqual([LOCATION_ROW]);
  });

  it('returns no addresses for an individual whose only row is MAILING', async () => {
    stubJson(individual([MAILING]));
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec?.addresses).toEqual([]);
  });
});

describe('NppesService malformed-response boundary (#15)', () => {
  const GOOD_RESULT = {
    number: '1720034424',
    enumeration_type: 'NPI-1',
    basic: { first_name: 'JOSEPH', last_name: 'ABATE', status: 'A' },
  };

  /**
   * Run a call whose retry backoff is driven by fake timers, so a retried
   * malformed body settles without waiting out the real delays.
   */
  async function outcomeOf<T>(run: () => Promise<T>) {
    vi.useFakeTimers();
    const outcome = run().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.runAllTimersAsync();
    return outcome;
  }

  function withResult(overrides: Record<string, unknown>) {
    return { result_count: 1, results: [{ ...GOOD_RESULT, ...overrides }] };
  }

  const ARRAY_KEYS = [
    'taxonomies',
    'addresses',
    'practiceLocations',
    'identifiers',
    'other_names',
    'endpoints',
  ] as const;

  const MALFORMED: [string, unknown][] = [
    ['a null body', null],
    ['an array body', []],
    ['a non-array Errors', { Errors: {} }],
    ['an empty Errors array', { Errors: [] }],
    ['an Errors element that is not an object', { Errors: [null] }],
    ['an envelope with no results', {}],
    ['a zero count with no results', { result_count: 0 }],
    ['an object results', { result_count: 1, results: {} }],
    ['a null result', { result_count: 1, results: [null] }],
    ['an empty result', { result_count: 1, results: [{}] }],
    ['a missing number', withResult({ number: undefined })],
    ['a nine-digit number', withResult({ number: '172003442' })],
    ['a non-numeric number', withResult({ number: '172003442A' })],
    ['an unknown enumeration_type', withResult({ enumeration_type: 'NPI-3' })],
    ['a missing enumeration_type', withResult({ enumeration_type: undefined })],
    ['a missing basic', withResult({ basic: undefined })],
    ['a non-object basic', withResult({ basic: 'A' })],
    ['a missing status', withResult({ basic: { first_name: 'UNKNOWN', last_name: 'STATUS' } })],
    ['an unknown status', withResult({ basic: { last_name: 'X', status: 'X' } })],
    ...ARRAY_KEYS.map((key): [string, unknown] => [
      `a non-array ${key}`,
      withResult({ [key]: {} }),
    ]),
    // A bad element anywhere in the array — after a well-formed one, too.
    ...ARRAY_KEYS.flatMap((key): [string, unknown][] => [
      [`a null ${key} element`, withResult({ [key]: [null] })],
      [`a string ${key} element`, withResult({ [key]: [{}, 'text'] })],
      [`an array ${key} element`, withResult({ [key]: [[]] })],
    ]),
    // A taxonomy's code is its identity; normalization would otherwise fabricate `code: ""`.
    ['a taxonomy with no code', withResult({ taxonomies: [{ desc: 'Internal Medicine' }] })],
    ['a taxonomy with a null code', withResult({ taxonomies: [{ code: null }] })],
    ['a taxonomy with an empty code', withResult({ taxonomies: [{ code: '' }] })],
    ['a taxonomy with a blank code', withResult({ taxonomies: [{ code: '   ' }] })],
    ['a taxonomy with a numeric code', withResult({ taxonomies: [{ code: 207 }] })],
    [
      'a codeless taxonomy after a well-formed one',
      withResult({ taxonomies: [{ code: '207R00000X', primary: true }, { desc: 'Cardiology' }] }),
    ],
  ];

  it.each(MALFORMED)(
    'retries %s, then throws ServiceUnavailable — never a record or a miss',
    async (_label, body) => {
      const fetchSpy = primeFetch(body, body, body, body);
      const outcome = await outcomeOf(() => svc.getByNumber('1720034424', ctx));
      expect(outcome).not.toHaveProperty('value');
      const { error } = outcome as { error: McpError };
      expect(error).toBeInstanceOf(McpError);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toMatch(/malformed/i);
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    },
  );

  it('fails the whole search when one row is malformed rather than dropping it', async () => {
    const body = {
      result_count: 2,
      results: [GOOD_RESULT, { ...GOOD_RESULT, number: '1234567893', basic: { status: 'Q' } }],
    };
    primeFetch(body, body, body, body);
    const outcome = await outcomeOf(() =>
      svc.search({ lastName: 'ABATE', limit: 10, skip: 0 }, ctx),
    );
    expect(outcome).not.toHaveProperty('value');
    expect((outcome as { error: McpError }).error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
  });

  it('recovers when a retried attempt returns a well-formed body', async () => {
    const fetchSpy = primeFetch({ result_count: 1, results: [{}] }, withResult({}));
    const outcome = await outcomeOf(() => svc.getByNumber('1720034424', ctx));
    expect(outcome).toMatchObject({ value: { npi: '1720034424', name: 'JOSEPH ABATE' } });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('treats non-string scalars inside well-formed elements as absent, never throwing', async () => {
    stubJson(
      withResult({
        basic: { first_name: 42, last_name: 'ABATE', credential: false, status: 'A' },
        created_epoch: { at: 1 },
        taxonomies: [{ code: '207R00000X', desc: 7, primary: 'yes', license: 123 }],
        addresses: [{ address_purpose: 'LOCATION', address_1: '1 MAIN ST', city: 98101 }],
        practiceLocations: [{ address_purpose: 7, address_1: [] }],
        identifiers: [{ identifier: 12345 }, { identifier: 'WA-1', desc: {} }],
        other_names: [{ first_name: null, type: 'Former Name' }],
        endpoints: [{ endpoint: 99 }, { endpoint: 'https://example.test/fhir', address_2: 5 }],
      }),
    );
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec).toEqual({
      npi: '1720034424',
      type: 'individual',
      status: 'active',
      name: 'ABATE',
      lastName: 'ABATE',
      // The non-string desc reads as served-none, so the bundled NUCC text fills it, marked (#43).
      taxonomies: [
        {
          code: '207R00000X',
          description: 'Internal Medicine',
          descriptionSource: 'nucc',
          primary: false,
        },
      ],
      addresses: [{ purpose: 'LOCATION', line1: '1 MAIN ST' }],
      practiceLocations: [{}],
      identifiers: [{ identifier: 'WA-1' }],
      otherNames: [{ type: 'Former Name' }],
      endpoints: [{ endpoint: 'https://example.test/fhir' }],
    });
  });

  it('accepts a deactivated (D) record and passes unrecognized basic keys through untouched', async () => {
    stubJson(withResult({ basic: { last_name: 'X', status: 'D', replacement_npi: '1234567893' } }));
    const rec = await svc.getByNumber('1720034424', ctx);
    expect(rec).toMatchObject({ npi: '1720034424', status: 'deactivated', type: 'individual' });
  });
});

describe('NppesService Errors[]-on-200 detection', () => {
  it('maps number:04 (no criteria) to no_search_criteria and is non-retryable', async () => {
    const fetchSpy = stubJson({
      Errors: [{ description: 'No valid search criteria', field: '', number: '04' }],
    });
    const err = await svc.search({ limit: 10, skip: 0 }, ctx).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data.reason).toBe('no_search_criteria');
    expect(err.data.retryable).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('maps number:06 (NPI not 10 digits) to invalid_npi_format', async () => {
    stubJson({ Errors: [{ description: 'NPI must be 10 digits', field: 'number', number: '06' }] });
    const err = await svc.getByNumber('123', ctx).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data.reason).toBe('invalid_npi_format');
  });

  it('maps other field errors (e.g. number:07) to invalid_search_field', async () => {
    stubJson({
      Errors: [{ description: 'State requires additional criteria', field: 'state', number: '07' }],
    });
    const err = await svc.search({ state: 'WA', limit: 10, skip: 0 }, ctx).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data.reason).toBe('invalid_search_field');
  });

  it('maps number:14 (no taxonomy for the description) to unmatched_taxonomy_description', async () => {
    const fetchSpy = stubJson({
      Errors: [
        {
          description: 'No taxonomy codes found with entered description',
          field: 'taxonomy_description',
          number: '14',
        },
      ],
    });
    const err = await svc
      .search({ taxonomyDescription: 'Cardiovascular Disease Physician', limit: 10, skip: 0 }, ctx)
      .catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data.reason).toBe('unmatched_taxonomy_description');
    expect(err.data.retryable).toBe(false);
    // The calling tool's declared recovery fills the hint; the service sets none.
    expect(err.data).not.toHaveProperty('recovery');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      // Specializations: their classifications are the broader text the registry matches.
      'Diabetology',
      'The registry has no taxonomy named "Diabetology" (NUCC 207QB0505X, 207QD0401X), so resolving the specialty or passing the code again sends the same text. Search the code\'s classification instead, which also matches its other specializations: taxonomy_description "Internal Medicine" for 207QB0505X or "Family Medicine" for 207QD0401X.',
    ],
    [
      'diabetology',
      'The registry has no taxonomy named "diabetology" (NUCC 207QB0505X, 207QD0401X), so resolving the specialty or passing the code again sends the same text. Search the code\'s classification instead, which also matches its other specializations: taxonomy_description "Internal Medicine" for 207QB0505X or "Family Medicine" for 207QD0401X.',
    ],
    [
      // A classification code: nothing broader to search.
      'Community Paramedic',
      'The registry has no taxonomy named "Community Paramedic" (NUCC 146E00000X), so resolving the specialty or passing the code again sends the same text. 146E00000X is a classification with no broader text: pick a related classification with npi_lookup_taxonomy mode browse, grouping "Emergency Medical Service Providers", and pass its code as taxonomy_description, or search by name or location without a specialty filter.',
    ],
  ])(
    'carries a route past the rejected text on number:14 when bundled codes send %j',
    async (taxonomyDescription, hint) => {
      stubJson({
        Errors: [
          {
            description: 'No taxonomy codes found with entered description',
            field: 'taxonomy_description',
            number: '14',
          },
        ],
      });
      const err = await svc
        .search({ taxonomyDescription, limit: 10, skip: 0 }, ctx)
        .catch((e) => e);
      expect(err.data.reason).toBe('unmatched_taxonomy_description');
      expect(err.data.retryable).toBe(false);
      expect(err.data.recovery).toEqual({ hint });
    },
  );

  it.each([
    ['05', 'Field contains special character(s) or wrong number of characters'],
    ['03', 'Wildcards require at least two leading characters'],
  ])(
    'carries the postal-code recovery on a postal_code field error (number:%s)',
    async (number, description) => {
      stubJson({ Errors: [{ description, field: 'postal_code', number }] });
      const err = await svc
        .search({ postalCode: 'T2C 1N6', limit: 10, skip: 0 }, ctx)
        .catch((e) => e);
      expect(err.data.reason).toBe('invalid_search_field');
      expect(err.data.retryable).toBe(false);
      const hint: string = err.data.recovery?.hint ?? '';
      expect(hint).toContain('5-digit ZIP');
      expect(hint).toContain('ddddd-dddd');
      expect(hint).toContain('2–9 digit prefix with one trailing "*"');
      expect(hint).toContain('by city without postal_code');
    },
  );

  it.each([
    ['state', '07', 'State requires additional criteria'],
    ['first_name', '03', 'Wildcards require at least two leading characters'],
    ['', '04', 'No valid search criteria'],
  ])('leaves a %j field error to the declared recovery', async (field, number, description) => {
    stubJson({ Errors: [{ description, field, number }] });
    const err = await svc.search({ postalCode: '98105', limit: 10, skip: 0 }, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect(err.data).not.toHaveProperty('recovery');
  });
});

describe('NppesService.search', () => {
  it('preserves ordering and conservative other-name inference even when aliases are disabled', async () => {
    stubJson({
      results: [
        {
          ...FULL_INDIVIDUAL.results[0],
          basic: { first_name: 'ROBERT', last_name: 'SMITH', status: 'A' },
          other_names: [{ first_name: 'BOB', last_name: 'SMITH', type: 'Former Name' }],
        },
        {
          ...FULL_INDIVIDUAL.results[0],
          basic: { first_name: 'BOB', last_name: 'SMITH', status: 'A' },
        },
      ],
    });
    const rows = await svc.search(
      { firstName: 'Bob', lastName: 'Smith', useFirstNameAlias: false, limit: 10, skip: 0 },
      ctx,
    );
    expect(rows.map(({ name }) => name)).toEqual(['ROBERT SMITH', 'BOB SMITH']);
    expect(rows.every((row) => row.matchedOtherName === undefined)).toBe(true);
  });

  it.each([
    [true, 'True'],
    [false, 'False'],
    [undefined, null],
  ] as const)(
    'serializes the supplied alias control %s exactly',
    async (useFirstNameAlias, expected) => {
      const fetchSpy = stubJson(FULL_INDIVIDUAL);
      const rows = await svc.search(
        {
          firstName: 'Bob',
          limit: 10,
          skip: 0,
          ...(useFirstNameAlias !== undefined ? { useFirstNameAlias } : {}),
        },
        ctx,
      );
      expect(
        new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams.get('use_first_name_alias'),
      ).toBe(expected);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.name).toBe('JOSEPH A ABATE');
      expect(rows[0]).not.toHaveProperty('matchedOtherName');
    },
  );

  /** The query string of the one registry request a search made. */
  function sentQuery(fetchSpy: ReturnType<typeof vi.fn>): Record<string, string> {
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    return Object.fromEntries(new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams);
  }

  it.each([
    ['city + state', { city: 'SEATTLE', state: 'WA' }, { city: 'SEATTLE', state: 'WA' }],
    ['postal code alone', { postalCode: '98195' }, { postal_code: '98195' }],
    ['state + last name', { state: 'WA', lastName: 'SMITH' }, { state: 'WA', last_name: 'SMITH' }],
    ['country alone', { countryCode: 'CA' }, { country_code: 'CA' }],
    [
      'country + city + state + postal code',
      { countryCode: 'MX', city: 'TIJUANA', state: 'BC', postalCode: '22*' },
      { country_code: 'MX', city: 'TIJUANA', state: 'BC', postal_code: '22*' },
    ],
  ])(
    'restricts a location search (%s) to practice addresses upstream (#19)',
    async (_label, params, expected) => {
      const fetchSpy = stubJson({ result_count: 0, results: [] });
      await svc.search({ ...params, limit: 10, skip: 0 }, ctx);
      expect(sentQuery(fetchSpy)).toEqual({
        version: '2.1',
        limit: '10',
        skip: '0',
        ...expected,
        address_purpose: 'LOCATION',
      });
    },
  );

  it('sends no address_purpose on a search without a location field (#19)', async () => {
    const fetchSpy = stubJson({ result_count: 0, results: [] });
    await svc.search(
      { lastName: 'SMITH', taxonomyDescription: 'Cardiovascular Disease', limit: 10, skip: 0 },
      ctx,
    );
    expect(sentQuery(fetchSpy)).toEqual({
      version: '2.1',
      limit: '10',
      skip: '0',
      last_name: 'SMITH',
      taxonomy_description: 'Cardiovascular Disease',
    });
  });

  it('keeps selected search details local and distinguishes missing taxonomies from [] (#61)', async () => {
    const sparse = {
      number: 1234567893,
      enumeration_type: 'NPI-2',
      basic: { status: 'A' },
      addresses: [{ address_purpose: 'MAILING', address_1: 'PO BOX' }],
    };
    const spy = stubJson({
      results: [
        ...FULL_INDIVIDUAL.results,
        sparse,
        { ...sparse, taxonomies: null },
        { ...sparse, taxonomies: [] },
      ],
    });
    const rows = await svc.search(
      { lastName: 'ABATE', limit: 10, skip: 0, include: ['address', 'taxonomies'] },
      ctx,
    );
    expect(rows[0]?.practiceAddress).toEqual({
      line1: '123 Main St',
      city: 'Seattle',
      state: 'WA',
      postalCode: '98101',
    });
    expect(rows[0]?.taxonomies).toEqual([
      {
        code: '207RC0000X',
        description: 'Internal Medicine, Cardiovascular Disease',
        primary: true,
        license: '12345',
        state: 'WA',
      },
    ]);
    for (const row of rows.slice(1)) expect(row).not.toHaveProperty('practiceAddress');
    expect(rows[1]).not.toHaveProperty('taxonomies');
    expect(rows[2]).not.toHaveProperty('taxonomies');
    expect(rows[3]?.taxonomies).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]?.[0])).not.toContain('include');
  });

  it('names each practice country on a country search alone, never the mailing one (#80)', async () => {
    const body = {
      results: [
        {
          number: '1841764016',
          enumeration_type: 'NPI-2',
          basic: { organization_name: 'BLUE MESA HEALTH', status: 'A' },
          addresses: [
            { address_purpose: 'MAILING', city: 'LONDON', country_code: 'GB' },
            { address_purpose: 'LOCATION', city: 'SAN FRANCISCO', country_code: 'US' },
          ],
          practiceLocations: [
            { address_purpose: 'LOCATION', city: 'VANCOUVER', country_code: ' CA ' },
            { address_purpose: 'LOCATION', city: 'TORONTO', country_code: '' },
            { address_purpose: 'MAILING', city: 'LONDON', country_code: 'GB' },
          ],
        },
      ],
    };
    stubJson(body);
    const [abroad] = await svc.search({ countryCode: 'CA', limit: 10, skip: 0 }, ctx);
    expect(abroad).toMatchObject({
      city: 'SAN FRANCISCO',
      countryCode: 'US',
      practiceLocations: [{ city: 'VANCOUVER', countryCode: 'CA' }, { city: 'TORONTO' }],
    });
    expect(abroad?.practiceLocations[1]).not.toHaveProperty('countryCode');
    stubJson(body);
    const [plain] = await svc.search({ city: 'VANCOUVER', limit: 10, skip: 0 }, ctx);
    expect(JSON.stringify(plain)).not.toMatch(/countryCode|LONDON/);
  });

  it.each([
    [
      'an organization with a parent',
      'NPI-2',
      {
        enumeration_date: '2006-08-05',
        last_updated: '2024-10-25',
        organizational_subpart: 'YES',
        parent_organization_legal_business_name: 'ACADIA HEALTHCARE COMPANY, INC.',
      },
      {
        enumerationDate: '2006-08-05',
        lastUpdated: '2024-10-25',
        organizationalSubpart: 'YES',
        parentOrganizationLegalBusinessName: 'ACADIA HEALTHCARE COMPANY, INC.',
      },
    ],
    [
      'a parent beside a NO flag, its inner spacing kept',
      'NPI-2',
      { organizational_subpart: 'NO', parent_organization_legal_business_name: ' WOODLAKE  LLC ' },
      { organizationalSubpart: 'NO', parentOrganizationLegalBusinessName: 'WOODLAKE  LLC' },
    ],
    [
      'a YES flag without a parent',
      'NPI-2',
      { organizational_subpart: 'YES' },
      { organizationalSubpart: 'YES' },
    ],
    ['a blank parent', 'NPI-2', { parent_organization_legal_business_name: '   ' }, {}],
    ['a parent that is not text', 'NPI-2', { parent_organization_legal_business_name: 7 }, {}],
    [
      'an individual, whatever organization fields it carries',
      'NPI-1',
      {
        enumeration_date: '2006-05-23',
        organizational_subpart: 'NO',
        parent_organization_legal_business_name: 'ACADIA HEALTHCARE COMPANY, INC.',
      },
      { enumerationDate: '2006-05-23' },
    ],
  ])(
    'reads registration the same way in a record and a row: %s (#79)',
    async (_label, enumeration_type, basic, expected) => {
      const body = {
        results: [{ number: '1043229594', enumeration_type, basic: { ...basic, status: 'A' } }],
      };
      const registration = (from: object | null | undefined) =>
        Object.fromEntries(
          Object.entries(from ?? {}).filter(([key]) =>
            /^(enumerationDate|lastUpdated|organizationalSubpart|parentOrganization\w*)$/.test(key),
          ),
        );
      stubJson(body);
      expect(registration(await svc.getByNumber('1043229594', ctx))).toEqual(expected);
      const spy = stubJson(body);
      const [row] = await svc.search(
        { lastName: 'X', limit: 10, skip: 0, include: ['registration'] },
        ctx,
      );
      expect(registration(row)).toEqual(expected);
      expect(spy).toHaveBeenCalledTimes(1);
      stubJson(body);
      const [compact] = await svc.search({ lastName: 'X', limit: 10, skip: 0 }, ctx);
      expect(registration(compact)).toEqual({});
    },
  );

  it('returns compact summary rows', async () => {
    stubJson(FULL_INDIVIDUAL);
    const rows = await svc.search(
      { taxonomyDescription: 'Cardiovascular Disease', state: 'WA', limit: 10, skip: 0 },
      ctx,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      npi: '1720034424',
      type: 'individual',
      status: 'active',
      name: 'JOSEPH A ABATE',
      credential: 'MD',
      city: 'Seattle',
      state: 'WA',
    });
    expect(rows[0]?.primaryTaxonomy?.code).toBe('207RC0000X');
    expect(rows[0]).not.toHaveProperty('practiceAddress');
    expect(rows[0]).not.toHaveProperty('taxonomies');
  });

  it('returns an empty array when the registry returns no results', async () => {
    stubJson({ result_count: 0, results: [] });
    expect(await svc.search({ lastName: 'zzzznosuchname', limit: 10, skip: 0 }, ctx)).toEqual([]);
  });

  it('normalizes an organization summary and falls back to its first taxonomy', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: 1234567893,
          enumeration_type: 'NPI-2',
          basic: { name: 'FALLBACK HEALTH', status: 'A' },
          taxonomies: [
            { code: '193200000X', desc: 'Multi-Specialty', primary: false },
            { code: '193400000X', desc: 'Single Specialty', primary: false },
          ],
          addresses: [
            { address_purpose: 'MAILING', city: 'TACOMA', state: 'WA' },
            { address_purpose: 'LOCATION', city: 'SEATTLE', state: 'WA', postal_code: '98102' },
          ],
        },
      ],
    });
    const rows = await svc.search({ organizationName: 'Fallback Health', limit: 10, skip: 0 }, ctx);
    expect(rows[0]).toMatchObject({
      npi: '1234567893',
      type: 'organization',
      name: 'FALLBACK HEALTH',
      city: 'SEATTLE',
      primaryTaxonomy: { code: '193200000X', description: 'Multi-Specialty' },
    });
  });

  it.each([
    ['individual', 'NPI-1'],
    ['organization', 'NPI-2'],
  ])(
    'takes an %s row location from LOCATION only, in either address order (#14)',
    async (_type, enumerationType) => {
      const mailing = {
        address_purpose: 'MAILING',
        city: 'TACOMA',
        state: 'OR',
        postal_code: '974010000',
      };
      const location = {
        address_purpose: 'LOCATION',
        city: 'SEATTLE',
        state: 'WA',
        postal_code: '981020000',
      };
      const record = (addresses: unknown[]) => ({
        number: '1720034424',
        enumeration_type: enumerationType,
        basic: { last_name: 'ABATE', organization_name: 'ABATE CLINIC', status: 'A' },
        addresses,
      });
      stubJson({
        result_count: 2,
        results: [record([mailing, location]), record([location, mailing])],
      });
      const rows = await svc.search({ lastName: 'ABATE', limit: 10, skip: 0 }, ctx);
      for (const row of rows) {
        expect(row).toMatchObject({ city: 'SEATTLE', state: 'WA', postalCode: '981020000' });
      }
    },
  );

  it("exposes each practice location's city/state/ZIP, in upstream order, preserving absence (#18)", async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: '1679937908',
          enumeration_type: 'NPI-1',
          basic: { last_name: 'SURGEON', status: 'A' },
          addresses: [
            { address_purpose: 'LOCATION', city: 'SAINT LOUIS', state: 'MO' },
            { address_purpose: 'MAILING', city: 'SEATTLE', state: 'WA', postal_code: '981010000' },
          ],
          practiceLocations: [
            {
              address_purpose: 'LOCATION',
              address_1: '1959 NE PACIFIC ST',
              city: 'SEATTLE',
              state: 'WA',
              postal_code: '981956410',
              telephone_number: '206-555-0100',
            },
            { address_purpose: 'LOCATION', city: ' TACOMA ', postal_code: '' },
          ],
        },
      ],
    });
    const [row] = await svc.search({ city: 'SEATTLE', limit: 10, skip: 0 }, ctx);
    expect(row).toMatchObject({ city: 'SAINT LOUIS', state: 'MO' });
    expect(row?.practiceLocations).toEqual([
      { city: 'SEATTLE', state: 'WA', postalCode: '981956410' },
      { city: 'TACOMA' },
    ]);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['empty', []],
  ])(
    'gives an empty practiceLocations list when it is %s (#18)',
    async (_label, practiceLocations) => {
      stubJson({
        result_count: 1,
        results: [
          {
            number: '1720034424',
            enumeration_type: 'NPI-1',
            basic: { last_name: 'ABATE', status: 'A' },
            practiceLocations,
          },
        ],
      });
      const [row] = await svc.search({ lastName: 'ABATE', limit: 10, skip: 0 }, ctx);
      expect(row?.practiceLocations).toEqual([]);
    },
  );

  it('leaves city/state/postalCode absent when a row has no LOCATION address (#14)', async () => {
    stubJson({
      result_count: 1,
      results: [
        {
          number: '1720034424',
          enumeration_type: 'NPI-1',
          basic: { last_name: 'ABATE', status: 'A' },
          addresses: [
            { address_purpose: 'MAILING', city: 'SEATTLE', state: 'WA', postal_code: '981010000' },
          ],
        },
      ],
    });
    const [row] = await svc.search({ lastName: 'ABATE', limit: 10, skip: 0 }, ctx);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('city');
    expect(row).not.toHaveProperty('state');
    expect(row).not.toHaveProperty('postalCode');
  });
});

// ── #26: rows matched through an other name ──────────────────────────────────
// https://github.com/cyanheads/npi-providers-mcp-server/issues/26

describe('NppesService.search other-name matches (#26)', () => {
  type Criteria = { firstName?: string; lastName?: string; organizationName?: string };

  /** One search over a single registry row; returns its summary. */
  async function searchOne(criteria: Criteria, basic: object, otherNames: object[] = []) {
    stubJson({
      result_count: 1,
      results: [
        {
          number: '1437702123',
          enumeration_type: 'organizationName' in criteria ? 'NPI-2' : 'NPI-1',
          basic: { ...basic, status: 'A' },
          other_names: otherNames,
        },
      ],
    });
    const [row] = await svc.search({ ...criteria, limit: 10, skip: 0 }, ctx);
    return row;
  }

  // Row shapes below are live NPPES rows (names, other-name types) from 2026-09-24 probes.
  it.each([
    [
      'current last name differs, a former name matches it',
      { lastName: 'Smith' },
      { first_name: 'MICALA', last_name: 'ABBIATI' },
      [{ code: '1', type: 'Former Name', first_name: 'MICALA', last_name: 'SMITH', prefix: '--' }],
      { name: 'MICALA SMITH', type: 'Former Name' },
    ],
    [
      'a hyphenated current surname is not the requested one',
      { lastName: 'Smith' },
      { first_name: 'KENDRA', last_name: 'BLACK-SMITH' },
      [{ type: 'Former Name', first_name: 'KENDRA', last_name: 'SMITH' }],
      { name: 'KENDRA SMITH', type: 'Former Name' },
    ],
    [
      'a wildcard first name fails the current name and matches an other name',
      { firstName: 'JO*', lastName: 'Smith' },
      { first_name: 'DEBRA', last_name: 'SMITH' },
      [{ type: 'Other Name', first_name: 'JODI', middle_name: 'B', last_name: 'JOHNSON' }],
      { name: 'JODI B JOHNSON', type: 'Other Name' },
    ],
    [
      'a wildcard last name fails the current name',
      { lastName: 'Smit*' },
      { first_name: 'ALEXANDRA', last_name: 'AINSLIE' },
      [{ type: 'Former Name', first_name: 'ALEXANDRA', last_name: 'SMITH' }],
      { name: 'ALEXANDRA SMITH', type: 'Former Name' },
    ],
    [
      'an apostrophe name matched only through an other name',
      { lastName: "O'Brien" },
      { first_name: 'SUSAN', last_name: "BONE O'BRIEN" },
      [{ type: 'Other Name', first_name: 'SUSAN', last_name: "O'BRIEN" }],
      { name: "SUSAN O'BRIEN", type: 'Other Name' },
    ],
    [
      'an organization matched through another organization name',
      { organizationName: 'Swedish Medical Center' },
      { organization_name: 'CAREPOINT HOSPITAL MEDICINE, PLLC' },
      [{ type: 'Other Name', organization_name: 'SWEDISH MEDICAL CENTER' }],
      { name: 'SWEDISH MEDICAL CENTER', type: 'Other Name' },
    ],
    [
      'several other names: the one satisfying every requested field',
      { firstName: 'Anna', lastName: 'Smith' },
      { first_name: 'ANNA', last_name: 'BAKER' },
      [
        { type: 'Former Name', first_name: 'JANE', last_name: 'SMITH' },
        { type: 'Former Name', first_name: 'ANNA', last_name: 'SMITH' },
      ],
      { name: 'ANNA SMITH', type: 'Former Name' },
    ],
    [
      'an other name with no type',
      { lastName: 'Smith' },
      { first_name: 'JAN', last_name: 'DOE' },
      [{ first_name: 'JAN', last_name: 'SMITH' }],
      { name: 'JAN SMITH' },
    ],
  ])('names the other name when %s', async (_label, criteria, basic, otherNames, expected) => {
    const row = await searchOne(criteria, basic, otherNames);
    expect(row?.matchedOtherName).toEqual(expected);
  });

  it.each([
    [
      'the current name matches (other names present)',
      { lastName: 'Smith' },
      { first_name: 'JANE', last_name: 'SMITH' },
      [{ type: 'Former Name', first_name: 'JANE', last_name: 'SMITH' }],
    ],
    [
      'the current first name matches only through a first-name alias',
      { firstName: 'Robert', lastName: 'Smith' },
      { first_name: 'ROB', last_name: 'SMITH' },
      [{ type: 'Professional Name', first_name: 'ROBERT', last_name: 'SMITH' }],
    ],
    [
      'an exact first name differs but the registry may alias it (never decisive)',
      { firstName: 'Robert', lastName: 'Smith' },
      { first_name: 'KENYONA', last_name: 'SMITH' },
      [{ type: 'Professional Name', first_name: 'ROBERT', last_name: 'BUFORD' }],
    ],
    [
      'the current last name matches a wildcard prefix',
      { lastName: 'Smit*' },
      { first_name: 'ANN', last_name: 'SMITHSON' },
      [{ type: 'Former Name', first_name: 'ANN', last_name: 'SMITH' }],
    ],
    [
      'the current name matches ignoring case and punctuation',
      { lastName: 'OBrien' },
      { first_name: 'PAT', last_name: "O'BRIEN" },
      [{ type: 'Other Name', first_name: 'PAT', last_name: 'OBRIEN' }],
    ],
    [
      'the current name matches ignoring spaces',
      { lastName: 'DeLaCruz' },
      { first_name: 'ANA', last_name: 'DE LA CRUZ' },
      [{ type: 'Former Name', first_name: 'ANA', last_name: 'DELACRUZ' }],
    ],
    [
      'no other name explains the match',
      { lastName: 'Smith' },
      { first_name: 'LEE', last_name: 'JONES' },
      [{ type: 'Former Name', first_name: 'LEE', last_name: 'BROWN' }],
    ],
    [
      'the search has no name criterion',
      {},
      { first_name: 'LEE', last_name: 'JONES' },
      [{ type: 'Former Name', first_name: 'LEE', last_name: 'SMITH' }],
    ],
  ])('adds no matchedOtherName when %s', async (_label, criteria, basic, otherNames) => {
    const row = await searchOne(criteria, basic, otherNames);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('matchedOtherName');
  });
});

// ── #45: organizations by authorized-official name ───────────────────────────
// https://github.com/cyanheads/npi-providers-mcp-server/issues/45

describe('NppesService.search authorized-official name search (#45)', () => {
  const AO = { namePurpose: 'AO', enumerationType: 'NPI-2' } as const;

  /** One search over a single organization row; returns its summary. */
  async function searchOne(
    params: Omit<Parameters<NppesService['search']>[0], 'limit' | 'skip'>,
    basic: object,
    otherNames: object[] = [],
  ) {
    stubJson({
      result_count: 1,
      results: [
        {
          number: '1457636912',
          enumeration_type: 'NPI-2',
          basic: { organization_name: 'AFFORDABLE EYECARE, INC', ...basic, status: 'A' },
          other_names: otherNames,
        },
      ],
    });
    const [row] = await svc.search({ limit: 10, skip: 0, ...params }, ctx);
    return row;
  }

  it('sends name_purpose=AO beside the name and enumeration type', async () => {
    const fetchSpy = stubJson({ result_count: 0, results: [] });
    await svc.search({ ...AO, firstName: 'ROBERT', lastName: 'SMITH', limit: 10, skip: 0 }, ctx);
    expect(Object.fromEntries(new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams)).toEqual({
      version: '2.1',
      limit: '10',
      skip: '0',
      enumeration_type: 'NPI-2',
      first_name: 'ROBERT',
      last_name: 'SMITH',
      name_purpose: 'AO',
    });
  });

  // Live shape (NPI 1376714063): first JUDY, middle L, last SMITH, prefix Mrs., suffix "--".
  const JUDY = {
    authorized_official_first_name: 'JUDY',
    authorized_official_middle_name: 'L',
    authorized_official_last_name: 'SMITH',
    authorized_official_name_prefix: 'Mrs.',
    authorized_official_name_suffix: '--',
    authorized_official_credential: 'RN',
    authorized_official_title_or_position: 'Office Manager',
    authorized_official_telephone_number: '3178902300',
  };

  it.each([
    [
      'every part present (prefix, suffix, credential, and phone left out)',
      JUDY,
      { name: 'JUDY L SMITH', title: 'Office Manager' },
    ],
    [
      'no middle name',
      { ...JUDY, authorized_official_middle_name: undefined },
      { name: 'JUDY SMITH', title: 'Office Manager' },
    ],
    [
      'no first name',
      { ...JUDY, authorized_official_first_name: null },
      { name: 'L SMITH', title: 'Office Manager' },
    ],
    [
      'a blank last name',
      { ...JUDY, authorized_official_last_name: '  ' },
      { name: 'JUDY L', title: 'Office Manager' },
    ],
    ['only a padded last name', { authorized_official_last_name: ' SMITH ' }, { name: 'SMITH' }],
    [
      'no title',
      { ...JUDY, authorized_official_title_or_position: undefined },
      { name: 'JUDY L SMITH' },
    ],
    [
      'a blank title',
      { ...JUDY, authorized_official_title_or_position: '   ' },
      { name: 'JUDY L SMITH' },
    ],
    [
      'a non-string name part',
      { ...JUDY, authorized_official_middle_name: 7 },
      { name: 'JUDY SMITH', title: 'Office Manager' },
    ],
  ])('names the official from %s', async (_label, basic, expected) => {
    const row = await searchOne({ ...AO, lastName: 'SMITH' }, basic);
    expect(row?.authorizedOfficial).toEqual(expected);
  });

  it.each([
    [
      'a title and phone but no name part',
      {
        authorized_official_first_name: '',
        authorized_official_title_or_position: 'Owner',
        authorized_official_telephone_number: '3148633937',
      },
    ],
    [
      'a middle name and title without a first or last name',
      {
        authorized_official_middle_name: 'L',
        authorized_official_title_or_position: 'Office Manager',
      },
    ],
    ['no official fields at all', {}],
  ])('omits authorizedOfficial for %s', async (_label, basic) => {
    const row = await searchOne({ ...AO, lastName: 'SMITH' }, basic);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('authorizedOfficial');
  });

  it.each([
    ['an organization-name search', { organizationName: 'Affordable*', enumerationType: 'NPI-2' }],
    ['a location search', { city: 'SAINT LOUIS', state: 'MO' }],
  ] as const)(
    'leaves authorizedOfficial off the rows of %s (characterization)',
    async (_label, params) => {
      const row = await searchOne(params, JUDY);
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty('authorizedOfficial');
    },
  );

  it('marks a DBA match on organization_name beside an official last name', async () => {
    const row = await searchOne({ ...AO, lastName: 'SMITH', organizationName: 'SMITH*' }, JUDY, [
      { code: '3', organization_name: 'SMITH OPTOMETRY', type: 'Doing Business As' },
    ]);
    expect(row?.matchedOtherName).toEqual({ name: 'SMITH OPTOMETRY', type: 'Doing Business As' });
  });

  it.each([
    ['last name', { lastName: 'SMITH' }],
    ['wildcard first name', { firstName: 'PA*', lastName: 'SMITH' }],
    [
      'last name beside an organization name the current name satisfies',
      { lastName: 'SMITH', organizationName: 'AFFORD*' },
    ],
  ] as const)("never marks an other name through the official's %s", async (_label, names) => {
    const row = await searchOne({ ...AO, ...names }, JUDY, [
      { type: 'Other Name', first_name: 'PAT', last_name: 'SMITH' },
    ]);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('matchedOtherName');
  });
});

// ── #43: taxonomy descriptions the registry serves blank ─────────────────────
// https://github.com/cyanheads/npi-providers-mcp-server/issues/43

describe('NppesService taxonomy descriptions the registry leaves blank (#43)', () => {
  const LICENSE = { license: 'MD61452023', state: 'WA' };

  /** A record whose taxonomies carry `desc` exactly as given; an `undefined` desc omits the key. */
  function recordWith(taxonomies: { code: string; desc?: unknown; primary?: boolean }[]) {
    return {
      result_count: 1,
      results: [
        {
          number: '1073637286',
          enumeration_type: 'NPI-1',
          basic: { first_name: 'VASCULAR', last_name: 'SURGEON', status: 'A' },
          taxonomies: taxonomies.map(({ code, desc, primary }) => ({
            code,
            ...(desc === undefined ? {} : { desc }),
            primary: primary ?? true,
            ...LICENSE,
          })),
        },
      ],
    };
  }

  /** The one taxonomy's normalized form on the decoded record and on the search row. */
  async function bothSurfaces(code: string, desc: unknown) {
    stubJson(recordWith([{ code, desc }]));
    const record = await svc.getByNumber('1073637286', ctx);
    stubJson(recordWith([{ code, desc }]));
    const [row] = await svc.search({ lastName: 'SURGEON', limit: 10, skip: 0 }, ctx);
    return { taxonomy: record?.taxonomies[0], primaryTaxonomy: row?.primaryTaxonomy };
  }

  const BLANK_DESCS: [string, unknown][] = [
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
    ['whitespace', ' \t '],
  ];

  it('passes a registry-served desc through verbatim, with no descriptionSource (characterization)', async () => {
    // The registry's wording, which differs from NUCC v26.1 ("Psychiatric/Mental Health").
    const served = 'Nurse Practitioner, Psych/Mental Health';
    const { taxonomy, primaryTaxonomy } = await bothSurfaces('363LP0808X', served);
    expect(taxonomy).toEqual({
      code: '363LP0808X',
      description: served,
      primary: true,
      ...LICENSE,
    });
    expect(primaryTaxonomy).toEqual({ code: '363LP0808X', description: served });
  });

  it.each(BLANK_DESCS)(
    'keeps no description for a code the bundled set lacks when desc is %s (characterization)',
    async (_label, desc) => {
      const { taxonomy, primaryTaxonomy } = await bothSurfaces('207RX9999X', desc);
      expect(taxonomy).toEqual({ code: '207RX9999X', primary: true, ...LICENSE });
      expect(primaryTaxonomy).toEqual({ code: '207RX9999X' });
    },
  );

  const NUCC_DECODES: [code: string, description: string][] = [
    ['2086S0129X', 'Surgery, Vascular Surgery'],
    ['222Z00000X', 'Orthotist'],
    // NUCC marks 103GC0700X inactive: decoded as `get` reads it, never resolved.
    ['103GC0700X', 'Clinical Neuropsychologist, Clinical'],
  ];

  it.each(
    BLANK_DESCS.flatMap(([label, desc]) =>
      NUCC_DECODES.map(([code, description]) => [code, label, desc, description] as const),
    ),
  )(
    'decodes %s from the bundled NUCC set when desc is %s, marked descriptionSource "nucc"',
    async (code, _label, desc, description) => {
      const { taxonomy, primaryTaxonomy } = await bothSurfaces(code, desc);
      expect(taxonomy).toEqual({
        code,
        description,
        descriptionSource: 'nucc',
        primary: true,
        ...LICENSE,
      });
      expect(primaryTaxonomy).toEqual({ code, description, descriptionSource: 'nucc' });
    },
  );

  it('fills every blank taxonomy on a record, leaving served ones untouched', async () => {
    stubJson(
      recordWith([
        { code: '2086S0129X', desc: null },
        { code: '208600000X', desc: 'Surgery', primary: false },
        { code: '222Z00000X', primary: false },
        { code: '207RX9999X', desc: '', primary: false },
      ]),
    );
    const record = await svc.getByNumber('1073637286', ctx);
    expect(record?.taxonomies).toEqual([
      {
        code: '2086S0129X',
        description: 'Surgery, Vascular Surgery',
        descriptionSource: 'nucc',
        primary: true,
        ...LICENSE,
      },
      { code: '208600000X', description: 'Surgery', primary: false, ...LICENSE },
      {
        code: '222Z00000X',
        description: 'Orthotist',
        descriptionSource: 'nucc',
        primary: false,
        ...LICENSE,
      },
      { code: '207RX9999X', primary: false, ...LICENSE },
    ]);
  });
});

// ── #44: the taxonomy a row matched the specialty filter through ─────────────
// https://github.com/cyanheads/npi-providers-mcp-server/issues/44

describe('NppesService.search matched taxonomy (#44)', () => {
  type Taxonomy = { code: string; desc?: string | null; primary?: boolean };

  /** Search with `taxonomyDescription` (omitted when undefined) over one row holding `taxonomies`. */
  async function searchOne(taxonomyDescription: string | undefined, taxonomies: Taxonomy[]) {
    stubJson({
      result_count: 1,
      results: [
        {
          number: '1053791517',
          enumeration_type: 'NPI-1',
          basic: { first_name: 'PAT', last_name: 'PROVIDER', status: 'A' },
          taxonomies: taxonomies.map((taxonomy) => ({ primary: false, ...taxonomy })),
        },
      ],
    });
    const [row] = await svc.search(
      {
        ...(taxonomyDescription === undefined ? { lastName: 'PROVIDER' } : { taxonomyDescription }),
        limit: 10,
        skip: 0,
      },
      ctx,
    );
    return row;
  }

  const CARDIOLOGY = { code: '207RC0000X', desc: 'Internal Medicine, Cardiovascular Disease' };
  const HEM_ONC = { code: '207RH0003X', desc: 'Internal Medicine, Hematology & Oncology' };
  const FAMILY_NP = { code: '363LF0000X', desc: 'Nurse Practitioner, Family' };
  // The registry's wording; NUCC v26.1 says "Psychiatric/Mental Health".
  const PSYCH_NP = { code: '363LP0808X', desc: 'Nurse Practitioner, Psych/Mental Health' };
  // The registry's classification wording; NUCC says "Specialist/Technologist Cardiovascular".
  const CVIS = {
    code: '246XC2901X',
    desc: 'Spec/Tech, Cardiovascular, Cardiovascular Invasive Specialist',
  };
  const CARDIOTHORACIC = {
    code: '208G00000X',
    desc: 'Thoracic Surgery (Cardiothoracic Vascular Surgery)',
  };

  it.each<[string, string, Taxonomy[], object]>([
    [
      'a non-primary specialization starts with it',
      'Cardiovascular Disease',
      [{ ...HEM_ONC, primary: true }, CARDIOLOGY],
      { code: '207RC0000X', description: 'Internal Medicine, Cardiovascular Disease' },
    ],
    [
      'it differs only in case',
      'cardiovascular disease',
      [{ ...HEM_ONC, primary: true }, CARDIOLOGY],
      { code: '207RC0000X', description: 'Internal Medicine, Cardiovascular Disease' },
    ],
    [
      'a non-primary classification starts with it, while the primary only contains it',
      'Surgery',
      [
        { code: '204E00000X', desc: 'Oral & Maxillofacial Surgery', primary: true },
        { code: '208600000X', desc: 'Surgery' },
      ],
      { code: '208600000X', description: 'Surgery' },
    ],
    [
      'it matches a null-desc taxonomy through its bundled NUCC text',
      'Vascular Surgery',
      [
        { ...CARDIOTHORACIC, primary: true },
        { code: '2086S0129X', desc: null },
      ],
      { code: '2086S0129X', description: 'Surgery, Vascular Surgery', descriptionSource: 'nucc' },
    ],
    [
      "it matches the registry's specialization wording",
      'Psych/Mental Health',
      [{ ...FAMILY_NP, primary: true }, PSYCH_NP],
      { code: '363LP0808X', description: 'Nurse Practitioner, Psych/Mental Health' },
    ],
    [
      'it matches a specialization that itself holds ", "',
      'Psych/Mental Health, Adult',
      [
        { ...FAMILY_NP, primary: true },
        { code: '364SP0809X', desc: 'Clinical Nurse Specialist, Psych/Mental Health, Adult' },
      ],
      { code: '364SP0809X', description: 'Clinical Nurse Specialist, Psych/Mental Health, Adult' },
    ],
    [
      "it matches the specialization under the registry's own classification wording",
      'Cardiovascular Invasive Specialist',
      [{ code: '163W00000X', desc: 'Registered Nurse', primary: true }, CVIS],
      { code: '246XC2901X', description: CVIS.desc },
    ],
    [
      'it matches the registry\'s classification wording, which holds ", "',
      'Spec/Tech, Cardio',
      [{ code: '163W00000X', desc: 'Registered Nurse', primary: true }, CVIS],
      { code: '246XC2901X', description: CVIS.desc },
    ],
    [
      'several taxonomies pass: the first in registry order',
      'Internal Medicine',
      [
        { code: '207Q00000X', desc: 'Family Medicine', primary: true },
        CARDIOLOGY,
        { code: '207R00000X', desc: 'Internal Medicine' },
      ],
      { code: '207RC0000X', description: 'Internal Medicine, Cardiovascular Disease' },
    ],
    [
      'the primary flag sits on a later taxonomy',
      'Cardiovascular Disease',
      [CARDIOLOGY, { ...HEM_ONC, primary: true }],
      { code: '207RC0000X', description: 'Internal Medicine, Cardiovascular Disease' },
    ],
    [
      'a code the bundled set lacks starts with it as a whole',
      'Internal',
      [
        { code: '207Q00000X', desc: 'Family Medicine', primary: true },
        { code: '207RX9999X', desc: 'Internal Medicine, Something New' },
      ],
      { code: '207RX9999X', description: 'Internal Medicine, Something New' },
    ],
  ])('names the matched taxonomy when %s', async (_label, filter, taxonomies, expected) => {
    const row = await searchOne(filter, taxonomies);
    expect(row?.matchedTaxonomy).toEqual(expected);
  });

  it.each<[string, string | undefined, Taxonomy[]]>([
    [
      'the primary taxonomy matches',
      'Cardiovascular Disease',
      [{ ...CARDIOLOGY, primary: true }, HEM_ONC],
    ],
    ['the primary matches by prefix', 'Cardio', [{ ...CARDIOLOGY, primary: true }, CVIS]],
    [
      'it is only a later word of a taxonomy (not a prefix)',
      'Disease',
      [{ ...HEM_ONC, primary: true }, CARDIOLOGY],
    ],
    [
      'it appears only inside a parenthesis',
      'Cardiothoracic',
      [{ ...CARDIOLOGY, primary: true }, CARDIOTHORACIC],
    ],
    [
      'it is the combined "Classification, Specialization" form',
      'Internal Medicine, Cardiovascular Disease',
      [{ ...HEM_ONC, primary: true }, CARDIOLOGY],
    ],
    [
      // 246X00000X has no NUCC specialization: its served desc is all classification.
      'it starts only the text after ", " in a classification-only code’s served classification',
      'Cardiovascular',
      [
        { code: '163W00000X', desc: 'Registered Nurse', primary: true },
        { code: '246X00000X', desc: 'Spec/Tech, Cardiovascular' },
      ],
    ],
    [
      'only the NUCC wording, which the registry does not serve, starts with it',
      'Psychiatric',
      [{ ...FAMILY_NP, primary: true }, PSYCH_NP],
    ],
    ['no taxonomy matches', 'Pediatrics', [{ ...CARDIOLOGY, primary: true }, HEM_ONC]],
    [
      'its only candidate is a null-desc code the bundled set lacks',
      'Internal',
      [
        { code: '207Q00000X', desc: 'Family Medicine', primary: true },
        { code: '207RX9999X', desc: null },
      ],
    ],
    ['the row holds no taxonomies', 'Cardio', []],
    ['the search has no taxonomy filter', undefined, [{ ...HEM_ONC, primary: true }, CARDIOLOGY]],
  ])('adds no matchedTaxonomy when %s', async (_label, filter, taxonomies) => {
    const row = await searchOne(filter, taxonomies);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('matchedTaxonomy');
  });

  // The registry drops every `*` and matches a prefix with or without one (#75).
  it.each<[string, Taxonomy, Taxonomy, object]>([
    [
      'Cardio*',
      HEM_ONC,
      CARDIOLOGY,
      { code: '207RC0000X', description: 'Internal Medicine, Cardiovascular Disease' },
    ],
    [
      'psych/mental health**',
      FAMILY_NP,
      PSYCH_NP,
      { code: '363LP0808X', description: 'Nurse Practitioner, Psych/Mental Health' },
    ],
    [
      'Internal *',
      FAMILY_NP,
      CARDIOLOGY,
      { code: '207RC0000X', description: 'Internal Medicine, Cardiovascular Disease' },
    ],
    [
      'Vascular S*',
      CARDIOTHORACIC,
      { code: '2086S0129X', desc: null },
      { code: '2086S0129X', description: 'Surgery, Vascular Surgery', descriptionSource: 'nucc' },
    ],
  ])('matches %j as a prefix without its stars', async (filter, primary, other, expected) => {
    const marked = await searchOne(filter, [{ ...primary, primary: true }, other]);
    expect(marked?.matchedTaxonomy).toEqual(expected);
    const unmarked = await searchOne(filter, [{ ...other, primary: true }, primary]);
    expect(unmarked).not.toHaveProperty('matchedTaxonomy');
  });

  it('keeps the space before a star: "Family *" misses a specialization that is only "Family"', async () => {
    const row = await searchOne('Family *', [{ ...PSYCH_NP, primary: true }, FAMILY_NP]);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('matchedTaxonomy');
  });
});

describe('NppesService.search resolved taxonomy codes (#51)', () => {
  type Taxonomy = { code: string; desc?: string | null; primary?: boolean };

  /** Search `text` with resolved `codes` (omitted when undefined) over one row holding `taxonomies`. */
  async function searchOne(
    codes: readonly string[] | undefined,
    taxonomies: Taxonomy[],
    text = 'Family',
  ) {
    const fetchSpy = stubJson({
      result_count: 1,
      results: [
        {
          number: '1053791517',
          enumeration_type: 'NPI-1',
          basic: { first_name: 'PAT', last_name: 'PROVIDER', status: 'A' },
          taxonomies: taxonomies.map((taxonomy) => ({ primary: false, ...taxonomy })),
        },
      ],
    });
    const [row] = await svc.search(
      {
        taxonomyDescription: text,
        ...(codes ? { taxonomyCodes: new Set(codes) } : {}),
        limit: 10,
        skip: 0,
      },
      ctx,
    );
    return { row, query: new URL(String(fetchSpy.mock.calls[0]?.[0])).search };
  }

  const FAMILY_MEDICINE = { code: '207Q00000X', desc: 'Family Medicine' };
  const FAMILY_NP = { code: '363LF0000X', desc: 'Nurse Practitioner, Family' };
  const FAMILY_PSYCHOLOGIST = { code: '103TF0000X', desc: 'Psychologist, Family' };
  const CARDIOLOGY = { code: '207RC0000X', desc: 'Internal Medicine, Cardiovascular Disease' };

  it.each<[string, string[], Taxonomy[], object]>([
    [
      'the primary passes the text but holds no resolved code',
      ['363LF0000X'],
      [{ ...FAMILY_MEDICINE, primary: true }, FAMILY_NP],
      { code: '363LF0000X', description: 'Nurse Practitioner, Family' },
    ],
    [
      'an earlier non-primary taxonomy passes the text but holds no resolved code',
      ['363LF0000X'],
      [{ ...CARDIOLOGY, primary: true }, FAMILY_PSYCHOLOGIST, FAMILY_NP],
      { code: '363LF0000X', description: 'Nurse Practitioner, Family' },
    ],
    [
      'it holds two resolved codes: the first in registry order, not in resolved order',
      ['363LF0000X', '103TF0000X'],
      [{ ...CARDIOLOGY, primary: true }, FAMILY_PSYCHOLOGIST, FAMILY_NP],
      { code: '103TF0000X', description: 'Psychologist, Family' },
    ],
    [
      'the primary flag sits on a later taxonomy',
      ['363LF0000X'],
      [FAMILY_NP, { ...FAMILY_MEDICINE, primary: true }],
      { code: '363LF0000X', description: 'Nurse Practitioner, Family' },
    ],
    [
      'the held code is served without a desc',
      ['363LF0000X'],
      [
        { ...FAMILY_MEDICINE, primary: true },
        { code: '363LF0000X', desc: null },
      ],
      { code: '363LF0000X', description: 'Nurse Practitioner, Family', descriptionSource: 'nucc' },
    ],
  ])('names the held resolved code when %s', async (_label, codes, taxonomies, expected) => {
    const { row } = await searchOne(codes, taxonomies);
    expect(row?.matchedTaxonomy).toEqual(expected);
  });

  it.each<[string, string[], Taxonomy[]]>([
    [
      'the primary holds a resolved code, even with another held later',
      ['363LF0000X', '103TF0000X'],
      [{ ...FAMILY_NP, primary: true }, FAMILY_PSYCHOLOGIST],
    ],
    [
      'the row holds no resolved code, though its taxonomies pass the text',
      ['363LF0000X'],
      [{ ...FAMILY_MEDICINE, primary: true }, FAMILY_PSYCHOLOGIST],
    ],
    ['the row holds no taxonomies', ['363LF0000X'], []],
  ])('adds no matchedTaxonomy when %s', async (_label, codes, taxonomies) => {
    const { row } = await searchOne(codes, taxonomies);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('matchedTaxonomy');
  });

  it('keeps the text rule when the text was sent as written (characterization)', async () => {
    const { row } = await searchOne(undefined, [
      { ...CARDIOLOGY, primary: true },
      FAMILY_PSYCHOLOGIST,
      FAMILY_NP,
    ]);
    expect(row?.matchedTaxonomy).toEqual({
      code: '103TF0000X',
      description: 'Psychologist, Family',
    });
  });

  // Codes absent from the bundled v26.1 set, as a code NUCC adds in a later release is.
  const NEW_FAMILY = { code: '207QX0001X', desc: 'Family Medicine, Lifestyle Medicine' };
  const NEW_CARDIOLOGY = { code: '207RX0001X', desc: 'Internal Medicine, Cardio-Oncology' };
  const NEW_PEDIATRICS = { code: '2080X0001X', desc: 'Pediatrics, Pediatric Hospital Medicine' };
  const NEW_CODES = [
    NEW_FAMILY.code,
    NEW_CARDIOLOGY.code,
    NEW_PEDIATRICS.code,
    '2080X0002X',
    '2080X0003X',
    '2080X0004X',
    '2080X0005X',
    '2080X0006X',
    '207QX0003X',
    '2098X0001X',
    '208VX0001X',
    '207KX0001X',
    '2082X0001X',
    '363LX0008X',
    '363LX0009X',
  ];

  const taxonomy = new TaxonomyService();
  /** The codes a search resolving `codes` keeps rows by, as npi_search_providers derives them. */
  const resolvedFrom = (...codes: string[]) => [
    ...resolvedCodeSet(
      taxonomy,
      codes.flatMap((code) => taxonomy.get(code) ?? []),
    ),
  ];
  // Classification level: every bundled code of the classification within its grouping.
  const PEDIATRICS = resolvedFrom('208000000X');
  const INTERNAL_MEDICINE = resolvedFrom('207R00000X'); // 207R…, and 207QB0505X Diabetology
  const LEGAL_MEDICINE_OTHER = resolvedFrom('173000000X'); // not the physician 209800000X
  // `allergy` sends "Allergy" (207KA0200X first) and also resolves the classification 207K00000X.
  const ALLERGY = resolvedFrom('207KA0200X', '207K00000X');
  // `surgery` sends "Surgery" and also resolves the classification Plastic Surgery 208200000X.
  const SURGERY = resolvedFrom('208600000X', '208200000X');
  // Specialization level: each code stands for itself.
  const FAMILY_NP_ONLY = ['363LF0000X'];
  const PEDIATRIC_NP = ['363LP0200X', '363LP0222X']; // both send "Pediatrics"
  // Pain Medicine, Pain Medicine: NUCC has no classification-level Pain Medicine code.
  const PAIN_MEDICINE = ['208VP0000X'];

  it('the new-code fixtures are absent from the bundled set', () => {
    for (const code of NEW_CODES) expect(taxonomy.get(code), code).toBeUndefined();
    expect(PEDIATRICS).toContain('208000000X');
    expect(INTERNAL_MEDICINE).toContain('207QB0505X');
    expect(LEGAL_MEDICINE_OTHER).toEqual(['173000000X']);
  });

  it.each<[string, string, readonly string[], Taxonomy[], boolean, object | undefined]>([
    [
      'a classification-level search keeps a new code of its classification',
      'Pediatrics',
      PEDIATRICS,
      [{ ...NEW_PEDIATRICS, primary: true }],
      true,
      undefined,
    ],
    [
      'a classification-level search names a new code that counts, ahead of a later resolved code',
      'Pediatrics',
      PEDIATRICS,
      [
        { ...CARDIOLOGY, primary: true },
        NEW_PEDIATRICS,
        { code: '2080P0204X', desc: 'Pediatrics, Pediatric Emergency Medicine' },
      ],
      true,
      { code: '2080X0001X', description: 'Pediatrics, Pediatric Hospital Medicine' },
    ],
    [
      'a description equal to the classification counts',
      'Pediatrics',
      PEDIATRICS,
      [{ code: '2080X0002X', desc: 'Pediatrics', primary: true }],
      true,
      undefined,
    ],
    [
      'a description in another case counts',
      'Pediatrics',
      PEDIATRICS,
      [{ code: '2080X0003X', desc: 'PEDIATRICS, PEDIATRIC HOSPITAL MEDICINE', primary: true }],
      true,
      undefined,
    ],
    [
      "a prefix any resolved code holds counts, not only the classification code's own",
      'Internal Medicine',
      INTERNAL_MEDICINE,
      [{ code: '207QX0003X', desc: 'Internal Medicine, Lifestyle Medicine', primary: true }],
      true,
      undefined,
    ],
    [
      'a resolved classification counts its new code when the text sent is a specialization of it',
      'Allergy',
      ALLERGY,
      [{ code: '207KX0001X', desc: 'Allergy & Immunology, Food Allergy', primary: true }],
      true,
      undefined,
    ],
    [
      'a resolved classification the text does not name counts its new code',
      'Surgery',
      SURGERY,
      [{ code: '2082X0001X', desc: 'Plastic Surgery, Craniofacial Surgery', primary: true }],
      true,
      undefined,
    ],
    [
      'a description with no ", " after the classification never counts',
      'Pediatrics',
      PEDIATRICS,
      [{ code: '2080X0004X', desc: 'Pediatrics Something', primary: true }],
      false,
      undefined,
    ],
    [
      'a description holding the classification past its start never counts',
      'Pediatrics',
      PEDIATRICS,
      [{ code: '2080X0005X', desc: 'Hospital Medicine, Pediatrics, Inpatient', primary: true }],
      false,
      undefined,
    ],
    [
      "a description naming the classification under another grouping's prefix never counts",
      'Legal Medicine',
      LEGAL_MEDICINE_OTHER,
      [{ code: '2098X0001X', desc: 'Legal Medicine, Forensic Medicine', primary: true }],
      false,
      undefined,
    ],
    [
      'a new code served without a desc never counts',
      'Pediatrics',
      PEDIATRICS,
      [{ code: '2080X0006X', desc: null, primary: true }],
      false,
      undefined,
    ],
    [
      'a specialization-level search drops a row whose only code is a new "Family Medicine, …"',
      'Family',
      FAMILY_NP_ONLY,
      [{ ...NEW_FAMILY, primary: true }],
      false,
      undefined,
    ],
    [
      'a specialization-level search drops a new "Nurse Practitioner, Family …"',
      'Family',
      FAMILY_NP_ONLY,
      [{ code: '363LX0009X', desc: 'Nurse Practitioner, Family Acute Care', primary: true }],
      false,
      undefined,
    ],
    [
      'a specialization-level search names its resolved code, not an earlier new code sharing the text',
      'Family',
      FAMILY_NP_ONLY,
      [{ ...CARDIOLOGY, primary: true }, NEW_FAMILY, FAMILY_NP],
      true,
      { code: '363LF0000X', description: 'Nurse Practitioner, Family' },
    ],
    [
      'a specialization-level search drops a new code under a resolved prefix described as "<text>, …"',
      'Pediatrics',
      PEDIATRIC_NP,
      [{ code: '363LX0008X', desc: 'Pediatrics, Hospital Medicine', primary: true }],
      false,
      undefined,
    ],
    [
      'a specialization-level search drops a new code of a classification its specialization repeats',
      'Pain Medicine',
      PAIN_MEDICINE,
      [{ code: '208VX0001X', desc: 'Pain Medicine, Headache Medicine', primary: true }],
      false,
      undefined,
    ],
    [
      'a new code whose description does not start with the text never counts',
      'Family',
      FAMILY_NP_ONLY,
      [{ ...FAMILY_MEDICINE, primary: true }, NEW_CARDIOLOGY],
      false,
      undefined,
    ],
    [
      'a bundled code passing the text still counts only as a resolved code',
      'Family',
      FAMILY_NP_ONLY,
      [{ ...FAMILY_MEDICINE, primary: true }, FAMILY_PSYCHOLOGIST],
      false,
      undefined,
    ],
  ])('with resolved codes, %s', async (_label, text, codes, taxonomies, counted, matched) => {
    const { row } = await searchOne(codes, taxonomies, text);
    expect(row?.matchesResolvedTaxonomies).toBe(counted);
    expect(row?.matchedTaxonomy).toEqual(matched);
  });

  it('text sent as written counts a new code by the registry rule (characterization)', async () => {
    const { row } = await searchOne(undefined, [{ ...CARDIOLOGY, primary: true }, NEW_FAMILY]);
    expect(row).not.toHaveProperty('matchesResolvedTaxonomies');
    expect(row?.matchedTaxonomy).toEqual({
      code: '207QX0001X',
      description: 'Family Medicine, Lifestyle Medicine',
    });
  });

  it('says whether a row counts only on a resolved search, and sends the same query', async () => {
    const withCodes = await searchOne(
      ['363LF0000X'],
      [FAMILY_PSYCHOLOGIST, { ...FAMILY_MEDICINE, primary: true }, { code: ' 363LF0000X ' }],
    );
    expect(withCodes.row?.matchesResolvedTaxonomies).toBe(true);
    expect(withCodes.row?.matchedTaxonomy).toMatchObject({ code: '363LF0000X' });
    const noTaxonomies = await searchOne(['363LF0000X'], []);
    expect(noTaxonomies.row?.matchesResolvedTaxonomies).toBe(false);
    const asWritten = await searchOne(undefined, [FAMILY_PSYCHOLOGIST]);
    expect(asWritten.row).not.toHaveProperty('matchesResolvedTaxonomies');
    expect(withCodes.query).toBe(asWritten.query);
    expect(withCodes.query).toBe('?version=2.1&limit=10&skip=0&taxonomy_description=Family');
  });
});
