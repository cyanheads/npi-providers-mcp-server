/**
 * @fileoverview npi_lookup_taxonomy — offline NUCC Healthcare Provider Taxonomy
 * resolver and browser. Grounds the `specialty` filter the search tools accept.
 * @module mcp-server/tools/definitions/lookup-taxonomy.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { headingText } from '@/mcp-server/heading-text.js';
import { NuccReleaseSchema, renderNuccRelease } from '@/mcp-server/provider-taxonomy.js';
import { NUCC_RELEASE } from '@/services/taxonomy/taxonomy-data.js';
import {
  describeInactiveEntries,
  getTaxonomyService,
  NUCC_CODE,
  stopWordOnlyQuery,
} from '@/services/taxonomy/taxonomy-service.js';
import type { TaxonomyEntry } from '@/services/taxonomy/types.js';
import { recordLimitClamp } from '@/utils/limit-clamp.js';

const NameCountSchema = z
  .object({
    name: z.string().describe('The grouping or classification name, as NUCC spells it.'),
    count: z
      .number()
      .int()
      .describe(
        'Entries browse returns for this name under the same filters, inactive codes included.',
      ),
  })
  .describe('A grouping or classification name with its entry count.');

type NameCount = z.infer<typeof NameCountSchema>;

/** A list section: heading with the row count, then one `- name — count entries` line per row. */
function renderNameCounts(heading: string, rows: readonly NameCount[]): string {
  return [
    `## ${heading} (${rows.length})`,
    ...rows.map(
      (r) =>
        `- ${escapeMarkdownInline(r.name)} — ${r.count} ${r.count === 1 ? 'entry' : 'entries'}`,
    ),
  ].join('\n');
}

const EntrySchema = z
  .object({
    code: z.string().describe('NUCC taxonomy code, e.g. "207RC0000X".'),
    grouping: z
      .string()
      .describe('Top-level grouping, e.g. "Allopathic & Osteopathic Physicians".'),
    classification: z
      .string()
      .describe('Classification within the grouping, e.g. "Internal Medicine".'),
    specialization: z
      .string()
      .optional()
      .describe(
        'Specialization within the classification, e.g. "Cardiovascular Disease". Absent for top-level classification codes.',
      ),
    displayName: z
      .string()
      .describe('Human-readable display name, e.g. "Cardiovascular Disease Physician".'),
    definition: z
      .string()
      .optional()
      .describe('Scope note / definition. Absent for a handful of codes.'),
    notes: z
      .string()
      .optional()
      .describe(
        'NUCC Notes: sources, revision history, and status remarks. Returned by mode "get" only, when NUCC records a note.',
      ),
    section: z
      .enum(['Individual', 'Non-Individual'])
      .describe(
        'NUCC section. Individual includes Group codes; Non-Individual covers facilities, suppliers and agencies. Provider entity type comes from NPPES enumeration_type.',
      ),
    status: z
      .enum(['active', 'inactive'])
      .describe(
        'NUCC status. Inactive codes are no longer maintained: mode "resolve" excludes them, while "get" and "browse" return them.',
      ),
    replacedBy: z
      .string()
      .optional()
      .describe('For an inactive code, the active replacement code NUCC names, when it names one.'),
  })
  .describe('A single NUCC taxonomy entry.');

/** Map a domain entry to the list-mode output shape (no notes), omitting absent optional fields. */
function toEntry(e: TaxonomyEntry): z.infer<typeof EntrySchema> {
  return {
    code: e.code,
    grouping: e.grouping,
    classification: e.classification,
    ...(e.specialization ? { specialization: e.specialization } : {}),
    displayName: e.displayName,
    ...(e.definition ? { definition: e.definition } : {}),
    section: e.section,
    status: e.status,
    ...(e.replacedBy ? { replacedBy: e.replacedBy } : {}),
  };
}

/**
 * One entry as Markdown, NUCC text escaped so a CommonMark parse reads it back (the
 * definitions and Notes hold `- ` list lines). A parenthetical is escaped as one run
 * with its authored parentheses, so its value can't complete syntax with them.
 */
function renderEntry(e: z.infer<typeof EntrySchema>): string {
  const replaced = e.replacedBy ? ` ${escapeMarkdownInline(`(replaced by ${e.replacedBy})`)}` : '';
  const lines = [
    `### ${headingText(e.displayName)}`,
    `**Code:** ${escapeMarkdownInline(e.code)} | **Section:** ${e.section} | **Status:** ${e.status}${replaced}`,
    `**Hierarchy:** ${escapeMarkdownInline(`${e.grouping} › ${e.classification}${e.specialization ? ` › ${e.specialization}` : ''}`)}`,
  ];
  if (e.definition) lines.push(escapeMarkdownInline(e.definition));
  if (e.notes) lines.push(`**Notes:** ${escapeMarkdownInline(e.notes)}`);
  return lines.join('\n');
}

/** A text field trimmed, or `undefined` when blank: form clients send unused fields as `""`. */
function nonBlank(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

/** Construct the taxonomy definition with the configured over-limit policy. */
export function createLookupTaxonomyTool(clampLimits: boolean) {
  return tool('npi_lookup_taxonomy', {
    description:
      'Resolve and browse the NUCC Healthcare Provider Taxonomy — the specialty code set NPPES uses — fully offline (bundled). Mode `resolve` turns a plain-language specialty (e.g. "cardiologist", "heart doctor") into matching active taxonomy entries, excluding codes NUCC marks inactive; mode `get` returns the full entry for an exact code, including NUCC\'s Notes; mode `browse` walks the hierarchy (grouping → classification → specialization), optionally filtered by grouping, classification, and NUCC section; its first page lists the groupings the filters reach with entry counts, plus that grouping\'s classifications when they reach exactly one. Individual includes Group codes; section does not determine NPI entity type, which comes from NPPES enumeration_type. Every entry carries its status, and an inactive code names its replacement when NUCC gives one; `get` and `browse` still return inactive codes. An active entry\'s code goes straight into npi_search_providers taxonomy_description, which searches with that code\'s text. Every result names the bundled NUCC release in nuccRelease.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

    input: z.object({
      mode: z
        .enum(['resolve', 'get', 'browse'])
        .describe(
          'resolve: plain-language specialty to codes; get: exact code; browse: hierarchy.',
        ),
      query: z
        .string()
        .optional()
        .describe('The plain-language specialty term to resolve, e.g. "pediatric cardiologist".'),
      limit: (clampLimits ? z.number().int().min(1) : z.number().int().min(1).max(50))
        .optional()
        .describe(
          'Maximum entries for resolve/browse; defaults to 20. Positive integers above 50 are clamped to 50 unless NPI_CLAMP_LIMITS is disabled.',
        ),
      skip: z
        .number()
        .int()
        .min(0)
        .max(1000)
        .optional()
        .describe(
          'Entries to skip before the page (0–1000). Keep the same query and limit, then raise skip by limit each call. At or past the match count the page is empty and the notice gives the count; a query or filter that matches nothing answers the same at any skip.',
        ),
      code: z
        .string()
        .optional()
        .describe(
          'For get only: exact NUCC taxonomy code in any case — three digits, six letters or digits, then X, e.g. "207RC0000X".',
        ),
      grouping: z
        .string()
        .optional()
        .describe(
          'For browse only: a top-level grouping by case-insensitive substring, e.g. "physicians". Only Latin letters and digits are compared, so a value with none matches nothing.',
        ),
      classification: z
        .string()
        .optional()
        .describe(
          'For browse only: one classification by its full name, case-insensitive, as browse lists it, e.g. "Internal Medicine". Combines with grouping and section.',
        ),
      section: z
        .enum(['Individual', 'Non-Individual'])
        .optional()
        .describe(
          'For browse only: NUCC section, independent of NPI entity type. Individual includes Group codes.',
        ),
    }),

    output: z.object({
      groupings: z
        .array(NameCountSchema)
        .optional()
        .describe(
          'Browse, first page (skip 0) without classification: each grouping the grouping and section filters reach, sorted by name. Pass a name as grouping to page its entries.',
        ),
      classifications: z
        .array(NameCountSchema)
        .optional()
        .describe(
          'With groupings, when the filters reach exactly one grouping: its classifications, sorted by name. Keep the filters and pass a name as classification to page exactly count entries.',
        ),
      matches: z
        .array(EntrySchema)
        .describe(
          'Matching taxonomy entries. For mode "get" this is the single requested entry; for "resolve"/"browse" it is the ranked/sorted matches up to limit. An empty list means this page has none, and the notice says why.',
        ),
    }),

    enrichment: {
      nuccRelease: NuccReleaseSchema.describe(
        'The bundled NUCC release every entry, count, and match here comes from.',
      ),
      truncated: z
        .boolean()
        .optional()
        .describe('True when the list was capped at `limit` (more entries may match).'),
      shown: z.number().optional().describe('Number of entries returned.'),
      cap: z.number().optional().describe('The limit that was applied.'),
      notice: z
        .string()
        .optional()
        .describe(
          'Guidance — how to page a truncated result with skip, how many entries matched when skip is at or past the last one, how to broaden browse filters that matched nothing, or a clamped limit.',
        ),
    },

    enrichmentTrailer: { nuccRelease: { render: renderNuccRelease } },

    errors: [
      {
        reason: 'no_match',
        code: JsonRpcErrorCode.NotFound,
        when: 'A get code has the NUCC code format but no taxonomy entry, a resolve query matched no active one at any skip (the message names any inactive codes it matched), or a resolve query was made only of generic words ("doctor", "M.D.", "specialist") that name no specialty. A get miss carries its own recovery.',
        recovery: 'Try a broader term, or use mode browse to walk groupings then classifications.',
      },
      {
        reason: 'invalid_code_format',
        code: JsonRpcErrorCode.ValidationError,
        when: 'A get code matched no taxonomy entry and is not three digits, six letters or digits, then X.',
        recovery:
          'A NUCC taxonomy code is three digits, six letters or digits, then X, in any case (e.g. "207RC0000X"). Correct the code, or find one with mode resolve or browse.',
      },
      {
        reason: 'missing_argument',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The required query or code was missing or blank after trimming.',
        recovery: 'Provide a non-blank query for resolve or taxonomy code for get.',
      },
      {
        reason: 'wrong_mode_argument',
        code: JsonRpcErrorCode.ValidationError,
        when: 'A supplied field belongs to a different mode. A blank query, code, grouping, or classification counts as omitted.',
        recovery:
          'Use query with resolve, code with get, and grouping, classification, or section with browse; limit and skip apply only to resolve or browse.',
      },
    ],

    handler(input, ctx) {
      const query = nonBlank(input.query);
      const code = nonBlank(input.code);
      const grouping = nonBlank(input.grouping);
      const classification = nonBlank(input.classification);
      const supplied = { ...input, query, code, grouping, classification };
      const wrongFields =
        input.mode === 'get'
          ? (['query', 'grouping', 'classification', 'section', 'limit', 'skip'] as const)
          : input.mode === 'resolve'
            ? (['code', 'grouping', 'classification', 'section'] as const)
            : (['query', 'code'] as const);
      const wrong = wrongFields.filter((field) => supplied[field] !== undefined);
      if (wrong.length > 0) {
        throw ctx.fail(
          'wrong_mode_argument',
          `Mode "${input.mode}" does not accept: ${wrong.join(', ')}.`,
        );
      }
      const taxonomy = getTaxonomyService();
      ctx.enrich({ nuccRelease: NUCC_RELEASE });

      if (input.mode === 'get') {
        if (!code) {
          throw ctx.fail('missing_argument', 'Mode "get" requires a `code`.');
        }
        const entry = taxonomy.get(code);
        if (!entry) {
          // The shape only classifies a miss, so it can never refuse a code the set holds.
          if (!NUCC_CODE.test(code.toUpperCase())) {
            throw ctx.fail(
              'invalid_code_format',
              `"${code}" is not in the NUCC taxonomy code format.`,
            );
          }
          throw ctx.fail('no_match', `No taxonomy entry for code "${code}".`, {
            recovery: {
              hint: 'Check the code for a typo, or find a valid one with mode resolve or browse.',
            },
          });
        }
        return { matches: [{ ...toEntry(entry), ...(entry.notes ? { notes: entry.notes } : {}) }] };
      }

      const requested = input.limit ?? 20;
      const limit = Math.min(requested, 50);
      const skip = input.skip ?? 0;
      const clampNotice =
        requested > limit ? `Requested limit ${requested} was clamped to ${limit}. ` : '';
      if (requested > limit)
        recordLimitClamp(ctx, { tool: 'npi_lookup_taxonomy', requested, applied: limit });

      /**
       * Both modes read the whole list and cut the page here: only the full count tells a
       * query or filter that matches nothing from a skip past the last match.
       */
      if (input.mode === 'resolve') {
        if (!query) {
          throw ctx.fail('missing_argument', 'Mode "resolve" requires a `query`.');
        }
        // "doctor", "M.D.", "specialist" alone name no specialty; point at browse, not a bare miss.
        const stopWordsOnly = stopWordOnlyQuery(query);
        if (stopWordsOnly) {
          throw ctx.fail('no_match', `"${query}" names no specialty on its own.`, {
            recovery: {
              hint:
                stopWordsOnly === 'physician'
                  ? 'Use mode browse with grouping "Allopathic & Osteopathic Physicians" to list physician specialties, or add the specialty to the query (e.g. "heart doctor").'
                  : 'Use mode browse to walk groupings then classifications, or add the specialty to the query (e.g. "nurse specialist").',
            },
          });
        }
        const { matches: hits, inactiveMatches } = taxonomy.resolveWithInactive(
          query,
          taxonomy.size,
        );
        if (hits.length === 0) {
          const inactive = describeInactiveEntries(inactiveMatches);
          if (inactive) {
            throw ctx.fail(
              'no_match',
              `No active taxonomy matched "${query}". It matched only codes NUCC marks inactive: ${inactive}.`,
              {
                recovery: {
                  hint: 'Resolve excludes inactive codes. Use a named replacement code with mode get, read an inactive entry with mode get, or try a broader term.',
                },
              },
            );
          }
          throw ctx.fail('no_match', `No taxonomy matched "${query}".`);
        }
        const matches = hits.slice(skip, skip + limit);
        if (matches.length === 0) {
          ctx.enrich.notice(
            `${clampNotice}No more matches beyond skip=${skip}: the query matched ${hits.length} in all. Lower skip, or omit it to page from the start.`,
          );
        } else if (hits.length > skip + limit) {
          ctx.enrich.truncated({
            shown: matches.length,
            cap: limit,
            guidance: `${clampNotice}More matches beyond this page. Page forward with skip=${skip + limit} at the same limit, or refine the query.`,
          });
        } else if (clampNotice) ctx.enrich.notice(clampNotice.trim());
        return { matches: matches.map(toEntry) };
      }

      // mode === 'browse'
      const filters = {
        ...(grouping ? { grouping } : {}),
        ...(classification ? { classification } : {}),
        ...(input.section ? { section: input.section } : {}),
      };
      const hits = taxonomy.browse({ ...filters, limit: taxonomy.size });
      const matches = hits.slice(skip, skip + limit);
      // The first page names what the filters reach, so a caller can pick the next filter
      // without paging entries; a classification browse is already one leaf of that list.
      const groupings = skip === 0 && !classification ? taxonomy.listGroupings(filters) : [];
      if (matches.length === 0) {
        ctx.enrich.notice(
          clampNotice +
            (hits.length > 0
              ? `No more entries beyond skip=${skip}: browse matched ${hits.length} in all. Lower skip, or omit it to page from the start.`
              : 'No taxonomy entries matched the browse filters. Drop the grouping, classification, or section filter, or call mode browse with no filters to see all groupings.'),
        );
      } else if (hits.length > skip + limit) {
        ctx.enrich.truncated({
          shown: matches.length,
          cap: limit,
          guidance: `${clampNotice}More entries beyond this page. Page forward with skip=${skip + limit} at the same limit, or filter by grouping, classification, or section.`,
        });
      } else if (clampNotice) ctx.enrich.notice(clampNotice.trim());
      return {
        ...(groupings.length > 0 ? { groupings } : {}),
        ...(groupings.length === 1
          ? { classifications: taxonomy.listClassifications(filters) }
          : {}),
        matches: matches.map(toEntry),
      };
    },

    format: (result) => {
      const sections: string[] = [];
      if (result.groupings) sections.push(renderNameCounts('Groupings', result.groupings));
      if (result.classifications) {
        sections.push(renderNameCounts('Classifications', result.classifications));
      }
      const listed = sections.length > 0;
      // Earlier pages can still hold matches, so the text claims no more; the notice says why.
      if (result.matches.length === 0) sections.push('No taxonomy entries on this page.');
      else if (result.matches.length === 1 && !listed) {
        sections.push(renderEntry(result.matches[0] as z.infer<typeof EntrySchema>));
      } else {
        sections.push(
          [
            `## Taxonomy matches (${result.matches.length})`,
            ...result.matches.map(renderEntry),
          ].join('\n\n'),
        );
      }
      return [{ type: 'text', text: sections.join('\n\n') }];
    },
  });
}

/** Canonical default definition for tooling discovery. */
export const lookupTaxonomyTool = createLookupTaxonomyTool(true);
