/**
 * @fileoverview Builds CMS deactivation files in memory: ZIPs laid out as CMS writes them, the
 * monthly workbook, and weekly CSVs under the real 330-column header.
 * @module tests/helpers/cms-files
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

export const CMS_INDEX = 'https://download.cms.gov/nppes/NPI_Files.html';

/** A file under `tests/fixtures/nppes/`. */
export function nppesFixture(name: string): string {
  return readFileSync(resolve(import.meta.dirname, '../fixtures/nppes', name), 'utf8');
}

/** One archive member. Overrides misstate what the central directory says about it. */
export interface ArchiveMember {
  body: Buffer | string;
  crc?: number;
  /** Deflate level; 0 keeps the body's bytes verbatim inside the compressed data. */
  level?: number;
  name: string;
  sizeBytes?: number;
}

/**
 * A ZIP as CMS writes it: flag bit 3 set, zeros in each local header, and the CRC and sizes in a
 * descriptor after the data as well as in the central directory.
 */
export function zipArchive(members: readonly ArchiveMember[]): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name);
    const body = Buffer.from(member.body);
    const data = deflateRawSync(body, { level: member.level ?? 6 });
    const crc = member.crc ?? crc32(body);
    const sizeBytes = member.sizeBytes ?? body.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(0x0808, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(data.length, 8);
    descriptor.writeUInt32LE(sizeBytes, 12);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(0x0808, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(sizeBytes, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);

    parts.push(local, name, data, descriptor);
    directory.push(entry, name);
    offset += local.length + name.length + data.length + descriptor.length;
  }
  const entries = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(entries.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, entries, end]);
}

/** The monthly report as of December 14, 2026, listing `rows` of NPI and `MM/DD/YYYY`. */
export function monthlyArchive(rows: readonly (readonly [string, string])[]): Buffer {
  const strings = [
    'NPPES Deactivated Records as of Dec 14 2026',
    'NPI',
    'NPPES Deactivation Date',
    ...rows.flat(),
  ];
  const cell = (column: string, row: number, index: number) =>
    `<c r="${column}${row}" t="s"><v>${index}</v></c>`;
  const sheetRows = Array.from({ length: rows.length + 1 }, (_, i) => i + 2).map(
    (row) => `<row r="${row}">${cell('A', row, row * 2 - 3)}${cell('B', row, row * 2 - 2)}</row>`,
  );
  const workbook = zipArchive([
    {
      name: 'xl/sharedStrings.xml',
      body: `<sst count="${strings.length}" uniqueCount="${strings.length}">${strings.map((text) => `<si><t>${text}</t></si>`).join('')}</sst>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      body: `<worksheet><dimension ref="A1:B${rows.length + 2}"/><sheetData><row r="1">${cell('A', 1, 0)}</row>${sheetRows.join('')}</sheetData></worksheet>`,
    },
  ]);
  return zipArchive([{ name: 'NPPES Deactivated NPI Report 20261214.xlsx', body: workbook }]);
}

/** The header row of the December 21–27, 2026 file. */
export const WEEKLY_HEADER = nppesFixture('npidata_pfile_20261221-20261227.csv').split(
  '\n',
)[0] as string;

/** A row under {@link WEEKLY_HEADER} with only the named columns filled. */
export function weeklyRow(npi: string, filled: Record<string, string> = {}): string {
  const columns = WEEKLY_HEADER.slice(1, -1).split('","');
  return `"${columns.map((name) => (name === 'NPI' ? npi : (filled[name] ?? ''))).join('","')}"`;
}

/** The weekly archive for a file stamped `YYYYMMDD-YYYYMMDD`, its reference files included. */
export function weeklyArchive(range: string, csv: string, member?: Partial<ArchiveMember>): Buffer {
  return zipArchive([
    { name: `othername_pfile_${range}.csv`, body: '"NPI"\n' },
    { name: `npidata_pfile_${range}_fileheader.csv`, body: WEEKLY_HEADER },
    { name: `npidata_pfile_${range}.csv`, body: csv, ...member },
    { name: 'NPPES_Data_Dissemination_Readme_v.2.pdf', body: '%PDF-1.7' },
  ]);
}

/** The `n`th NPI from 1000000000 up that carries a valid check digit. */
export function numberedNpi(n: number): string {
  const stem = String(100_000_000 + n);
  // CMS's rule: 24 stands in for the 80840 prefix, and every other digit from the right doubles.
  const sum = [...stem].reduce((total, digit, i) => {
    const value = Number(digit) * (i % 2 === 0 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 24);
  return `${stem}${(10 - (sum % 10)) % 10}`;
}
