/**
 * @fileoverview Companion files that list each enrollment's other NPIs. Public Provider
 * Enrollment and Revoked Providers print one NPI per enrollment, and CMS publishes the rest as a
 * CSV download beside each dataset, without a dataset ID to query it by.
 * @module services/cms/additional-npis
 */

import { trimmed } from './cell-text.js';

/** Where a companion file is, from the dataset's `/dataset-resources/{id}` entry for it. */
export interface CompanionFile {
  /** `fileSize`, when CMS gives one. The download states no length, so only this shows a cut one. */
  sizeBytes?: number;
  url: string;
}

/** A companion file, one entry per row in file order. */
export interface AdditionalNpis {
  /** Each distinct enrollment ID once. */
  enrollmentIds: readonly string[];
  /** The row's NPI. As numbers, 129,056 of them take 1 MB. */
  npis: Float64Array;
  /** Which of `enrollmentIds` the row's NPI belongs to. */
  owners: Uint32Array;
}

/**
 * The companion among a dataset's resource entries. Its name is the only stable mark: the position
 * is undocumented and the URL carries the release date.
 */
export function findCompanionFile(
  entries: readonly unknown[],
  baseUrl: string,
): CompanionFile | undefined {
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { downloadURL, fileSize, name } = entry as Record<string, unknown>;
    if (!/^additional\s+npis\b/i.test(trimmed(name) ?? '')) continue;
    const url = URL.parse(trimmed(downloadURL) ?? '', baseUrl);
    if (!url?.pathname.toLowerCase().endsWith('.csv')) continue;
    return { url: url.href, ...(typeof fileSize === 'number' ? { sizeBytes: fileSize } : {}) };
  }
  return undefined;
}

function check(valid: unknown, what: string): asserts valid {
  if (!valid) throw new Error(`Unexpected CMS additional NPI file format: ${what}.`);
}

/**
 * Read a whole companion file or throw: a skipped row would turn an enrollment into a miss.
 * Columns are found by name, so one CMS adds or moves changes nothing.
 */
export function parseAdditionalNpis(csv: Buffer): AdditionalNpis {
  let columns: { id: number; npi: number; width: number } | undefined;
  const ownerById = new Map<string, number>();
  const npis: number[] = [];
  const owners: number[] = [];

  // Each line is decoded on its own, so an ID kept from it doesn't keep the whole file in memory.
  for (let start = 0, end: number; start < csv.length; start = end + 1) {
    end = csv.indexOf('\n', start);
    if (end < 0) end = csv.length;
    const line = csv.toString('utf8', start, end).trim();
    if (!line) continue;

    const cells = line.split(',').map((cell) => cell.trim());
    if (!columns) {
      columns = { id: cells.indexOf('ENRLMT_ID'), npi: cells.indexOf('NPI'), width: cells.length };
      check(columns.id >= 0 && columns.npi >= 0, 'no ENRLMT_ID or NPI column');
      continue;
    }
    check(cells.length === columns.width, `a row has ${cells.length} cells, not ${columns.width}`);
    const enrollmentId = cells[columns.id];
    const npi = cells[columns.npi];
    check(enrollmentId && /^[A-Z0-9]+$/i.test(enrollmentId), 'a row has no enrollment ID');
    check(npi && /^\d{10}$/.test(npi), 'a row has no 10-digit NPI');

    let owner = ownerById.get(enrollmentId);
    if (owner === undefined) {
      owner = ownerById.size;
      ownerById.set(enrollmentId, owner);
    }
    npis.push(Number(npi));
    owners.push(owner);
  }
  check(npis.length > 0, 'no rows');
  return {
    enrollmentIds: [...ownerById.keys()],
    npis: Float64Array.from(npis),
    owners: Uint32Array.from(owners),
  };
}

/** The enrollments that list each of `npis` as an additional NPI. One listed nowhere has no entry. */
export function enrollmentsListing(
  file: AdditionalNpis,
  npis: readonly string[],
): Map<string, string[]> {
  const listing = new Map<string, string[]>();
  for (const npi of npis) {
    const wanted = Number(npi);
    const ids = new Set<string>();
    for (let row = file.npis.indexOf(wanted); row >= 0; row = file.npis.indexOf(wanted, row + 1)) {
      ids.add(file.enrollmentIds[file.owners[row] as number] as string);
    }
    if (ids.size > 0) listing.set(npi, [...ids]);
  }
  return listing;
}
