import { describe, expect, it } from 'vitest';
import { redact } from '../dist/src/redact.js';
import { expectRedacted, expectUntouched } from './setup/redaction.js';

const raw = String.raw;

describe('the end of a password in a URL', () => {
  it.each([
    // A quote ends the URL only where it closes the one the URL stands in.
    raw`postgres://app:x"\nhunter2x@db/app`,
    raw`postgres://app:x'\thunter2x@db/app`,
    'postgres://app:hunter2x",[1]"@db/app',
    'postgres://app:x","hunter2x@db/app',
    'postgres://app:x")"hunter2x@db/app',
    `{"a":"b"} postgres://app:x","hunter2x@db/app`,
    `'postgres://app:x'\\''>hunter2x@db/app'`,
    `'postgres://app:x'\\''}"hunter2x@db/app'`,
    // A substitution can hold another one, and spaces and slashes.
    'postgres://app:`echo hunter2x`@db',
    'postgres://app:$(printf "%s" $(echo hunter2x))@db',
  ])('is found in %s', expectRedacted);

  it.each([3_000, 30_000])('is found after %i characters', length => {
    const { text } = redact(
      `git clone https://oauth2:${'aB3-'.repeat(length / 4)}@git.example/o/r`,
    );
    expect(text).toBe('git clone https://oauth2:[REDACTED:url_credentials]@git.example/o/r');
  });

  it.each([
    '<a href="http://a.example:80">c@d.example</a>',
    '<a href="http://a.example">c@d.example</a>',
    '<a href="http://localhost:${port}">c@d.example</a>',
    '{url:`http://localhost:${port}`,email:`bob@mail.example`}',
    "{url:'http://one.example',email:'bob@mail.example'}",
    `{"text":"see http://localhost:8080, ok","email":"bob@mail.example"}`,
    raw`"http://localhost:8080"\nbob@mail.example`,
  ])('is not looked for past the end of %s', expectUntouched);
});
