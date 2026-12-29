/**
 * @fileoverview Whether a practice location satisfies a search's location filters, and how a
 * location reads in text.
 * @module mcp-server/search-location
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import type { ProviderLocation } from '@/services/nppes/types.js';

/**
 * A digit-only postal_code the registry matches exactly: neither a 5-digit ZIP (which
 * it extends to its ZIP+4 codes) nor a 9-digit ZIP+4. It finds a non-US postcode
 * recorded with exactly those digits, never the US ZIPs that start with them.
 */
export const EXACT_PARTIAL_ZIP = /^(?:\d{2,4}|\d{6,8})$/;

/** A postal_code with letters, which the registry matches for only some addresses recorded with it. */
export const LETTERED_POSTAL_CODE = /[A-Za-z]/;

/**
 * Match a normalized row's postal code against the requested one, case-insensitively
 * (the registry stores some lettered codes in lowercase and returns them for an
 * uppercase request). A trailing-`*` request is a prefix the row's ZIP must start
 * with — as upstream, so a row recorded with only a 5-digit ZIP never matches a ZIP+4
 * prefix. A 2–4 or 6–8 digit request matches only a code with exactly those digits, as
 * upstream (`EXACT_PARTIAL_ZIP`), so a row whose primary practice is ZIP 615178022 and
 * whose other practice is postcode 6151 matches `6151` on the other one. Any other exact
 * request tolerates the 5-digit vs 9-digit ZIP+4 split: the shorter value must be a
 * prefix of the longer.
 */
function postalCodeMatches(rowPostal: string | undefined, requested: string): boolean {
  const row = rowPostal?.trim().toUpperCase() ?? '';
  const req = requested.trim().toUpperCase();
  if (!row || !req) return false;
  if (req.endsWith('*')) return row.startsWith(req.slice(0, -1));
  if (EXACT_PARTIAL_ZIP.test(req)) return row === req;
  return row.length <= req.length ? req.startsWith(row) : row.startsWith(req);
}

/** Match a row's city case-insensitively: equal, or starting with a trailing-`*` request. */
function cityMatches(rowCity: string | undefined, requested: string): boolean {
  const row = rowCity?.toUpperCase();
  const req = requested.toUpperCase();
  if (!row) return false;
  return req.endsWith('*') ? row.startsWith(req.slice(0, -1)) : row === req;
}

/**
 * Match a row's state against a two-letter code. The registry finds the code among the recorded
 * state's words, and abroad a province or military state is often recorded that way
 * (`BRITISH COLUMBIA (BC)`, `TIJUANA BC`, `APO AP`), so a named country takes its reading. With no
 * country the code reads as a US state, whose practices are recorded with the code alone, and the
 * same words would put `ESTADO DE MEXICO` in Delaware and `LA PAZ` in Louisiana.
 */
function stateMatches(
  rowState: string | undefined,
  { countryCode, state }: { countryCode?: string | undefined; state: string },
): boolean {
  const recorded = rowState?.toUpperCase();
  if (!countryCode) return recorded === state;
  return recorded?.split(/[^A-Z0-9]+/).includes(state) === true;
}

/**
 * Whether one location satisfies every requested field on its own, case-insensitively:
 * country and city by equality, state as `stateMatches` and postal code as
 * `postalCodeMatches` read them, and a trailing `*` on city or postal code as a prefix. A
 * location recorded without a requested field fails it. An empty request matches every
 * location.
 */
export function locationMatches(location: ProviderLocation, requested: ProviderLocation): boolean {
  if (requested.countryCode && location.countryCode?.toUpperCase() !== requested.countryCode) {
    return false;
  }
  const { countryCode, state } = requested;
  if (state && !stateMatches(location.state, { countryCode, state })) {
    return false;
  }
  if (requested.city && !cityMatches(location.city, requested.city)) {
    return false;
  }
  if (requested.postalCode && !postalCodeMatches(location.postalCode, requested.postalCode)) {
    return false;
  }
  return true;
}

/**
 * Escape the street and locality together, omitting absent parts. The country code is
 * labeled, since a bare `CA` after a city reads as California.
 */
export function renderLocation(location: {
  line1?: string | undefined;
  line2?: string | undefined;
  city?: string | undefined;
  countryCode?: string | undefined;
  postalCode?: string | undefined;
  state?: string | undefined;
}): string {
  const cityState = [location.city, location.state].filter(Boolean).join(', ');
  const country = location.countryCode && `(country ${location.countryCode})`;
  const locality = [cityState, location.postalCode, country].filter(Boolean).join(' ');
  return escapeMarkdownInline(
    [location.line1, location.line2, locality].filter(Boolean).join(', '),
  );
}
