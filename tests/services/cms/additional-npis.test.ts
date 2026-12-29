/**
 * @fileoverview Tests for the companion files of additional NPIs: finding one among a dataset's
 * resource entries, reading its rows, and looking NPIs up in it.
 * @module tests/services/cms/additional-npis.test
 */

import { describe, expect, it } from 'vitest';
import {
  enrollmentsListing,
  findCompanionFile,
  parseAdditionalNpis,
} from '@/services/cms/additional-npis.js';
import { companionCsv } from '../../helpers/cms-additional-npis.js';

const BASE_URL = 'https://data.cms.gov/data-api/v1';
const CSV_URL =
  'https://data.cms.gov/sites/default/files/2026-09/PPEF_Additional_NPIs_2026.09.29.csv';

const MAIN = {
  name: 'Medicare FFS Public Provider Enrollment Q4 2026',
  fileSize: 325955435,
  downloadURL: 'https://data.cms.gov/sites/default/files/2026-09/PPEF_Enrollment_Extract.csv',
};

const parse = (csv: string) => parseAdditionalNpis(Buffer.from(csv));

describe('findCompanionFile (#71)', () => {
  it.each([
    'Additional NPIs Sub-File Q1 2026',
    'Additional NPIs Sub-File Q4 2026',
    'Additional NPIs of Revoked Providers & Suppliers Q3 2026',
    ' Additional NPIs Sub-File Q3 2026',
    'Additional  NPIs Sub-File Q4 2026',
    'ADDITIONAL NPIS SUB-FILE Q4 2026',
  ])('finds %j wherever it is listed', (name) => {
    const entry = { name, fileSize: 3613583, downloadURL: CSV_URL };
    const expected = { sizeBytes: 3613583, url: CSV_URL };
    expect(findCompanionFile([MAIN, entry], BASE_URL)).toEqual(expected);
    expect(findCompanionFile([entry, MAIN], BASE_URL)).toEqual(expected);
  });

  it('resolves a site-relative URL and leaves out a size CMS does not give', () => {
    const entry = {
      name: 'Additional NPIs Sub-File Q4 2026',
      downloadURL: '/sites/default/files/2026-09/PPEF_Additional_NPIs_2026.09.29.csv',
    };
    expect(findCompanionFile([MAIN, entry], BASE_URL)).toEqual({ url: CSV_URL });
  });

  it.each<[string, unknown[]]>([
    ['no entries', []],
    ['only other files', [MAIN, { name: 'Reassignment Sub-File Q4 2026', downloadURL: CSV_URL }]],
    [
      'a document about the file',
      [{ name: 'Additional NPIs Sub-File Data Dictionary', downloadURL: `${CSV_URL}.pdf` }],
    ],
    ['an entry without a URL', [{ name: 'Additional NPIs Sub-File Q4 2026' }]],
    [
      'an unusable URL',
      [{ name: 'Additional NPIs Sub-File Q4 2026', downloadURL: 'https://:0/a.csv' }],
    ],
    ['entries that are not objects', [null, 'Additional NPIs', 7, ['Additional NPIs']]],
  ])('finds nothing in %s', (_, entries) => {
    expect(findCompanionFile(entries, BASE_URL)).toBeUndefined();
  });
});

describe('parseAdditionalNpis and enrollmentsListing (#71)', () => {
  it('reads both recorded files and finds each enrollment an NPI is listed on, in file order', () => {
    const enrollments = parseAdditionalNpis(Buffer.from(companionCsv('enrollments')));
    expect(enrollments.npis).toHaveLength(10);
    expect(enrollments.enrollmentIds).toHaveLength(10);
    expect(
      enrollmentsListing(enrollments, ['1114453883', '1003001066', '1891701637', '1922062512']),
    ).toEqual(
      new Map([
        ['1114453883', ['O20031104000408', 'O20181001002845', 'O20181105001369']],
        ['1003001066', ['O20040730000639']],
        ['1922062512', ['I20031118001113']],
      ]),
    );

    const revocations = parseAdditionalNpis(Buffer.from(companionCsv('revocations')));
    expect(revocations.npis).toHaveLength(94);
    expect(revocations.enrollmentIds).toHaveLength(61);
    expect(enrollmentsListing(revocations, ['1548247018'])).toEqual(
      new Map([['1548247018', ['O20031103000265']]]),
    );
  });

  it('lists an enrollment once when its row is repeated, and each NPI of a shared enrollment', () => {
    const file = parse(
      'ENRLMT_ID,NPI\nO1,1000000001\nO1,1000000002\nO2,1000000001\nO1,1000000001\n',
    );
    expect(enrollmentsListing(file, ['1000000001', '1000000002'])).toEqual(
      new Map([
        ['1000000001', ['O1', 'O2']],
        ['1000000002', ['O1']],
      ]),
    );
  });

  it.each([
    ['LF line breaks', 'ENRLMT_ID,NPI\nO20031103000265,1548247018\n'],
    ['no line break at the end', 'ENRLMT_ID,NPI\r\nO20031103000265,1548247018'],
    ['a byte order mark', '\uFEFFENRLMT_ID,NPI\r\nO20031103000265,1548247018\r\n'],
    ['blank lines', 'ENRLMT_ID,NPI\r\n\r\nO20031103000265,1548247018\r\n\r\n'],
    ['padded cells', 'ENRLMT_ID , NPI\r\n O20031103000265 , 1548247018 \r\n'],
    ['an added column', 'ENRLMT_ID,NPI,NPI_TYPE\r\nO20031103000265,1548247018,2\r\n'],
    ['moved columns', 'NPI,ENRLMT_ID\r\n1548247018,O20031103000265\r\n'],
  ])('reads a file with %s', (_, csv) => {
    expect(enrollmentsListing(parse(csv), ['1548247018'])).toEqual(
      new Map([['1548247018', ['O20031103000265']]]),
    );
  });

  it.each([
    ['is empty', '', 'no rows'],
    ['has only its header', 'ENRLMT_ID,NPI\r\n', 'no rows'],
    ['is an HTML page', '<!DOCTYPE html>\n<html><body>Down</body></html>', 'no ENRLMT_ID or NPI'],
    ['renames a column', 'ENRLMT_ID,NPI_NUM\r\nO1,1548247018\r\n', 'no ENRLMT_ID or NPI'],
    ['is cut inside an NPI', 'ENRLMT_ID,NPI\r\nO1,1548247018\r\nO2,15482', 'no 10-digit NPI'],
    ['is cut inside an ID', 'ENRLMT_ID,NPI\r\nO1,1548247018\r\nO2003', 'has 1 cells, not 2'],
    ['has a row without an ID', 'ENRLMT_ID,NPI\r\n,1548247018\r\n', 'no enrollment ID'],
    ['has markup for an ID', 'ENRLMT_ID,NPI\r\n[O1](x),1548247018\r\n', 'no enrollment ID'],
    ['has a row with a cell too many', 'ENRLMT_ID,NPI\r\nO1,1548247018,2\r\n', '3 cells, not 2'],
  ])('refuses a file that %s', (_, csv, message) => {
    expect(() => parse(csv)).toThrow(message);
  });
});
