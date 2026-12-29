/**
 * @fileoverview Exercise the rows and guidance npi_get_provider gives for registry misses.
 * @module tests/mcp-server/registry-misses.test
 */
import { describe, expect, it } from 'vitest';
import { coverageText, describeMisses, missText } from '@/mcp-server/registry-misses.js';
import type { WeeklyGapCause, WeekReading } from '@/services/nppes/deactivation-evidence.js';

const UNKNOWN = 'Status is unknown for registry misses without a reported deactivation date.';
const snapshot = { asOf: '2026-12-14', dates: new Map([['1407028269', '2026-11-08']]) };

const applied = (
  from: string,
  through: string,
  deactivated: [number, string][] = [],
): WeekReading => ({
  from,
  status: 'applied',
  through,
  update: { active: new Float64Array(), deactivated: new Map(deactivated) },
});
const missing = (from: string, through: string, cause: WeeklyGapCause): WeekReading => ({
  cause,
  from,
  status: 'missing',
  through,
});

describe('registry misses (#81)', () => {
  it('adds nothing to the notice when every listed week was applied', () => {
    const weeks = [applied('2026-12-14', '2026-12-20', [[1821795782, '2026-12-15']])];
    expect(
      describeMisses(['1821795782', '1407028269', '1234567893'], { status: 'ok', snapshot, weeks }),
    ).toEqual({
      coverage: { deactivationReportDate: '2026-12-14', weeklyUpdatesThrough: '2026-12-20' },
      notFound: [
        {
          npi: '1821795782',
          reason: 'deactivated',
          deactivatedOn: '2026-12-15',
          deactivationSource: 'weekly',
        },
        {
          npi: '1407028269',
          reason: 'deactivated',
          deactivatedOn: '2026-11-08',
          deactivationSource: 'monthly',
        },
        { npi: '1234567893', reason: 'No record in the NPPES registry for this NPI.' },
      ],
      notice: UNKNOWN,
    });
  });

  it('names every missing week with its cause, and only the dates one could overturn', () => {
    const weeks = [
      missing('2026-12-14', '2026-12-20', 'timeout'),
      applied('2026-12-21', '2026-12-27', [[1821795782, '2026-12-21']]),
      missing('2026-12-28', '2027-01-03', 'download_failed'),
      missing('2027-01-04', '2027-01-10', 'unreadable'),
      applied('2027-01-11', '2027-01-17', [[1982834875, '2027-01-12']]),
    ];
    const { coverage, notice } = describeMisses(['1407028269', '1821795782', '1982834875'], {
      status: 'ok',
      snapshot,
      weeks,
    });
    expect(coverage).toEqual({
      deactivationReportDate: '2026-12-14',
      weeklyUpdatesThrough: '2027-01-17',
    });
    expect(notice).toBe(
      `${UNKNOWN} No weekly CMS file was applied for these dates: 2026-12-14 to 2026-12-20 (timed out), 2026-12-28 to 2027-01-03 (could not be downloaded), 2027-01-04 to 2027-01-10 (could not be read due to an unexpected format). Deactivations and reactivations from those dates are missing here. Retry the call to request the failed files again. The deactivation reported for 1407028269, 1821795782 comes from a file older than the missing dates, so it could since have been reversed or given a newer date.`,
    );
  });

  it('suggests no retry for a week CMS does not list, and no coverage without a file', () => {
    const { coverage, notice } = describeMisses(['1234567893'], {
      status: 'ok',
      snapshot,
      weeks: [missing('2026-12-14', '2026-12-20', 'not_listed')],
    });
    expect(coverage).toEqual({ deactivationReportDate: '2026-12-14' });
    expect(notice).toBe(
      `${UNKNOWN} No weekly CMS file was applied for these dates: 2026-12-14 to 2026-12-20 (not listed by CMS). Deactivations and reactivations from those dates are missing here.`,
    );
  });

  it('writes the source beside a date and the coverage beside the report', () => {
    const row = { npi: '1821795782', reason: 'deactivated', deactivatedOn: '2026-12-21' };
    expect(missText({ ...row, deactivationSource: 'weekly' })).toBe(
      'deactivated on 2026-12-21 (weekly CMS file)',
    );
    expect(missText({ ...row, deactivationSource: 'monthly' })).toBe(
      'deactivated on 2026-12-21 (monthly CMS report)',
    );
    expect(missText({ npi: '1234567893', reason: 'No record.' })).toBe('No record.');
    expect(coverageText({})).toBeUndefined();
    expect(coverageText({ deactivationReportDate: '2026-12-14' })).toBe(
      'CMS deactivation report as of 2026-12-14',
    );
  });
});
