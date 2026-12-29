/**
 * @fileoverview Read the two shared-string columns of the monthly CMS V.2 workbook.
 * @module services/nppes/deactivation-workbook
 */
import { setImmediate } from 'node:timers/promises';
import { hasValidNpiCheckDigit } from '@/mcp-server/npi-check-digit.js';
import { isoDate, isoDateFromCell } from '@/utils/iso-date.js';
import type { MonthlyReport } from './deactivation-evidence.js';
import { findZipMember, inflateZipMember } from './zip-member.js';

const stringsPath = 'xl/sharedStrings.xml';
const sheetPath = 'xl/worksheets/sheet1.xml';

/** Strings or rows read between turns of the event loop, a few milliseconds of work. */
const ITEMS_PER_TURN = 4096;

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Unexpected CMS deactivation report format.');
}

async function readText(
  archive: Buffer,
  name: string,
  limitBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  for await (const chunk of inflateZipMember(findZipMember(archive, name, limitBytes), signal)) {
    text += decoder.decode(chunk, { stream: true });
  }
  return (text + decoder.decode()).trim();
}

/** A snapshot is usable only if every row and the worksheet's counts agree. */
export async function parseDeactivationReport(
  archive: Buffer,
  stamp: string,
  signal: AbortSignal,
): Promise<MonthlyReport> {
  const name = `NPPES Deactivated NPI Report 20${stamp.slice(4)}${stamp.slice(0, 4)}.xlsx`;
  const chunks: Buffer[] = [];
  for await (const chunk of inflateZipMember(findZipMember(archive, name, 16 << 20), signal)) {
    chunks.push(chunk);
  }
  const workbook = Buffer.concat(chunks);
  const sst = await readText(workbook, stringsPath, 24 << 20, signal);
  const header = /^(?:<\?xml[^>]*>\s*)?<sst count="(\d+)" uniqueCount="(\d+)"[^>]*>/.exec(sst);
  check(header && sst.endsWith('</sst>'));
  const values: string[] = [];
  const string = /<si><t>([^<]{1,80})<\/t><\/si>/y;
  string.lastIndex = header[0].length;
  while (string.lastIndex < sst.length - 6) {
    if (values.length % ITEMS_PER_TURN === 0) await setImmediate(undefined, { signal });
    const match = string.exec(sst);
    check(match?.[1] && values.length < 1_048_576);
    values.push(match[1]);
  }
  check(values.length === Number(header[2]));

  const sheet = await readText(workbook, sheetPath, 96 << 20, signal);
  const dimension = /<dimension ref="A1:B(\d+)"\/>/.exec(sheet);
  const start = sheet.indexOf('<sheetData>');
  check(dimension && start > 0 && sheet.endsWith('</worksheet>'));
  const last = Number(dimension[1]);
  check(last >= 3 && last <= 1_048_576 && last * 2 - 1 === Number(header[1]));

  // Sticky patterns consume every byte of the table. A skipped row would turn a match into a miss.
  const row = /<row r="(\d+)"[^>]*>/y;
  const cell = /<c r="([AB]\d+)" t="s"(?: s="\d+")?><v>(\d+)<\/v><\/c>/y;
  let cursor = start + '<sheetData>'.length;
  function read(address: string) {
    cell.lastIndex = cursor;
    const match = cell.exec(sheet);
    check(match && match[1] === address);
    cursor = cell.lastIndex;
    const value = values[Number(match[2])];
    check(value);
    return value;
  }
  const dates = new Map<string, string>();
  const parsedDates = new Map<string, string>();
  let asOf = '';
  for (let n = 1; n <= last; n++) {
    if (n % ITEMS_PER_TURN === 0) await setImmediate(undefined, { signal });
    row.lastIndex = cursor;
    const match = row.exec(sheet);
    check(match && Number(match[1]) === n);
    cursor = row.lastIndex;
    const a = read(`A${n}`);
    if (n === 1) {
      const title = /^NPPES Deactivated Records as of ([A-Z][a-z]{2}) +(\d{1,2}) (\d{4})$/.exec(a);
      check(title?.[1] && title[2] && title[3]);
      const month =
        'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ').indexOf(title[1]) + 1;
      asOf = isoDate(title[3], String(month), title[2]) ?? '';
      check(asOf);
    } else {
      const b = read(`B${n}`);
      if (n === 2) check(a === 'NPI' && b === 'NPPES Deactivation Date');
      else {
        check(/^\d{10}$/.test(a) && hasValidNpiCheckDigit(a) && !dates.has(a));
        let on = parsedDates.get(b);
        if (!on) {
          on = isoDateFromCell(b);
          check(on && on <= asOf);
          parsedDates.set(b, on);
        }
        dates.set(a, on);
      }
    }
    check(sheet.startsWith('</row>', cursor));
    cursor += 6;
  }
  check(sheet.startsWith('</sheetData>', cursor));
  return { asOf, dates };
}
