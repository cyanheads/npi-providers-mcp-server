/**
 * @fileoverview Read a CMS Data API response body as JSON.
 * @module services/cms/cms-json
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

/** Parse a CMS HTTP 200 body as JSON, classifying HTML error pages and invalid JSON as transient. */
export function parseCmsJson(text: string, label: string): unknown {
  if (/^\s*<(?:!doctype\s+html|html[\s>])/i.test(text)) {
    throw serviceUnavailable(`CMS Data API (${label}) returned HTML instead of JSON.`);
  }
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw serviceUnavailable(
      `Failed to parse CMS Data API (${label}) response as JSON.`,
      undefined,
      { cause },
    );
  }
}
