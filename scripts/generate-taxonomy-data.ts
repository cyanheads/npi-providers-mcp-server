/**
 * @fileoverview Generates the bundled NUCC taxonomy data module from the source CSV.
 * @module scripts/generate-taxonomy-data
 *
 * Parses `src/services/taxonomy/data/nucc_taxonomy_<version>.csv` (RFC 4180, via
 * `nucc-taxonomy-csv.ts`) and emits `src/services/taxonomy/taxonomy-data.ts` — a typed,
 * in-memory data module the service indexes at startup. Bundling as a `.ts` module
 * (rather than reading the CSV at runtime) keeps the data Workers-portable and survives
 * `tsc` builds, which copy no non-TS assets into `dist/`.
 *
 * Refresh on NUCC's twice-yearly release cadence:
 *   1. Replace the CSV under `data/` with the new release and update `CSV_VERSION`.
 *   2. Re-run `bun run scripts/generate-taxonomy-data.ts`. `NUCC_RELEASE`, which results
 *      return as `nuccRelease`, is derived from `CSV_VERSION`.
 *   3. Update the version and code count in the hand-written prose: `README.md`, `CLAUDE.md`,
 *      `AGENTS.md`, `docs/design.md`, and the comments in
 *      `src/services/taxonomy/taxonomy-service.ts`; `bun run tree` regenerates `docs/tree.md`.
 *
 * @example
 * // bun run scripts/generate-taxonomy-data.ts
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTaxonomyEntries, nuccReleaseOf } from './nucc-taxonomy-csv.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSV_VERSION = '261'; // NUCC v26.1 — NUCC's file name drops the dot
const CSV_FILE = join(ROOT, 'src/services/taxonomy/data', `nucc_taxonomy_${CSV_VERSION}.csv`);
const OUT_FILE = join(ROOT, 'src/services/taxonomy/taxonomy-data.ts');

/** `source` as the project's Biome config formats it, so a re-run changes only what NUCC changed. */
function format(source: string): string {
  return execFileSync(
    join(ROOT, 'node_modules/.bin/biome'),
    ['format', `--stdin-file-path=${OUT_FILE}`],
    { cwd: ROOT, encoding: 'utf-8', input: source, maxBuffer: 64 * 1024 * 1024 },
  );
}

function main(): void {
  const release = nuccReleaseOf(CSV_VERSION);
  const entries = buildTaxonomyEntries(readFileSync(CSV_FILE, 'utf-8'));
  const inactive = entries.filter((entry) => entry.status === 'inactive').length;

  const banner = `/**
 * @fileoverview Bundled NUCC Healthcare Provider Taxonomy data (v${release.version}, ${entries.length} codes).
 * @module services/taxonomy/taxonomy-data
 *
 * GENERATED FILE — do not edit by hand. Regenerate with:
 *   bun run scripts/generate-taxonomy-data.ts
 *
 * Source: https://www.nucc.org/images/stories/CSV/nucc_taxonomy_${CSV_VERSION}.csv
 * Columns kept: Code, Grouping, Classification, Specialization, Display Name, Definition,
 * Notes, Section. Derived from Notes/Definition: status (${inactive} codes marked inactive)
 * and, for an inactive code, the replacement code NUCC names.
 *
 * © American Medical Association on behalf of the National Uniform Claim
 * Committee (NUCC). Used under the NUCC permission (royalty-free, non-exclusive)
 * on the condition that this notice accompanies any copy; redistributed
 * unmodified beyond formatting (known HTML breaks/lists become plain text).
 * See the repository NOTICE file.
 */

import type { NuccRelease, TaxonomyEntry } from './types.js';

/** The NUCC release the entries below come from, derived from the CSV's file name. */
export const NUCC_RELEASE: NuccRelease = ${JSON.stringify(release)};

/** All ${entries.length} NUCC taxonomy entries, sorted by code. */
export const TAXONOMY_ENTRIES: readonly TaxonomyEntry[] = `;

  const json = JSON.stringify(entries, null, 2);
  writeFileSync(OUT_FILE, format(`${banner}${json} as const;\n`), 'utf-8');
  process.stdout.write(
    `Generated ${OUT_FILE} with ${entries.length} entries (${inactive} inactive), NUCC ${release.version}, published ${release.published}.\n`,
  );
}

main();
