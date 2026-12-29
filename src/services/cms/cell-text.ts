/**
 * @fileoverview The text of one CMS Data API cell.
 * @module services/cms/cell-text
 */

/** The cell without surrounding whitespace, or `undefined` when it is blank or not text. */
export function trimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  return t.length > 0 ? t : undefined;
}
