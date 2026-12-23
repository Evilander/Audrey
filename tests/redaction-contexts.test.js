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

describe('what a shell puts in place of a password', () => {
  it.each([
    // A command that spells the secret out.
    'password=$(echo hunter2)',
    'PGPASSWORD=$(echo hunter2) psql -h db',
    'password="$(printf %s hunter2x)"',
    'password=`echo hunter2x`',
    'DB_PASS=`echo hunter2x` ./run.sh',
    'curl -u "bob:$(echo hunter2)" https://x.example',
    'mysql -uroot -p$(echo hunter2x) app',
    'mysql -uroot -p"$(printf %s hunter2x)" app',
    'sshpass -p $(echo hunter2x) ssh host',
    'deploy --password "$(echo hunter2x)"',
    'TOKEN=$(echo hUnter2xQ9)',
    '{"password":"$(echo hunter2)"}',
    'git clone https://x:$(echo hunter2)@git.example/o/r',
    // A command that reads, next to one that does not.
    'password=$(cat /etc/app/key || echo hunter2x)',
    'password=$(cat /etc/app/key; echo hunter2x)',
    'password=$(cat <<< hunter2x)',
    'password=$(cat <(echo hunter2x))',
    'password=$(cat <<EOF\nhunter2x\nEOF\n)',
    'password=$(cat /etc/app/key\necho hunter2x)',
    'password=$(cat key)$(echo hunter2x)',
    // A quoted value, or one handed to an option that takes a secret.
    "password=$(vault read 'hunter2x')",
    'password=$(cat "hunter2x")',
    'password=$(vault kv get --token hunter2x secret/db)',
    'password=$(vault kv get -token=hunter2x secret/db)',
    'password=$(security unlock-keychain -p hunter2x)',
    // Cut off before the closing bracket.
    'password=$(echo hunter2x',
    'mysql -uroot -p"$(echo hunter2x',
    // Nothing expands a variable's name here, so it may be the password.
    'postgres://app:$HUNTER@db/app',
    'https://bob:${HUNTER}@x.example/a',
    '{"password":"$HUNTER"}',
    '{"client_secret": "${HUNTER}"}',
    raw`{\"password\": \"$HUNTER\"}`,
    "{'password': '$HUNTER'}",
    'password: "$HUNTER"',
    `os.environ["DB_PASSWORD"] = "$HUNTER"`,
    "mysql -uroot -p'$HUNTER' app",
    "export DB_PASSWORD='$HUNTER'",
  ])('redacts %s', expectRedacted);

  it.each([
    'export PGPASSWORD=$DB_PASSWORD',
    'PGPASSWORD="${DB_PASSWORD}" psql -h db',
    'mysql -uroot -p"$DB_PASSWORD" app',
    'deploy --password $DB_PASSWORD --env prod',
    'curl -H "X-Api-Key: $API_KEY" https://x.example',
    'POSTGRES_PASSWORD: ${DB_PASSWORD}',
    'PGPASSWORD=$(cat ~/.pgpass-app) psql -h db',
    'DB_PASSWORD=$(cat /run/secrets/db_password 2>/dev/null || true)',
    'DB_PASSWORD=$(<~/.config/app/password)',
    'DB_PASSWORD="$(cat "$HOME/.config/app/password")"',
    'API_KEY=`cat ~/.key` ./run.sh',
    'API_KEY=$(pass show work/api | head -1)',
    'API_KEY=$(op read "op://Private/API key/credential")',
    'password=$(vault kv get -field=password secret/db)',
    'password=$(aws secretsmanager get-secret-value --secret-id prod/db --query SecretString)',
    'PASSWORD=$(gcloud secrets versions access latest --secret=db-password)',
    'PASSWORD=$(security find-generic-password -a "$USER" -s app-db -w)',
    `PASSWORD=$(kubectl get secret db -o jsonpath='{.data.password}' | base64 -d)`,
    `PASSWORD=$(grep '^DB_PASSWORD=' .env | cut -d= -f2- | tr -d '\\n')`,
    'PASSWORD=$(openssl rand -hex 24)',
    'mysql -uroot -p$(cat /run/secrets/root) app',
    'curl -u "bob:$(cat ~/.token)" https://x.example',
    'git clone https://x:$(gh auth token)@git.example/o/r',
    'TOKEN=$(curl -s https://auth.example/token -d grant_type=client | jq -r .access_token)',
    'login(password=$(cat key), user=bob)',
    // A closing backtick in Markdown is not an argument.
    'Run `mysql -u root -p` to connect, then `quit`.',
  ])('leaves %s', expectUntouched);

  it('takes a whole argument, whatever quotes it is in', () => {
    expect(redact(raw`sh -c "mysql -p\"hunter 2x\" app"`).text).toBe(
      raw`sh -c "mysql -p\"[REDACTED:command_credential]\" app"`,
    );
    expect(redact(raw`mysql -p'hunt'\''er2x' app`).text).toBe(
      "mysql -p'[REDACTED:command_credential]' app",
    );
    expect(redact('mysql -uroot -p"hunter2x').text).toBe(
      'mysql -uroot -p"[REDACTED:command_credential]',
    );
    expect(redact(raw`sh -c "PGPASSWORD=\"hunter2x\" psql"`).text).toBe(
      raw`sh -c "PGPASSWORD=\"[REDACTED:password_assignment]\" psql"`,
    );
  });
});

describe('JSON that is only text', () => {
  it.each([
    raw`{\"password\":\"hunt\\\"er2x\"}`,
    raw`{\"password\":\"hunt\\\\er2x\"}`,
    raw`{\\\"password\\\":\\\"hunter2x\\\"}`,
    // Cut off inside the value.
    '{"access_token":"hunter2x',
    raw`{\"access_token\":\"hunter2x`,
    '{"access_token":"hunter2x\n...[truncated]',
  ])('redacts %s', expectRedacted);

  it('keeps the fields around a redacted one', () => {
    expect(
      redact(raw`{\"user\":\"bob\",\"password\":\"hunter\\\"2x\",\"port\":\"5432\"}`).text,
    ).toBe(
      raw`{\"user\":\"bob\",\"password\":\"[REDACTED:password_assignment]\",\"port\":\"5432\"}`,
    );
  });

  it.each([
    raw`{\"path\":\"C:\\\\Users\\\\casey\",\"name\":\"say \\\"hi\\\"\"}`,
    '{"next_page_token":"abc","name":"cut off he',
  ])('leaves %s', expectUntouched);
});
