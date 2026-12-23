import { describe, expect, it } from 'vitest';
import { redact } from '../dist/src/redact.js';

const raw = String.raw;

/** Every line holds a secret with "hunter" in it, whole or split by a quote. */
function expectRedacted(line) {
  const { text, redactions } = redact(line);
  expect(text).not.toMatch(/hunt|er2x/i);
  expect(redactions.length).toBeGreaterThan(0);
  expect(redact(text), 'second pass').toEqual({ text, redactions: [], state: 'clean' });
}

function expectUntouched(line) {
  expect(redact(line)).toEqual({ text: line, redactions: [], state: 'clean' });
}

describe('passwords in URLs', () => {
  it.each([
    raw`postgres://app:hunt"er2x@db/app`,
    raw`postgres://app:hunt'er2x@db/app`,
    'postgres://app:hunt`er2x@db/app',
    raw`postgres://app:hunter2x\@db/app`,
    raw`postgres://app:'hunter2x'@db/app`,
    // The URL starts inside a quote.
    raw`"postgres://app:hunter2x\@db/app"`,
    raw`"postgres://app:hunter2x\\@db/app"`,
    raw`'postgres://app:hunter2x\@db/app'`,
    raw`"postgres://app:hunt'er2x@db/app"`,
    raw`'postgres://app:hunt"er2x@db/app'`,
    // The password holds the quote the URL starts in.
    raw`"postgres://app:hunt\"er2x@db/app"`,
    raw`"postgres://app:hunter2x\"@db/app"`,
    raw`"postgres://app:hunter2x"@db/app"`,
    raw`"postgres://app:"hunter2x@db/app"`,
    raw`"postgres://app:hunter2x-"@db/app"`,
    raw`"postgres://app:hunter2x",@db/app"`,
    raw`'postgres://app:hunt'\''er2x@db/app'`,
    raw`'postgres://app:hunt'"'"'er2x@db/app'`,
    raw`DATABASE_URL='postgres://app:hunter2x'@db/app`,
    raw`{\"url\":\"postgres://app:hunt\\\"er2x@db/app\"}`,
    raw`{\"url\":\"postgres://app:hunter2x\\@db/app\"}`,
    // The user is an email address, and the slashes are escaped.
    'smtp://bob@mail.example:hunter2x@smtp.mail.example:587',
    raw`{"url":"postgres:\/\/app:hunter2x@db\/app"}`,
  ])('redacts %s', expectRedacted);

  it('keeps the user and the host', () => {
    expect(redact(raw`"postgres://app:hunt\"er2x\@db.internal/app"`).text).toBe(
      '"postgres://app:[REDACTED:url_credentials]@db.internal/app"',
    );
  });

  it.each([
    '{"url":"http://localhost:8080","email":"bob@mail.example"}',
    '{"url":"http://one.example","email":"bob@mail.example"}',
    '{"text":"see http://one.example","email":"bob@mail.example"}',
    '[{"url":"http://localhost:8080"},{"email":"bob@mail.example"}]',
    '{url:"http://localhost:8080",email:"bob@mail.example"}',
    'open("http://localhost:8080");mail("bob@mail.example")',
    '{"image":"docker://node:latest","email":"bob@mail.example"}',
    raw`{\"url\":\"http://one.example\",\"email\":\"bob@mail.example\"}`,
    `sh -c 'curl "http://localhost:8080"' bob@mail.example`,
    'http://localhost:5173/@vite/client',
    'git+ssh://git@github.com:22/owner/repo.git',
  ])('leaves %s', expectUntouched);
});
