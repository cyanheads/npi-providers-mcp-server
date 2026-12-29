/**
 * @fileoverview Tests for the bundled NUCC release helpers the tools and resources share:
 * when a result shows NUCC text, and the one line that names the release.
 * @module tests/mcp-server/provider-taxonomy.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  NuccReleaseSchema,
  renderNuccRelease,
  showsNuccText,
  type TaxonomySchema,
} from '@/mcp-server/provider-taxonomy.js';
import { NUCC_RELEASE } from '@/services/taxonomy/taxonomy-data.js';

describe('bundled NUCC release (#82)', () => {
  // https://github.com/cyanheads/npi-providers-mcp-server/issues/82
  type Taxonomy = z.infer<typeof TaxonomySchema>;
  const served: Taxonomy = { code: '208600000X', description: 'Surgery', primary: true };
  const filled: Taxonomy = {
    code: '2086S0129X',
    description: 'Surgery, Vascular Surgery',
    descriptionSource: 'nucc',
    primary: false,
  };

  it.each<[string, Parameters<typeof showsNuccText>[0], boolean]>([
    ['no taxonomy', [], false],
    ['an absent taxonomy', [undefined], false],
    ['registry text only', [served, served], false],
    ['one NUCC description among others', [undefined, served, filled], true],
  ])('showsNuccText over %s', (_, taxonomies, shows) => {
    expect(showsNuccText(taxonomies)).toBe(shows);
  });

  it('renders the version and publication month on one line', () => {
    expect(renderNuccRelease({ version: '26.1', published: '2026-07' })).toBe(
      '**NUCC release:** 26.1 (published 2026-07)',
    );
  });

  it('the generated release fits the schema', () => {
    expect(NUCC_RELEASE).toEqual(expect.schemaMatching(NuccReleaseSchema));
  });
});
