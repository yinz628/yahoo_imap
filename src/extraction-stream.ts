import type { ExtractionResult } from './types.js';

/**
 * Slim shape used for the final NDJSON `complete` payload.
 * Body fields (textContent/htmlContent/searchableText) are intentionally
 * omitted: the frontend rebuilds its table from progress events, and keeping
 * full bodies for every email is the main memory cost of large extractions.
 */
export interface CompactExtractionResult {
  email: {
    uid: number;
    date: Date;
    from: string;
    to?: string;
    subject: string;
  };
  matches: ExtractionResult['matches'];
  patternName: string;
}

export function compactExtractionResult(result: ExtractionResult): CompactExtractionResult {
  return {
    email: {
      uid: result.email.uid,
      date: result.email.date,
      from: result.email.from,
      to: result.email.to,
      subject: result.email.subject,
    },
    matches: result.matches,
    patternName: result.patternName,
  };
}
