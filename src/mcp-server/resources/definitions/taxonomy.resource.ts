/**
 * @fileoverview npi://taxonomy/{code} — a single NUCC taxonomy entry by code.
 * The resource twin of npi_lookup_taxonomy mode "get".
 * @module mcp-server/resources/definitions/taxonomy.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { NUCC_RELEASE } from '@/services/taxonomy/taxonomy-data.js';
import { getTaxonomyService, NUCC_CODE } from '@/services/taxonomy/taxonomy-service.js';

export const taxonomyResource = resource('npi://taxonomy/{code}', {
  name: 'npi-taxonomy',
  title: 'NUCC taxonomy entry',
  description:
    'A single NUCC Healthcare Provider Taxonomy entry by code (grouping, classification, specialization, definition, NUCC Notes, display name, NUCC section, and status — active or inactive, with the replacement code NUCC names for an inactive one). NUCC section is independent of NPPES provider entity type. Inactive codes remain readable here. nuccRelease names the bundled NUCC release the entry comes from: its version and the month NUCC published it (YYYY-MM). The resource twin of npi_lookup_taxonomy mode "get". Fully offline.',
  mimeType: 'application/json',
  cacheHint: { ttlMs: 86_400_000, cacheScope: 'public' },
  params: z.object({
    code: z
      .string()
      .regex(NUCC_CODE, 'A NUCC taxonomy code matches ^\\d{3}[A-Z0-9]{6}X$.')
      .describe('A 10-character NUCC taxonomy code, e.g. "207RC0000X".'),
  }),

  errors: [
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'No taxonomy entry exists for the given code.',
      recovery: 'Use npi_lookup_taxonomy mode resolve or browse to find a valid code.',
    },
  ],

  handler(params, ctx) {
    const entry = getTaxonomyService().get(params.code);
    if (!entry) {
      throw ctx.fail('no_match', `No NUCC taxonomy entry for code ${params.code}.`);
    }
    return { ...entry, nuccRelease: NUCC_RELEASE };
  },
});
