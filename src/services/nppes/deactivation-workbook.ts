/**
 * @fileoverview Read the two shared-string columns of the monthly CMS V.2 workbook.
 * @module services/nppes/deactivation-workbook
 */
import { setImmediate } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import { hasValidNpiCheckDigit } from '@/mcp-server/npi-check-digit.js';

const stringsPath = 'xl/sharedStrings.xml';
const sheetPath = 'xl/worksheets/sheet1.xml';

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Unexpected CMS deactivation report format.');
}

/** Extract only the named members, with bounds on both ZIP layers before inflation. */
function extract(bytes: Uint8Array, members: Map<string, number>) {
  const sizes = new Map<string, number>();
  let count = 0;
  const files = unzipSync(bytes, {
    filter({ name, originalSize, compression, size }) {
      check(
        ++count <= 64 &&
          !name.startsWith('/') &&
          !name.includes('\\') &&
          !name.split('/').includes('..'),
      );
      const limit = members.get(name);
      if (!limit) return false;
      check(
        !sizes.has(name) &&
          originalSize > 0 &&
          originalSize <= limit &&
          (compression !== 0 || size === originalSize),
      );
      sizes.set(name, originalSize);
      return true;
    },
  });
  return (name: string) => {
    const file = files[name];
    check(file && file.length === sizes.get(name));
    return file;
  };
}

function date(year: string, month: number, day: string) {
  const iso = [year, String(month).padStart(2, '0'), day.padStart(2, '0')].join('-');
  const parsed = Date.parse(iso);
  check(Number.isFinite(parsed) && new Date(parsed).toISOString().startsWith(iso));
  return iso;
}

/** A snapshot is usable only if every row and the worksheet's counts agree. */
export async function parseDeactivationReport(
  bytes: Uint8Array,
  stamp: string,
  signal: AbortSignal,
) {
  const workbook = `NPPES Deactivated NPI Report 20${stamp.slice(4)}${stamp.slice(0, 4)}.xlsx`;
  const outer = extract(bytes, new Map([[workbook, 16 << 20]]));
  const inner = extract(
    outer(workbook),
    new Map([
      [stringsPath, 24 << 20],
      [sheetPath, 96 << 20],
    ]),
  );
  await setImmediate(undefined, { signal });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const sst = decoder.decode(inner(stringsPath)).trim();
  const header = /^(?:<\?xml[^>]*>\s*)?<sst count="(\d+)" uniqueCount="(\d+)"[^>]*>/.exec(sst);
  check(header && sst.endsWith('</sst>'));
  const values: string[] = [];
  const string = /<si><t>([^<]{1,80})<\/t><\/si>/y;
  string.lastIndex = header[0].length;
  while (string.lastIndex < sst.length - 6) {
    const match = string.exec(sst);
    check(match?.[1] && values.length < 1_048_576);
    values.push(match[1]);
  }
  check(values.length === Number(header[2]));

  const sheet = decoder.decode(inner(sheetPath)).trim();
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
    if (n % 16384 === 0) await setImmediate(undefined, { signal });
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
      asOf = date(title[3], month, title[2]);
    } else {
      const b = read(`B${n}`);
      if (n === 2) check(a === 'NPI' && b === 'NPPES Deactivation Date');
      else {
        check(/^\d{10}$/.test(a) && hasValidNpiCheckDigit(a) && !dates.has(a));
        let on = parsedDates.get(b);
        if (!on) {
          check(/^\d\d\/\d\d\/\d{4}$/.test(b));
          on = date(b.slice(6), Number(b.slice(0, 2)), b.slice(3, 5));
          check(on <= asOf);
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
