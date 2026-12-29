/**
 * @fileoverview Group affiliations and group rosters read out of CMS Revalidation
 * Reassignment rows. A row joins one individual enrollment to one group enrollment, and each
 * side carries its own state and due date, so a clinician or an enrollment recurs across rows
 * and is collected from all of them.
 * @module services/cms/reassignments
 */

import { isoDateFromCell } from '@/utils/iso-date.js';
import { trimmed } from './cell-text.js';
import type {
  GroupClinician,
  GroupEnrollment,
  GroupPractice,
  GroupRosterResult,
  IndividualEnrollment,
  RawCmsReassignmentRow,
} from './types.js';

type Roster = Extract<GroupRosterResult, { kind: 'roster' }>;

/** One individual enrollment while its rows are collected. The release never varies these between rows. */
interface SeenEnrollment {
  groupEnrollmentIds: Set<string>;
  revalidationDue: string | undefined;
  specialty: string | undefined;
  state: string | undefined;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  const t = trimmed(value);
  if (!t || !/^\d+$/.test(t)) return undefined;
  const parsed = Number.parseInt(t, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A due date cell: `MM/DD/YYYY` as `YYYY-MM-DD`, and any other text (`TBD`) as CMS wrote it. */
function revalidationDate(value: unknown): string | undefined {
  const text = trimmed(value);
  return text === undefined ? undefined : (isoDateFromCell(text) ?? text);
}

function groupEnrollmentOf(enrollmentId: string, row: RawCmsReassignmentRow): GroupEnrollment {
  const state = trimmed(row['Group State Code']);
  const revalidationDue = revalidationDate(row['Group Due Date']);
  return {
    enrollmentId,
    ...(state !== undefined ? { state } : {}),
    ...(revalidationDue !== undefined ? { revalidationDue } : {}),
  };
}

/** Collect the individual side of `row`. A row without an Individual Enrollment ID names no enrollment. */
function addEnrollment(
  seen: Map<string, SeenEnrollment>,
  groupEnrollmentId: string,
  row: RawCmsReassignmentRow,
): void {
  const enrollmentId = trimmed(row['Individual Enrollment ID']);
  if (enrollmentId === undefined) return;
  const known = seen.get(enrollmentId);
  if (known) {
    known.groupEnrollmentIds.add(groupEnrollmentId);
    return;
  }
  seen.set(enrollmentId, {
    groupEnrollmentIds: new Set([groupEnrollmentId]),
    revalidationDue: revalidationDate(row['Individual Due Date']),
    specialty: trimmed(row['Individual Specialty Description']),
    state: trimmed(row['Individual State Code']),
  });
}

/**
 * The collected enrollments as an `individualEnrollments` field. Each carries its state and
 * specialty when any differs from `shared`, the values a reader takes to hold for all of them;
 * a blank differs from a value. Absent when no row named an enrollment.
 */
function listEnrollments(
  seen: ReadonlyMap<string, SeenEnrollment>,
  shared: Pick<SeenEnrollment, 'specialty' | 'state'> | undefined,
  spansGroupEnrollments: boolean,
): { individualEnrollments?: IndividualEnrollment[] } {
  const enrollments = [...seen];
  if (enrollments.length === 0) return {};
  const differ = enrollments.some(
    ([, e]) => e.state !== shared?.state || e.specialty !== shared?.specialty,
  );
  return {
    individualEnrollments: enrollments.map(([enrollmentId, e]) => ({
      enrollmentId,
      ...(e.revalidationDue !== undefined ? { revalidationDue: e.revalidationDue } : {}),
      ...(differ && e.state !== undefined ? { state: e.state } : {}),
      ...(differ && e.specialty !== undefined ? { specialty: e.specialty } : {}),
      ...(spansGroupEnrollments ? { groupEnrollmentIds: [...e.groupEnrollmentIds] } : {}),
    })),
  };
}

/**
 * Each clinician's group affiliations, one per Group Enrollment ID in row order, without the
 * organization NPI these rows don't carry. An NPI with no row gets `[]`.
 */
export function collectGroups(
  individualNpis: readonly string[],
  rows: readonly RawCmsReassignmentRow[],
): Map<string, GroupPractice[]> {
  interface Affiliation {
    enrollments: Map<string, SeenEnrollment>;
    group: GroupPractice;
  }
  const byNpi = new Map(individualNpis.map((npi) => [npi, new Map<string, Affiliation>()]));
  for (const row of rows) {
    const affiliations = byNpi.get(trimmed(row['Individual NPI']) ?? '');
    const groupEnrollmentId = trimmed(row['Group Enrollment ID']);
    if (!affiliations || !groupEnrollmentId) continue;
    let affiliation = affiliations.get(groupEnrollmentId);
    if (!affiliation) {
      const name = trimmed(row['Group Legal Business Name']);
      if (!name) continue;
      const reassignments = parseNonNegativeInt(
        row['Group Reassignments and Physician Assistants'],
      );
      affiliation = {
        enrollments: new Map(),
        group: {
          ...groupEnrollmentOf(groupEnrollmentId, row),
          name,
          ...(reassignments !== undefined ? { reassignments } : {}),
        },
      };
      affiliations.set(groupEnrollmentId, affiliation);
    }
    addEnrollment(affiliation.enrollments, groupEnrollmentId, row);
  }

  return new Map(
    Array.from(byNpi, ([npi, affiliations]) => [
      npi,
      [...affiliations.values()].map(({ enrollments, group }) => {
        const [first] = enrollments.values();
        return { ...group, ...listEnrollments(enrollments, first, false) };
      }),
    ]),
  );
}

/**
 * One organization's roster: a clinician per Individual NPI, sorted by name, NPI, then
 * enrollment IDs, so the first row supplies the clinician's own state and specialty.
 * `rawRowCount` counts the rows that name a clinician. `listedUnderNpiById` holds the NPI CMS
 * prints for each group enrollment that lists the organization's as an additional one.
 */
export function assembleRoster(
  rows: readonly RawCmsReassignmentRow[],
  listedUnderNpiById: ReadonlyMap<string, string> = new Map(),
): Pick<Roster, 'clinicians' | 'groupEnrollments' | 'rawRowCount'> {
  interface SortableRow {
    firstName: string;
    firstUpper: string;
    groupEnrollmentId: string;
    individualEnrollmentId: string;
    lastName: string;
    lastUpper: string;
    npi: string;
    row: RawCmsReassignmentRow;
  }

  const groupEnrollments = new Map<string, GroupEnrollment>();
  const sortable: SortableRow[] = [];
  for (const row of rows) {
    const groupEnrollmentId = trimmed(row['Group Enrollment ID']);
    if (groupEnrollmentId === undefined) continue;
    if (!groupEnrollments.has(groupEnrollmentId)) {
      const listedUnderNpi = listedUnderNpiById.get(groupEnrollmentId);
      groupEnrollments.set(groupEnrollmentId, {
        ...groupEnrollmentOf(groupEnrollmentId, row),
        ...(listedUnderNpi !== undefined ? { listedUnderNpi } : {}),
      });
    }
    const npi = trimmed(row['Individual NPI']);
    if (!npi) continue;
    const firstName = trimmed(row['Individual First Name']) ?? '';
    const lastName = trimmed(row['Individual Last Name']) ?? '';
    sortable.push({
      npi,
      firstName,
      lastName,
      firstUpper: firstName.toUpperCase(),
      lastUpper: lastName.toUpperCase(),
      groupEnrollmentId,
      individualEnrollmentId: trimmed(row['Individual Enrollment ID']) ?? '',
      row,
    });
  }
  sortable.sort(
    (a, b) =>
      compareAscii(a.lastUpper, b.lastUpper) ||
      compareAscii(a.firstUpper, b.firstUpper) ||
      compareAscii(a.npi, b.npi) ||
      compareAscii(a.groupEnrollmentId, b.groupEnrollmentId) ||
      compareAscii(a.individualEnrollmentId, b.individualEnrollmentId),
  );

  const byNpi = new Map<string, { enrollments: Map<string, SeenEnrollment>; first: SortableRow }>();
  for (const entry of sortable) {
    let clinician = byNpi.get(entry.npi);
    if (!clinician) {
      clinician = { enrollments: new Map(), first: entry };
      byNpi.set(entry.npi, clinician);
    }
    addEnrollment(clinician.enrollments, entry.groupEnrollmentId, entry.row);
  }

  const spansGroupEnrollments = groupEnrollments.size > 1;
  const clinicians = [...byNpi.values()].map(({ enrollments, first }): GroupClinician => {
    const specialty = trimmed(first.row['Individual Specialty Description']);
    const state = trimmed(first.row['Individual State Code']);
    return {
      npi: first.npi,
      name: [first.firstName, first.lastName].filter(Boolean).join(' ') || `NPI ${first.npi}`,
      ...(specialty !== undefined ? { specialty } : {}),
      ...(state !== undefined ? { state } : {}),
      ...listEnrollments(enrollments, { specialty, state }, spansGroupEnrollments),
    };
  });

  return {
    clinicians,
    groupEnrollments: [...groupEnrollments.values()].sort((a, b) =>
      compareAscii(a.enrollmentId, b.enrollmentId),
    ),
    rawRowCount: sortable.length,
  };
}

/** An object of up to five fields (a 24-byte header, 8 a field) and the array slot that holds it. */
const OBJECT_BYTES = 72;

/** An array and its backing store, both empty. */
const ARRAY_BYTES = 48;

function estimateStringBytes(value: string | undefined): number {
  return value === undefined ? 0 : 24 + value.length * 2;
}

function estimateEnrollmentBytes(e: GroupEnrollment & IndividualEnrollment): number {
  let bytes =
    OBJECT_BYTES +
    estimateStringBytes(e.enrollmentId) +
    estimateStringBytes(e.listedUnderNpi) +
    estimateStringBytes(e.revalidationDue) +
    estimateStringBytes(e.specialty) +
    estimateStringBytes(e.state);
  if (e.groupEnrollmentIds) {
    bytes += ARRAY_BYTES;
    for (const id of e.groupEnrollmentIds) bytes += 8 + estimateStringBytes(id);
  }
  return bytes;
}

/**
 * Estimate memory footprint of a cached {@link GroupRosterResult} for `BoundedCache`, counting
 * every string as its own copy at two bytes a character, so it stays above what V8 and JSC hold.
 */
export function estimateRosterBytes(roster: GroupRosterResult): number {
  let bytes =
    128 +
    estimateStringBytes(roster.cmsReleases.enrollments) +
    estimateStringBytes(roster.cmsReleases.reassignments);
  if (roster.kind === 'roster') {
    bytes += 3 * ARRAY_BYTES;
    for (const e of roster.groupEnrollments) bytes += estimateEnrollmentBytes(e);
    for (const e of roster.additionalEnrollments) bytes += estimateEnrollmentBytes(e);
    for (const c of roster.clinicians) {
      bytes +=
        OBJECT_BYTES +
        estimateStringBytes(c.npi) +
        estimateStringBytes(c.name) +
        estimateStringBytes(c.specialty) +
        estimateStringBytes(c.state);
      if (c.individualEnrollments) {
        bytes += ARRAY_BYTES;
        for (const e of c.individualEnrollments) bytes += estimateEnrollmentBytes(e);
      }
    }
  }
  return bytes;
}
