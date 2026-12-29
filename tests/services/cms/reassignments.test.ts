/**
 * @fileoverview Tests for reading group affiliations and rosters out of CMS Revalidation
 * Reassignment rows: due dates, enrollments collected across rows, when an enrollment
 * carries its own state and specialty, and the roster cache estimate.
 * @module tests/services/cms/reassignments.test
 */

import { describe, expect, it } from 'vitest';
import {
  assembleRoster,
  collectGroups,
  estimateRosterBytes,
} from '@/services/cms/reassignments.js';
import type { GroupRosterResult, RawCmsReassignmentRow } from '@/services/cms/types.js';

/** NPI 1083346050's December 2026 row under O20200715002977, with `cells` replaced. */
function row(cells: Partial<Record<keyof RawCmsReassignmentRow, string>> = {}) {
  return {
    'Group PAC ID': '4981028503',
    'Group Enrollment ID': 'O20200715002977',
    'Group Legal Business Name': 'Meza Post Acute And Long Term Care Pllc',
    'Group State Code': 'ID',
    'Group Due Date': '07/31/2026',
    'Group Reassignments and Physician Assistants': '26',
    'Record Type': 'Reassignment',
    'Individual Enrollment ID': 'I20250523002229',
    'Individual NPI': '1083346050',
    'Individual First Name': 'Austin',
    'Individual Last Name': 'Brekke',
    'Individual State Code': 'ID',
    'Individual Specialty Description': 'Nurse Practitioner',
    'Individual Due Date': 'TBD',
    'Individual Total Employer Associations': '2',
    ...cells,
  };
}

const enrollmentsOf = (rows: RawCmsReassignmentRow[]) =>
  assembleRoster(rows).clinicians[0]?.individualEnrollments;

describe('revalidation due dates (#83)', () => {
  it.each([
    ['09/30/2023', '2023-09-30'],
    ['01/31/2027', '2027-01-31'],
    [' 02/29/2024 ', '2024-02-29'],
    ['TBD', 'TBD'],
    ['2027-01-31', '2027-01-31'],
    ['1/31/2027', '1/31/2027'],
    ['31/01/2027', '31/01/2027'],
    ['02/30/2026', '02/30/2026'],
    ['01/31/2027 (extended)', '01/31/2027 (extended)'],
    ['', undefined],
    ['   ', undefined],
  ])('reads %j as %j on both sides of a row', (cell, expected) => {
    const due = expected === undefined ? {} : { revalidationDue: expected };

    const individual = row({ 'Individual Due Date': cell });
    expect(enrollmentsOf([individual])).toEqual([{ enrollmentId: 'I20250523002229', ...due }]);
    expect(collectGroups(['1083346050'], [individual]).get('1083346050')).toEqual([
      {
        enrollmentId: 'O20200715002977',
        name: 'Meza Post Acute And Long Term Care Pllc',
        state: 'ID',
        reassignments: 26,
        revalidationDue: '2026-07-31',
        individualEnrollments: [{ enrollmentId: 'I20250523002229', ...due }],
      },
    ]);

    const group = row({ 'Group Due Date': cell });
    expect(assembleRoster([group]).groupEnrollments).toEqual([
      { enrollmentId: 'O20200715002977', state: 'ID', ...due },
    ]);
    expect(collectGroups(['1083346050'], [group]).get('1083346050')).toEqual([
      {
        enrollmentId: 'O20200715002977',
        name: 'Meza Post Acute And Long Term Care Pllc',
        state: 'ID',
        reassignments: 26,
        ...due,
        individualEnrollments: [{ enrollmentId: 'I20250523002229', revalidationDue: 'TBD' }],
      },
    ]);
  });
});

describe("an enrollment's own state and specialty (#72)", () => {
  type Side = [state: string, specialty: string];
  const ID_NP: Side = ['ID', 'Nurse Practitioner'];
  const enrollments = (sides: Side[]) =>
    sides.map(([state, specialty], i) =>
      row({
        'Individual Enrollment ID': `I2025052300000${i + 1}`,
        'Individual State Code': state,
        'Individual Specialty Description': specialty,
      }),
    );

  it.each<[string, Side[], Record<string, string>[]]>([
    ['two alike list neither', [ID_NP, ID_NP], [{}, {}]],
    [
      'a different state lists both values on both',
      [ID_NP, ['WA', 'Nurse Practitioner']],
      [
        { state: 'ID', specialty: 'Nurse Practitioner' },
        { state: 'WA', specialty: 'Nurse Practitioner' },
      ],
    ],
    [
      'a different specialty lists both values on both',
      [ID_NP, ['ID', 'Family Practice']],
      [
        { state: 'ID', specialty: 'Nurse Practitioner' },
        { state: 'ID', specialty: 'Family Practice' },
      ],
    ],
    [
      'a blank state after a value differs from it and is omitted',
      [ID_NP, ['', 'Nurse Practitioner']],
      [{ state: 'ID', specialty: 'Nurse Practitioner' }, { specialty: 'Nurse Practitioner' }],
    ],
    [
      'a blank specialty before a value differs from it and is omitted',
      [['ID', ' '], ID_NP],
      [{ state: 'ID' }, { state: 'ID', specialty: 'Nurse Practitioner' }],
    ],
    [
      'two blank ones are alike',
      [
        ['', ''],
        ['', ''],
      ],
      [{}, {}],
    ],
    [
      'two alike and a third that differs list both values on all three',
      [ID_NP, ID_NP, ['WA', 'Nurse Practitioner']],
      [
        { state: 'ID', specialty: 'Nurse Practitioner' },
        { state: 'ID', specialty: 'Nurse Practitioner' },
        { state: 'WA', specialty: 'Nurse Practitioner' },
      ],
    ],
  ])('%s, on a roster row and on an affiliation', (_, sides, expected) => {
    const listed = expected.map((own, i) => ({
      enrollmentId: `I2025052300000${i + 1}`,
      revalidationDue: 'TBD',
      ...own,
    }));
    const rows = enrollments(sides);
    expect(enrollmentsOf(rows)).toEqual(listed);
    expect(
      collectGroups(['1083346050'], rows).get('1083346050')?.[0]?.individualEnrollments,
    ).toEqual(listed);
  });
});

describe('enrollments collected across rows (#72, #83)', () => {
  const underWa = {
    'Group Enrollment ID': 'O20230324002606',
    'Group State Code': 'WA',
    'Group Due Date': 'TBD',
  };

  it('lists a row CMS returned twice once, and counts both in rawRowCount', () => {
    const roster = assembleRoster([row(), row(underWa), row(), row(underWa)]);
    expect(roster.rawRowCount).toBe(4);
    expect(roster.clinicians[0]?.individualEnrollments).toEqual([
      {
        enrollmentId: 'I20250523002229',
        revalidationDue: 'TBD',
        groupEnrollmentIds: ['O20200715002977', 'O20230324002606'],
      },
    ]);
  });

  it('collects the enrollments of one NPI from rows its name spelling sorts apart', () => {
    const roster = assembleRoster([
      row({ 'Individual Last Name': 'Zimmer', 'Individual Enrollment ID': 'I20250101000002' }),
      row({ 'Individual NPI': '1770370314', 'Individual Last Name': 'Moss' }),
      row(),
    ]);
    expect(
      roster.clinicians.map((c) => [
        c.npi,
        c.name,
        c.individualEnrollments?.map((e) => e.enrollmentId),
      ]),
    ).toEqual([
      ['1083346050', 'Austin Brekke', ['I20250523002229', 'I20250101000002']],
      ['1770370314', 'Austin Moss', ['I20250523002229']],
    ]);
  });

  it('omits the list when no row carries an Individual Enrollment ID, and never lends an ID-less row its neighbor’s state', () => {
    const noId = row({ 'Individual Enrollment ID': ' ' });
    expect(assembleRoster([noId]).clinicians).toEqual([
      { npi: '1083346050', name: 'Austin Brekke', specialty: 'Nurse Practitioner', state: 'ID' },
    ]);
    expect(collectGroups(['1083346050'], [noId]).get('1083346050')?.[0]).not.toHaveProperty(
      'individualEnrollments',
    );
    // The ID-less ID row sorts first and supplies the row's state; the listed one is in WA.
    const [clinician] = assembleRoster([
      noId,
      row({ 'Individual Enrollment ID': 'I20220824000157', 'Individual State Code': 'WA' }),
    ]).clinicians;
    expect(clinician?.state).toBe('ID');
    expect(clinician?.individualEnrollments).toEqual([
      {
        enrollmentId: 'I20220824000157',
        revalidationDue: 'TBD',
        state: 'WA',
        specialty: 'Nurse Practitioner',
      },
    ]);
  });

  it('lists group enrollments by ID, one whose only row names no clinician included', () => {
    const roster = assembleRoster([
      row({ ...underWa, 'Individual NPI': '' }),
      row({ 'Group Due Date': '' }),
    ]);
    expect(roster.groupEnrollments).toEqual([
      { enrollmentId: 'O20200715002977', state: 'ID' },
      { enrollmentId: 'O20230324002606', state: 'WA', revalidationDue: 'TBD' },
    ]);
    expect(roster.clinicians).toHaveLength(1);
    expect(roster.rawRowCount).toBe(1);
    expect(assembleRoster([])).toEqual({ clinicians: [], groupEnrollments: [], rawRowCount: 0 });
  });

  it('keeps affiliations in row order per requested NPI, with [] for one that has no rows', () => {
    const groups = collectGroups(
      ['1083346050', '1497711311'],
      [
        row(underWa),
        row(),
        row({ 'Individual NPI': '1770370314' }),
        row({ 'Individual Enrollment ID': 'I20250101000002', 'Group Legal Business Name': '' }),
      ],
    );
    expect([...groups.keys()]).toEqual(['1083346050', '1497711311']);
    expect(groups.get('1497711311')).toEqual([]);
    expect(
      groups
        .get('1083346050')
        ?.map((g) => [g.enrollmentId, g.individualEnrollments?.map((e) => e.enrollmentId)]),
    ).toEqual([
      ['O20230324002606', ['I20250523002229']],
      ['O20200715002977', ['I20250523002229', 'I20250101000002']],
    ]);
  });
});

describe('estimateRosterBytes (#72, #83)', () => {
  const MIB = 2 ** 20;
  const rosterOf = (rows: RawCmsReassignmentRow[]): GroupRosterResult => ({
    kind: 'roster',
    additionalEnrollments: [],
    cmsReleases: {},
    enrollmentCount: 1,
    ...assembleRoster(rows),
  });

  it('counts an NPI an enrollment is listed under, and the additional enrollments', () => {
    const plain = rosterOf([row()]);
    const listed: GroupRosterResult = {
      ...(plain as Extract<GroupRosterResult, { kind: 'roster' }>),
      ...assembleRoster([row()], new Map([['O20200715002977', '1922074434']])),
      additionalEnrollments: [{ enrollmentId: 'O20200715002977', listedUnderNpi: '1922074434' }],
    };
    // The NPI on the group enrollment, then an object, a slot for it, and both strings.
    expect(estimateRosterBytes(listed) - estimateRosterBytes(plain)).toBeGreaterThanOrEqual(
      2 * 10 + (32 + 8 + 2 * 15 + 2 * 10),
    );
  });

  it.each<[string, Partial<Record<keyof RawCmsReassignmentRow, string>>]>([
    ['individual enrollment ID', { 'Individual Enrollment ID': `I${'9'.repeat(1014)}` }],
    ['individual due date', { 'Individual Due Date': 'd'.repeat(1003) }],
    ['group due date', { 'Group Due Date': 'd'.repeat(1010) }],
  ])('counts 1,000 more characters of %s at two bytes each or more', (_, cells) => {
    const added =
      estimateRosterBytes(rosterOf([row(cells)])) - estimateRosterBytes(rosterOf([row()]));
    expect(added).toBeGreaterThanOrEqual(2000);
  });

  it('counts each enrollment, its own state and specialty, and its group enrollment IDs', () => {
    const second = { 'Individual Enrollment ID': 'I20220824000157' };
    const base = estimateRosterBytes(rosterOf([row()]));
    const alike = estimateRosterBytes(rosterOf([row(), row(second)]));
    const differing = estimateRosterBytes(
      rosterOf([row(), row({ ...second, 'Individual State Code': 'WA' })]),
    );
    const spanning = estimateRosterBytes(
      rosterOf([row(), row({ ...second, 'Group Enrollment ID': 'O20230324002606' })]),
    );
    // An object, a slot for it, and two strings; then "ID"/"WA" and two specialties; then two arrays of one ID.
    expect(alike - base).toBeGreaterThanOrEqual(64 + 8 + 2 * 15 + 2 * 3);
    expect(differing - alike).toBeGreaterThanOrEqual(2 * 2 * (2 + 18));
    expect(spanning - alike).toBeGreaterThanOrEqual(2 * (32 + 8 + 2 * 15));
  });

  /**
   * The largest December 2026 roster (organization NPI 1073606299, 21,146 clinicians) holds
   * 6.6 MiB on V8 and 5.7 MiB on JSC, and the roster cache takes at most 16 MiB.
   */
  it('stays between the heap the largest live roster holds and the cache budget', () => {
    const rows = Array.from({ length: 21_146 }, (_, i) =>
      row({
        'Individual NPI': String(1_000_000_000 + i),
        'Individual Enrollment ID': `I20250101${String(i).padStart(6, '0')}`,
        'Individual First Name': 'Katherine',
        'Individual Last Name': `Last${i}`,
      }),
    );
    const bytes = estimateRosterBytes(rosterOf(rows));
    expect(bytes).toBeGreaterThan(6.7 * MIB);
    expect(bytes).toBeLessThan(16 * MIB);
  });
});
