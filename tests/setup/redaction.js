import { expect } from 'vitest';
import { redact } from '../../dist/src/redact.js';

/** Every line holds a secret with "hunter" in it, whole or split by another character. */
export function expectRedacted(line) {
  const { text, redactions } = redact(line);
  expect(text).not.toMatch(/hunt|er2x/i);
  expect(redactions.length).toBeGreaterThan(0);
  expect(redact(text), 'second pass').toEqual({ text, redactions: [], state: 'clean' });
}

export function expectUntouched(line) {
  expect(redact(line)).toEqual({ text: line, redactions: [], state: 'clean' });
}
