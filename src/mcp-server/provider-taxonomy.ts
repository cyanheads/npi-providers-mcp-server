/**
 * @fileoverview Full provider taxonomies and the bundled NUCC release, shared by the tools and
 * resources that return them.
 * @module mcp-server/provider-taxonomy
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';

/** One registry taxonomy entry, including its license and description provenance. */
export const TaxonomySchema = z
  .object({
    code: z.string().describe('Taxonomy code.'),
    description: z
      .string()
      .optional()
      .describe(
        'Taxonomy description as the registry serves it ("Classification" or "Classification, Specialization"). When the registry serves none, the bundled NUCC text in the same form, marked by descriptionSource. Absent when neither has one.',
      ),
    descriptionSource: z
      .enum(['nucc'])
      .optional()
      .describe(
        '"nucc" when the registry served no description for this code and description comes from the bundled NUCC code set. Absent when the registry supplied it.',
      ),
    primary: z
      .boolean()
      .describe('True only when the registry explicitly marks this entry as primary.'),
    license: z.string().optional().describe('License number for this taxonomy, when present.'),
    state: z.string().optional().describe('License state for this taxonomy, when present.'),
    taxonomyGroup: z.string().optional().describe('Taxonomy group, when present.'),
  })
  .describe('A taxonomy (specialty) on the record.');

/** The bundled NUCC release behind a result, returned as `nuccRelease`. */
export const NuccReleaseSchema = z
  .object({
    version: z.string().describe('NUCC version, e.g. "26.1".'),
    published: z
      .string()
      .describe(
        'Month NUCC published the release, YYYY-MM. NUCC releases take effect three months after publication.',
      ),
  })
  .describe('The bundled NUCC release.');

/** One Markdown line naming the bundled NUCC release. */
export function renderNuccRelease(release: z.infer<typeof NuccReleaseSchema>): string {
  return `**NUCC release:** ${escapeMarkdownInline(`${release.version} (published ${release.published})`)}`;
}

/**
 * Whether any taxonomy a result shows takes its description from the bundled NUCC set, so the
 * result names that set's release. An absent taxonomy counts as none.
 */
export function showsNuccText(
  taxonomies: readonly ({ descriptionSource?: 'nucc' | undefined } | undefined)[],
): boolean {
  return taxonomies.some((taxonomy) => taxonomy?.descriptionSource === 'nucc');
}

/** Escape the entire Markdown list item body together, including authored punctuation. */
export function renderProviderTaxonomy(t: z.infer<typeof TaxonomySchema>): string {
  const extra = [
    t.primary ? 'primary' : undefined,
    t.descriptionSource === 'nucc' ? 'description from NUCC' : undefined,
    t.license && `license ${t.license}`,
    t.state && `state ${t.state}`,
    t.taxonomyGroup && `group ${t.taxonomyGroup}`,
  ]
    .filter(Boolean)
    .join(', ');
  return `- ${escapeMarkdownInline(`${t.description ?? 'Unknown'} (${t.code})${extra ? ` — ${extra}` : ''}`)}`;
}
