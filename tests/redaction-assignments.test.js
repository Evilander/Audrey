import { describe, expect, it } from 'vitest';
import { redact } from '../dist/src/redact.js';
import { expectRedacted, expectUntouched } from './setup/redaction.js';

const raw = String.raw;

describe('an assigned password', () => {
  it.each([
    // A space or a newline after the opening of a substitution.
    'PGPASSWORD=$( echo hunter2x ) psql -h db',
    'PGPASSWORD=$( printf %s hunter2x ) psql',
    'DB_PASSWORD=$(  echo hunter2x)',
    'PASSWORD=$(\n  echo hunter2x\n)',
    'password=$(\techo hunter2x)',
    'PGPASSWORD=` echo hunter2x` psql',
    'PGPASSWORD=` echo hunter2x ` psql',
    // A quote, an escape or an ampersand among the first characters.
    `PGPASSWORD=$'hunter2x' psql`,
    raw`password="ab\"hunter2x"`,
    raw`password = "a\"hunter2x"`,
    raw`PGPASSWORD='it'\''shunter2x' psql`,
    `PGPASSWORD=a"hunter2x" psql`,
    `PGPASSWORD='a'"hunter2x" psql`,
    'PGPASSWORD=""hunter2x',
    raw`DB_PASSWORD=p\&hunter2x`,
    `DB_PASSWORD='p&'hunter2x`,
    'DB_PASSWORD=a&bhunter2x',
    // The quotes stand around the name too.
    ...[' ', ';', '&', '|'].flatMap(char => [
      `docker run -e "MYSQL_ROOT_PASSWORD=hunt${char}er2x" mysql:8`,
      `env 'PGPASSWORD=hunt${char}er2x' psql`,
      `export "PGPASSWORD=hunt${char}er2x"`,
      `deploy '--password=hunt${char}er2x' --env prod`,
      `environment:\n  - "POSTGRES_PASSWORD=hunt${char}er2x"`,
      `["docker","run","-e","MYSQL_ROOT_PASSWORD=hunt${char}er2x","mysql:8"]`,
    ]),
    // Names for the password of a client.
    'REDISCLI_AUTH=hunter2x redis-cli ping',
    'mysql --pass=hunter2x app',
    'redis-cli --pass=hunter2x ping',
    'gpg --passphrase=hunter2x -d a.gpg',
  ])('is found in %s', expectRedacted);

  it('ends where its value does', () => {
    const marker = '[REDACTED:password_assignment]';
    expect(redact('/login?password=hunter2x&user=bob').text).toBe(
      `/login?password=${marker}&user=bob`,
    );
    expect(redact('PASSWORD=hunter2x && ls').text).toBe(`PASSWORD=${marker} && ls`);
    expect(redact('{"error": "password=hunter2x is wrong"}').text).toBe(
      `{"error": "password=${marker} is wrong"}`,
    );
    expect(redact(`connect(client_secret=c['secret'],password="hunter2x")`).text).toBe(
      `connect(client_secret=c['secret'],password="${marker}")`,
    );
    expect(redact('docker run -e "DB_PASSWORD=hunt er2x" app').text).toBe(
      `docker run -e "DB_PASSWORD=${marker}" app`,
    );
    // These quotes hold a command, or more fields than one.
    expect(redact('sh -c "PGPASSWORD=hunter2x psql app"').text).toBe(
      `sh -c "PGPASSWORD=${marker} psql app"`,
    );
    expect(redact(`ssh host 'PGPASSWORD=hunter2x psql app'`).text).toBe(
      `ssh host 'PGPASSWORD=${marker} psql app'`,
    );
    expect(redact('watch "PGPASSWORD=hunter2x psql -h db app"').text).toBe(
      `watch "PGPASSWORD=${marker} psql -h db app"`,
    );
    expect(redact('psql "password=hunter2x host=db"').text).toBe(
      `psql "password=${marker} host=db"`,
    );
  });

  it.each([
    'PGPASSWORD=$( cat /run/secrets/pw ) psql',
    'watch "PGPASSWORD=$DB_PASSWORD psql app"',
    'password=""',
    `password='' user=bob`,
    'const url = "/login?password=" + encodeURIComponent(pw);',
    `connect(client_id=c['client_id'],client_secret=c['client_secret'],scopes=c['scopes'])`,
    'password=f"{password}"',
    'Set `password=` in the file or `user=` on the line.',
    // A marker that was cut short, with the next field after it.
    '{"path":"/a_secret:[REDACTED:jwt:ABCD],"content":"import x"}',
  ])('is not seen in %s', expectUntouched);
});

describe('a substitution that reads a password', () => {
  it.each([
    `PASSWORD=$(jq -n --arg p hunter2x '$p')`,
    'PASSWORD=$(cat x | tr a hunter2x)',
    'PASSWORD=$(vault read Hunter2xQ9)',
    'PASSWORD=$(cat ${X:-hunter2x})',
    'PASSWORD=$(cat {hunter2x,})',
    'PASSWORD=$(security find-generic-password -w hunter2x)',
    'PASSWORD=$(az keyvault secret show --value hunter2x)',
    'PASSWORD=$(aws sts get-session-token --token-code hunter2x)',
    'PASSWORD=$(bw get password app --session hunter2x)',
    'PASSWORD=$(openssl enc -d -aes-256-cbc -k hunter2x -in f)',
    `PASSWORD=$(sed 's/.*/hunter2x/' f)`,
    'PASSWORD=$(op item get "hunter2x" --fields password)',
    'PASSWORD=$(sudo echo hunter2x)',
  ])('is redacted when it holds one: %s', expectRedacted);

  it.each([
    'PASSWORD=$(cat "/run/secrets/pw")',
    `PASSWORD=$(cat '/run/secrets/pw')`,
    'PASSWORD=$(cat "./pw.txt")',
    'PASSWORD=$(cat /run/secrets/pw 2> /dev/null)',
    'PASSWORD=$(jq -r .password < cfg.json)',
    'PASSWORD=$(sudo cat /etc/x)',
    'PASSWORD=$(terraform output -raw db_password)',
    'PASSWORD=$(sops -d s.yaml | yq .pw)',
    'PASSWORD=$(ansible-vault view vars.yml)',
    'PASSWORD=$(lpass show --password app)',
    'PASSWORD=$(op item get "GitHub" --fields password)',
    'PASSWORD=$(security find-generic-password -s "my app" -w)',
    'PASSWORD=$(aws ssm get-parameter --name "/app/db" --query "Parameter.Value" --output text)',
    'PASSWORD=$(printenv PW)',
    `PASSWORD=$(sed -n 's/^PW=//p' .env)`,
  ])('is left when it holds none: %s', expectUntouched);

  it('keeps the path that a corrected command changes', () => {
    expect(redact('PGPASSWORD=$(cat "/run/secrets/db") psql').text).toContain('/run/secrets/db"');
  });
});
