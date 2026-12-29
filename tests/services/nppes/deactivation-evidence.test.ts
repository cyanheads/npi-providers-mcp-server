/**
 * @fileoverview Table the order in which monthly and weekly CMS files settle an NPI's deactivation,
 * and which weeks follow a report.
 * @module tests/services/nppes/deactivation-evidence.test
 */
import { describe, expect, it } from 'vitest';
import {
  findDeactivation,
  type WeekReading,
  weeksAfter,
} from '@/services/nppes/deactivation-evidence.js';

const NPI = '1407028269';
const OTHER = 1033923198;
const span = { from: '2026-12-14', through: '2026-12-20' };

const deactivated = (on: string): WeekReading => ({
  ...span,
  status: 'applied',
  update: { active: Float64Array.of(OTHER), deactivated: new Map([[Number(NPI), on]]) },
});
const active: WeekReading = {
  ...span,
  status: 'applied',
  update: { active: Float64Array.of(OTHER, Number(NPI)), deactivated: new Map() },
};
const silent: WeekReading = {
  ...span,
  status: 'applied',
  update: { active: Float64Array.of(OTHER), deactivated: new Map([[OTHER, '2026-12-19']]) },
};
const missing: WeekReading = { ...span, status: 'missing', cause: 'timeout' };

describe('order of deactivation evidence (#81)', () => {
  const monthly = (on: string, unsettled = false) => ({ on, source: 'monthly', unsettled });
  const weekly = (on: string, unsettled = false) => ({ on, source: 'weekly', unsettled });

  it.each([
    ['nothing anywhere', undefined, [silent], undefined],
    ['monthly only, no weekly file', '2026-11-08', [], monthly('2026-11-08')],
    ['monthly only, weekly silent', '2026-11-08', [silent, silent], monthly('2026-11-08')],
    ['weekly only', undefined, [deactivated('2026-12-15')], weekly('2026-12-15')],
    ['both agree', '2026-12-14', [deactivated('2026-12-14')], monthly('2026-12-14')],
    ['weekly newer', '2025-02-19', [deactivated('2026-12-15')], weekly('2026-12-15')],
    ['weekly older', '2026-12-10', [deactivated('2026-12-09')], weekly('2026-12-09')],
    ['monthly, then active', '2026-11-08', [active], undefined],
    ['deactivated, then active', undefined, [deactivated('2026-12-15'), active], undefined],
    [
      'active, then deactivated',
      undefined,
      [active, deactivated('2026-12-23')],
      weekly('2026-12-23'),
    ],
    [
      'deactivated, active, deactivated again',
      undefined,
      [deactivated('2026-12-15'), active, deactivated('2026-12-30')],
      weekly('2026-12-30'),
    ],
    [
      'monthly, active, deactivated on the monthly date',
      '2026-12-14',
      [active, deactivated('2026-12-14')],
      weekly('2026-12-14'),
    ],
    [
      'two weeks disagree',
      undefined,
      [deactivated('2026-12-15'), deactivated('2026-12-22')],
      weekly('2026-12-22'),
    ],
  ] as const)('%s', (_, reported, weeks, expected) => {
    const report = { asOf: '2026-12-14', dates: new Map(reported ? [[NPI, reported]] : []) };
    expect(findDeactivation(NPI, report, weeks)).toEqual(expected);
  });

  it.each([
    ['monthly before the gap', '2026-11-08', [missing], monthly('2026-11-08', true)],
    ['a silent week after the gap', '2026-11-08', [missing, silent], monthly('2026-11-08', true)],
    [
      'weekly before the gap',
      undefined,
      [deactivated('2026-12-15'), missing],
      weekly('2026-12-15', true),
    ],
    [
      'weekly after the gap',
      '2026-11-08',
      [missing, deactivated('2026-12-22')],
      weekly('2026-12-22'),
    ],
    [
      'the monthly date repeated after the gap',
      '2026-12-14',
      [missing, deactivated('2026-12-14')],
      monthly('2026-12-14'),
    ],
    [
      'evidence between two gaps',
      undefined,
      [missing, deactivated('2026-12-22'), missing],
      weekly('2026-12-22', true),
    ],
    ['active after the gap', '2026-11-08', [missing, active], undefined],
    ['active before the gap', '2026-11-08', [active, missing], undefined],
    ['nothing but gaps', undefined, [missing, missing], undefined],
  ] as const)('marks what a missing week could overturn: %s', (_, reported, weeks, expected) => {
    const report = { asOf: '2026-12-14', dates: new Map(reported ? [[NPI, reported]] : []) };
    expect(findDeactivation(NPI, report, weeks)).toEqual(expected);
  });
});

describe('weeks after a monthly report (#81)', () => {
  const week = (from: string, through: string) => ({ from, name: `${from}_${through}`, through });
  const W50 = week('2026-12-07', '2026-12-13');
  const W51 = week('2026-12-14', '2026-12-20');
  const W52 = week('2026-12-21', '2026-12-27');
  const W53 = week('2026-12-28', '2027-01-03');

  it.each([
    ['only a file that ended before the report', [W50], '2026-12-28', []],
    ['nothing', [], '2026-12-28', []],
    ['the week that starts on the report date', [W50, W51], '2026-12-21', [W51]],
    ['files in any listed order', [W52, W50, W51], '2026-12-28', [W51, W52]],
    ['files across a year end', [W51, W52, W53], '2027-01-04', [W51, W52, W53]],
    ['a file on its last day', [W51], '2026-12-20', [W51]],
    ['a file that has not ended', [W51, W52, W53], '2026-12-28', [W51, W52]],
    [
      'a file that ends before it starts',
      [W51, week('2026-12-28', '2026-12-27')],
      '2027-01-04',
      [W51],
    ],
    [
      'a missing first week',
      [W50, W52],
      '2026-12-28',
      [{ from: '2026-12-14', through: '2026-12-20' }, W52],
    ],
    [
      'a missing middle week',
      [W51, W53],
      '2027-01-04',
      [W51, { from: '2026-12-21', through: '2026-12-27' }, W53],
    ],
    [
      'a file that overlaps the one before',
      [W51, week('2026-12-18', '2026-12-27')],
      '2026-12-28',
      [W51, week('2026-12-18', '2026-12-27')],
    ],
  ])('lists %s', (_, listed, today, expected) => {
    expect(weeksAfter('2026-12-14', listed, today)).toEqual(expected);
  });

  it('lists more than four later files', () => {
    const late = [week('2026-12-01', '2026-12-07'), week('2026-12-08', '2026-12-14'), W52];
    const early = [week('2026-11-17', '2026-11-23'), week('2026-11-24', '2026-11-30')];
    const rest = [week('2026-12-15', '2026-12-20'), ...late];
    expect(weeksAfter('2026-11-17', [...rest, ...early], '2027-01-01')).toEqual([
      ...early,
      ...late.slice(0, 2),
      rest[0],
      W52,
    ]);
  });
});
