/**
 * @fileoverview Tests for how the registry reads `*` in a text field. The registry's answers
 * cited here were read live on 2026-12-28.
 * @module tests/services/nppes/wildcard.test
 */

import { describe, expect, it } from 'vitest';
import {
  hasWellPlacedStars,
  unmatchedWildcardIndex,
  withoutStars,
} from '@/services/nppes/wildcard.js';

describe('hasWellPlacedStars', () => {
  it.each(['', 'O', 'Smith', 'Sm*', 'Smith**', "O'*", 'D *', '#1*', '--*', '\u0301\u0301*'])(
    'accepts %j',
    (value) => {
      expect(hasWellPlacedStars(value)).toBe(true);
    },
  );

  it.each(['*', '**', 'O*', 'O**', '*Smith', '*Smith*', 'Sm*ith', 'Sm*i*', 'Smith* ', 'Sm**ith'])(
    'rejects %j',
    (value) => {
      expect(hasWellPlacedStars(value)).toBe(false);
    },
  );
});

describe('withoutStars', () => {
  it.each([
    ['Cardio*', 'Cardio'],
    ['Family *', 'Family '],
    ['Family**', 'Family'],
    ['Family', 'Family'],
  ])('reads %j as the prefix %j', (value, prefix) => {
    expect(withoutStars(value)).toBe(prefix);
  });
});

describe('unmatchedWildcardIndex', () => {
  it.each([
    ['St. C*', 2],
    ['.W*', 0],
    ['Quotient Sciences (A*', 18],
    ['ROGER (B. M*', 6],
  ])('finds the character that leaves %j matching nothing', (value, index) => {
    expect(unmatchedWildcardIndex(value)).toBe(index);
  });

  it.each(['St. Clair', 'Quotient Sciences (Alnwick) Limited', 'St*', '', '*'])(
    'finds none in %j',
    (value) => {
      expect(unmatchedWildcardIndex(value)).toBeUndefined();
    },
  );

  // Each of these wildcards returned the names recorded with its punctuation.
  it.each([
    "O'*",
    'Toronto, O*',
    'FPO/A*',
    'Jill-M*',
    'Walgreens #0*',
    'St Lukes Medical Clinic @*',
    'Ag Worker Health &*',
    'DBA:*',
    '"A*',
  ])('leaves the punctuation of %j to match', (value) => {
    expect(unmatchedWildcardIndex(value)).toBeUndefined();
  });
});
