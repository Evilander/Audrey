/**
 * Redaction for secrets, credentials, and three kinds of personal number:
 * payment cards, their security codes, and US social security numbers. Names,
 * email addresses and phone numbers are not recognised and pass through. So
 * does a password that nothing marks as one: a plain word in a sentence, an XML
 * element, or an option this file does not list.
 *
 * Audrey never ingests raw shell output, tool input, or files. Anything that
 * reaches a memory_events row must first be filtered through redact().
 *
 * Rules are intentionally conservative: false positives are far cheaper than
 * leaking a real credential into long-lived memory.
 */

export type RedactionClass =
  | 'aws_access_key'
  | 'openai_api_key'
  | 'anthropic_api_key'
  | 'github_token'
  | 'gitlab_token'
  | 'stripe_live_key'
  | 'stripe_test_key'
  | 'google_api_key'
  | 'slack_token'
  | 'slack_webhook'
  | 'telegram_token'
  | 'generic_bearer'
  | 'basic_auth'
  | 'private_key_block'
  | 'jwt'
  | 'url_credentials'
  | 'password_assignment'
  | 'command_credential'
  | 'credit_card_number'
  | 'cvv'
  | 'us_ssn'
  | 'signed_url_signature'
  | 'session_cookie'
  | 'high_entropy_secret'
  | 'passphrase';

interface RedactionRule {
  readonly class: RedactionClass;
  readonly pattern: RegExp;
  readonly replacement: (match: string, ...groups: string[]) => string;
  /** The pattern ends where a value starts. What ends that beside whitespace. */
  readonly stops?: string;
  /** Whether the text on both sides of a match shows that it is no secret. */
  readonly exempt?: (match: string, before: string, after: string) => boolean;
}

export interface RedactionHit {
  class: RedactionClass;
  count: number;
}

export interface RedactionResult {
  text: string;
  redactions: RedactionHit[];
  state: 'clean' | 'redacted';
}

function tokenPlaceholder(className: RedactionClass, match: string): string {
  const tail = match.slice(-4).replace(/[^A-Za-z0-9]/g, '');
  const suffix = tail.length === 4 ? `:${tail}` : '';
  return `[REDACTED:${className}${suffix}]`;
}

const MARKER_SYMBOL = /[\uE000-\uF8FF]/g;
const MARKER = /\[REDACTED:[a-z_]+(?::[A-Za-z0-9]{4})?\]/g;

/** The end of one string in JSON or code, `between`, and the start of the next. */
function nextString(between: string): string {
  return ['"', "'", '\\\\"', '\\x60'].map(quote => `${quote}${between}${quote}`).join('|');
}

// Where one command-line argument starts, and where an assigned value of at
// least four characters does. endOfValue finds the rest of it. The quote after
// -p in `sh -c "mysql -p"` ends the command and starts no argument.
const ARGUMENT = String.raw`(?!\\?["'][)}\],:]*(?:\s|$)|${nextString('[)}\\],:]+')})(?=\\?["']\S|\x60[\w/$][^\x60\n]+\x60|[^\s"'|;&\x60\\]|\\[^\n"'])`;
const ASSIGNED = String.raw`(?=(?:\\?["'])?[^\s"'&]{4}|"[^"\n]{4}|'[^'\n]{4}|\\"[^"\n]{4})`;
// What ends each of them, beside whitespace.
const ARGUMENT_STOPS = '|;&`';
const ASSIGNED_STOPS = '&';

// A longer command substitution counts as cut off.
const MAX_SUBSTITUTION = 4000;

/**
 * The index after the bracket that closes the one at `start`, or -1. A quote
 * that does not close either ends the search at every level, which keeps the
 * time in proportion to the length.
 */
function endOfParens(text: string, start: number, limit: number): number {
  let depth = 0;
  for (let i = start; i < limit; i++) {
    const char = text.charAt(i);
    if (char === '\\') i++;
    else if (char === '(') depth++;
    else if (char === ')' && --depth === 0) return i + 1;
    else if (char === '"' || char === "'") {
      const end = endOfQuote(text, i, limit, 'substitution');
      if (end === -1) return -1;
      i = end - 1;
    }
  }
  return -1;
}

/**
 * The index after the quote that closes the one at `start`, or -1. Double
 * quotes hold escapes and substitutions, and single quotes hold one of their own
 * as '\'' or '"'"'.
 */
function endOfQuote(
  text: string,
  start: number,
  limit: number,
  inside: 'line' | 'substitution' = 'line',
): number {
  const quote = text.charAt(start);
  let isCutOff = false;
  for (let i = start + 1; i < limit; i++) {
    const char = text.charAt(i);
    if (char === quote) {
      const isHeld = quote === "'" && (text.startsWith(`'\\''`, i) || text.startsWith(`'"'"'`, i));
      if (!isHeld) return i + 1;
      i = text.indexOf("'", text.indexOf("'", i + 1) + 1);
    } else if (char === '\n' && inside === 'line') {
      return -1;
    } else if (quote === '"' && char === '\\') {
      i++;
    } else if (quote === '"' && !isCutOff && text.startsWith('$(', i)) {
      const end = endOfParens(text, i + 1, Math.min(limit, i + MAX_SUBSTITUTION));
      if (end !== -1) i = end - 1;
      else if (inside === 'substitution') return -1;
      else isCutOff = true;
    }
  }
  return -1;
}

/** The same for the \" of a command that is itself quoted. */
function endOfEscapedQuote(text: string, start: number): number {
  const closing = /(?<!\\)(\\+)"|\n/g;
  closing.lastIndex = start + 1;
  for (let found = closing.exec(text); found?.[1]; found = closing.exec(text)) {
    if (found[1].length === 1) return closing.lastIndex;
  }
  return -1;
}

/**
 * Where the value that starts at `start` ends: after its quotes, or at
 * whitespace or one of `stops`. A quote with a word right after it goes on with
 * the value, and what a substitution holds is part of it, to the end of the line
 * if the substitution is cut off. This is no pattern, because a crafted text can
 * make one scan the same part again and again.
 */
function endOfValue(text: string, start: number, stops: string): number {
  const quote = /^\\?["']/.exec(text.slice(start, start + 2))?.[0] ?? '';
  let end = -1;
  if (quote.length === 1) end = endOfQuote(text, start, text.length);
  else if (quote === '\\"') end = endOfEscapedQuote(text, start);
  if (end !== -1 && !/^(?:\w|:["']\w)/.test(text.slice(end, end + 3))) return end;
  let i = end === -1 ? start + quote.length : end;
  while (i < text.length) {
    const char = text.charAt(i);
    const next = text.charAt(i + 1);
    if (char === '$' && next === '(') {
      end = endOfParens(text, i + 1, Math.min(text.length, i + MAX_SUBSTITUTION));
      if (end === -1) return endOfLine(text, i);
      i = end;
    } else if (char === '`' && /[\w/$]/.test(next) && closesOnLine(text, i)) {
      i = text.indexOf('`', i + 1) + 1;
    } else if (/\s/.test(char) || stops.includes(char)) {
      break;
    } else if (char === '"' || char === "'") {
      if (!/\w/.test(next)) break;
      end = endOfQuote(text, i, text.length);
      i = end === -1 ? i + 1 : end;
    } else if (char === '\\') {
      if (next === '' || next === '\n') break;
      if ((next === '"' || next === "'") && !/\w/.test(text.charAt(i + 2))) break;
      i += 2;
    } else {
      i++;
    }
  }
  return i;
}

function endOfLine(text: string, start: number): number {
  const end = text.indexOf('\n', start);
  return end === -1 ? text.length : end;
}

/** Whether the backtick at `start` has another one after it on its line. */
function closesOnLine(text: string, start: number): boolean {
  const end = text.indexOf('`', start + 1);
  return end !== -1 && !text.slice(start, end).includes('\n');
}

// The rest of one simple command, across backslash-newlines. A separator ends
// it unless it is quoted, and so does "&" unless it joins two characters, as in
// a URL or 2>&1. Bounded, since tool output can repeat a command name often
// enough to make this quadratic. No two alternatives may match at one place, or
// a crafted line would take exponential time.
const SAME_COMMAND = String.raw`(?:[^\n|;&\\"']|\\[\s\S]|&(?=>)|(?<=[^\s&])&(?=[^\s&>])|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|"(?!(?:[^"\\\n]|\\.)*")|'(?![^'\n]*')){0,500}?`;

// Options with a value, and the ones in front of them that have none. Only a
// value that starts with "-" could be read both ways, and none may.
const CONTAINER_VALUE = String.raw`(?:-[a-zA-Z]*[ehlmnpuvw]|--(?:name|hostname|network|net|network-alias|link|volume|volumes-from|mount|env|env-file|label|user|workdir|publish|namespace|container|context|platform|restart|memory|cpus|add-host|ip|index))`;
const CONTAINER_OPTIONS = String.raw`(?:${CONTAINER_VALUE}\s+[^\s-]\S*\s+|-\S+\s+){0,30}`;
const CONTAINER_COMMAND = String.raw`\b(?:docker|podman|nerdctl|kubectl|oc|(?:docker|podman)-compose)(?:\.exe)?\s(?:[^\n|;&"']{0,100}\s)?`;
const SSH_OPTIONS = String.raw`(?:-[46AaCfGgKkMNnqsTtVvXxYy]+\s+|-[BbcDEeFIiJLlmOoPpQRSWw](?:\S+|\s+[^\s-]\S*)\s+){0,30}`;
// The start of a command, where its program is named.
const COMMAND_START = String.raw`(?:^|[\n|;&("'\x60]|[$#%>]\s)\s*(?:sudo\s+|xargs\s+)?(?:[\w.~-]*\/)*`;
// The name is run after all: the word before it says so, or the options after
// it are a client's. A line of prose can start with "find" too.
const RUNS_AFTER_ALL = String.raw`(?<!\b(?:and|by|exec|is|or|ran|run|running|then|try|use|using|via|was|with)\s+)(?!\S{1,200}\s+-(?:[uhDP]|-user|-host|-port))`;

// A published port or a numeric uid:gid, which docker takes under the same
// letters as the programs below take a password. It is docker's own only among
// docker's options, or right after the image, where people misplace a port.
const NUMBER_PAIR = String.raw`(?:[\d.]+:)?\d+:\d+(?:\/[a-z]+)?(?!\S)`;
const DOCKER_RUN = String.raw`\b(?:docker|podman|nerdctl)(?:\.exe)?\s(?:[^\n|;&"']{0,100}\s)?(?:run|create)\s+${CONTAINER_OPTIONS}`;

// Where the name of a program is an argument instead: the container in
// `docker run --name mongo -p 8081`. Anywhere else a program is taken to run,
// since a wrapper this list does not know would otherwise hide a password. The
// text looked at around a name is bounded, since every name is looked at.
const NAMES_ARGUMENT = [
  // The value of an option, or the container, that docker and kubectl take.
  String.raw`\s--?i?name(?:\s+|=)\S{0,200}`,
  String.raw`${CONTAINER_COMMAND}(?:run|create|exec)\s+${CONTAINER_OPTIONS}${CONTAINER_VALUE}(?:\s+|=)\S{0,200}`,
  String.raw`${CONTAINER_COMMAND}exec\s+${CONTAINER_OPTIONS}`,
  String.raw`${DOCKER_RUN}[^\s"']{0,200}(?=\S{1,200}\s+-p\s*${NUMBER_PAIR})`,
  String.raw`${DOCKER_RUN}--entrypoint(?:\s+|=)\S{0,200}(?=\S{1,200}\s+(?:-[pu]\s*|--(?:publish|user)[\s=])${NUMBER_PAIR})`,
  // The host ssh connects to.
  String.raw`\bssh\s+${SSH_OPTIONS}`,
  // An operand of a command that runs no other program.
  String.raw`${COMMAND_START}(?:find|fd|ls|cp|mv|rm|mkdir|rmdir|touch|chown|chmod|tar|rsync|scp|grep|egrep|rg|ag|which|whereis|man|pgrep|pkill|killall|nmap|du|stat|git)\s(?:(?!-(?:exec|ok)(?:dir)?\s|\\n)[^\n|;&"'\x60()]){0,200}${RUNS_AFTER_ALL}`,
  // A package, a service or a container that is managed, not run.
  String.raw`${COMMAND_START}(?:docker|podman|docker-compose|kubectl|systemctl|service|brew|apt|apt-get|yum|dnf|apk|pacman|choco|winget|npm|pnpm|yarn|pip3?|uv|gem|helm)\s+(?:(?!(?:run|exec)\s|\S{0,200}\\n)[^\s|;&"'\x60()]+\s+){0,8}(?:install|i|add|remove|rm|uninstall|upgrade|update|start|stop|restart|reload|status|enable|disable|up|down|logs|pull|push|build|inspect|describe|get|delete|scale|rollout|info|search)\s(?:(?!\\n)[^\n|;&"'\x60()]){0,200}${RUNS_AFTER_ALL}`,
].join('|');

/**
 * A program and the arguments up to one of its options. The program can be
 * quoted with its path, and the path can be a Windows one. The arguments can be
 * an array too, as in ['mysql', '-uroot', '-psecret'].
 */
function programOption(names: string, option: string): string {
  const name = String.raw`(?:${names})(?:\.(?:exe|cmd|bat))?`;
  return String.raw`(?:(?<![\w.@-])|(?<=\\[nrt]))(?=${name}\\?["'\x60]?[\s,])(?<!${NAMES_ARGUMENT})${name}(?=\W)${SAME_COMMAND}(?<=[\s"'])["']?${option}`;
}

// What stands between an option and its value.
const OPTION_GAP = String.raw`(?:\s+|\\?["'],\s*)`;

// A name whose assigned value is a credential. "password" needs no boundary
// before it: PGPASSWORD is one word. A quoted name, as in a config literal or
// env["DB_PASSWORD"], counts only with a quoted value, or the variable in
// `{"password": password}` would be redacted.
const SECRET_NAME = String.raw`(?:password|passwd|(?:\b|_)(?:pwd|secret|secret[_-]?access[_-]?key|api[_-]?key|auth[_-]?token|bearer[_-]?token))(?:["']\]?(?=\s*(?::=|=>|[:=])\s*["']))?`;

/** Splits an ARGUMENT match into its quotes, if any, and what they enclose. */
function unquote(argument: string): { open: string; value: string; close: string } {
  const open = /^\\?["']/.exec(argument)?.[0] ?? '';
  const inner = argument.slice(open.length);
  const close = open && inner.endsWith(open) ? open : '';
  return { open, value: inner.slice(0, inner.length - close.length), close };
}

/** Splits trailing characters in `stops` from the end of a value. */
function splitTrailing(value: string, stops: string): [string, string] {
  let end = value.length;
  while (end > 0 && stops.includes(value.charAt(end - 1))) end--;
  return [value.slice(0, end), value.slice(end)];
}

/**
 * Splits what closes the statement around a bare value from its end. A bracket
 * the value opened belongs to it: getPassword().
 */
function splitClosing(value: string): [string, string] {
  const count = (char: string) => value.split(char).length - 1;
  const unopened = new Map([
    [')', count(')') - count('(')],
    ['}', count('}') - count('{')],
    [']', count(']') - count('[')],
    ['`', count('`') % 2],
  ]);
  let end = value.length;
  while (end > 0) {
    const last = value.charAt(end - 1);
    const left = unopened.get(last) ?? 0;
    if (left <= 0 && last !== ';' && last !== ',') break;
    unopened.set(last, left - 1);
    end--;
  }
  return [value.slice(0, end), value.slice(end)];
}

// Commands that print what a file or a secret store holds, or cut a part out of
// what another one printed.
const PRINTS = /^(?:cat|head|tail|grep|cut|tr|jq|yq|base64|pass|gopass)$/;
const STORE = /^(?:op|bw|vault|aws|gcloud|az|gh|kubectl|security|doppler|secret-tool|openssl)$/;
const STORE_READS =
  /\s(?:(?:get|print|find|access)(?:-[\w-]+)?|read|show|lookup|auth token|rand)(?=\s|$)/;
// An option that takes a secret itself, where a name or a path is not enough.
const SECRET_OPTION = /^--?[\w-]*(?:password|passwd|passphrase|pass|pwd|token|key)(?:=|$)/i;

/** A quoted word that names where a secret is: "$HOME/key", "op://a/b", '.token'. */
function isQuotedReference(text: string): boolean {
  return (
    text.length < 4 ||
    /^(?:\$\{?\w+\}?|~)(?:\/[\w./-]*)?$/.test(text) ||
    /^op:\/\/[\w ./-]+$/.test(text) ||
    /^(?:jsonpath=)?\{?(?:\.[\w-]+)+\}?$/.test(text) ||
    /^\^?[A-Z][A-Z0-9_]+=?$/.test(text)
  );
}

/**
 * Whether a command substitution only reads a secret from somewhere, so its
 * text holds none. One that does anything else, or that quotes a value, may
 * spell the secret out: $(echo hunter2).
 */
function readsSecret(value: string): boolean {
  const inner = /^(?:\$\(([\s\S]*?)\)?|\x60([\s\S]*)\x60)$/.exec(value);
  const command = (inner?.[1] ?? inner?.[2] ?? '').trim();
  if (command.includes('\n')) return false;
  if (/^<\s*[\w./~$-]+$/.test(command)) return true;
  return command.split(/\|\|?/).every((stage, index) => {
    const [name = '', ...words] = stage.trim().match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
    if (index > 0 && name === 'true' && words.length === 0) return true;
    if (!PRINTS.test(name) && !(STORE.test(name) && STORE_READS.test(stage))) return false;
    return words.every((word, i) => {
      const { open, value: text } = unquote(word);
      if (open) return isQuotedReference(text);
      if (
        SECRET_OPTION.test(word) &&
        !/^(?:-|\$)|^$/.test(word.split('=')[1] ?? words[i + 1] ?? '')
      )
        return false;
      if (/^2>(?:\/dev\/null|&1)$/.test(word)) return true;
      return (
        /^(?:--?[\w-]+=)?[\w./:@~%+,*?^$[\]{}-]*=?$/.test(word) &&
        !word.split(/[/:=@]/).some(looksOpaque)
      );
    });
  });
}

/**
 * What stands where a secret would go without being one: a variable that
 * holds it, a documentation placeholder, a type annotation, the path of a
 * directory or key file, or a marker from a rule that ran earlier and knew
 * what kind of credential it was. Only where a shell reads the value does $NAME
 * say where the secret is. In a URL, JSON, prose or single quotes it can be the
 * secret itself.
 */
function isPlaceholder(value: string, expands: boolean): boolean {
  if (!value.replace(MARKER_SYMBOL, '')) return true;
  if (/^\$(?:[A-Z_][A-Z0-9_]{2,}|\{[A-Z_][A-Z0-9_]{2,}\})$/.test(value)) return expands;
  if (isSubstitution(value)) return readsSecret(value);
  if (/^<[a-z][a-z0-9 _-]*>$/i.test(value)) return true;
  if (/^(?:string|number|boolean|null|undefined|true|false|none|any|unknown|str)$/i.test(value)) {
    return true;
  }
  if (!/^(?:~|\.{1,2})?\//.test(value)) return false;
  const names = pathSegments(value.replace(/^~/, ''));
  return names !== undefined && names.length >= 2 && names.every(looksLikeNameSegment);
}

/**
 * The same where a password belongs. People choose passwords, so $SECRET2024
 * is as likely to be one as a variable, and /Kx9f2/Zz81q as a path. Only a
 * plainer variable or a path from a usual place counts.
 */
function isPasswordPlaceholder(value: string, expands: boolean): boolean {
  if (/^\$\{?\w*\d{3}/.test(value)) return false;
  if (
    value.startsWith('/') &&
    !/^\/(?:app|data|etc|home|mnt|opt|private|root|run|srv|tmp|usr|var|Users|Volumes)\//.test(value)
  ) {
    return false;
  }
  return isPlaceholder(value, expands);
}

/** One ordinary word or a hyphenated pair: "required", "case-sensitive", "UTF-8". */
function isPlainWord(value: string): boolean {
  return /^[A-Z]?[a-z]+(?:[-/][a-z]+)*$/.test(value) || /^[A-Z]{2,8}(?:-?\d+)?$/.test(value);
}

/**
 * Whether a value next to a credential's name has the shape of a credential.
 * Only a name earns this looser test. The same UUID or hash anywhere else is
 * an identifier and stays.
 */
function looksOpaque(value: string): boolean {
  if (value.length < 8 || !/^[A-Za-z0-9._~+/=-]+$/.test(value)) return false;
  if (!/\d/.test(value) || !/[A-Za-z]/.test(value)) return false;
  return (
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ||
    /^[0-9a-f]{16,}$/i.test(value) ||
    !looksLikeNameSegment(value)
  );
}

function isSubstitution(value: string): boolean {
  return /^(?:\$\(|\x60)/.test(value);
}

/** The same for a value that can be a substitution with a credential in it. */
function holdsOpaque(value: string): boolean {
  if (!isSubstitution(value)) return looksOpaque(value);
  return value.split(/[^A-Za-z0-9._~+-]+/).some(looksOpaque);
}

/** A type, an encoding, a version, a grammar rule or, without quotes, a property. */
function isCode(value: string, quote: string): boolean {
  return (
    /^(?:u?int|float|utf|base|sha|oauth)-?\d{1,4}$|^v?\d+(?:\.\d+)+$|^\d\*[a-z]+$/i.test(value) ||
    (quote === '' && /^[a-z_]+\d?(?:\.[a-z_]+)+$/i.test(value))
  );
}

// Words that follow an option's name in help text and error messages.
const OPTION_PROSE =
  /^(?:a|an|and|are|argument|as|for|from|flag|if|in|instead|is|must|not|of|on|option|or|parameter|requires|the|to|value|via|was|when|with)$/i;

/** Redacts the argument after `prefix`, keeping its quotes. */
function redactArgument(match: string, prefix: string, argument: string): string {
  const { open, value, close } = unquote(argument);
  if (isPasswordPlaceholder(value, open !== "'") || OPTION_PROSE.test(value)) return match;
  return `${prefix}${open}[REDACTED:command_credential]${close}`;
}

// A quote inside a URL that ends it: whitespace comes next, or the punctuation
// and the next value of the JSON or code around it. In compact JSON the next @
// after "http://a.example" can be an email address in another field. Before
// anything else the quote is part of the password.
const URL_END = String.raw`(?:${nextString('(?:[)}\\]]*[,:]|[)}\\]]+)')}|\\?["'\x60](?:[)}\]]*[,:][{[](?=\\?["'{[\]}\d])|[)}\]>;|&,:]*(?:$|\s|\\[nrt])))`;
// One character of a URL password, a backslash with what it escapes, or a
// command substitution, which can hold spaces and slashes. Both are bounded, or
// a password could run through every URL after it.
const URL_SUBSTITUTION = String.raw`\([^()\n]{0,300}\)`;
const URL_PASSWORD_PART = String.raw`(?:[^\s/\\$]|\\["'\x60\\]|\\(?!["'\x60\\])|\$${URL_SUBSTITUTION}|\$(?!${URL_SUBSTITUTION}))`;

function redactUrlPassword(match: string, prefix: string, password: string): string {
  return isPasswordPlaceholder(password, false) ? match : `${prefix}[REDACTED:url_credentials]@`;
}

const RULES: RedactionRule[] = [
  {
    // AKIA is a long-term key id, ASIA a temporary one.
    class: 'aws_access_key',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: m => tokenPlaceholder('aws_access_key', m),
  },
  {
    class: 'anthropic_api_key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replacement: m => tokenPlaceholder('anthropic_api_key', m),
  },
  {
    class: 'openai_api_key',
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: m => tokenPlaceholder('openai_api_key', m),
  },
  {
    class: 'github_token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g,
    replacement: m => tokenPlaceholder('github_token', m),
  },
  {
    // Personal, deploy, runner, trigger, CI job, SCIM, feed and mail tokens.
    class: 'gitlab_token',
    pattern:
      /\bgl(?:pat|dt|rt|ptt|cbt|soat|ft|imt|agent)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_.-]+)?/g,
    replacement: m => tokenPlaceholder('gitlab_token', m),
  },
  {
    class: 'stripe_live_key',
    pattern: /\b(?:sk|rk|pk)_live_[A-Za-z0-9]{20,}\b/g,
    replacement: m => tokenPlaceholder('stripe_live_key', m),
  },
  {
    class: 'stripe_test_key',
    pattern: /\b(?:sk|rk|pk)_test_[A-Za-z0-9]{20,}\b/g,
    replacement: m => tokenPlaceholder('stripe_test_key', m),
  },
  {
    class: 'google_api_key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: m => tokenPlaceholder('google_api_key', m),
  },
  {
    class: 'slack_token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: m => tokenPlaceholder('slack_token', m),
  },
  {
    // The path is the credential: whoever holds the URL can post.
    class: 'slack_webhook',
    pattern: /\b(hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9/_+-]+/g,
    replacement: (_match, prefix) => `${prefix}[REDACTED:slack_webhook]`,
  },
  {
    class: 'telegram_token',
    pattern: /(?<!\d)\d{8,10}:AA[A-Za-z0-9_-]{32,34}(?![A-Za-z0-9_-])/g,
    replacement: m => tokenPlaceholder('telegram_token', m),
  },
  {
    class: 'jwt',
    // Starts only where a run of these characters starts. With \b, a long
    // hyphenated line was scanned again from every hyphen.
    pattern: /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: m => tokenPlaceholder('jwt', m),
  },
  {
    class: 'private_key_block',
    pattern:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    replacement: () => '[REDACTED:private_key_block]',
  },
  {
    class: 'url_credentials',
    // The user can be empty (redis://:secret@host) or an email address, and
    // the password can hold an unescaped @, so it runs to the last one before
    // the path. Digits up to a closing quote are a port. Some JSON encoders
    // escape the slashes.
    pattern: new RegExp(
      String.raw`(?<=[A-Za-z0-9])(:\\?\/\\?\/(?:(?!${URL_END})[^\s:/])*:)(?!\d{2,5}\\?["'\x60][)}\];,\s])((?:(?!${URL_END})${URL_PASSWORD_PART}){1,2000})@`,
      'g',
    ),
    replacement: redactUrlPassword,
  },
  {
    class: 'generic_bearer',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g,
    replacement: () => 'Bearer [REDACTED:generic_bearer]',
  },
  {
    // GitHub's scheme. Only the header name tells it from a hash after "token".
    class: 'generic_bearer',
    pattern: /\b(Authorization["']?\s*[:=]\s*["']?token\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: (_match, prefix) => `${prefix}[REDACTED:generic_bearer]`,
  },
  {
    class: 'basic_auth',
    pattern: /\bBasic\s+[A-Za-z0-9+/=]{12,}\b/g,
    replacement: () => 'Basic [REDACTED:basic_auth]',
  },
  {
    class: 'credit_card_number',
    pattern: /\b(?:\d[ -]?){13,19}\b/g,
    replacement: (match: string) => {
      const digits = match.replace(/[^0-9]/g, '');
      if (digits.length < 13 || digits.length > 19) return match;
      if (!isLikelyCard(digits)) return match;
      return tokenPlaceholder('credit_card_number', digits);
    },
  },
  {
    class: 'cvv',
    pattern: /\b(?:cvv|cvc|cvn|cid)\s*[:=]?\s*(\d{3,4})\b/gi,
    replacement: (match: string) => match.replace(/\d{3,4}$/, '[REDACTED:cvv]'),
  },
  {
    class: 'us_ssn',
    pattern: /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
    replacement: () => '[REDACTED:us_ssn]',
  },
  {
    class: 'signed_url_signature',
    pattern: /([?&](?:X-Amz-Signature|sig|signature|token)=)[^&\s"']+/gi,
    replacement: (match: string) => {
      const parts = match.match(/^([?&](?:X-Amz-Signature|sig|signature|token)=)/i);
      const prefix = parts ? parts[1] : '';
      return `${prefix}[REDACTED:signed_url_signature]`;
    },
  },
  {
    class: 'session_cookie',
    pattern:
      /\b(?:session|sid|sessionid|connect\.sid|JSESSIONID|PHPSESSID|laravel_session)=([A-Za-z0-9%._-]{8,})/gi,
    replacement: (match: string) => {
      const eq = match.indexOf('=');
      const name = eq > 0 ? match.slice(0, eq + 1) : match;
      return `${name}[REDACTED:session_cookie]`;
    },
  },
  {
    // JSON that is only text here (a request body, a printed config) gets the
    // decision redactJson makes for the same field once parsed, also when the
    // text was cut off inside the value.
    class: 'password_assignment',
    pattern: /("([\w.-]+)"\s*:\s*")((?:[^"\\\n]|\\.)+)("|(?=\\?(?:\n|$)))/g,
    replacement: redactJsonField,
    exempt: isTextToken,
  },
  {
    // JSON inside a quoted string, where every quote is escaped. One with more
    // backslashes than the quotes around the value is part of it.
    class: 'password_assignment',
    pattern:
      /((\\{1,3}")([\w.-]+)\2\s*:\s*\2)((?:[^"\\\n]|\\+(?!["\\])|(?!\2)\\+")+)(\2|(?=\\*(?:\n|$)))/g,
    replacement: (match, open, _quote, key, value, close) =>
      redactJsonField(match, open, key, value, close),
    exempt: isTextToken,
  },
  {
    class: 'password_assignment',
    pattern: /((\\?")([\w.-]+)\2\s*:\s*)(\d+)(?![\w.])/g,
    replacement: (match, prefix, quote, key, digits) =>
      isNumericPassword(key, digits)
        ? `${prefix}${quote}[REDACTED:password_assignment]${quote}`
        : match,
    exempt: isModelToken,
  },
  {
    // Keep this after named credential formats so a caller writing
    // `api_key: <token>` gets a key-assignment redaction, not a generic one.
    class: 'password_assignment',
    pattern: new RegExp(String.raw`(${SECRET_NAME}\s*(?::=|=>|[:=])\s*)${ASSIGNED}`, 'gi'),
    stops: ASSIGNED_STOPS,
    replacement: (match, prefix, argument) => {
      const standsForValue = /pass/i.test(prefix) ? isPasswordPlaceholder : isPlaceholder;
      const { open, value, close } = unquote(argument);
      const [secret, after] = close ? [value, close] : splitClosing(value);
      // A shell assigns without spaces, and a header in a command has no quote
      // after its colon. The rest are literals in code and config files.
      const expands = open
        ? open !== "'" && /[\w-]=$/.test(prefix)
        : /[\w-](?:=|:\s*)$/.test(prefix);
      if (standsForValue(secret, expands)) return match;
      return `${prefix}${open}[REDACTED:password_assignment]${after}`;
    },
  },
  {
    // An environment variable named in text or passed as an argument, with a
    // value beside it: `HEROKU_TOKEN 01234567-89ab-…`.
    class: 'password_assignment',
    pattern: new RegExp(
      String.raw`\b((?:[A-Z][A-Z0-9]*_)*(?:TOKEN|SECRET|PASS|PASSWORD|SSHPASS|(?:API|ACCESS|SECRET|PRIVATE|AUTH|SIGNING|ENCRYPTION|MASTER)_KEY)(?:\s*[=:]\s*|\s+))${ARGUMENT}`,
      'g',
    ),
    stops: ARGUMENT_STOPS,
    replacement: (match, prefix, argument) => {
      const { open, value, close } = unquote(argument);
      const assigned = /PASS\s*=\s*$/.test(prefix);
      if (
        isPlaceholder(value, open !== "'") ||
        !(holdsOpaque(value) || (assigned && value.length >= 4))
      ) {
        return match;
      }
      return `${prefix}${open}[REDACTED:password_assignment]${close}`;
    },
  },
  {
    // A token is also a variable, a type and a count in code, so only a value
    // of digits, or digits and letters, that is not an expression counts. What
    // comes before the name is checked after it: that is several times faster.
    class: 'password_assignment',
    pattern:
      /(token(?<=(?<![\w-])(?<!\b(?:max|min|per|unexpected|invalid)\s)-{0,2}(?:(?:x|access|refresh|auth|api|session|id|csrf|xsrf|bearer|bot|deploy|login|user)[_-]?){0,3}token)["']?\s*(?::=|=>(?=\s*["'])|[:=])\s*(["']?))([\w~+/=@!#%^*-][\w.~+/=@!#%^*-]{3,})(?![\w.([])/gi,
    replacement: (match, prefix, quote, value) =>
      /^\d+$/.test(value) || (/\d/.test(value) && /[a-z]/i.test(value) && !isCode(value, quote))
        ? `${prefix}[REDACTED:password_assignment]`
        : match,
    exempt: isModelToken,
  },
  {
    class: 'password_assignment',
    pattern: new RegExp(
      String.raw`\b((password|passwd|passphrase|passcode|pin|secret|api[ _-]?key|access[ _-]?key|(?:access |auth )?token)\s+(?:(?:was\s+)?(?:set|changed|reset)\s+to|(?:is|was)(?:\s+now)?):?\s+)${ARGUMENT}`,
      'gi',
    ),
    stops: ARGUMENT_STOPS,
    replacement: (match, prefix, name, argument) => {
      const { open, value, close } = unquote(argument);
      const [secret, stop] = splitTrailing(value, '.,:!?)');
      const isSecret = /^pin$/i.test(name)
        ? /^\d{4,8}$/.test(secret)
        : /^pass/i.test(name)
          ? secret.length >= 4 && (close !== '' || !isPlainWord(secret))
          : looksOpaque(secret);
      if (!isSecret || isPlaceholder(secret, false)) return match;
      return `${prefix}${open}[REDACTED:password_assignment]${stop}${close}`;
    },
  },
  {
    // `--password=x` is an assignment above; this is the same with a space.
    class: 'command_credential',
    pattern: new RegExp(
      String.raw`(?<![\w-])(--(?:[a-z0-9]+-)*(?:password|passwd|pass|passphrase)\s+)(?!-)${ARGUMENT}`,
      'gi',
    ),
    stops: ARGUMENT_STOPS,
    replacement: (match, prefix, argument) => redactArgument(match, prefix, argument),
  },
  {
    class: 'command_credential',
    pattern: new RegExp(
      String.raw`(?<![\w-])(--(?:[a-z0-9]+-)*(?:token|secret|api-?key|access-key|secret-key)[ =]\s*)(?!-)${ARGUMENT}`,
      'gi',
    ),
    stops: ARGUMENT_STOPS,
    replacement: (match, prefix, argument) =>
      holdsOpaque(unquote(argument).value) ? redactArgument(match, prefix, argument) : match,
  },
  {
    class: 'command_credential',
    pattern: new RegExp(
      String.raw`((?:\bsshpass(?:\.exe)?(?:[\s"',]+-(?:v|P\s*\S+)){0,4}[\s"',]+-p(?:${OPTION_GAP})?|(?:${programOption('redis-cli', '-a')}|\b(?:docker|podman)(?:\.exe)?\\?["']?(?:\s+-[\w-]+(?:[ =][^\s-]\S*)?){0,4}\s+login\b${SAME_COMMAND}\s-p|${programOption('mongo(?:sh|dump|restore|export|import|stat|top|files)?', '-p')})${OPTION_GAP}(?!--[a-z])))${ARGUMENT}`,
      'g',
    ),
    stops: ARGUMENT_STOPS,
    replacement: redactArgument,
  },
  {
    // MySQL clients take the password attached: -pSECRET. A bare -p prompts.
    class: 'command_credential',
    pattern: new RegExp(
      String.raw`(${programOption(String.raw`mysql\w*|mariadb(?:-\w+)?`, '-p')})${ARGUMENT}`,
      'g',
    ),
    stops: ARGUMENT_STOPS,
    replacement: redactArgument,
  },
  {
    // -u can end a group of short options that take no value, as in -sSu.
    class: 'command_credential',
    pattern: new RegExp(
      String.raw`(${programOption('curl', String.raw`(?:-[#0-46afgijklnpqsvBGIJLMNORSZ]*[uU](?:${OPTION_GAP})?|--(?:proxy-)?user(?:${OPTION_GAP}|=))`)})(?=(?:\\?["'])?[^\s:]*:)${ARGUMENT}`,
      'g',
    ),
    stops: ARGUMENT_STOPS,
    replacement: (match, prefix, argument) => {
      const { open, value, close } = unquote(argument);
      const colon = value.indexOf(':');
      const password = value.slice(colon + 1);
      if (colon === -1 || isPasswordPlaceholder(password, open !== "'")) return match;
      return `${prefix}${open}${value.slice(0, colon)}:[REDACTED:command_credential]${close}`;
    },
  },
  {
    // Independent of looksLikeWordIdentifier: catches space-separated BIP39
    // mnemonics (which never form a single token at all) and hyphen-joined
    // word runs long enough that they're implausible as identifiers.
    class: 'passphrase',
    pattern: /\b[a-z]{3,12}(?:[ -][a-z]{3,12}){7,}\b/g,
    replacement: (match: string) => {
      const words = match.split(/[ -]/);
      return looksLikeOrdinaryProse(words) ? match : '[REDACTED:passphrase]';
    },
  },
  {
    class: 'high_entropy_secret',
    pattern: /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{32,}(?![A-Za-z0-9+/=_-])/g,
    replacement: (match: string) =>
      looksLikeHighEntropySecret(match) ? tokenPlaceholder('high_entropy_secret', match) : match,
  },
];

function isLikelyCard(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    const ch = digits.charAt(i);
    let d = ch.charCodeAt(0) - 48;
    if (d < 0 || d > 9) return false;
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }

  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Snake_case / kebab-case / dotted identifiers (MCP tool names, env vars,
 * long function names) can clear the length and entropy bars, but a real
 * base64/base64url secret essentially never splits on separators into three
 * or more purely alphabetic runs. Redacting identifiers destroys the guard
 * signals that reference them ("[REDACTED] failed 2x recently"), so exempt
 * this shape explicitly.
 *
 * Each segment must be consistently cased (all-lowercase or all-uppercase)
 * the way machine identifiers are. This also exempts short (fewer than
 * eight words) all-lowercase dash-joined phrases such as
 * "correct-horse-battery-staple" — real Diceware passphrases are not
 * reliably title-cased, but narrowing this exemption further would start
 * misclassifying real identifiers as secrets. Longer lowercase word runs
 * (BIP39-length passphrases and mnemonics) are still caught below by the
 * dedicated 'passphrase' rule, which does not consult this exemption.
 */
function looksLikeWordIdentifier(value: string): boolean {
  const segments = value.split(/[_\-.]+/).filter(Boolean);
  if (segments.length < 3) return false;
  return segments.every(
    segment => (/^[a-z]+$/.test(segment) || /^[A-Z]+$/.test(segment)) && segment.length <= 20,
  );
}

/**
 * Common English function words. A real Diceware/BIP39 passphrase is drawn
 * from a wordlist chosen for randomness, so a run of eight or more such
 * words essentially never contains one of these; ordinary prose of the same
 * length almost always does. This is what lets the 'passphrase' rule below
 * catch bare word-salad secrets without flagging normal sentences.
 */
const PASSPHRASE_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'to',
  'of',
  'in',
  'on',
  'at',
  'for',
  'with',
  'as',
  'by',
  'from',
  'that',
  'this',
  'these',
  'those',
  'it',
  'its',
  'he',
  'she',
  'they',
  'we',
  'you',
  'not',
  'has',
  'have',
  'had',
  'will',
  'would',
  'can',
  'could',
  'should',
  'do',
  'does',
  'did',
  'if',
  'then',
  'than',
  'so',
  'no',
  'yes',
  'my',
  'your',
  'his',
  'her',
  'our',
  'their',
  'what',
  'which',
  'who',
  'when',
  'where',
  'why',
  'how',
  'all',
  'any',
  'some',
  'more',
  'most',
  'other',
  'such',
  'only',
  'own',
  'same',
  'too',
  'very',
  'just',
  'about',
  'into',
  'over',
  'after',
  'before',
  'between',
  'during',
  'without',
  'under',
  'again',
  'once',
  'here',
  'there',
  'near',
]);

function looksLikeOrdinaryProse(words: string[]): boolean {
  return words.some(word => PASSPHRASE_STOPWORDS.has(word));
}

/**
 * Filesystem paths share the secret alphabet (letters, digits, /, -, _),
 * and a mixed-case POSIX path past 32 chars can cross the entropy gate —
 * which would mangle cwd/file metadata at encode time and silently break
 * project scoping and grounding. Two or more separator-delimited clean
 * segments is a path shape; base64 material essentially never splits into
 * clean segments and, unlike paths, routinely contains '+' or '='.
 *
 * Path shape is not an exemption. A blanket exemption was measurably
 * unsafe: an AWS secret access key draws from an alphabet that includes
 * '/', so about one in seventeen lands in this segment shape by chance
 * alone — not "deliberately formatted to look like a path", just unlucky —
 * and every one of those stayed plaintext. Instead the token is judged by
 * its segments. A path is mostly names, and names come in one case
 * (`node_modules`, `AppData`, `README`, a hex hash); random material split
 * on '/' is mixed-case in every piece. Judging the whole token by entropy
 * was what redacted `/tmp/audrey-grounding-Ab3xQz/project`, every macOS
 * `/var/folders/...` temp dir, and nix-store paths: one short random
 * segment among ordinary names was enough to lift the total past the bar.
 */
function pathSegments(value: string): string[] | undefined {
  if (/[+=]/.test(value)) return undefined;
  const segments = value.split('/');
  if (segments.length < 2) return undefined;
  if (!segments.every(segment => segment.length <= 64 && /^[A-Za-z0-9._~-]*$/.test(segment))) {
    return undefined;
  }
  return segments.filter(Boolean);
}

// Lowercase, UPPERCASE, or Titlecase words joined by . _ ~ -. CamelCase is
// deliberately not a name: a random mixed-case run parses as CamelCase too,
// and admitting it would hand the blanket exemption back.
function looksLikeNameSegment(segment: string): boolean {
  return segment
    .split(/[._~-]+/)
    .filter(Boolean)
    .every(
      part => /^[a-z0-9]+$/.test(part) || /^[A-Z0-9]+$/.test(part) || /^[A-Z][a-z0-9]+$/.test(part),
    );
}

/**
 * Entropy floor for a path-shaped token in which two or more segments look
 * random, where the whole token is still the unit judged. Calibrated
 * against a corpus of real absolute, relative, temp-dir and toolchain
 * paths, whose highest observed token entropy was 4.33, and against
 * randomly generated 40-character AWS secret access keys, whose path-shaped
 * subset bottomed out at the same figure but sat at 4.75 by the median.
 * 4.4 clears every real path in that corpus while leaving about one in four
 * thousand keys below the bar.
 */
const PATH_SHAPE_ENTROPY_MIN = 4.4;
const GENERIC_ENTROPY_MIN = 4.0;

function clearsEntropyBar(value: string, bar: number): boolean {
  const entropy = shannonEntropy(value);
  if (/^[a-f0-9]+$/i.test(value)) {
    // Git SHA-1 (40), git tree/blob hashes, SHA-256 hex (64) are not secrets on their
    // own. Only treat hex strings as secrets if they're long enough that they exceed
    // common public-hash sizes (>=80 hex chars) AND have hash-grade entropy.
    return value.length >= 80 && entropy >= 3.3;
  }
  return entropy >= bar;
}

function looksLikeHighEntropySecret(value: string): boolean {
  if (value.length < 32) return false;
  if (looksLikeWordIdentifier(value)) return false;
  const classes = [
    /[a-z]/.test(value),
    /[A-Z]/.test(value),
    /\d/.test(value),
    /[+/_=-]/.test(value),
  ].filter(Boolean).length;
  if (classes < 2) return false;

  // A shell assignment is judged by what it assigns: OUT=/srv/build/app is
  // a path, and its "=" would otherwise rule the path shape out.
  const segments = pathSegments(value.replace(/^[A-Za-z_][A-Za-z0-9_-]*=(?=[~./])/, ''));
  if (segments) {
    const random = segments.filter(segment => !looksLikeNameSegment(segment));
    if (random.length === 0) return false;
    // One odd segment among names is a temp-dir suffix, a content hash, or a
    // credential used as a directory name; only the last is a secret, and
    // it is long enough to be judged on its own.
    if (random.length === 1) {
      const [segment] = random;
      return (
        segment !== undefined &&
        segment.length >= 32 &&
        clearsEntropyBar(segment, GENERIC_ENTROPY_MIN)
      );
    }
    return clearsEntropyBar(value, PATH_SHAPE_ENTROPY_MIN);
  }
  return clearsEntropyBar(value, GENERIC_ENTROPY_MIN);
}

/**
 * Swaps each marker for one private-use character while the rules run. A
 * marker names a credential and ends in four characters of it, so the rules
 * would otherwise read `_secret:ABCD]` as an assignment and redact the marker
 * itself, on this pass or the next one over the same text.
 */
class MarkerSymbols {
  private readonly symbols = new Map<string, string>();
  private readonly markers = new Map<string, string>();
  private readonly used: Set<string>;
  private next = 0xe000;

  constructor(input: string) {
    // Terminal icon fonts live in this range too. Never reuse one of theirs.
    this.used = new Set(input.match(MARKER_SYMBOL));
  }

  hide(text: string): string {
    return text.replace(MARKER, marker => {
      const known = this.symbols.get(marker);
      if (known) return known;
      while (this.used.has(String.fromCharCode(this.next))) this.next++;
      if (this.next > 0xf8ff) return marker;
      const symbol = String.fromCharCode(this.next++);
      this.symbols.set(marker, symbol);
      this.markers.set(symbol, marker);
      return symbol;
    });
  }

  show(text: string): string {
    return text.replace(MARKER_SYMBOL, symbol => this.markers.get(symbol) ?? symbol);
  }
}

// How far from a match a rule looks for what exempts it.
const NEARBY = 200;

/** Replaces what a rule matches, with the value after it for a rule that takes one. */
function replaceMatches(
  text: string,
  { pattern, stops }: RedactionRule,
  replace: (match: string, groups: string[], before: string, after: string) => string,
): string {
  let result = '';
  let copied = 0;
  pattern.lastIndex = 0;
  for (let found = pattern.exec(text); found; found = pattern.exec(text)) {
    const [name, ...groups] = found;
    let end = found.index + name.length;
    if (stops !== undefined) {
      const start = end;
      end = endOfValue(text, start, stops);
      groups.push(text.slice(start, end));
    }
    const match = text.slice(found.index, end);
    const before = text.slice(Math.max(0, found.index - NEARBY), found.index);
    result += text.slice(copied, found.index);
    result += replace(match, groups, before, text.slice(end, end + NEARBY));
    copied = end;
    pattern.lastIndex = end;
  }
  return copied === 0 ? text : result + text.slice(copied);
}

export function redact(input: string): RedactionResult {
  if (!input) {
    return { text: '', redactions: [], state: 'clean' };
  }

  const counts = new Map<RedactionClass, number>();
  const markers = new MarkerSymbols(input);
  let text = markers.hide(input);

  for (const rule of RULES) {
    text = replaceMatches(text, rule, (match, groups, before, after) => {
      const replaced = rule.replacement(match, ...groups);
      if (replaced === match || rule.exempt?.(match, before, after)) return match;
      counts.set(rule.class, (counts.get(rule.class) ?? 0) + 1);
      return markers.hide(replaced);
    });
  }
  text = markers.show(text);

  const redactions: RedactionHit[] = [...counts.entries()].map(([cls, count]) => ({
    class: cls,
    count,
  }));

  return {
    text,
    redactions,
    state: redactions.length === 0 ? 'clean' : 'redacted',
  };
}

/**
 * Matches the sensitive word as a whole underscore/dash-delimited component
 * anywhere in the key, not only as its suffix. Canonical credential fields
 * are compounds — aws_secret_access_key, stripe_secret_key,
 * refresh_token_expires_at — and a suffix-anchored pattern misses every one
 * of them, which also stops redactJson's sensitive-ancestor fallback from
 * covering their values. Plurals stay unmatched ('tokens', 'credentials'
 * without the trailing delimiter are ordinary count/collection fields).
 */
const SENSITIVE_KEY_PATTERN =
  /(^|_|-)(password|passwd|pwd|secret|passphrase|credential|api[_-]?key|auth[_-]?token|bearer[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?token|jwt|aws[_-]?secret|token)([_-]|$)/i;

// In camelCase only the last word says what the field holds: dbPassword is a
// password, credentialMode and tokenCount are not.
const SENSITIVE_CAMEL_KEY =
  /[a-z0-9](?:Password|Passwd|Passphrase|Secret|Token|ApiKey|AccessKey|PrivateKey)$/;

// nextPageToken marks a place in a list and opens nothing.
const CURSOR_KEY = /(?:^|[a-z_-])(?:page|sync|continuation|cancellation)[_-]?token$/i;

// A field a person fills in, or a one-time code, where a number can be the
// whole secret. Numbers under a longer name with "token" in it are counts,
// limits and expiry times.
const PASSWORD_KEY = /(?:password|passwd|pwd|passphrase|passcode|secret|^token)$/i;

function isSensitiveKey(key: string): boolean {
  return (
    SENSITIVE_KEY_PATTERN.test(key) || (SENSITIVE_CAMEL_KEY.test(key) && !CURSOR_KEY.test(key))
  );
}

function isNumericPassword(key: string, digits: string): boolean {
  return digits.length >= 4 && PASSWORD_KEY.test(key);
}

// The kinds of token a lexer has. {"type":"bearer","token":…} is not one.
const LEXER_TYPE =
  /"type\\*"\s*:\s*\\*"(?:punct|ident|keyword|string|num|literal|operator|name|comment|template|reg|bool|null|jsx|eof|newline|indent|dedent|white|space|word|symbol|paren|brac|comma|colon|semi|tag|attr|delim|separator|int|float|char|var|func|const)/i;
// What a language model reports next to a token of text.
const MODEL_OUTPUT = /\btoken_(?:str|id)\b|\blogprobs?\b/;

/** What shares an object with a match, out of the text on both sides of it. */
function siblings(before: string, after: string): string {
  return `${/[^{}]*$/.exec(before)?.[0] ?? ''} ${/^[^{}]*/.exec(after)?.[0] ?? ''}`;
}

/** One lowercase word that can be said aloud, which a random string rarely is. */
function isLowercaseWord(value: string): boolean {
  return /^[a-z]+$/.test(value) && /[aeiouy]/.test(value) && !/[^aeiouy]{5}/.test(value);
}

/**
 * Whether a "token" field is a piece of text and no credential: a lexer reports
 * {"token":"identifier"}, or something short beside a type. All digits, or
 * digits with letters, are as likely to be a code that someone was sent.
 */
function isTextToken(match: string, before: string, after: string): boolean {
  const value = /^\\*"token\\*"\s*:\s*\\*"([\s\S]{0,15}?)\\*"$/.exec(match)?.[1];
  if (value === undefined) return false;
  if (value.length < 4 || isLowercaseWord(value)) return true;
  const nearby = siblings(before, after);
  if (MODEL_OUTPUT.test(nearby)) return true;
  if (/\d/.test(value) && /^\d+$|[a-z]/i.test(value)) return false;
  return LEXER_TYPE.test(nearby);
}

/** The same for a token a language model reports by its number. */
function isModelToken(match: string, before: string, after: string): boolean {
  return /^\W*token\W/.test(match) && MODEL_OUTPUT.test(siblings(before, after));
}

function redactJsonField(
  match: string,
  open: string,
  key: string,
  value: string,
  close: string,
): string {
  // Package names look like keys: "jwt-decode": "^4.0.0".
  const version =
    /^[~^]?\d+(?:\.\d+){1,3}(?:-(?:alpha|beta|canary|dev|next|pre|rc)(?:\.?\d+)*)?$/.test(value);
  if (!isSensitiveKey(key) || CURSOR_KEY.test(key)) return match;
  const standsForValue = /pass/i.test(key) ? isPasswordPlaceholder : isPlaceholder;
  if (version || standsForValue(value, false)) return match;
  return `${open}[REDACTED:password_assignment]${close}`;
}

/**
 * Assigns an own property without ever going through [[Set]]. A literal key
 * named "__proto__" on a normal object triggers Object.prototype's accessor
 * via bracket/dot assignment, silently swapping the object's prototype
 * instead of storing the value — this is how redactJson previously lost or
 * corrupted a payload nested under a "__proto__" key.
 */
function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function redactJson(value: unknown): {
  value: unknown;
  redactions: RedactionHit[];
  state: 'clean' | 'redacted';
} {
  const counts = new Map<RedactionClass, number>();

  function addHits(hits: RedactionHit[]): void {
    for (const hit of hits) {
      counts.set(hit.class, (counts.get(hit.class) ?? 0) + hit.count);
    }
  }

  function walk(node: unknown, parentKey?: string, sensitiveAncestor = false): unknown {
    if (node == null) return node;
    if (typeof node === 'string') {
      // Try specific pattern redaction first so a value like
      // { OPENAI_API_KEY: "sk-..." } is tagged openai_api_key, not the
      // generic password_assignment class.
      const r = redact(node);
      const sensitive = sensitiveAncestor || (parentKey && isSensitiveKey(parentKey));
      // In a sensitive field a match on part of the value leaves the rest of
      // a secret behind, so only a marker standing alone is enough.
      if (!sensitive || !r.text.replace(MARKER, '')) {
        addHits(r.redactions);
        return r.text;
      }
      if (node.length > 0) {
        counts.set('password_assignment', (counts.get('password_assignment') ?? 0) + 1);
        return '[REDACTED:password_assignment]';
      }
      return node;
    }
    if (Array.isArray(node)) {
      return node.map(item => walk(item, parentKey, sensitiveAncestor));
    }
    if (typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        const keyRedaction = redact(key);
        if (keyRedaction.redactions.length > 0) addHits(keyRedaction.redactions);
        const redactedKey = keyRedaction.text;
        const keyIsSensitive = isSensitiveKey(key) || keyRedaction.redactions.length > 0;
        setOwnProperty(out, redactedKey, walk(val, key, sensitiveAncestor || keyIsSensitive));
      }
      return out;
    }
    if (typeof node === 'number' && parentKey && isNumericPassword(parentKey, String(node))) {
      counts.set('password_assignment', (counts.get('password_assignment') ?? 0) + 1);
      return '[REDACTED:password_assignment]';
    }
    return node;
  }

  const redactedValue = walk(value);
  const redactions: RedactionHit[] = [...counts.entries()].map(([cls, count]) => ({
    class: cls,
    count,
  }));
  return {
    value: redactedValue,
    redactions,
    state: redactions.length === 0 ? 'clean' : 'redacted',
  };
}

export function summarizeRedactions(hits: RedactionHit[]): string {
  if (hits.length === 0) return 'clean';
  return hits.map(h => `${h.class}:${h.count}`).join(',');
}

function markerForHit(text: string, hit: RedactionHit): string {
  const pattern = new RegExp(`\\[REDACTED:${hit.class}(?::[^\\]]+)?\\]`);
  return text.match(pattern)?.[0] ?? `[REDACTED:${hit.class}]`;
}

/**
 * Truncate already-redacted text without cutting redaction markers in half.
 * If a marker would be omitted by the prefix budget, preserve the marker class
 * near the truncation suffix so logs/memories still prove what was removed.
 */
export function truncateRedactedText(
  text: string,
  maxChars: number,
  redactions: RedactionHit[] = [],
): string {
  if (text.length <= maxChars) return text;

  const suffix = '...[truncated]';
  const initialBudget = Math.max(0, maxChars - suffix.length);
  let prefix = text.slice(0, initialBudget).trimEnd();
  const missingMarkers = [
    ...new Set(
      redactions
        .map(hit => markerForHit(text, hit))
        .filter(marker => text.includes(marker) && !prefix.includes(marker)),
    ),
  ];

  if (missingMarkers.length > 0) {
    const markerSuffix = ` ${missingMarkers.join(' ')}`;
    if (markerSuffix.length + suffix.length >= maxChars) {
      return `${markerSuffix.trim()}${suffix}`.slice(0, maxChars);
    }
    const budget = maxChars - suffix.length - markerSuffix.length;
    prefix = text
      .slice(0, budget)
      .replace(/\s*(?:Bearer\s*)?\[REDACTED:[^\]]*$/i, '')
      .replace(/\s*Bearer$/i, '')
      .trimEnd();
    return `${prefix}${markerSuffix}${suffix}`;
  }

  prefix = prefix.replace(/\s*(?:Bearer\s*)?\[REDACTED:[^\]]*$/i, '').trimEnd();
  return `${prefix}${suffix}`;
}
