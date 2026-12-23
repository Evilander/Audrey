import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { redact, redactJson } from '../dist/src/redact.js';

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = LOWER.toUpperCase();
const DIGITS = '0123456789';
const SAMPLES = 60;

// Values come from a counter, so a failure reproduces, and are assembled
// here, so no scanner mistakes this file for a leak.
let counter = 0;
const bytes = n => {
  let out = Buffer.alloc(0);
  while (out.length < n) {
    out = Buffer.concat([out, createHash('sha256').update(`sample-${counter++}`).digest()]);
  }
  return out.subarray(0, n);
};
const pick = (alphabet, n) => [...bytes(n)].map(byte => alphabet[byte % alphabet.length]).join('');
const alnum = n => pick(UPPER + LOWER + DIGITS, n);
const base64 = n => bytes(n).toString('base64');
const base64url = n => bytes(n).toString('base64url');
const hex = n => bytes(n).toString('hex');
const uuid = () => hex(16).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const jwt = () =>
  [
    { alg: 'HS256', typ: 'JWT' },
    { sub: alnum(8), iat: 1766400000 },
  ]
    .map(part => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .concat(base64url(32))
    .join('.');

const FORMATS = {
  'AWS key id': () => ['AKIA' + pick(UPPER + '234567', 16), k => `aws_access_key_id = ${k}`],
  'AWS temporary key id': () => [
    'ASIA' + pick(UPPER + '234567', 16),
    k => `aws_access_key_id = ${k}`,
  ],
  'AWS secret key, assigned': () => [base64(30), k => `AWS_SECRET_ACCESS_KEY=${k}`],
  'OpenAI key': () => ['sk-proj-' + base64url(90), k => `OPENAI_API_KEY=${k}`],
  'Anthropic key': () => ['sk-ant-api03-' + base64url(70) + 'AA', k => `ANTHROPIC_API_KEY=${k}`],
  'GitHub classic token': () => ['ghp_' + alnum(36), k => `git clone https://${k}@github.com/o/r`],
  'GitHub fine-grained token': () => [
    `github_pat_${alnum(22)}_${alnum(59)}`,
    k => `gh auth login --with-token ${k}`,
  ],
  'GitLab token': () => ['glpat-' + base64url(15), k => `curl --header "PRIVATE-TOKEN: ${k}"`],
  'npm token': () => ['npm_' + alnum(36), k => `//registry.npmjs.org/:_authToken=${k}`],
  'PyPI token': () => ['pypi-AgEIcHlwaS5vcmc' + base64url(80), k => `twine upload -p ${k}`],
  'Hugging Face token': () => ['hf_' + pick(UPPER + LOWER, 34), k => `login --token ${k}`],
  'Stripe live key': () => ['sk_' + 'live_' + alnum(24), k => `STRIPE_KEY=${k}`],
  'Stripe webhook secret': () => ['whsec_' + alnum(32), k => `stripe webhook ${k}`],
  'Slack bot token': () => [
    `xoxb-${pick(DIGITS, 12)}-${pick(DIGITS, 12)}-${alnum(24)}`,
    k => `SLACK_TOKEN=${k}`,
  ],
  'Slack webhook URL': () => [
    `T${pick(UPPER + DIGITS, 8)}/B${pick(UPPER + DIGITS, 8)}/${alnum(24)}`,
    k => `curl https://hooks.slack.com/services/${k}`,
  ],
  'Google API key': () => ['AIza' + pick(UPPER + LOWER + DIGITS, 35), k => `key=${k}`],
  'JWT in a header': () => [jwt(), k => `curl -H "Authorization: Bearer ${k}"`],
  'JWT in a cookie': () => [jwt(), k => `Cookie: auth=${k}`],
  'curl -u': () => [alnum(16), k => `curl -u admin:${k} https://api.example.com`],
  'URL password': () => [alnum(16), k => `postgres://app:${k}@db.internal:5432/app`],
  'URL password holding an @': () => [
    `${alnum(8)}@${alnum(6)}`,
    k => `postgres://app:${k}@db.internal:5432/app`,
  ],
  'URL password without a user': () => [alnum(20), k => `redis://:${k}@cache:6379`],
  PGPASSWORD: () => [alnum(14), k => `PGPASSWORD=${k} psql -h db`],
  DB_PASSWORD: () => [alnum(14), k => `DB_PASSWORD=${k}`],
  '--password value': () => [alnum(14), k => `mysql -u root --password ${k} app`],
  'mysql -pVALUE': () => [alnum(14), k => `mysql -u root -p${k} app`],
  'sshpass -p value': () => [alnum(12), k => `sshpass -p ${k} ssh host`],
  'JSON password': () => [alnum(14), k => `{"password": "${k}"}`],
  'JSON client_secret': () => [alnum(30), k => `{"client_secret": "${k}"}`],
  SECRET_KEY: () => [alnum(24), k => `SECRET_KEY=${k}`],
  ACCESS_TOKEN: () => [alnum(24), k => `ACCESS_TOKEN=${k}`],
  TOKEN: () => [alnum(28), k => `TOKEN=${k} ./deploy.sh`],
  'hex API key in a header': () => [hex(32), k => `X-Api-Key: ${k}`],
  'hex API key, assigned': () => [hex(16), k => `DD_API_KEY=${k}`],
  'UUID token beside its name': () => [uuid(), k => `HEROKU_TOKEN ${k}`],
  'Telegram bot token': () => [
    `${pick('123456789', 9)}:AA${base64url(25).slice(0, 33)}`,
    k => `https://api.telegram.org/bot${k}/getMe`,
  ],
  'SendGrid key': () => [`SG.${base64url(16)}.${base64url(32)}`, k => `SENDGRID=${k}`],
  'private key, truncated': () => [base64(48), k => `-----BEGIN PRIVATE KEY----- ${k}`],
  'US SSN': () => ['123-45-' + pick('123456789', 4), k => `SSN ${k}`],
  'password in a sentence': () => [alnum(12), k => `the password is ${k}`],
};

/** Leaked when a run of 60% of the secret survives. */
function survives(secret, text) {
  const run = Math.max(8, Math.ceil(secret.length * 0.6));
  for (let i = 0; i + run <= secret.length; i++) {
    if (text.includes(secret.slice(i, i + run))) return true;
  }
  return false;
}

const withoutMarkers = text => text.replace(/\[REDACTED:[a-z_]+(?::[A-Za-z0-9]{4})?\]/g, '');

describe('secret formats', () => {
  it.each(Object.keys(FORMATS))('redacts %s', name => {
    for (let i = 0; i < SAMPLES; i++) {
      const [secret, line] = FORMATS[name]();
      const { text, redactions } = redact(line(secret));
      expect(survives(secret, text), text).toBe(false);
      expect(redactions.length).toBeGreaterThan(0);
    }
  });

  it('redacts nearly every bare AWS secret key, which nothing names', () => {
    // Some of these split on "/" into the shape of a path.
    let leaked = 0;
    for (let i = 0; i < 1000; i++) {
      const secret = base64(30);
      if (survives(secret, redact(`creds ${secret} us-east-1`).text)) leaked++;
    }
    expect(leaked).toBeLessThan(20);
  });

  it.each([
    ['a quoted value with spaces', 'password="two words here" next', 'two words'],
    ['escaped JSON in a command', String.raw`curl -d "{\"password\": \"hunter2x\"}"`, 'hunter2x'],
    ['a camelCase JSON key', '{"dbPassword":"hunter2x"}', 'hunter2x'],
    ['a short JSON secret', '{"access_token":"abc"}', 'abc'],
    ['single quotes', "{'password': 'hunter2x'}", 'hunter2x'],
    ['a multi-line curl', 'curl -s \\\n  --user "bob:hunter2x" https://x.example', 'hunter2x'],
    ['a PowerShell or PHP variable', '$password = "hunter2x"', 'hunter2x'],
    ['a PHP array entry', "'password' => 'hunter2x',", 'hunter2x'],
    ['an assigned map entry', 'os.environ["DB_PASSWORD"] = "hunter2x"', 'hunter2x'],
    ['redis-cli -a', 'redis-cli -h cache -a hunter2x ping', 'hunter2x'],
    ['docker login -p', 'docker login -u bob -p hunter2x ghcr.io', 'hunter2x'],
    ['a PIN in a sentence', 'the door PIN is 2096.', '2096'],
  ])('redacts %s', (_name, line, secret) => {
    expect(redact(line).text).not.toContain(secret);
  });

  it('keeps what surrounds a redacted value readable', () => {
    expect(redact('password=hunter2x; ls "$DIR"').text).toBe(
      'password=[REDACTED:password_assignment]; ls "$DIR"',
    );
    expect(redact('login(password="hunter2x")').text).toBe(
      'login(password="[REDACTED:password_assignment]")',
    );
    expect(redact('curl -u bob:hunter2x https://x.example/a').text).toBe(
      'curl -u bob:[REDACTED:command_credential] https://x.example/a',
    );
    expect(redact('curl https://hooks.slack.com/services/T0/B0/x1').text).toBe(
      'curl https://hooks.slack.com/services/[REDACTED:slack_webhook]',
    );
  });
});

describe('redaction markers', () => {
  it('are whole after one pass and unchanged by the next', () => {
    for (const format of Object.values(FORMATS)) {
      for (let i = 0; i < 10; i++) {
        const [secret, line] = format();
        const once = redact(line(secret)).text;
        expect(withoutMarkers(once), once).not.toContain('REDACTED');
        expect(redact(once)).toEqual({ text: once, redactions: [], state: 'clean' });
      }
    }
  });

  it('keep the text next to them', () => {
    const text = 'cat [REDACTED:high_entropy_secret:ADME].md | sed -n 1p';
    expect(redact(text).text).toBe(text);
  });

  it('are swallowed with the rest of a secret they sit inside', () => {
    const { text } = redact('password=abc[REDACTED:us_ssn]def next');
    expect(text).toBe('password=[REDACTED:password_assignment] next');
  });

  it('survive text that uses private characters of its own', () => {
    const icons = '\uE000 \uE001 \uF8FF';
    const { text } = redact(`${icons} password=hunter2x ${icons}`);
    expect(text).toBe(`${icons} password=[REDACTED:password_assignment] ${icons}`);
  });
});

describe('text that is not secret', () => {
  it.each([
    // Identifiers and hashes.
    'commit 2fd4e1c67a2d28fced849ee1bb76e7391b93eb12',
    'sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    'session 123e4567-e89b-12d3-a456-426614174000',
    'memory 01ARZ3NDEKTSV4RRFFQ69G5FAV was cited',
    'mcp__plugin_playwright_playwright__browser_take_screenshot',
    // Assigned paths.
    'W=/private/tmp/build-501/j/730518264093/workspace; ls "$W"',
    'OUT=/Users/casey/Development/ServiceMesh/ingress-gateway/config',
    'PWD=/srv/apps/storefront ls',
    'docker run -v "$PWD":/work -w /work node:24',
    // Where a secret would be, and is not.
    'curl -u "$USER:$TOKEN" https://api.example.com',
    'docker run -u 1000:1000 node:24',
    'mysql -u root -p app',
    'export PGPASSWORD=$DB_PASSWORD',
    'postgres://app:$DB_PASSWORD@db/app',
    'deploy --token <token>',
    'deploy --token "$(cat token.txt)"',
    'interface Login { password: string; token: string }',
    'body = {"email": email, "password": password}',
    '"jwt-decode": "^4.0.0"',
    // Prose about secrets.
    'The password is required.',
    'the token is base64-encoded',
    'the secret is out',
    'HEROKU_TOKEN is not set',
    'GITHUB_TOKEN environment variable missing',
    'unknown option --password',
    'pass --password to set one',
    'PASS tests/redact.test.js (38 tests)',
  ])('leaves %s', line => {
    expect(redact(line)).toEqual({ text: line, redactions: [], state: 'clean' });
  });

  it('keeps count, type and mode fields of parsed JSON', () => {
    const value = { tokenCount: '12', credentialMode: 'runtime-env', tokens: 'a b' };
    expect(redactJson(value).value).toEqual(value);
  });
});

describe('redactJson', () => {
  it('replaces the whole value of a sensitive field, not only the part it knows', () => {
    const partly = `hunter2 ${'AKIA' + 'IOSFODNN7EXAMPLE'} tail`;
    expect(redactJson({ password: partly }).value).toEqual({
      password: '[REDACTED:password_assignment]',
    });
    // A value that is one known credential keeps the more precise label.
    expect(redactJson({ secret: 'AKIA' + 'IOSFODNN7EXAMPLE' }).value).toEqual({
      secret: '[REDACTED:aws_access_key:MPLE]',
    });
  });

  it('does not count a marker as a new redaction', () => {
    const value = { password: '[REDACTED:password_assignment]' };
    expect(redactJson(value)).toEqual({ value, redactions: [], state: 'clean' });
  });
});

describe('hostile input', () => {
  it.each([
    ['repeated commands', 'curl mysql redis-cli '],
    ['repeated names', 'password'],
    ['a long hyphenated line', 'a-'],
    ['trailing punctuation', ';'],
    ['repeated schemes', 'a://b:'],
    ['unclosed JSON', '"password":"'],
  ])('is scanned in reasonable time: %s', (_name, unit) => {
    const text = `password=${unit.repeat(Math.ceil(60_000 / unit.length))}x`;
    const started = performance.now();
    redact(text);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
