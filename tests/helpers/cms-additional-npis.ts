/**
 * @fileoverview The companion files that list each enrollment's other NPIs, served as CMS serves
 * them: CSV with CRLF line breaks, at the URL the dataset-resources fixture names.
 * @module tests/helpers/cms-additional-npis
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

type Companion = 'enrollments' | 'revocations';

const FILE_NAMES: Record<Companion, string> = {
  enrollments: 'PPEF_Additional_NPIs_2026.09.29.csv',
  revocations: 'Revo_Additional_NPIs_2026.10.21.csv',
};

/** Rows that print or list the companion fixtures' NPIs, in the CMS Data API's own shape. */
export const ADDITIONAL_NPI_ROWS = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../fixtures/cms/additional-npis-rows.json'), 'utf8'),
) as Record<'enrollments' | 'reassignments' | 'revocations', Record<string, string>[]>;

/** Whether `url` is the companion of one dataset, or of either. */
export function isCompanionUrl(url: URL | string, companion?: Companion): boolean {
  const names = companion ? [FILE_NAMES[companion]] : Object.values(FILE_NAMES);
  return names.some((name) => String(url).endsWith(`/${name}`));
}

/** One companion's bytes as CMS sends them. The fixture is an excerpt for enrollments, whole for revocations. */
export function companionCsv(companion: Companion): string {
  const path = resolve(import.meta.dirname, `../fixtures/cms/additional-npis-${companion}.csv`);
  return readFileSync(path, 'utf8').replaceAll('\n', '\r\n');
}

/** The response to a companion's URL, or `undefined` for any other. */
export function companionResponse(url: URL | string): Response | undefined {
  const companion = (['enrollments', 'revocations'] as const).find((c) => isCompanionUrl(url, c));
  return (
    companion && new Response(companionCsv(companion), { headers: { 'content-type': 'text/csv' } })
  );
}
