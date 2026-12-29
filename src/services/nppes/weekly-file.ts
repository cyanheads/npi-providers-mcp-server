/**
 * @fileoverview Read which NPIs a CMS weekly V.2 file reports as active or deactivated. The CSV is
 * scanned as it inflates and never held whole.
 * @module services/nppes/weekly-file
 */
import { hasValidNpiCheckDigit } from '@/mcp-server/npi-check-digit.js';
import { isoDateFromCell } from '@/utils/iso-date.js';
import { findZipMember, inflateZipMember } from './zip-member.js';

/** The CSV is 24–38 MB in the files CMS lists; compressed sizes since July 2025 reach 14.4 MB. */
const CSV_LIMIT_BYTES = 256 << 20;
/** The header is the longest line CMS publishes, at 12,266 characters. */
const LINE_LIMIT_CHARS = 64 << 10;

const DEACTIVATION_DATE = 'NPI Deactivation Date';
const REACTIVATION_DATE = 'NPI Reactivation Date';

/** One file of the CMS index, by the first and last day it covers. */
export interface WeeklyFile {
  from: string;
  name: string;
  through: string;
}

/**
 * What one file says about each NPI in it. NPIs are kept as numbers, not strings: 30,000 active
 * ones take 240 KB, and no substring keeps the inflated text alive.
 */
export interface WeeklyUpdate {
  active: Float64Array;
  /** Deactivation date by NPI. */
  deactivated: ReadonlyMap<number, string>;
}

function check(valid: unknown, what: string): asserts valid {
  if (!valid) throw new Error(`Unexpected CMS weekly file format: ${what}.`);
}

/** The cells of a line whose fields are all quoted, as every CMS field is. */
function cells(line: string): string[] {
  check(line.length > 1 && line.startsWith('"') && line.endsWith('"'), 'an unquoted line');
  return line.slice(1, -1).split('","');
}

/** Where the deactivation date sits, and how many cells a row has. */
function readHeader(line: string): { deactivation: number; width: number } {
  const names = cells(line);
  check(names[0] === 'NPI' && names[1] === 'Entity Type Code', 'its first two columns changed');
  const deactivation = names.indexOf(DEACTIVATION_DATE);
  check(deactivation > 1, `no ${DEACTIVATION_DATE} column`);
  check(names.includes(REACTIVATION_DATE), `no ${REACTIVATION_DATE} column`);
  return { deactivation, width: names.length };
}

/**
 * Read the whole file or throw: a skipped row would turn a deactivation into a miss.
 *
 * CMS fills the entity type of every active NPI, one reactivated during the week included, and
 * blanks everything but the NPI and its deactivation date on a deactivated one. So an active row
 * is settled by its first two cells, and only the few hundred deactivated rows are split.
 */
export async function parseWeeklyFile(
  archive: Buffer,
  { from, through }: WeeklyFile,
  signal: AbortSignal,
): Promise<WeeklyUpdate> {
  const compact = (iso: string) => iso.replaceAll('-', '');
  const csv = `npidata_pfile_${compact(from)}-${compact(through)}.csv`;
  const active = new Set<number>();
  const deactivated = new Map<number, string>();
  let header: ReturnType<typeof readHeader> | undefined;

  const opening = /"(\d{10})","([12]?)",/y;
  const readLine = (text: string, start: number, end: number) => {
    if (!header) {
      header = readHeader(text.slice(start, end).trimEnd());
      return;
    }
    opening.lastIndex = start;
    const [, digits, entityType] = opening.exec(text) ?? [];
    check(digits, 'a row opens without a quoted NPI and entity type');
    check(hasValidNpiCheckDigit(digits), 'an NPI fails its check digit');
    const npi = Number(digits);
    if (entityType) {
      check(!deactivated.has(npi), 'an NPI is listed as both active and deactivated');
      active.add(npi);
      return;
    }
    const row = cells(text.slice(start, end).trimEnd());
    const { deactivation, width } = header;
    check(row.length === width, `a deactivated row has ${row.length} cells, not ${width}`);
    check(
      row.every((cell, i) => i === 0 || i === deactivation || cell === ''),
      'a row without an entity type fills more than its deactivation date',
    );
    const on = isoDateFromCell(row[deactivation] as string);
    check(on && on <= through, 'a deactivation date is invalid or after the file ends');
    check(!active.has(npi), 'an NPI is listed as both active and deactivated');
    check((deactivated.get(npi) ?? on) === on, 'an NPI has two deactivation dates');
    deactivated.set(npi, on);
  };

  const member = findZipMember(archive, csv, CSV_LIMIT_BYTES);
  let rest = '';
  for await (const chunk of inflateZipMember(member, signal)) {
    const text = rest + chunk.toString('latin1');
    let start = 0;
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
      readLine(text, start, end);
      start = end + 1;
    }
    rest = text.slice(start);
    check(rest.length <= LINE_LIMIT_CHARS, 'a line runs past any CMS publishes');
  }
  if (rest) readLine(rest, 0, rest.length);
  check(active.size + deactivated.size > 0, 'no rows');
  return { active: Float64Array.from(active), deactivated };
}
