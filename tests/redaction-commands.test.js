import { describe, expect, it } from 'vitest';
import { redact } from '../dist/src/redact.js';
import { expectRedacted, expectUntouched } from './setup/redaction.js';

const raw = String.raw;

describe('how a password is written on a command line', () => {
  it.each([
    // The quote stands before the option.
    ...[' ', ';', '&', '|'].flatMap(char => [
      `mysql -uroot '-phunt${char}er2x' app`,
      `mysql -uroot "-phunt${char}er2x" app`,
      `curl '-ubob:hunt${char}er2x' https://x.example`,
      `curl '--user=bob:hunt${char}er2x' https://x.example`,
      `sshpass '-phunt${char}er2x' ssh host`,
      `["mysql","-uroot","-phunt${char}er2x"]`,
      `Command '['mysql', '-uroot', '-phunt${char}er2x']' returned 1.`,
    ]),
    `docker login -u bob '-p' hunter2x`,
    `mysql -uroot '-p'hunter2x`,
    // The password begins with a space.
    'mysql -p" hunter2x"',
    `mysql -uroot -p' hunter2x' app`,
    'redis-cli -a " hunter2x" ping',
    'deploy --password " hunter2x"',
    // At the end of a group of options, or after "=".
    'mysql -Bphunter2x app',
    'mysql -NBphunter2x',
    'mysql -vvvphunter2x',
    'mysql -uroot -Nsphunter2x -e "select 1"',
    'sshpass -vp hunter2x ssh host',
    'sshpass -P assword -p hunter2x ssh host',
    'mongodump -u root -phunter2x',
    'mongodump -u root -p=hunter2x',
    'docker login ghcr.io -u bob -phunter2x',
    'docker login -u bob -p=hunter2x',
    // The user holds a space, or comes from a substitution.
    'curl -u "$(id -un):hunter2x" https://x.example',
    'curl -u "$(git config user.email):hunter2x" https://x.example',
    'curl -u "`id -un`:hunter2x" https://x.example',
    `curl -u 'bob smith:hunter2x' https://x.example`,
    // A dash that a word processor made of the hyphen.
    'mysql -uroot \u2013phunter2x',
    // A command that takes the password without an option.
    'redis-cli AUTH hunter2x',
    'redis-cli -h cache auth default hunter2x',
    'mysqladmin password hunter2x',
    'mysqladmin -u root password "hunter2x"',
    // Not the first option of its kind.
    'mysql -p"$OLD_PASSWORD" -phunter2x',
    // Between two apostrophes of prose.
    "if mysql doesn't start -phunter2x, it won't",
  ])('%s', expectRedacted);

  it('leaves the rest of the command', () => {
    const marker = '[REDACTED:command_credential]';
    expect(redact(`mysql -uroot '-phunt;er2x' app`).text).toBe(`mysql -uroot '-p${marker}' app`);
    expect(redact('mysql -p" hunter2x" app').text).toBe(`mysql -p"${marker}" app`);
    expect(redact('curl -u "$(id -un):hunter2x" https://x.example').text).toBe(
      `curl -u "$(id -un):${marker}" https://x.example`,
    );
    expect(redact('["docker", "login", "-p", "hunter2x"]').text).toBe(
      `["docker", "login", "-p", "${marker}"]`,
    );
  });
});

describe('what stands between a program and its password', () => {
  it.each([
    `curl -X POST https://x.example/api -H 'Content-Type: application/json' -d '{\n  "name": "a"\n}' -u admin:hunter2x`,
    'mysql -e "select 1;\nselect 2" -uroot -phunter2x',
    'mysql -h $(cat host | head -1) -uroot -phunter2x',
    'mysql -h `cat host | head -1` -uroot -phunter2x',
    'curl $(cat url | tr -d x) -u bob:hunter2x',
    // The ends of lines on Windows, in PowerShell and in cmd.
    'mysql -uroot \\\r\n  -phunter2x',
    'mysql -uroot `\n  -phunter2x',
    'mysql -uroot ^\r\n  -phunter2x',
    // Much text, in one word and in many.
    `curl https://x.example/${'abcdefghij'.repeat(1000)} -u bob:hunter2x`,
    `curl -d '${'{"a": 1} '.repeat(1000)}' -u bob:hunter2x`,
    `curl ${'-H a:b '.repeat(200)} -u bob:hunter2x`,
  ])('%s', expectRedacted);

  it('can be so long that the password is read in parts', () => {
    const { text } = redact(`mysql -uroot -p${'aB3-'.repeat(1000)} app`);
    expect(text).toBe('mysql -uroot -p[REDACTED:command_credential] app');
  });
});

describe('arguments in a list', () => {
  it.each([
    `Command '['docker', 'login', '-u', 'bob', '-p', 'hunter2x']' returned 1.`,
    'spawn("docker", ["login", "-u", "bob", "-p", "hunter2x"])',
    'execFile("/usr/bin/mysql", ["-uroot", "-phunter2x"])',
    '["docker", "exec", "db", "mysql", "-uroot", "-phunter2x"]',
    '["run", str(n), "mysql", "-uroot", "-phunter2x"]',
    '["mysql","-e","select 1;select 2","-phunter2x"]',
    raw`{\"args\":[\"mysql\",\"-uroot\",\"-phunter2x\"]}`,
    '["deploy","--password","hunter2x"]',
    '[\n  "mysql",\n  "-uroot",\n  "-phunter2x"\n]',
    '[\n  "deploy",\n  "--password",\n  "hunter2x"\n]',
    'command: [mysql, -uroot, -phunter2x]',
    'mysql,-uroot,-phunter2x',
    'command:\n  - mysql\n  - -uroot\n  - -phunter2x\n',
    'command:\n  - "mongosh"\n  - "-u"\n  - "root"\n  - "-p"\n  - "hunter2x"\n',
    '- docker\n- exec\n- db\n- mysql\n- -phunter2x',
    'args:\n  - --password\n  - hunter2x\n',
  ])('%s', expectRedacted);

  it('keep the bracket after them', () => {
    expect(redact('command: [mysql, -uroot, -phunter2x]').text).toBe(
      'command: [mysql, -uroot, -p[REDACTED:command_credential]]',
    );
  });

  it.each([
    // A bare word is a variable.
    'spawn("redis-cli", ["-a", password])',
    'subprocess.run(["mongosh", "-u", user, "-p", password])',
    'args = ["sshpass", "-p", pw, "ssh", host]',
    'subprocess.run(["mysql", "-uroot", f"-p{password}"])',
    'os.system(f"mysql -uroot -p{password} app")',
    "spawn('curl', ['-u', `${user}:${pass}`, url])",
    '["deploy", "--password", password]',
    // Options of docker.
    `['docker', 'run', '--name', 'mongo', '-p', '8081:8081', 'mongo']`,
    '- docker\n- run\n- --network\n- mongo\n- -p\n- 8081:8081',
    '{"service":"mongo","args":["-p","8081"]}',
  ])('%s holds no password', expectUntouched);
});

describe('the program that takes a password', () => {
  it.each([
    'MYSQL.EXE -uroot -phunter2x',
    'curl.EXE -u bob:hunter2x https://x.example',
    'Curl -u bob:hunter2x https://x.example',
    '$MYSQL -uroot -phunter2x',
    '${MYSQL_BIN} -phunter2x',
    'mysql-8.0 -phunter2x',
    'mysql5.7 -phunter2x',
    'mysql-client -phunter2x',
    'mysql.cmd -phunter2x',
    'mysql.bat -phunter2x',
    'valkey-cli -a hunter2x ping',
    'keydb-cli -a hunter2x ping',
    'nerdctl login -u bob -p hunter2x',
    'helm registry login -u bob -p hunter2x r.example',
    'oc login -u bob -p hunter2x',
    'skopeo login -u bob -p hunter2x r.example',
    'a-registry-tool login -u bob -p hunter2x',
  ])('can be %s', expectRedacted);

  it.each([
    'fd -e sql -x mysql -phunter app',
    'fd . -X mysql -phunter app',
    'fd -x redis-cli -a hunter ping',
    'find . -exec mysql -phunter app',
    'git submodule foreach mysql -phunter app',
    'git bisect run mysql -phunter app',
    'git rebase --exec mysql -phunter app',
    'cargo run -- mysql -phunter app',
    'timeout 5 mysql -phunter app',
    'find mysql -uroot -phunter in the notes',
    'tar xf a.tar --to-command mysql -phunter app',
    'npm start mysql -phunter',
    'nix-shell -p mysql --run mysql -phunter',
    'xargs -I{} mysql -phunter app',
    'sudo -u git mysql -phunter app',
    'env -u git mysql -phunter app',
    'constructor mysql -phunter app',
    'docker run --pull always mysql:8 mysql -phunter app',
    'docker run --entrypoint=mysql mysql:8 -phunter app',
    'kubectl run -it tmp --image=mysql:8 -- mysql -phunter app',
    'op run -- docker login -u bob -p hunter',
    // Letters and digits together are the option of no other program.
    'tar cf - . mysql -phunter2x',
    'grep x mysql -phunter2x',
    'docker run --name mysql mysql:8 -uroot -phunter2x',
    'man mysql says: mysql -phunter',
  ])('runs in %s', expectRedacted);

  it('runs after the image that docker takes it for', () => {
    // Before the image, the same option is a port.
    const { text } = redact('docker run --entrypoint mysql mysql:8 -uroot -p1234:5678 app');
    expect(text).not.toContain('1234:5678');
  });

  it('is not known in a command that is very long', () => {
    expectRedacted(`find ${'./a '.repeat(2000)} mysql -phunter app`);
    expectRedacted(`docker run ${'-e A=b '.repeat(400)} --name mysql img mysql -phunter app`);
  });
});

// Each of these has the name of a client, and after it an option that means
// something else to the program that runs.
describe('ordinary arguments after the name of a client', () => {
  it.each([
    ...['--network mongo', '-h mongo', '--link mongo', '--hostname=mongo'].map(
      option => `docker run -d \\\n  ${option} \\\n  -p 8081:8081 \\\n  mongo-express`,
    ),
    ...[
      '--gpus all',
      '--shm-size 1g',
      '--cap-add X',
      '--log-driver none',
      '--device /dev/fuse',
      '--ulimit nofile=1024',
      '--tmpfs /tmp',
      '--pull always',
      '--memory 2g',
      '-e "A=b c"',
      `-e 'A=b;c'`,
      '-v "/my dir":/data',
      '-v $(pwd):/data',
      '-dit',
    ].map(option => `docker run ${option} --network mongo -p 8081:8081 app`),
    'docker run --name mongo -p ${PORT}:27017 mongo:7',
    'docker run --name mongo -p 27017-27019:27017-27019 mongo:7',
    'docker run -d mysql -p3306:3306',
    `docker run --name web ${'-e A=b '.repeat(40)}--network mongo -p 8081:8081 app`,
    'docker compose --profile mongo -p shop up -d',
    'bob@mac:~$ docker run -d --name mongo -p 8081 mongo:7',
    raw`{"command":"docker run -d \\\n  --network mongo \\\n  -p 8081:8081 app"}`,
    'g++ -I/usr/include/mysql -pthread x.cpp',
    'c++ -I vendor/mysql -pipe -pedantic a.cc',
    'a-compiler -I vendor/mysql -pthread a.cc',
    'make -C vendor/mysql -pn',
    'psql -h mongo -p 5432',
    'pg_dump -h mysql -p5432 app',
    'a-client -h mysql -p5432 app',
    'patch -d vendor/mysql -p1',
    'cargo test mongo -p storage',
    'cargo run --bin mongo -p storage',
    'pytest tests/mongo -p no:cacheprovider',
    'journalctl -u mongo -p err',
    'systemctl show mongo -p MainPID',
    'lsof -c mysql -p1234',
    'nix-shell -p mongosh -p jq',
    'npx serve ./mongo -p 3000',
    'sudo -u root find /var/lib/mysql -print',
    'sudo find /var/lib/mysql -print0',
    'ssh-copy-id mongo -p 2222',
    'DB=mongo mkdir -p data/db',
    'We start mongo with -p 8081 in dev',
    'timeout 5 grep -r mongo -p storage',
    'x) pytest tests/mongo -p no:cacheprovider ;;',
    'a-tool --name mongo -p shop',
    'a-client $MYSQL_HOST -p5432',
    `mysql 'now\nmkdir 'a b' -pv build`,
    'a-server login -p 3000',
    'gh auth login -p https -h github.com',
    'docker run login -p 8080:80',
    'ssh login -p 2222',
    'grep redis-cli auth src',
    'redis-cli get auth',
    'mysqladmin -u root password -h db',
  ])('are left as they are: %s', expectUntouched);
});
