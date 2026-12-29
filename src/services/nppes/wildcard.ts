/**
 * @fileoverview How the registry reads `*` in a text field.
 * @module services/nppes/wildcard
 *
 * NPPES strips every `*` from a value, wherever it sits, and matches the rest as a prefix:
 * `Sm*ith` and `*Smith` return the page for `Smith*`, never the names the pattern describes.
 * Fewer than two characters beside a `*` is its error 03. The prefix is literal, spaces and
 * punctuation included (`D *` finds D ADDESIO, `O'*` finds O'BRIEN), except that a prefix
 * holding a period or an opening parenthesis finds nothing in any field, although the complete
 * value without `*` does: `St. C*` is empty and `St. Clair` is not. `taxonomy_description`
 * answers such a prefix with its error 14.
 */

/** The characters that leave a wildcard value matching nothing. */
const UNMATCHED_IN_PREFIX = /[.(]/;

/** The text the registry matches a value on: all of it but the `*`s. */
export function withoutStars(value: string): string {
  return value.replaceAll('*', '');
}

/** Whether a value's `*`s, if any, mean what they say: all at its end, after two or more characters. */
export function hasWellPlacedStars(value: string): boolean {
  const star = value.indexOf('*');
  return star === -1 || (star >= 2 && !/[^*]/.test(value.slice(star)));
}

/**
 * Where a wildcard value first holds a character that leaves it matching nothing, or
 * `undefined` for a value the registry can match, one without `*` included.
 */
export function unmatchedWildcardIndex(value: string): number | undefined {
  if (!value.includes('*')) return;
  const index = value.search(UNMATCHED_IN_PREFIX);
  return index === -1 ? undefined : index;
}
