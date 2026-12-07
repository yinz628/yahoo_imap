import { describe, expect, it } from 'vitest';
import { compactExtractionResult } from './extraction-stream.js';
import type { ExtractionResult } from './types.js';

describe('compactExtractionResult', () => {
  it('keeps email metadata and matches but drops heavy body fields', () => {
    const result: ExtractionResult = {
      email: {
        uid: 42,
        date: new Date('2026-01-02T03:04:05.000Z'),
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Your code',
        textContent: 'x'.repeat(1000),
        htmlContent: '<html>' + 'y'.repeat(1000) + '</html>',
        searchableText: 'z'.repeat(2000),
      },
      matches: [{ fullMatch: 'SAVE20', groups: { code: 'SAVE20' }, index: 10 }],
      patternName: 'discount',
    };

    const compact = compactExtractionResult(result);

    expect(compact.email).toEqual({
      uid: 42,
      date: new Date('2026-01-02T03:04:05.000Z'),
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Your code',
    });
    expect(compact.email).not.toHaveProperty('textContent');
    expect(compact.email).not.toHaveProperty('htmlContent');
    expect(compact.email).not.toHaveProperty('searchableText');
    expect(compact.matches).toBe(result.matches);
    expect(compact.patternName).toBe('discount');
  });
});
