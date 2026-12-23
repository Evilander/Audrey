import { describe, expect, it } from 'vitest';
import { redact, redactJson } from '../dist/src/redact.js';

const raw = String.raw;

// The redactor runs on every tool call, over text that a web page or a package
// can choose. Each case aims at one pattern whose repeated part has
// alternatives, where two that match the same characters take exponential time.
const CASES = {
  'an ampersand before a redirection': ['curl ', 'a&>', ''],
  'ampersands inside words': ['mysql ', 'a&b&c&>d ', ''],
  'quotes that close and quotes that do not': ['curl ', `"a" 'b' "' `, ''],
  'backslashes in a command': ['redis-cli ', raw`\" \' \\ `, ''],
  'a program named again and again': ['', 'mysql -u ', ''],
  'names of programs joined by commas': ['', 'mysql,', ''],
  'paths in a list': ['docker run -v ', '/curl,', ''],
  'every program in turn': ['', 'curl mysql redis-cli mongosh docker login ', ''],
  'an option that never has its value': ['', 'mongosh -p', ' '],
  'docker options in front of a name': ['docker run ', '-e a -it --name=b ', 'mysql -p'],
  'docker options in front of many names': ['', 'docker exec -u a -it mysql ', ''],
  'docker login options': ['docker ', '-a b --c=d ', 'login'],
  'ssh options in front of a name': ['ssh ', '-p 1 -tt -oA=b ', 'mysql -p'],
  'operands of a command that runs nothing': ['find ', 'a -name mysql ', ''],
  'names of managed services': ['', 'brew services start mysql ', ''],
  'sshpass options': ['sshpass ', '-v -P a ', ''],
  'sshpass options joined by commas': ['sshpass -P,', ',-P,', ''],
  'sshpass options in quotes': ['sshpass ', '"-P","x",', ''],
  'sshpass with an open quote': ['', "sshpass'-P", ''],
  'commas after an sshpass option': ['sshpass -P ', ',', ''],
  'names in a list': ['["mysql",', '"mysql","-pa",', ''],
  'names in a list of lines': ['', '- mysql\n- -pa\n', ''],
  'names in open quotes': ['mysql "', `'curl',"$(a "`, ''],
  'names in escaped quotes': ['mysql ', raw`\"/mysql,`, ''],
  'names in open brackets': ['docker run --name ', '(mongosh -p', ''],
  'options that many names share': ['', 'curl -u a ', ''],
  'passwords that many names share': ['', 'mongosh -p a ', ''],
  'a held single quote': ['curl ', raw`'\''a`, ''],
  'escaped quotes after a name': ['mysql ', raw`\"`, ''],
  'quotes that close nothing': ['find ', 'mysql a", ', ''],
  'backslashes after a name': ['mysql ', '\\', ''],
  'backticks between spaces': ['password=', '` a `', ''],
  'open brackets after an option': ['', 'sshpass -p$(', ''],
  'an open substitution': ['password=$(', raw`a "b" 'c' (d) \e `, ''],
  'substitutions that never close': ['', 'password=$(a ', ''],
  'nested parentheses': ['password=$', '(', ''],
  'quotes inside open substitutions': ['password="', `$("'`, ''],
  'quotes and substitutions that open in each other': ['', 'password="$(', ''],
  'substitutions that open in every quote': ['', raw`password="$('\''a`, ''],
  'an open double quote': ['password="', raw`\"a$b$(c)`, ''],
  'an open single quote': ["password='", raw`'\''a`, ''],
  'an open escaped quote': [raw`password=\"`, raw`\\\"a\b`, ''],
  'every part of a bare value': ['password=', raw`a"b'c\d$e`, ' '],
  'open backticks': ['', 'password=`a ', ''],
  'closing brackets': ['password=', ')}]`;,', ''],
  'a substitution of many commands': ['password=$(cat a', ' | cat "$B" -c=d', ')'],
  'a URL password': ['a://b:', raw`\"$(c)$d'e`, ''],
  'a URL user': ['a://', `"a',`, ''],
  'URLs with open quotes': ['', '"a://b:c",)$(a b ', ''],
  'URLs inside substitutions': ['a://b:$(', 'password=)"$(a://b:c@', ''],
  'an open JSON value': ['"password":"', raw`\"a`, ''],
  'open JSON values': ['', '"password":"', ''],
  'an open escaped JSON value': [raw`\"password\":\"`, raw`\\\"a\b`, ''],
  'backslashes in an escaped JSON value': [raw`\"token\":\"`, '\\', ''],
  'JSON tokens in one object': ['{', '"token":"Aa..",', ''],
  'names of variables': ['', 'A_', ' TOKEN'],
  'names of options': ['--', 'a-', 'token'],
  'words before a token': ['', 'access_', 'token=a'],
  'words of a passphrase': ['', 'abc-abc ', '1'],
  'digits of a card number': ['', '1- ', ''],
};

function build([head, unit, tail], length) {
  return head + unit.repeat(Math.ceil(length / unit.length)) + tail;
}

function milliseconds(run) {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe('hostile input', () => {
  it('is scanned in time that grows with its length and not faster', () => {
    // At 1,000 characters this once took seconds, and at 1,600 a minute.
    const text = `rm -rf build # sshpass -P,${',-P,'.repeat(2_500)}`;
    expect(milliseconds(() => redact(text))).toBeLessThan(500);
  });

  it.each(Object.keys(CASES))('is scanned in reasonable time: %s', name => {
    const text = build(CASES[name], 20_000);
    expect(milliseconds(() => redact(text))).toBeLessThan(1000);
    expect(milliseconds(() => redactJson({ output: text, token: text }))).toBeLessThan(1000);
  });

  it('takes time in proportion to its length', () => {
    for (const [name, parts] of Object.entries(CASES)) {
      const text = build(parts, 100_000);
      expect(
        milliseconds(() => redact(text)),
        name,
      ).toBeLessThan(2000);
    }
  }, 60_000);

  it('still gives up its password', () => {
    for (const filler of ['a&>b ', `"a" 'b' `, raw`\" \' `]) {
      const text = `mysql ${filler.repeat(20)} -phunter2x ${filler.repeat(5000)}`;
      expect(redact(text).text).not.toContain('hunter2x');
    }
  });
});
