/**
 * @fileoverview Exercise the CMS date forms, impossible days included.
 * @module tests/utils/iso-date.test
 */
import { describe, expect, it } from 'vitest';
import { isoDate, isoDateFromCell, shiftIsoDate } from '@/utils/iso-date.js';

describe('CMS dates as ISO (#81)', () => {
  it.each([
    ['2026', '12', '7', '2026-12-07'],
    ['2028', '2', '29', '2028-02-29'],
    ['2026', '2', '29', undefined],
    ['2026', '04', '31', undefined],
    ['2026', '13', '01', undefined],
    ['2026', '0', '14', undefined],
  ])('reads %s, %s, %s as %s', (year, month, day, expected) => {
    expect(isoDate(year, month, day)).toBe(expected);
  });

  it.each([
    ['12/21/2026', '2026-12-21'],
    ['02/30/2026', undefined],
    ['1/2/2026', undefined],
    ['2026-12-21', undefined],
    ['12/21/2026 ', undefined],
    ['', undefined],
  ])('reads the cell %j as %s', (cell, expected) => {
    expect(isoDateFromCell(cell)).toBe(expected);
  });

  it('counts days across month and year ends', () => {
    expect(shiftIsoDate('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftIsoDate('2026-03-01', -1)).toBe('2026-02-28');
  });
});
