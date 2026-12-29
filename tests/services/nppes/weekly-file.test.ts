/**
 * @fileoverview Exercise the weekly V.2 CSV reader on rows captured from CMS and on malformed files.
 * @module tests/services/nppes/weekly-file.test
 */
import { describe, expect, it } from 'vitest';
import { parseWeeklyFile, type WeeklyUpdate } from '@/services/nppes/weekly-file.js';
import {
  type ArchiveMember,
  nppesFixture,
  numberedNpi,
  WEEKLY_HEADER,
  weeklyArchive,
  weeklyRow,
} from '../../helpers/cms-files.js';

const RANGE = '20261221-20261227';
const WEEK = {
  from: '2026-12-21',
  name: 'NPPES_Data_Dissemination_122126_122726_Weekly_V2.zip',
  through: '2026-12-27',
};
const signal = new AbortController().signal;

const parse = (csv: string, member?: Partial<ArchiveMember>) =>
  parseWeeklyFile(weeklyArchive(RANGE, csv, member), WEEK, signal);
const file = (...rows: string[]) => `${[WEEKLY_HEADER, ...rows].join('\n')}\n`;
const plain = ({ active, deactivated }: WeeklyUpdate) => ({
  active: [...active],
  deactivated: [...deactivated],
});

const DEACTIVATED = weeklyRow('1821795782', { 'NPI Deactivation Date': '12/21/2026' });
const ACTIVE = weeklyRow('1033923198', { 'Entity Type Code': '1' });

describe('weekly file reader (#81)', () => {
  it('reads captured rows: deactivated ones dated, reactivated ones active', async () => {
    const earlier = await parseWeeklyFile(
      weeklyArchive('20261214-20261220', nppesFixture('npidata_pfile_20261214-20261220.csv')),
      { from: '2026-12-14', name: 'n/a', through: '2026-12-20' },
      signal,
    );
    expect(plain(earlier)).toEqual({
      // 1588497796 carries both dates, and an address with a quoted comma.
      active: [1588497796, 1790852820],
      deactivated: [
        [1659123131, '2026-12-14'],
        [1285439166, '2026-12-15'],
        [1427985977, '2026-12-14'],
        [1083046072, '2026-12-14'],
      ],
    });
    expect(plain(await parse(nppesFixture(`npidata_pfile_${RANGE}.csv`)))).toEqual({
      active: [1427985977, 1902770613, 1033923198],
      deactivated: [
        [1821795782, '2026-12-21'],
        [1982834875, '2026-12-21'],
        [1790852820, '2026-12-23'],
      ],
    });
  });

  it('reads every row of a file that spans many chunks', async () => {
    const npis = Array.from({ length: 1500 }, (_, i) => numberedNpi(i));
    const rows = npis.map((npi, i) =>
      weeklyRow(
        npi,
        i % 3 === 0
          ? { 'NPI Deactivation Date': '12/22/2026' }
          : {
              'Entity Type Code': '2',
              // Uneven rows put the chunk boundary somewhere different in each line.
              'Provider First Line Business Practice Location Address': 'A, B'.repeat(i % 41),
            },
      ),
    );
    const update = await parse(file(...rows));
    expect(update.deactivated.size).toBe(500);
    expect(new Set(update.deactivated.values())).toEqual(new Set(['2026-12-22']));
    expect([...update.active]).toEqual(npis.filter((_, i) => i % 3 !== 0).map(Number));
  });

  it('finds the deactivation date by its column name', async () => {
    const names = WEEKLY_HEADER.slice(1, -1).split('","');
    const move = (line: string) => {
      const cells = line.slice(1, -1).split('","');
      const [moved] = cells.splice(names.indexOf('NPI Deactivation Date'), 1);
      return `"${[...cells, moved].join('","')}"`;
    };
    const update = await parse(`${[WEEKLY_HEADER, DEACTIVATED, ACTIVE].map(move).join('\n')}\n`);
    expect(plain(update)).toEqual({
      active: [1033923198],
      deactivated: [[1821795782, '2026-12-21']],
    });
  });

  it.each([
    ['CRLF line ends', file(DEACTIVATED, ACTIVE).replaceAll('\n', '\r\n')],
    ['no final line end', file(DEACTIVATED, ACTIVE).trimEnd()],
    ['agreeing repeats of a row', file(DEACTIVATED, ACTIVE, ACTIVE, DEACTIVATED)],
  ])('reads a file with %s', async (_, csv) => {
    expect(plain(await parse(csv))).toEqual({
      active: [1033923198],
      deactivated: [[1821795782, '2026-12-21']],
    });
  });

  const withDate = (date: string) => weeklyRow('1821795782', { 'NPI Deactivation Date': date });
  it.each([
    [
      'another week inside',
      file(ACTIVE),
      { name: 'npidata_pfile_20261214-20261220.csv' },
      /no member npidata_pfile_20261221-20261227\.csv/,
    ],
    ['no deactivation column', file(ACTIVE).replace('NPI Deactivation Date', 'X'), {}, /no NPI De/],
    ['no reactivation column', file(ACTIVE).replace('NPI Reactivation Date', 'X'), {}, /no NPI Re/],
    ['no entity type column', file(ACTIVE).replace('Entity Type Code', 'X'), {}, /first two/],
    ['an unquoted header', file(ACTIVE).replaceAll('"', ''), {}, /unquoted/],
    ['no rows', file().trimEnd(), {}, /no rows/],
    ['an unquoted NPI', file(ACTIVE.replace('"1033923198"', '1033923198')), {}, /row opens/],
    ['an unknown entity type', file(ACTIVE.replace(',"1",', ',"3",')), {}, /row opens/],
    ['a blank line between rows', file(ACTIVE, '', DEACTIVATED), {}, /row opens/],
    ['a broken row', file(ACTIVE.replace('","', '","\n","')), {}, /row opens|unquoted/],
    ['a bad check digit', file(ACTIVE.replace('1033923198', '1033923199')), {}, /check digit/],
    ['a short deactivated row', file(DEACTIVATED.slice(0, -3)), {}, /329 cells, not 330/],
    ['a long deactivated row', file(`${DEACTIVATED},""`), {}, /331 cells, not 330/],
    ['an impossible date', file(withDate('02/30/2026')), {}, /date is invalid/],
    ['a date in another form', file(withDate('2026-12-21')), {}, /date is invalid/],
    ['a date after the file ends', file(withDate('12/28/2026')), {}, /after the file ends/],
    ['a deactivated row without its date', file(weeklyRow('1821795782')), {}, /date is invalid/],
    [
      'a row with both dates and no entity type',
      file(
        weeklyRow('1821795782', {
          'NPI Deactivation Date': '12/21/2026',
          'NPI Reactivation Date': '12/22/2026',
        }),
      ),
      {},
      /fills more/,
    ],
    [
      'an NPI both active and deactivated',
      file(weeklyRow('1821795782', { 'Entity Type Code': '1' }), DEACTIVATED),
      {},
      /both active and deactivated/,
    ],
    [
      'an NPI both deactivated and active',
      file(DEACTIVATED, weeklyRow('1821795782', { 'Entity Type Code': '1' })),
      {},
      /both active and deactivated/,
    ],
    ['two dates for an NPI', file(DEACTIVATED, withDate('12/22/2026')), {}, /two deactivation/],
    ['a CRC mismatch', file(ACTIVE), { crc: 7 }, /size or CRC/],
    ['more than 256 MiB inflated', file(ACTIVE), { sizeBytes: (256 << 20) + 1 }, /declares 2684/],
    ['an endless line', `${WEEKLY_HEADER}\n${'x'.repeat(400_000)}`, {}, /a line runs past/],
  ] as const)('rejects the whole file on %s', async (_, csv, member, message) => {
    await expect(parse(csv, member)).rejects.toThrow(message);
  });

  it('stops reading when its signal aborts', async () => {
    const reason = new DOMException('Caller cancelled', 'AbortError');
    const archive = weeklyArchive(RANGE, file(ACTIVE));
    await expect(parseWeeklyFile(archive, WEEK, AbortSignal.abort(reason))).rejects.toBe(reason);
  });
});
