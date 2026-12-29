#!/usr/bin/env node
/**
 * @fileoverview npi-providers-mcp-server MCP server entry point.
 * @module index
 */

import { type AnyToolDef, createApp } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from './config/server-config.js';
import { providerResource } from './mcp-server/resources/definitions/provider.resource.js';
import { taxonomyResource } from './mcp-server/resources/definitions/taxonomy.resource.js';
import { createGetProviderTool } from './mcp-server/tools/definitions/get-provider.tool.js';
import { createLookupTaxonomyTool } from './mcp-server/tools/definitions/lookup-taxonomy.tool.js';
import { createSearchProvidersTool } from './mcp-server/tools/definitions/search-providers.tool.js';
import { initCmsDataService } from './services/cms/cms-data-service.js';
import { initNppesService } from './services/nppes/nppes-service.js';
import { initTaxonomyService } from './services/taxonomy/taxonomy-service.js';

const tools: AnyToolDef[] = [];

await createApp({
  name: 'npi-providers-mcp-server',
  title: 'npi-providers-mcp-server',
  /**
   * No tool or resource calls `ctx.requestInput`, so nothing needs a session to
   * answer a mid-handler prompt. Declared here as the durable form; a deployment's
   * `MCP_SESSION_MODE` still wins when it carries a meaningful value.
   */
  sessionMode: 'stateless',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  cacheHints: {
    'tools/list': { ttlMs: 3_600_000, cacheScope: 'public' },
    'resources/list': { ttlMs: 3_600_000, cacheScope: 'public' },
    'resources/templates/list': { ttlMs: 3_600_000, cacheScope: 'public' },
  },
  tools,
  resources: [providerResource, taxonomyResource],
  skills: 'skills',
  instructions:
    'US healthcare provider directory over the live, keyless NPPES NPI Registry, plus a bundled NUCC taxonomy code set for offline specialty resolution and optional CMS Medicare lookups. The registry publishes professional details including names, addresses, specialties, credentials and NPIs. Individual mailing addresses are withheld, but a reported practice address can also be a residence. Individuals retain only LOCATION rows in addresses and all secondary practiceLocations except those marked MAILING. Organizations retain both lists. npi_get_provider pages practiceLocations (20 per record by default; see practiceLocationsPage). Typical flow: npi_search_providers (resolve a name/specialty/place to candidate NPIs; or pass group_npi alone for a CMS Medicare group clinician roster with totalCount and unbounded skip) → npi_get_provider (decode one or more NPIs to their provider records; pass include: ["medicare", "groups"] for CMS Medicare FFS enrollment, ordering/referring, opt-out affidavits, revocations, and individual clinicians\' Medicare group reassignments with listed revalidation due dates, where quarterly PPE lags monthly Reassignment so a newly enrolled group\'s npi can be omitted). listedUnderNpi marks a CMS enrollment or revocation printed under a different NPI, possibly another provider\'s. Request addresses, full taxonomy lists, or registration dates and parent organization in NPPES search when screening a whole page. Only npi_get_provider checks registry misses against the CMS monthly deactivation report and later weekly files. A miss without a dated match leaves status unknown. Ground plain-language specialties with npi_lookup_taxonomy before searching; a NUCC taxonomy code, such as one npi_get_provider returns, goes straight into npi_search_providers taxonomy_description. NPPES searches never report a true match total and reach only their first 1200 matches by skip (unlike group_npi); npi_search_providers names the next page, and at that terminal window returns the postal_code values that continue the search.',
  setup() {
    const { clampLimits } = getServerConfig();
    initTaxonomyService();
    initNppesService();
    initCmsDataService();
    tools.push(
      createSearchProvidersTool(clampLimits),
      createGetProviderTool(clampLimits),
      createLookupTaxonomyTool(clampLimits),
    );
  },
});
