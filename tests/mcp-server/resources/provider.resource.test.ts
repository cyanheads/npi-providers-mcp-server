/**
 * @fileoverview Tests for the npi://provider/{npi} resource. The global `fetch`
 * is stubbed so no live API is hit.
 * @module tests/mcp-server/resources/provider.resource.test
 */

import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { createWorkerHandler } from '@cyanheads/mcp-ts-core/worker';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { providerResource } from '@/mcp-server/resources/definitions/provider.resource.js';
import { initNppesService } from '@/services/nppes/nppes-service.js';
import { initTaxonomyService } from '@/services/taxonomy/taxonomy-service.js';

beforeAll(() => {
  initTaxonomyService();
  initNppesService();
});

const ctx = () => createMockContext({ errors: providerResource.errors });

/** Stub fetch to answer the registry with `results`; any other URL rejects as unmocked. */
function stub(results: unknown[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      if (!String(url).startsWith('https://npiregistry.cms.hhs.gov/api/')) {
        throw new Error('unmocked fetch');
      }
      return new Response(JSON.stringify({ result_count: results.length, results }), {
        status: 200,
      });
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const PROTOCOL_REVISION = '2026-07-28';

/**
 * Read `uri` through the resource factory (served by `createWorkerHandler`) and
 * return the JSON-RPC `error` — the path that applies the declared-recovery fill,
 * which a direct `handler(...)` call skips.
 */
async function readResourceError(uri: string): Promise<{
  code: number;
  data?: { reason?: string; recovery?: { hint?: string } };
}> {
  const worker = createWorkerHandler({
    name: 'npi-providers-mcp-server',
    title: 'npi-providers-mcp-server',
    resources: [providerResource],
  });
  const response = await worker.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': PROTOCOL_REVISION,
        'Mcp-Method': 'resources/read',
        'Mcp-Name': uri,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: {
          uri,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL_REVISION,
            'io.modelcontextprotocol/clientInfo': {
              name: 'provider-resource-test',
              version: '1.0.0',
            },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    }),
    {},
    { waitUntil: () => {}, passThroughOnException: () => {}, props: {} },
  );
  const text = await response.text();
  const frame =
    text.startsWith('event:') || text.startsWith('data:')
      ? text
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n')
      : text;
  return (JSON.parse(frame) as { error: Awaited<ReturnType<typeof readResourceError>> }).error;
}

describe('providerResource', () => {
  it('keeps a reported deactivation registry-only (#60)', async () => {
    stub([]);
    expect(await readResourceError('npi://provider/1407028269')).toMatchObject({
      data: {
        reason: 'no_record',
        recovery: { hint: expect.stringMatching(/npi_search_providers.*npi_get_provider/) },
      },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('returns the decoded record for a known NPI', async () => {
    stub([
      {
        number: 1720034424,
        enumeration_type: 'NPI-1',
        basic: { first_name: 'JOSEPH', last_name: 'ABATE', status: 'A' },
        taxonomies: [
          { code: '207RC0000X', desc: 'Internal Medicine, Cardiovascular Disease', primary: true },
        ],
        addresses: [],
      },
    ]);
    const params = providerResource.params!.parse({ npi: '1720034424' });
    const result = await providerResource.handler(params, ctx());
    expect(result).toMatchObject({ npi: '1720034424', name: 'JOSEPH ABATE', status: 'active' });
  });

  it('throws no_record when the NPI has no registry record', async () => {
    stub([]);
    const params = providerResource.params!.parse({ npi: '1234567893' });
    await expect(providerResource.handler(params, ctx())).rejects.toMatchObject({
      data: { reason: 'no_record' },
    });
  });

  it('rejects a malformed NPI at the params boundary', () => {
    expect(() => providerResource.params!.parse({ npi: '123' })).toThrow();
  });

  it('throws invalid_npi_format for a check-digit failure without a registry request (#13)', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', fetchSpy);
    const params = providerResource.params!.parse({ npi: '1720034425' });
    await expect(providerResource.handler(params, ctx())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_npi_format' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('carries the declared invalid_npi_format hint on the resources/read wire (#13)', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', fetchSpy);
    const error = await readResourceError('npi://provider/1720034425');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_npi_format',
        recovery: { hint: expect.stringMatching(/check digit/i) },
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('withholds an individual MAILING row and keeps an organization one (#14)', async () => {
    const addresses = [
      {
        address_purpose: 'MAILING',
        address_1: '123 PRIVATE HOME LANE',
        telephone_number: '206-555-0101',
      },
      {
        address_purpose: 'LOCATION',
        address_1: '500 CLINIC AVE',
        telephone_number: '206-555-0102',
      },
    ];
    stub([
      {
        number: '1720034424',
        enumeration_type: 'NPI-1',
        basic: { first_name: 'CASEY', last_name: 'CLINICIAN', status: 'A' },
        addresses,
      },
    ]);
    const individual = await providerResource.handler(
      providerResource.params!.parse({ npi: '1720034424' }),
      ctx(),
    );
    expect(JSON.stringify(individual)).not.toContain('PRIVATE HOME LANE');
    expect(JSON.stringify(individual)).not.toContain('206-555-0101');
    expect(individual).toMatchObject({
      addresses: [
        { purpose: 'LOCATION', line1: '500 CLINIC AVE', telephoneNumber: '206-555-0102' },
      ],
    });

    stub([
      {
        number: '1234567893',
        enumeration_type: 'NPI-2',
        basic: { organization_name: 'EXAMPLE HEALTH SYSTEM', status: 'A' },
        addresses,
      },
    ]);
    const organization = await providerResource.handler(
      providerResource.params!.parse({ npi: '1234567893' }),
      ctx(),
    );
    expect(organization).toMatchObject({
      addresses: [{ purpose: 'MAILING' }, { purpose: 'LOCATION' }],
    });
  });

  it('returns endpoint descriptions and line2 in the resource JSON (#9)', async () => {
    stub([
      {
        number: '1679603807',
        enumeration_type: 'NPI-2',
        basic: { organization_name: 'EXAMPLE CLINIC', status: 'A' },
        endpoints: [
          {
            endpoint: 'esmd@example.test',
            endpointDescription: 'esMD gateway',
            use: 'OTHER',
            useOtherDescription: 'CMS esMD eMDR',
            contentOtherDescription: 'C-CDA',
            address_1: '1 MAIN ST',
            address_2: 'Suite 100',
          },
        ],
      },
    ]);
    const record = await providerResource.handler(
      providerResource.params!.parse({ npi: '1679603807' }),
      ctx(),
    );
    expect(record).toMatchObject({
      endpoints: [
        {
          endpointDescription: 'esMD gateway',
          useOtherDescription: 'CMS esMD eMDR',
          contentOtherDescription: 'C-CDA',
          line1: '1 MAIN ST',
          line2: 'Suite 100',
        },
      ],
    });
  });

  it('throws the upstream error for a malformed registry body, not no_record (#15)', async () => {
    vi.useFakeTimers();
    stub([{ number: '1720034424', enumeration_type: 'NPI-1', basic: {} }]);
    const outcome = Promise.resolve(
      providerResource.handler(providerResource.params!.parse({ npi: '1720034424' }), ctx()),
    ).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.runAllTimersAsync();
    const settled = await outcome;
    expect(settled).toMatchObject({ error: { code: JsonRpcErrorCode.ServiceUnavailable } });
    expect((settled as { error: McpError }).error.data?.reason).not.toBe('no_record');
  });

  it.each([
    ['fills a description', { code: '2086S0129X', desc: null }, true],
    ['fills none', { code: '208600000X', desc: 'Surgery' }, false],
    ['lacks the code', { code: '207RX9999X', desc: null }, false],
  ])(
    'names the bundled release at the root only when NUCC text shows: it %s (#82)',
    async (_, taxonomy, present) => {
      stub([
        {
          number: '1073637286',
          enumeration_type: 'NPI-1',
          basic: { first_name: 'VASCULAR', last_name: 'SURGEON', status: 'A' },
          taxonomies: [
            {
              code: '207RC0000X',
              desc: 'Internal Medicine, Cardiovascular Disease',
              primary: true,
            },
            { ...taxonomy, primary: false },
          ],
        },
      ]);
      const record = await providerResource.handler(
        providerResource.params!.parse({ npi: '1073637286' }),
        ctx(),
      );
      const { nuccRelease, ...rest } = record as Record<string, unknown>;
      expect(nuccRelease).toEqual(present ? { version: '26.1', published: '2026-07' } : undefined);
      expect('nuccRelease' in (record as object)).toBe(present);
      expect(JSON.stringify(rest)).not.toContain('nuccRelease');
      expect(rest).toMatchObject({ npi: '1073637286', name: 'VASCULAR SURGEON' });
    },
  );

  it('returns the parent an organization reports (#79)', async () => {
    stub([
      {
        number: '1043229594',
        enumeration_type: 'NPI-2',
        basic: {
          organization_name: 'BECKLEY TREATMENT CENTER, LLC',
          organizational_subpart: 'YES',
          parent_organization_legal_business_name: 'ACADIA HEALTHCARE COMPANY, INC.',
          status: 'A',
        },
      },
    ]);
    const record = await providerResource.handler(
      providerResource.params!.parse({ npi: '1043229594' }),
      ctx(),
    );
    expect(record).toMatchObject({
      organizationalSubpart: 'YES',
      parentOrganizationLegalBusinessName: 'ACADIA HEALTHCARE COMPANY, INC.',
    });
  });

  it('returns the complete practice list, with no page of its own (#78)', async () => {
    const streets = Array.from({ length: 187 }, (_, i) => `${i % 10 === 9 ? i : i + 1} CLINIC WAY`);
    stub([
      {
        number: '1265929723',
        enumeration_type: 'NPI-2',
        basic: { organization_name: 'EXAMPLE ONCOLOGY', status: 'A' },
        practiceLocations: streets.map((address_1) => ({
          address_purpose: 'LOCATION',
          address_1,
        })),
      },
    ]);
    const record = await providerResource.handler(
      providerResource.params!.parse({ npi: '1265929723' }),
      ctx(),
    );
    expect(record).toMatchObject({
      practiceLocations: streets.map((line1) => ({ purpose: 'LOCATION', line1 })),
    });
    expect(record).not.toHaveProperty('practiceLocationsPage');
  });

  it('sends a registry miss to the tool that reads both CMS files, and reads none itself (#81)', async () => {
    stub([]);
    const error = await readResourceError('npi://provider/1821795782');
    expect(error.data?.recovery?.hint).toBe(
      'Verify the NPI by searching by name with npi_search_providers. Use npi_get_provider to check the monthly and weekly CMS files for a deactivation date.',
    );
    expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
      'npiregistry.cms.hhs.gov',
    ]);
  });

  it('decodes a null-desc taxonomy from NUCC, marked, and keeps a served one verbatim (#43)', async () => {
    stub([
      {
        number: '1073637286',
        enumeration_type: 'NPI-1',
        basic: { first_name: 'VASCULAR', last_name: 'SURGEON', status: 'A' },
        taxonomies: [
          { code: '2086S0129X', desc: null, primary: true, license: 'MD61452023', state: 'WA' },
          { code: '208600000X', desc: 'Surgery', primary: false },
        ],
      },
    ]);
    const record = await providerResource.handler(
      providerResource.params!.parse({ npi: '1073637286' }),
      ctx(),
    );
    expect(JSON.parse(JSON.stringify(record)).taxonomies).toEqual([
      {
        code: '2086S0129X',
        description: 'Surgery, Vascular Surgery',
        descriptionSource: 'nucc',
        primary: true,
        license: 'MD61452023',
        state: 'WA',
      },
      { code: '208600000X', description: 'Surgery', primary: false },
    ]);
  });
});
