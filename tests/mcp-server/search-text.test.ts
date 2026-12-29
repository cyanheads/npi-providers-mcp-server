/**
 * @fileoverview Tests for what npi_search_providers' text inputs mean before a search is
 * sent: the value in effect, its spelling, and whether the registry can match it. The tool's
 * own tests cover the wiring of each field.
 * @module tests/mcp-server/search-text.test
 */

import { describe, expect, it } from 'vitest';
import {
  normalizePostalCode,
  quotesSearchText,
  type SearchText,
  searchText,
  spellingNotice,
  splitName,
  textRefusal,
  unmatchedWildcardNotice,
} from '@/mcp-server/search-text.js';

/** The value in effect for an explicit input that is not blank. */
function explicit(field: SearchText['field'], value: string): SearchText {
  const text = searchText(field, value);
  if (!text) throw new Error(`${JSON.stringify(value)} is blank`);
  return text;
}

describe('searchText', () => {
  it.each([
    [undefined, undefined, undefined],
    ['', undefined, undefined],
    [' \u00a0\t', undefined, undefined],
    [' Smith ', undefined, { fromNameSearch: false, searched: 'Smith', sent: 'Smith' }],
    [' Smith ', 'Jones', { fromNameSearch: false, searched: 'Smith', sent: 'Smith' }],
    ['  ', 'Jones', { fromNameSearch: true, searched: 'Jones', sent: 'Jones' }],
    [undefined, 'O’B', { fromNameSearch: true, searched: "O'B", sent: 'O’B' }],
  ])('reads input %j over name_search token %j', (input, token, expected) => {
    expect(searchText('last_name', input, token)).toEqual(
      expected && { field: 'last_name', ...expected },
    );
  });

  it.each([
    // Several marks at once, each kept in place, with an accent and a wildcard.
    ['D’Ángelo–`Peña´*', "D'Angelo-'Pena'*"],
    ['Coeur\u00a0d’Alene', "Coeur d'Alene"],
    // One space per space: the registry doesn't fold a run of them.
    ['Smith \u00a0Jones', 'Smith  Jones'],
    // No recorded value holds a tab or line break: a run with one is a single space.
    ['Smith\tJones', 'Smith Jones'],
    ['Smith\r\nJones', 'Smith Jones'],
    ['Smith \n\t Jones', 'Smith Jones'],
    ['Smith\u00a0\nJones  Clinic*', 'Smith Jones  Clinic*'],
    ['Smith\v\f\u0085\u2028\u2029Jones', 'Smith Jones'],
    ['D’Arcy\n–\tPeña', "D'Arcy - Pena"],
    // No one ASCII reading, or another script: left for the registry to reject.
    ['Ka\u02bbae', 'Ka\u02bbae'],
    ['Il\u02b9in', 'Il\u02b9in'],
    ['Smith\u00adJones', 'Smith\u00adJones'],
    ['“Smith”', '“Smith”'],
    ['Smith\uff0a', 'Smith\uff0a'],
    ['李', '李'],
    ['\u0301', '\u0301'],
    ['ø', 'ø'],
  ])('spells %j as %j', (value, searched) => {
    expect(explicit('last_name', value)).toMatchObject({ sent: value, searched });
  });
});

describe('splitName', () => {
  it.each([
    [undefined, {}],
    ['  ', {}],
    ['Smith', { lastName: 'Smith' }],
    [' John  Smith ', { firstName: 'John', lastName: 'Smith' }],
    ['John\u00a0Smith', { firstName: 'John', lastName: 'Smith' }],
    ['John\t\nSmith', { firstName: 'John', lastName: 'Smith' }],
    ['Ann B. C. Smith', { firstName: 'Ann', lastName: 'Smith' }],
  ])('splits %j', (value, parts) => {
    expect(splitName(value)).toEqual(parts);
  });
});

describe('normalizePostalCode', () => {
  it.each([
    [undefined, undefined],
    [' \u00a0', undefined],
    [' 98105 ', '98105'],
    ['98105-3901', '981053901'],
    ['98105\u20133901', '981053901'],
    ['98105\uff0d3901', '981053901'],
    ['981*', '981*'],
    ['T2C 1N6', 'T2C 1N6'],
    // Not a ZIP+4, so sent as written for the registry to reject.
    ['98105\u2013390', '98105\u2013390'],
    ['98105--3901', '98105--3901'],
    ['T2C\u00a01N6', 'T2C\u00a01N6'],
  ])('reads %j as %j', (value, expected) => {
    expect(normalizePostalCode(value)).toBe(expected);
  });
});

describe('textRefusal', () => {
  it('quotes the value as sent, and says when it came from name_search', () => {
    expect(textRefusal(explicit('last_name', 'O’B*n'))).toBe(
      'last_name "O’B*n" misplaces "*": it goes only at the end of a value, after at least 2 characters.',
    );
    expect(textRefusal(searchText('last_name', '', '–') as SearchText)).toBe(
      'last_name "–" (from name_search) has no letter or digit for the registry to match.',
    );
  });

  it.each([
    ['last_name', '-'],
    ['last_name', '. .'],
    ['organization_name', '#'],
    ['organization_name', '…'],
    ['city', ','],
    ['city', '– –'],
    ['first_name', '--'],
    ['first_name', '---'],
    ['first_name', '––'],
  ] as const)('refuses %s %j as textless', (field, value) => {
    expect(textRefusal(explicit(field, value))).toMatch(/ has no letter or digit /);
  });

  it.each([
    // A wildcard over punctuation is a prefix the registry matches (`--*` finds --NONE--).
    ['organization_name', '--*'],
    ['last_name', "O'*"],
    // Matched as a prefix of a first name typed with a stray mark.
    ['first_name', '.'],
    ['first_name', '..'],
    ['first_name', '//'],
    // The registry answers these itself: error 14, and error 05 for the rest.
    ['taxonomy_description', '--'],
    ['last_name', '李'],
    ['last_name', '\u0301'],
    ['last_name', '\u02bb'],
    ['last_name', '\u00ad'],
    ['last_name', 'A'],
    ['city', '7'],
  ] as const)('sends %s %j', (field, value) => {
    expect(textRefusal(explicit(field, value))).toBeUndefined();
  });
});

describe('notices about a search text', () => {
  it('reports a changed spelling once, with the text searched', () => {
    expect(spellingNotice(explicit('last_name', "O'Brien"))).toBeUndefined();
    expect(spellingNotice(explicit('last_name', 'O’Brien'))).toBe(
      'last_name "O’Brien" was searched as "O\'Brien".',
    );
    const taxonomy = explicit('taxonomy_description', 'Women’s Health Nurse Practitioner');
    expect(spellingNotice(taxonomy, "Women's Health")).toBe(
      'taxonomy_description "Women’s Health Nurse Practitioner" was searched as "Women\'s Health".',
    );
  });

  it('is recognized as quoting the caller, whichever sentence it holds', () => {
    const notices = [
      spellingNotice(explicit('last_name', 'O’Brien')),
      unmatchedWildcardNotice(explicit('last_name', 'St. C*')),
    ];
    for (const notice of notices) {
      expect(quotesSearchText(`Before. ${notice} After.`)).toBe(true);
    }
    expect(quotesSearchText('To match every ZIP starting with 981, send postal_code 981*.')).toBe(
      false,
    );
  });
});
