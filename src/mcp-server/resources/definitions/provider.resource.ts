/**
 * @fileoverview npi://provider/{npi} — a single provider's decoded NPPES record by
 * NPI. Registry misses do not trigger a CMS report download.
 * @module mcp-server/resources/definitions/provider.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { hasValidNpiCheckDigit } from '@/mcp-server/npi-check-digit.js';
import { getNppesService } from '@/services/nppes/nppes-service.js';

export const providerResource = resource('npi://provider/{npi}', {
  name: 'npi-provider',
  title: 'NPI provider record',
  description:
    'Read a single NPI from the NPPES registry. This registry-only lookup returns no_record on a miss without consulting the CMS deactivation report. Read-only, stable URI for a known NPI. Individuals retain only LOCATION rows in addresses and all secondary practiceLocations except those marked MAILING. Organizations retain both lists in full. A taxonomy description the registry leaves blank comes from the bundled NUCC code set, marked descriptionSource "nucc".',
  mimeType: 'application/json',
  params: z.object({
    npi: z
      .string()
      .regex(/^\d{10}$/, 'An NPI is exactly 10 digits.')
      .describe(
        'A 10-digit National Provider Identifier whose last digit is its check digit (Luhn over the number prefixed with 80840).',
      ),
  }),

  errors: [
    {
      reason: 'no_record',
      code: JsonRpcErrorCode.NotFound,
      when: 'The NPI has a valid check digit but no NPPES registry record.',
      recovery:
        'Verify the NPI by searching by name with npi_search_providers. Use npi_get_provider to check the monthly CMS report for a deactivation date.',
    },
    {
      reason: 'invalid_npi_format',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The NPI fails the NPI check digit, so it was not looked up.',
      recovery:
        'The last digit does not match the NPI check digit, which usually means a typo or transposed digits — re-copy the NPI, or find it by name with npi_search_providers.',
    },
  ],

  async handler(params, ctx) {
    if (!hasValidNpiCheckDigit(params.npi)) {
      throw ctx.fail('invalid_npi_format', `NPI ${params.npi} fails the NPI check digit.`);
    }
    const record = await getNppesService().getByNumber(params.npi, ctx);
    if (!record) {
      throw ctx.fail('no_record', `No NPPES record for NPI ${params.npi}.`);
    }
    return record;
  },
});
