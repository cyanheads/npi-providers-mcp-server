/**
 * @fileoverview What npi_search_providers' text inputs mean before a search is sent: which
 * value of a field is in effect, its registry spelling, and whether the registry can match it.
 * @module mcp-server/search-text
 *
 * The registry accepts ASCII only (its error 05) and compares punctuation and spaces
 * literally: `OBrien`, `O'Brien`, `Smith Jones`, and `Smith-Jones` each find different
 * providers. So text is respelled only where a character has one ASCII reading, and
 * everything else, other scripts and unattached marks included, goes to the registry as sent.
 */

import { hasWellPlacedStars, unmatchedWildcardIndex } from '@/services/nppes/wildcard.js';

/** The inputs the registry matches as text. */
type TextField = 'first_name' | 'last_name' | 'organization_name' | 'city' | 'taxonomy_description';

/** The value in effect for one text input. */
export interface SearchText {
  field: TextField;
  /** Whether `sent` is a token of name_search. */
  fromNameSearch: boolean;
  /** The value to search and compare by: `sent` in the registry's spelling. */
  searched: string;
  /** The value as the caller wrote it, trimmed, which every message quotes. */
  sent: string;
}

/**
 * Characters with one ASCII reading, as typeset text and phone keyboards produce them.
 * Left out, for the registry to reject: U+02BB (the Hawaiian ʻokina, recorded as an apostrophe
 * in KA'AE and as nothing in KANEOHE), U+02B9 (a soft-sign mark English spellings drop), and
 * U+00AD (a soft hyphen, which can stand for a hyphen or for nothing).
 */
const APOSTROPHES = /[\u0060\u00B4\u02BC\u2018\u2019\u201B\u2032\uFF07]/g;
const DASHES = /[\u2010-\u2015\u2212\uFE63\uFF0D]/g;
const SPACES = /\p{Zs}/gu;

/** A run of whitespace, and the tabs and line breaks that a paste adds to one. */
const WHITESPACE_RUN = /[\p{Zs}\t-\r\u0085\u2028\u2029]+/gu;
const TAB_OR_BREAK = /[\t-\r\u0085\u2028\u2029]/;

/**
 * Plain spaces for typeset ones, one for one, since the registry compares a run of spaces as
 * sent. A run holding a tab or a line break is one space: no recorded value holds either, so
 * it stands for the gap between two words.
 */
function plainSpaces(value: string): string {
  return value.replace(WHITESPACE_RUN, (run) =>
    TAB_OR_BREAK.test(run) ? ' ' : run.replace(SPACES, ' '),
  );
}

function plainPunctuation(value: string): string {
  return plainSpaces(value.replace(APOSTROPHES, "'").replace(DASHES, '-'));
}

/**
 * Decompose only Latin base letters. This leaves other scripts and unattached
 * marks intact for registry validation and avoids reordering long mark runs.
 */
function withoutLatinAccents(value: string): string {
  return value.replace(/(\p{Script=Latin})\p{M}*/gu, (_, base: string) => {
    const decomposed = base.normalize('NFD');
    return decomposed.length > base.length ? decomposed.replace(/\p{M}/gu, '') : base;
  });
}

/**
 * The value in effect for a field: the explicit input, else its name_search token.
 * Undefined when both are absent or blank.
 */
export function searchText(
  field: TextField,
  explicit: string | undefined,
  nameSearchToken?: string,
): SearchText | undefined {
  const own = explicit?.trim();
  const sent = own || nameSearchToken;
  if (!sent) return;
  return {
    field,
    fromNameSearch: !own,
    searched: withoutLatinAccents(plainPunctuation(sent)),
    sent,
  };
}

/** Heuristically split a single name string into first/last parts. */
export function splitName(nameSearch: string | undefined): {
  firstName?: string;
  lastName?: string;
} {
  const [first, ...rest] = nameSearch?.trim().split(/\s+/).filter(Boolean) ?? [];
  const last = rest.at(-1);
  if (first === undefined) return {};
  return last === undefined ? { lastName: first } : { firstName: first, lastName: last };
}

/**
 * The postal_code to search, filter, and continue by: trimmed, blank as omitted, and
 * a ZIP+4 written with a hyphen or a typographic dash (`98105-3901`) as its 9 digits — the
 * registry rejects both.
 */
export function normalizePostalCode(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return;
  const plain = plainPunctuation(trimmed);
  return /^\d{5}-\d{4}$/.test(plain) ? plain.replaceAll('-', '') : trimmed;
}

/** The field and its value as sent, e.g. `last_name "O’Brien"`. */
function quoted({ field, sent }: SearchText): string {
  return `${field} ${JSON.stringify(sent)}`;
}

/**
 * Whether the registry can match a value with no letter or digit. It compares last names,
 * organization names, and cities whole, and finds none for punctuation alone; as a
 * wildcard, the same text is an ordinary prefix (`--*` finds --NONE--). It matches a first
 * name it knows no variants of as a prefix, so `.` finds .WILLIAM and `//` finds //BRENDA,
 * but no first name starts with `--`, the registry's own placeholder for an unset name part.
 */
function isUnmatchableWithoutText({ field, searched }: SearchText): boolean {
  if (field === 'taxonomy_description' || searched.includes('*')) return false;
  if (/[^\p{P}\p{S}\p{Z}]/u.test(searched)) return false;
  return field !== 'first_name' || searched.startsWith('--');
}

/** Why a value can't be searched, or `undefined` when it can be sent. */
export function textRefusal(text: SearchText): string | undefined {
  const label = `${quoted(text)}${text.fromNameSearch ? ' (from name_search)' : ''}`;
  if (!hasWellPlacedStars(text.searched)) {
    return `${label} misplaces "*": it goes only at the end of a value, after at least 2 characters.`;
  }
  if (isUnmatchableWithoutText(text)) {
    return `${label} has no letter or digit for the registry to match.`;
  }
  return;
}

/**
 * The notice sentence for a value whose spelling changed, or `undefined` when none did.
 * `searched` is the text the registry was asked for, which differs from the respelled value
 * when a taxonomy display name decoded to its search text.
 */
export function spellingNotice(text: SearchText, searched = text.searched): string | undefined {
  if (text.searched === text.sent) return;
  return `${quoted(text)} was searched as ${JSON.stringify(searched)}.`;
}

/**
 * The notice for an empty search that this value alone explains, being a wildcard the
 * registry matches to nothing; `undefined` for any other value. The shorter prefix it names
 * reaches names recorded with the character and without it.
 */
export function unmatchedWildcardNotice(text: SearchText): string | undefined {
  const index = unmatchedWildcardIndex(text.searched);
  if (index === undefined) return;
  const prefix = text.searched.slice(0, index).trimEnd();
  const shorter =
    prefix.length < 2 ? '' : `, or end it before that character (${JSON.stringify(`${prefix}*`)})`;
  return `${quoted(text)} can't match: the registry finds nothing for "*" after text that contains a period or "(". Send the complete name without "*"${shorter}. Leaving that character out finds only names recorded without it.`;
}

/** Whether a notice holds a sentence that quotes caller text, which its rendering must escape. */
export function quotesSearchText(notice: string): boolean {
  return / was searched as "| can't match: /.test(notice);
}
