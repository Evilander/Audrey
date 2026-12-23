/**
 * Finds the passwords that programs take on their command line: mysql -pSECRET,
 * redis-cli -a SECRET, curl -u user:SECRET, docker login -p SECRET.
 *
 * The same letters mean other things to other programs, and the name of a
 * database client is also the name of containers, hosts and directories. So
 * this reads the words of the command a name stands in, the way a shell would,
 * and decides what the name is there. A name is taken to run unless the words
 * before it say otherwise, since a wrapper nobody listed would otherwise hide a
 * password.
 */

import { CommandFinder, type Command, type Word } from './command-words.js';
import {
  endOfBackticks,
  endOfParens,
  endOfQuote,
  lastQuote,
  quoteAt,
  unquote,
} from './quoted-text.js';

export interface CommandPassword {
  /** Where the password stands, without the quotes around it. */
  start: number;
  end: number;
  /** Whether a shell puts the value of a $NAME in its place. */
  expands: boolean;
  /** Whether it is the name of a variable in a template: {password}. */
  isVariable: boolean;
}

type Program = 'mysql' | 'mongo' | 'redis' | 'curl' | 'sshpass' | 'login';

/**
 * What the name is in its command: a program that runs, a word that belongs to
 * another program, one that docker takes among its own options, the image that
 * docker runs, or none of these for sure.
 */
type Use = 'program' | 'argument' | 'container' | 'image' | 'unclear';

// A name after more words than this is not looked up in its command. A text can
// hold thousands of names.
const MAX_WORDS_BEFORE = 300;

const NAME =
  /(?:(mysql\w*|mariadb(?:-\w+)?)|(mongo(?:sh|dump|restore|export|import|stat|top|files)?)|((?:redis|valkey|keydb)-cli)|(curl)|(sshpass)|(login))(?:-?\d[\d.]*|-client)?(?:\.(?:exe|cmd|bat))?(?=\}?(?:\\*["'\x60])?(?:[\s,]))/gi;
const PROGRAMS: Program[] = ['mysql', 'mongo', 'redis', 'curl', 'sshpass', 'login'];

// A long dash is what a word processor makes of a hyphen.
const DASH = '[-\u2013\u2014]';
// The mysql clients take a password attached, also at the end of a group of
// options that have no value. A bare -p prompts.
const MYSQL_OPTION = new RegExp(`^${DASH}[?#ABCEFGHIKLNOQUVXYabcdfgijklnoqrstvwxyz]*p`);
const PASSWORD_OPTION = new RegExp(`^${DASH}p=?`);
const REDIS_OPTION = new RegExp(`^${DASH}a$`);
const CURL_OPTION = new RegExp(
  `^${DASH}(?:[#0-46afgijklnpqsvBGIJLMNORSZ]*[uU]|-(?:proxy-)?user(?:=|$))`,
);
const SSHPASS_OPTION = new RegExp(`^${DASH}[vV]*p`);

// What docker takes as a published port, and the pair of numbers that is one or
// a uid:gid. Anything else after the same letter is no option of docker's.
const PORTS =
  /^(?:\[[\da-f:]+\]:)?(?:[\d.-]*|\$\{?\w+\}?)(?::(?:[\d.-]*|\$\{?\w+\}?)){0,2}(?:\/(?:tcp|udp|sctp))?$/i;
const NUMBER_PAIR = /^(?:[\d.]+:)?\d+:\d+(?:\/[a-z]+)?$/;
// What follows -p in the options of compilers, find and package managers.
const PLAIN_FLAG =
  /^(?:thread|ipe|edantic|edantic-errors|ie|g|rint\w?|rune|erm|ath|urge|roduction)$/;

// An option whose value names something, so the program is not that value.
const NAMING_OPTION =
  /^--?(?:h|i?name|host|hostname|server|network|net|link|service|unit|profile|bin|features|package|project|db|database|container|pod|cluster|filter|tag|label|alias|image)$/;
const COMMAND_KEY = /^\W*(?:entrypoint|command|cmd|exec|run|program)=/i;
const USER_OPTION = new RegExp(`^${DASH}(?:u|-user(?:name)?(?:=|$))|^mongodb(?:\\+srv)?:`);

// Programs that run the command after their options, with the letters of those
// options that have a value.
const RUNNERS = new Map([
  ['sudo', 'CDghpRrTtUu'],
  ['doas', 'Cu'],
  ['env', 'CSu'],
  ['nice', 'n'],
  ['nohup', ''],
  ['time', 'fo'],
  ['timeout', 'ks'],
  ['xargs', 'adEILnPsR'],
  ['exec', 'a'],
  ['command', ''],
]);
const RUNNER_VALUE = /^--(?:user|group|host|prompt|chdir|chroot|role|type|signal|kill-after)$/;
const SSH_VALUE = 'BbcDEeFIiJLlmOoPpQRSWw';

// Programs that run no other, whose arguments can be the name of one.
const TAKES_NAMES =
  /^(?:find|fd|ls|cp|mv|rm|mkdir|rmdir|touch|chown|chmod|tar|rsync|scp|sftp|grep|egrep|rg|ag|which|whereis|pgrep|pkill|killall|nmap|du|stat|git|cat|head|tail|less|sed|awk|patch|lsof|journalctl|systemctl|ssh-copy-id|ssh-keygen|nix-shell|psql|pg_\w+|createdb|dropdb|cargo|pytest|gcc|g\+\+|cc|c\+\+|clang|clang\+\+|make|tsc|vitest|jest)$/;
// Except after one of these, where a command begins.
const RUNS_NEXT = new Map([
  ['find', /^-(?:exec|ok)(?:dir)?$/],
  ['fd', /^(?:-[xX]|--exec(?:-batch)?)$/],
  ['git', /^(?:foreach|run|-x|--exec)$/],
  ['tar', /^--to-command$/],
  ['cargo', /^--$/],
  ['nix-shell', /^--(?:run|command)$/],
]);
// Programs that install or manage what one of their arguments names.
const MANAGERS =
  /^(?:service|brew|apt|apt-get|yum|dnf|apk|pacman|choco|winget|npm|pnpm|yarn|pip3?|uv|gem|helm)$/;
const MANAGES =
  /^(?:install|i|add|remove|rm|uninstall|upgrade|update|start|stop|restart|reload|status|enable|disable|info|search|show)$/;
const RUNS_SCRIPT = /^(?:run|exec|x|dlx|start|test)$/;
const SCRIPT_MANAGERS = /^(?:npm|pnpm|yarn|uv)$/;

const CONTAINER_TOOLS = /^(?:docker|podman|nerdctl|kubectl|oc|docker-compose|podman-compose)$/;
// Their options that have no value. Any other can have one.
const CONTAINER_FLAG = /^--(?:debug|tls\w*|compatibility|dry-run|verbose|all-resources)$/;
const RUN_FLAG =
  /^--(?:detach|interactive|tty|rm|init|privileged|read-only|publish-all|no-healthcheck|oom-kill-disable|quiet|help|sig-proxy|disable-content-trust|replace|rmi|no-TTY|no-deps|service-ports|build|remove-orphans|stdin)$/;

// Words after which a name runs, also in a line that starts with "find".
const RUNS_WORD = /^(?:and|by|exec|is|or|ran|run|running|then|try|use|using|via|was|with)$/i;
const CLIENT_OPTION = /^-(?:[uhDP]|-user|-host|-port)/;
// What stands before "login" when it is no command of a program that takes a
// password: a host, a script, or the protocol that gh asks for.
const NO_LOGIN =
  /^(?:ssh|scp|sftp|gh|run|exec|up|start|stop|restart|logs?|build|test|cd|ls|make|git|mkdir|cp|mv|rm)$/;
const LOGIN_TOOLS =
  /^(?:docker|podman|nerdctl|buildah|skopeo|helm|oc|oras|crane|regctl|az|cf|ibmcloud)$/;
const LOGIN_GROUP = /^(?:registry|auth|acr|cr|sso)$/;

function isOption(word: string | undefined): boolean {
  return word !== undefined && word.startsWith('-') && word.length > 1;
}

/** The name a word runs under: no path, no quotes, no .exe. */
function toolName(word: string): string {
  return word
    .replace(/^.*[/\\]/, '')
    .replace(/\.(?:exe|cmd|bat)$/i, '')
    .toLowerCase();
}

/**
 * The index after the options at `from` and their values. A letter that has a
 * value can stand at the end of a group, as in -itv, or have it attached.
 */
function afterOptions(
  words: string[],
  from: number,
  hasValue: (letter: string) => boolean,
  longHasValue: (option: string) => boolean,
): number {
  let i = from;
  while (isOption(words[i])) {
    const option = words[i++] ?? '';
    if (option === '--') return i;
    const letters = option.slice(1);
    const takesNext = option.startsWith('--')
      ? !option.includes('=') && longHasValue(option)
      : [...letters].findIndex(hasValue) === letters.length - 1;
    if (takesNext && i < words.length && !isOption(words[i])) i++;
  }
  return i;
}

/**
 * What the name at `at` is in its command. In docker run --entrypoint NAME it
 * is an option of docker's up to the image, and the program that runs after it.
 */
interface Role {
  use: Use;
  runsAfter?: number;
}

function roleOfName(words: string[], at: number): Role {
  let i = 0;
  while (i < at) {
    const word = words[i] ?? '';
    const tool = toolName(word);
    const letters = tool === 'ssh' ? SSH_VALUE : RUNNERS.get(tool);
    // A prompt, a bullet or a shell keyword, or a variable set for the command.
    if (!/\w/.test(word) || /[$#%>]$/.test(word) || /^\w+=/.test(word)) {
      i++;
    } else if (/^(?:if|then|else|elif|do|while|until|not)$/.test(tool)) {
      i++;
    } else if (letters !== undefined) {
      i = afterOptions(
        words,
        i + 1,
        letter => letters.includes(letter),
        option => RUNNER_VALUE.test(option),
      );
      // The time that timeout gives, or the host.
      if (tool === 'timeout' || tool === 'ssh') i++;
    } else if (CONTAINER_TOOLS.test(tool)) {
      const next = afterContainer(words, i, at);
      if (typeof next !== 'number') return next;
      i = next;
    } else if (TAKES_NAMES.test(tool)) {
      const next = RUNS_NEXT.get(tool);
      let run = next ? at - 1 : i;
      while (run > i && !next?.test(words[run] ?? '')) run--;
      if (run === i) return { use: useAsOperand(words, at) };
      i = run + 1;
    } else if (MANAGERS.test(tool)) {
      const verb = words.slice(i + 1, at).find(arg => MANAGES.test(arg) || RUNS_SCRIPT.test(arg));
      if (!verb || (RUNS_SCRIPT.test(verb) && (SCRIPT_MANAGERS.test(tool) || !MANAGES.test(verb))))
        return { use: 'unclear' };
      return { use: useAsOperand(words, at) };
    } else {
      // Something else runs the command. It can be one that is known here.
      const known = words.slice(i + 1, at).findIndex(arg => CONTAINER_TOOLS.test(toolName(arg)));
      if (known === -1) return { use: 'unclear' };
      i += known + 1;
    }
  }
  return { use: i === at ? 'program' : 'argument' };
}

/** An operand, unless the words next to it say that it runs: prose can start with "find". */
function useAsOperand(words: string[], at: number): Use {
  const before = words[at - 1] ?? '';
  if (isOption(before)) return 'argument';
  return RUNS_WORD.test(before) || CLIENT_OPTION.test(words[at + 1] ?? '') ? 'unclear' : 'argument';
}

/** What the name is to docker or kubectl at `tool`, or where the command it runs begins. */
function afterContainer(words: string[], tool: number, at: number): Role | number {
  const skip = (from: number) =>
    afterOptions(
      words,
      from,
      letter => letter !== 'D',
      option => !CONTAINER_FLAG.test(option),
    );
  let i = skip(tool + 1);
  const isCompose = words[i] === 'compose' || /-compose$/.test(toolName(words[tool] ?? ''));
  if (/^(?:compose|container)$/.test(words[i] ?? '')) i = skip(i + 1);
  if (i >= at) return { use: 'argument' };
  const isKubernetes = /^(?:kubectl|oc)$/.test(toolName(words[tool] ?? ''));
  const dashes = isKubernetes ? words.indexOf('--', i) : -1;
  if (dashes !== -1) return dashes < at ? dashes + 1 : { use: 'argument' };
  const verb = words[i] ?? '';
  if (!/^(?:run|create|exec)$/.test(verb)) return { use: 'argument' };
  // The image or the container. What stands after it is the command.
  const target = afterOptions(
    words,
    i + 1,
    letter => !'ditPqT'.includes(letter),
    option => !RUN_FLAG.test(option),
  );
  if (target < at) return target + 1;
  if (verb === 'exec' || isKubernetes) {
    return { use: target === at && isOption(words[at + 1]) ? 'unclear' : 'argument' };
  }
  if (target === at) return { use: 'image' };
  const isEntrypoint = words[at - 1] === '--entrypoint' || /^--entrypoint=/.test(words[at] ?? '');
  // The project of docker compose stands under the same letter as a port.
  const use = isCompose ? 'argument' : 'container';
  return isEntrypoint ? { use, runsAfter: target } : { use };
}

/** Whether "login" is the command of a program that takes a password with it. */
function isLogin(words: string[], at: number, isList: boolean): boolean {
  let i = at - 1;
  while (i >= 0) {
    const word = words[i] ?? '';
    if (LOGIN_TOOLS.test(toolName(word))) return true;
    if (isOption(word) || LOGIN_GROUP.test(word)) i--;
    else if (i > 0 && isOption(words[i - 1]) && !words[i - 1]?.includes('=')) i -= 2;
    else break;
  }
  const tool = words[i];
  if (tool === undefined) return isList || at === 0;
  return !NO_LOGIN.test(toolName(tool));
}

/** Whether `value` is the password of the program, given what its name is. */
function isPassword(
  program: Program,
  use: Use,
  value: string,
  words: string[],
  at: number,
  option: number,
): boolean {
  const isAttached = isOption(words[option]) && (words[option]?.length ?? 0) > 2;
  // Only docker has a user and a group under the letter of curl's password.
  if (use === 'program' || (program === 'curl' && use !== 'container')) return true;
  if (use === 'argument') {
    // No option of another program has letters and digits right after -p.
    const isMixed = /[a-z]/i.test(value) && /\d/.test(value);
    return isAttached && isMixed && !PORTS.test(value) && !PLAIN_FLAG.test(value);
  }
  if (use === 'container') {
    if (program === 'redis') return false;
    return !(program === 'curl' ? NUMBER_PAIR : PORTS).test(value);
  }
  if (program === 'redis') return true;
  // People give a port after the image, where docker no longer reads it.
  if (use === 'image' && option === at + 1 && NUMBER_PAIR.test(value)) return false;
  if (isAttached && PLAIN_FLAG.test(value)) return false;
  if (!PORTS.test(value)) return true;
  // Nobody logs in to mongo with a number and no user name.
  if (program === 'mongo' && /mongo$/i.test(toolName(words[at] ?? ''))) {
    return words.some(word => USER_OPTION.test(word));
  }
  return !NAMING_OPTION.test(words[at - 1] ?? '');
}

/** A password with the whole argument that holds it, which has curl's user too. */
interface Value extends CommandPassword {
  argument: string;
}

class PasswordFinder {
  private readonly items: Word[];
  private readonly words: string[];
  private readonly at: number;
  private role: Role | undefined;

  constructor(
    private readonly text: string,
    private readonly command: Command,
    at: number,
    private readonly program: Program,
    /** What was found in the text so far, by the start of the option or the value. */
    private readonly found: Map<number, CommandPassword>,
  ) {
    const isKnown = command.hasStart && at <= MAX_WORDS_BEFORE;
    this.at = isKnown ? at : 0;
    if (!isKnown) this.role = { use: 'unclear' };
    this.items = command.wordsAround(at - this.at, at);
    this.words = this.items.map(word => word.plain);
  }

  run(): void {
    const { words, at, program } = this;
    if (program === 'login') {
      if (!isLogin(words, at, this.command.syntax === 'array')) return;
      const hasUser = words.some(word => USER_OPTION.test(word));
      this.eachOption(PASSWORD_OPTION, true, ({ argument }) => hasUser || !PORTS.test(argument));
    } else if (program === 'sshpass') {
      this.sshpass();
    } else {
      const option = { mysql: MYSQL_OPTION, mongo: PASSWORD_OPTION, redis: REDIS_OPTION };
      const pattern = program === 'curl' ? CURL_OPTION : option[program];
      this.eachOption(pattern, program !== 'mysql', ({ argument }, i) =>
        isPassword(program, this.use(i), argument, words, at, i),
      );
      if (program === 'redis') this.redisAuth();
      if (program === 'mysql') this.mysqladmin();
    }
  }

  private use(option: number): Use {
    this.role ??= this.roleOfWord();
    const { use, runsAfter } = this.role;
    return runsAfter !== undefined && option > runsAfter ? 'program' : use;
  }

  private roleOfWord(): Role {
    const { words, at } = this;
    const word = words[at] ?? '';
    const role = roleOfName(words, at);
    if (role.use !== 'container' && !COMMAND_KEY.test(word)) {
      // An option or a variable that ends in the name: -I/usr/include/mysql.
      if (isOption(word)) return { use: 'argument' };
      if (/^\w+=/.test(word)) return { use: isOption(words[at + 1]) ? 'unclear' : 'argument' };
    }
    if (role.use === 'unclear' && /^--?i?name$/.test(words[at - 1] ?? '')) {
      return { use: 'argument' };
    }
    return role;
  }

  private eachOption(
    pattern: RegExp,
    takesNextWord: boolean,
    accepts: (value: Value, option: number) => boolean,
  ): void {
    for (let i = this.at + 1; i < this.words.length; i++) {
      const start = this.items[i]?.start ?? 0;
      if (!pattern.test(this.words[i] ?? '') || this.found.has(start)) continue;
      const value = this.valueOf(i, pattern, takesNextWord);
      if (value && accepts(value, i)) this.add(value, start);
    }
  }

  /** The word at `i` with the parts it was read in. */
  private wordAt(i: number): Word | undefined {
    const word = this.items[i];
    let last = i;
    while (word && this.items[last + 1]?.start === this.items[last]?.end) last++;
    const end = this.items[last]?.end;
    if (!word || end === undefined || last === i) return word;
    return { ...word, end, raw: this.text.slice(word.start, end) };
  }

  /** The value of the option at `i`: the rest of its word, or the next word. */
  private valueOf(i: number, option: RegExp, takesNextWord: boolean): Value | undefined {
    const word = this.wordAt(i);
    if (!word) return undefined;
    const { raw } = word;
    const lead = /^(?:[a-z]{1,2}(?=\\*["']))?(?:\\*["'\x60])?/i.exec(raw)?.[0] ?? '';
    const quote = lead.replace(/^[a-z]+/i, '');
    const isClosed = quote !== '' && raw.length > lead.length && raw.endsWith(quote);
    const end = isClosed ? raw.length - quote.length : raw.length;
    const name = option.exec(raw.slice(lead.length, end))?.[0];
    if (name === undefined) return undefined;
    let start = lead.length + name.length;
    // The quote can close right after the option: '-p'hunter2.
    if (quote && !isClosed && raw.startsWith(quote, start)) start += quote.length;
    if (start < end) return this.value(word.start + start, word.start + end, lead);
    return takesNextWord ? this.wholeWord(i + 1, isClosed) : undefined;
  }

  /** The value a word is. In a list of quoted items, a bare one is a variable. */
  private wholeWord(i: number, needsQuote: boolean): Value | undefined {
    const word = this.wordAt(i);
    if (!word || /^--[a-z]/.test(word.plain)) return undefined;
    const lead = /^(?:[a-z]{1,2}(?=\\*["']))?\\*["'\x60]/i.exec(word.raw)?.[0] ?? '';
    if (this.command.syntax === 'array' && needsQuote && !lead) return undefined;
    return /^[a-z]/i.test(lead) || lead === '`'
      ? this.value(word.start + lead.length, word.end - 1, lead)
      : this.value(word.start, word.end, '');
  }

  private value(from: number, to: number, lead: string): Value {
    const argument = unquote(this.text.slice(from, to)).value;
    let start = from;
    let end = to;
    let quote = lead.replace(/^[a-z]+/i, '');
    if (this.program === 'curl') {
      const colon = this.colon(start, end);
      const { open, close } = unquote(this.text.slice(start, end));
      quote = open || quote;
      // The quotes are around the user and the password together.
      if (colon !== -1) {
        start = colon + 1;
        end -= close.length;
      } else {
        start = end;
      }
    }
    const inner = unquote(this.text.slice(start, end));
    start += inner.open.length;
    end -= inner.close.length;
    quote = inner.open || quote;
    const isVariable =
      /^\$?\{[\w.]+\}$/.test(this.text.slice(start, end)) &&
      (lead.endsWith('`') || /^f/i.test(lead) || this.isInTemplate(start));
    return { start, end, argument, expands: !quote.endsWith("'"), isVariable };
  }

  /** The colon between a user and a password, after what a substitution holds. */
  private colon(start: number, end: number): number {
    let i = start + quoteAt(this.text, start).length;
    if (this.text.startsWith('$(', i)) i = Math.max(i, endOfParens(this.text, i + 1));
    else if (this.text.charAt(i) === '`') i = Math.max(i, endOfBackticks(this.text, i));
    const colon = this.text.slice(i, end).indexOf(':');
    return colon === -1 ? -1 : i + colon;
  }

  /** Whether the command is in an f-string: f"mysql -p{password}". */
  private isInTemplate(at: number): boolean {
    const name = this.items[this.at]?.start ?? at;
    return ['"', "'"].some(quote => {
      const open = lastQuote(this.text, name, quote);
      return (
        open > 0 &&
        /(?:^|\W)(?:f|rf|fr)$/i.test(this.text.slice(Math.max(0, open - 3), open)) &&
        endOfQuote(this.text, open, quote) > at
      );
    });
  }

  private add(value: CommandPassword | undefined, at = value?.start): void {
    if (value && at !== undefined && value.start < value.end) this.found.set(at, value);
  }

  /** The options of sshpass itself end where the command it runs begins. */
  private sshpass(): void {
    for (let i = this.at + 1; isOption(this.words[i]); i++) {
      const word = this.words[i] ?? '';
      if (SSHPASS_OPTION.test(word)) this.add(this.valueOf(i, SSHPASS_OPTION, true));
      if (/^-[vV]*[pPfd]$/.test(word)) i++;
    }
  }

  /** redis-cli AUTH [user] SECRET */
  private redisAuth(): void {
    const { words, at } = this;
    const auth = afterOptions(
      words,
      at + 1,
      letter => !'xce23'.includes(letter),
      option => /^--(?:user|pass|sni|cacert|cert|key)$/.test(option),
    );
    if (!/^auth$/i.test(words[auth] ?? '') || this.use(auth) === 'argument') return;
    this.add(this.wholeWord(auth + 1, true));
    this.add(this.wholeWord(auth + 2, true));
  }

  /** mysqladmin password SECRET */
  private mysqladmin(): void {
    const { words, at } = this;
    if (!/mysqladmin/i.test(words[at] ?? '')) return;
    const i = words.indexOf('password', at + 1);
    if (i !== -1 && !isOption(words[i + 1])) this.add(this.wholeWord(i + 1, true));
  }
}

/** Whether a program can stand under the name at `start`. */
function canRun(text: string, start: number, name: string): boolean {
  const before = text.slice(Math.max(0, start - 2), start);
  if (/[\w.@\u2013\u2014-]$/.test(before) && !/\\[nrt]$/.test(before)) return false;
  // A variable can hold a client, or the host, the user and the rest of it.
  return !/^[A-Z]+_/.test(name) || /_(?:BIN|CLI|CLIENT|CMD|COMMAND|EXE|PATH)$/.test(name);
}

/** The passwords in the arguments of the programs named in `text`, in order. */
export function commandPasswords(text: string): CommandPassword[] {
  const found = new Map<number, CommandPassword>();
  const commands = new CommandFinder(text);
  NAME.lastIndex = 0;
  for (let match = NAME.exec(text); match; match = NAME.exec(text)) {
    const [name, ...groups] = match;
    const program = PROGRAMS[groups.findIndex(group => group !== undefined)];
    if (!program || !canRun(text, match.index, name)) continue;
    const start = startOfPath(text, match.index);
    const end = match.index + name.length + (text.charAt(NAME.lastIndex) === '}' ? 1 : 0);
    const { command, at } = commands.around(start, end);
    new PasswordFinder(text, command, at, program, found).run();
  }
  return [...found.values()].sort((a, b) => a.start - b.start);
}

/** Where the path begins that ends in the name at `name`. A newline in JSON is no part of it. */
function startOfPath(text: string, name: number): number {
  let start = name;
  if (/(?:^|[^\\])\\[nrt]$/.test(text.slice(Math.max(0, name - 3), name))) return name;
  while (start > 0 && /[^\s"'\x60;|&()<>,[\]]/.test(text.charAt(start - 1))) start--;
  return start;
}
