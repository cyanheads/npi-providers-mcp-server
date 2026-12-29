/**
 * @fileoverview Tests for the registry's country list and how a `country_code` input reads
 * against it. The list, and which codes the registry answers, were read live on 2026-12-28.
 * @module tests/services/nppes/country-codes.test
 */

import { describe, expect, it } from 'vitest';
import { COUNTRY_NAMES, readCountryCode } from '@/services/nppes/country-codes.js';

/** The recovery for a value that is no listed code. */
function recovery(input: string): string {
  const reading = readCountryCode(input);
  if (reading?.kind !== 'unlisted') throw new Error(`${JSON.stringify(input)} is listed`);
  return reading.recovery;
}

describe('COUNTRY_NAMES', () => {
  it('holds the 237 codes the registry lists, each two capital letters with a name', () => {
    expect(COUNTRY_NAMES.size).toBe(237);
    for (const [code, name] of COUNTRY_NAMES) {
      expect(code).toMatch(/^[A-Z]{2}$/);
      expect(name.trim()).toBe(name);
      expect(name).not.toBe('');
    }
  });

  it.each([
    ['CA', 'Canada'],
    ['CS', 'Serbia and Montenegro'],
    ['GB', 'Great Britain'],
    ['PW', 'Palau'],
    ['UM', 'United States Minor Outlying Islands'],
    ['US', 'United States'],
    ['XK', 'Kosovo'],
  ])('lists %s as %s', (code, name) => {
    expect(COUNTRY_NAMES.get(code)).toBe(name);
  });

  it.each(['UK', 'RS', 'ME', 'SS', 'CW', 'PR', 'GU', 'VI', 'AS', 'MP', 'FM', 'MH'])(
    'has no %s, which the registry answers with an empty page',
    (code) => {
      expect(COUNTRY_NAMES.has(code)).toBe(false);
    },
  );
});

describe('readCountryCode', () => {
  it.each([undefined, '', '   ', '\t\n'])('reads %j as absent', (input) => {
    expect(readCountryCode(input)).toBeUndefined();
  });

  it.each([
    ['CA', 'CA', 'Canada', 'CA'],
    ['ca', 'CA', 'Canada', 'ca'],
    [' Gb ', 'GB', 'Great Britain', 'Gb'],
    ['UK', 'GB', 'Great Britain', 'UK'],
    [' uk ', 'GB', 'Great Britain', 'uk'],
  ])('reads %j as %s', (input, code, name, sent) => {
    expect(readCountryCode(input)).toEqual({ kind: 'listed', code, name, sent });
  });

  it.each(['CAN', 'C1', 'XX', 'RS', 'PR', 'C', '1', 'CA US', 'constructor', '__proto__', '加拿大'])(
    'refuses %j, quoting it as sent',
    (input) => {
      expect(readCountryCode(` ${input} `)).toMatchObject({
        kind: 'unlisted',
        message: `country_code ${JSON.stringify(input)} is not a code on the registry's country list.`,
      });
    },
  );

  it.each([
    ['Canada', 'Send the two-letter code "CA" (Canada).'],
    ['united states', 'Send the two-letter code "US" (United States).'],
    ['USA', 'Send the two-letter code "US" (United States).'],
    ['EN', 'Send the two-letter code "GB" (Great Britain).'],
    ['Scotland', 'Send the two-letter code "GB" (Great Britain).'],
    // Common English names the registry words differently.
    ['United Kingdom', 'Send the two-letter code "GB" (Great Britain).'],
    ['South Korea', 'Send the two-letter code "KR" (Korea, Republic of).'],
    ['Trinidad & Tobago', 'Send the two-letter code "TT" (Trinidad and Tobago).'],
    ['Côte d’Ivoire', 'Send the two-letter code "CI" (Ivory Coast).'],
    ["COTE D'IVOIRE", 'Send the two-letter code "CI" (Ivory Coast).'],
  ])('names the code for %j', (input, expected) => {
    expect(recovery(input)).toBe(expected);
  });

  it.each([
    ['PR', 'Puerto Rico', 'PR'],
    ['gu', 'Guam', 'GU'],
    ['VI', 'the US Virgin Islands', 'VI'],
    ['AS', 'American Samoa', 'AS'],
    ['MP', 'the Northern Mariana Islands', 'MP'],
    ['FM', 'Micronesia', 'FM'],
    ['MH', 'the Marshall Islands', 'MH'],
    ['Puerto Rico', 'Puerto Rico', 'PR'],
  ])('sends %j to state', (input, name, state) => {
    expect(recovery(input)).toBe(
      `The registry lists ${name} as a state of US: send state "${state}" with a name, city, postal_code, or specialty, and leave out country_code. Some practices in US territories are recorded under country_code "UM" instead.`,
    );
  });

  it.each([
    ['RS', '"CS" (Serbia and Montenegro)'],
    ['me', '"CS" (Serbia and Montenegro)'],
    ['Montenegro', '"CS" (Serbia and Montenegro)'],
    ['CW', '"AN" (Netherlands Antilles)'],
    ['SX', '"AN" (Netherlands Antilles)'],
    ['BQ', '"AN" (Netherlands Antilles)'],
    ['SS', '"SD" (Sudan)'],
  ])('names the older listed country for %j', (input, listed) => {
    expect(recovery(input)).toBe(
      `The registry's list is older than that code: send ${listed}, or search by city without country_code.`,
    );
  });

  it.each(['CAN', 'DEU', 'XX', 'WA', 'C1', 'Korea', '123', '加拿大', '\u0301'])(
    'says what the field takes for %j, which names no one country',
    (input) => {
      expect(recovery(input)).toBe(
        'country_code takes a two-letter code from the registry\'s country list, such as "CA" (Canada), "MX" (Mexico), or "GB" (Great Britain). A US state goes in state. For a place with no code there, search by city without country_code.',
      );
    },
  );
});
