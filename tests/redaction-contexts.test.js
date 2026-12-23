import { describe, expect, it } from 'vitest';
import { redact, redactJson } from '../dist/src/redact.js';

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
    'the password is $HUNTER',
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

describe('passwords on a command line', () => {
  it.each([
    // Whatever runs the program.
    'timeout 5',
    'timeout -k 5 10',
    'timeout --signal=KILL 5s',
    'winpty',
    'stdbuf -oL',
    'ionice -c 3',
    'strace -f -e trace=network',
    'nice -n 10',
    'sudo -u postgres -H',
    'sudo --user=postgres',
    'su - postgres -c',
    'caffeinate -i',
    'flock /tmp/lock',
    'chroot /mnt',
    'a-wrapper-nobody-knows --its option',
    'if !',
    'please run',
    'find it with',
    'docker exec -u root db',
    'docker exec -it mysql',
    'docker run --rm --name db mysql:8',
    'docker compose exec -T db',
    'kubectl exec -n prod db-0 --',
    'ssh -p 2222 deploy@host',
    'ssh -i key mysql',
    'find . -name dump.sql -exec',
    'find . | xargs',
  ])('are found after %s', wrapper => {
    expectRedacted(`${wrapper} mysql -uroot -phunter2x app`);
    expectRedacted(`${wrapper} redis-cli -a hunter2x ping`);
    expectRedacted(`${wrapper} mongosh -u root -p hunter2x`);
    expectRedacted(`${wrapper} curl -u bob:hunter2x https://x.example`);
  });

  it.each([
    `sh -c 'mysql -uroot -phunter2x app'`,
    `bash -lc "cd app && mysql -uroot -phunter2x app"`,
    raw`{\"command\":\"bash -c 'mysql -uroot -phunter2x app'\"}`,
    raw`{"command":"cd app\nmysql -uroot -phunter2x app"}`,
    // Paths, on Windows too, and quotes around them.
    '$MYSQL_HOME/bin/mysql -uroot -phunter2x',
    '/opt/homebrew/opt/mysql@8.0/bin/mysql -uroot -phunter2x',
    raw`C:\mysql\bin\mysql -uroot -phunter2x`,
    raw`C:\mysql\bin\mysql.exe -uroot -phunter2x`,
    raw`& "C:\Program Files\MySQL\MySQL Server 8.0\bin\mysql.exe" -uroot -phunter2x`,
    raw`{"command":"\"C:\\Program Files\\MySQL\\bin\\mysql.exe\" -uroot -phunter2x"}`,
    raw`"C:\redis\redis-cli.exe" -a hunter2x ping`,
    raw`"C:\curl\curl.exe" -u bob:hunter2x https://x.example`,
    '"docker" login -u bob -p hunter2x',
    'docker --context prod login -u bob -p hunter2x',
    'sshpass -v -p hunter2x ssh host',
    // The arguments as an array, which is how Python reports a failed command.
    `Command '['mysql', '-uroot', '-phunter2x']' returned non-zero exit status 1.`,
    'spawn("mongosh", ["-u", "root", "-p", "hunter2x"])',
    'CMD ["redis-cli", "-a", "hunter2x"]',
    // Quotes and escapes in and around the argument.
    `mysql -uroot '-phunter2x' app`,
    raw`mysql -uroot -phunter\ 2x app`,
    `curl -u bob:"hunter 2x" https://x.example`,
    `curl -u 'bob':'hunter2x' https://x.example`,
    // A command that takes names, on the line before.
    raw`{"command":"rm -f dump.sql\nredis-cli -a hunter2x ping"}`,
    raw`{"command":"docker compose up -d\nmongosh -u root -p hunter2x"}`,
    // The first name is an argument and the second is the program.
    'docker run --name mysql mysql mysql -uroot -phunter2x',
    'docker run --entrypoint mysql mysql:8 -uroot -phunter2x',
    'docker exec -u mysql mysql mysqldump -phunter2x app',
  ])('are found in %s', expectRedacted);

  it.each([
    'docker run -d --name mongo -p 8081 mongo:7',
    'docker run -d --name=mongo -p 8081 mongo:7',
    'docker run -d --rm -v /srv/mongo -p 8081 mongo:7',
    'docker run -d -e DB_HOST=mongo -p 8081 app:1',
    'docker run -d --network mongo -p 8081 app:1',
    'docker exec mongo mkdir -p data/db',
    'docker exec -it -u root mongo mkdir -p data/db',
    'docker compose exec mongo mkdir -p data/db',
    'docker compose up -d mongo -p storefront',
    'kubectl exec -n prod mongo -- mkdir -p data/db',
    'ssh mongo mkdir -p /srv/data',
    'ssh -t -i ~/.ssh/key mongo mkdir -p /srv/data',
    'ssh mysql -p2222',
    'find . -name mysql -print',
    'find /opt/mysql -path "*/x" -prune',
    'grep -r redis-cli -a src',
    'git log --grep mongo -p src/db.ts',
    'cp -r mongo -p backup',
    'apt-get install -y mysql -purge',
    'npm install --save mysql -production',
    'brew services restart mongo -a all',
    'mongosh -u root -p --authenticationDatabase admin',
    'mysql -h db -u root -p app',
    'mysql_upgrade && mkdir -pv build',
  ])('are not seen in %s', expectUntouched);
});

describe('two numbers joined by a colon', () => {
  it.each([
    ['curl -u 1000:482913 https://x.example', '482913'],
    ['curl -u "1000:482913" https://x.example', '482913'],
    ['curl --user 1000:4829 https://x.example', ':4829'],
    ['docker ps && curl -u 1000:482913 https://x.example', '482913'],
    ['docker run --rm curlimages/curl -u 1000:482913 https://x.example', '482913'],
    ['docker run --entrypoint curl curlimages/curl -u 1000:482913 https://x.example', '482913'],
    ['mysql -uroot -p1234:5678 app', '1234:5678'],
    ['docker exec db mysql -uroot -p1234:5678 app', '1234:5678'],
    ['docker run --rm mysql:8 mysql -h db -p1234:5678 app', '1234:5678'],
    ['docker run --rm mysql -uroot -p1234:5678 app', '1234:5678'],
    ['redis-cli -a 1234:5678 ping', '1234:5678'],
    ['mongosh -u root -p 1234:5678', '1234:5678'],
    ['docker login -u bob -p 1234:5678 ghcr.io', '1234:5678'],
    ['sshpass -p 1234:5678 ssh host', '1234:5678'],
  ])('are a password in %s', (line, secret) => {
    expect(redact(line).text).not.toContain(secret);
  });

  it.each([
    'docker run -p 27017:27017 mongo:7',
    'docker run -d mongo -p 27017:27017',
    'docker run -d mongo -p 127.0.0.1:27017:27017/tcp',
    'podman run --rm --name mysql -p3306:3306 mysql:8',
    'docker run -d -v db:/var/lib/mysql -p 3306:3306 mysql:8',
    'docker create --name mysql -u 999:999 -p3306:3306 mysql:8',
    'docker run -u 1000:1000 curlimages/curl https://x.example',
    'docker run --entrypoint curl -u 1000:1000 curlimages/curl https://x.example',
    'chown 1000:1000 data',
  ])('are a port or a user in %s', expectUntouched);
});

describe('a field named token', () => {
  it.each([
    ['{"token":"1234"}', '1234'],
    ['{"token":"48291377"}', '48291377'],
    ['{"token": 482913}', '482913'],
    ['{"token":"ab12"}', 'ab12'],
    ['{"token":"hunter2"}', 'hunter2'],
    ['{"token":"Swordfish"}', 'Swordfish'],
    ['{"token":"QWERTYUIOP"}', 'QWERTYUIOP'],
    ['{"token":"xkcdqwpz"}', 'xkcdqwpz'],
    ['{"token":"p@ss"}', 'p@ss'],
    [raw`{\"token\":\"482913\"}`, '482913'],
    ["{'token': 'hunter2'}", 'hunter2'],
    // A type that is not a lexer's, and digits beside one that is.
    ['{"type":"bearer","token":"Swordfish"}', 'Swordfish'],
    ['{"type":"access","token":"482913"}', '482913'],
    ['{"type":"Numeric","token":"482913"}', '482913'],
    ['[{"type":"Punctuator"},{"token":"Swordfish"}]', 'Swordfish'],
    ['token=482913', '482913'],
    ['token=hunter2 make deploy', 'hunter2'],
    ['TOKEN=hunter2 make deploy', 'hunter2'],
    ['verify --token=482913', '482913'],
    ['token: a1b2c3', 'a1b2c3'],
    ['$token = "hunter2"', 'hunter2'],
    ['self.token = "hunter2"', 'hunter2'],
    [`'token' => 'hunter2',`, 'hunter2'],
    ['https://x.example/a?access_token=hunter2&page=2', 'hunter2'],
    ['X-Token: hunter2', 'hunter2'],
  ])('is redacted in %s', (line, secret) => {
    const { text } = redact(line);
    expect(text).not.toContain(secret);
    expect(redact(text)).toEqual({ text, redactions: [], state: 'clean' });
  });

  it('is redacted when a one-time code was parsed as a number', () => {
    expect(redactJson({ token: 482913, token_count: 4096, tokens: 5120 }).value).toEqual({
      token: '[REDACTED:password_assignment]',
      token_count: 4096,
      tokens: 5120,
    });
  });

  it.each([
    // A lexer.
    '{"token":"identifier"}',
    '{"token":"=>"}',
    '{"type":"Punctuator","token":"..."}',
    '{"type":"Punctuator","value":1,"token":">>>="}',
    '{"token":"ClassName","type":"Identifier","start":4}',
    raw`{\"type\":\"Keyword\",\"token\":\"NULL\"}`,
    // A language model.
    '{"token":"Hello","logprob":-0.31}',
    '{"token": 7785, "logprob": -0.31}',
    "{ score: 0.5, token: 7785, token_str: ' Paris' }",
    // Code, types, counts and grammars.
    'const token = tokens[12345];',
    'const token = await getToken2(user);',
    'token = req2.headers.auth',
    'token: string;',
    'token: uint32',
    'token = 1*tchar',
    'max_token=4096',
    'max token: 4096',
    'cost per token: 0.0015',
    'tokens: 4096',
    'SyntaxError: Unexpected token: 1234',
    'Unexpected token } in JSON at position 1234',
  ])('is left in %s', expectUntouched);
});

describe('ordinary commands and code', () => {
  it.each([
    'docker compose -p shop up -d mongo redis',
    `docker exec -it redis redis-cli -h localhost -p 6379 -n 1 keys '*'`,
    `docker exec db mysql -uroot -e 'show databases'`,
    'docker run --rm -it --network shop mongo:7 mongosh --host mongo --port 27017',
    'docker run -d -e MYSQL_DATABASE=app -v mysql:/var/lib/mysql -p 3306:3306 mysql:8',
    'kubectl logs mysql-0 -c mysql -p',
    'mysql -h 127.0.0.1 -P 3306 -u root app -e "select 1"',
    `mongosh --quiet --eval 'db.runCommand({ping:1})'`,
    `redis-cli --scan --pattern 'user:*' | xargs -a - redis-cli del`,
    'redis-cli -u redis://localhost:6379 info',
    'curl -fsSL https://x.example/install.sh | bash -s -- -u nobody:nogroup',
    `curl -X POST -d '{"user":"a:b"}' https://x.example`,
    'npm i mysql && npx tsc -p tsconfig.json',
    'node scripts/seed.js mysql && tsc -p .',
    'sh -c "mysql -uroot -p" && echo "done"',
    '{"command":"mysql -uroot -p","cwd":"/srv/app"}',
    'sshpass -f ~/.pw ssh -p 2222 host',
    'echo "$TOKEN" | docker login ghcr.io -u bob --password-stdin',
    'gcc -o app main.c -lmysqlclient -pthread',
    'DATABASE_URL=mysql://localhost:3306/app npm test',
    'token = jwt.sign({ sub: 1 }, key)',
    '{"prompt_tokens":1200,"completion_tokens":300}',
  ])('are left as they are: %s', expectUntouched);
});
