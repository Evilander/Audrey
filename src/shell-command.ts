/**
 * Shell-command classification for Guard and Autopilot capture.
 *
 * "Bash" is one tool name covering everything from `git status` to
 * `rm -rf`. Guard's exact-fingerprint design assumes a failed action is
 * worth not repeating, and Autopilot's failure capture assumes a non-zero
 * exit is a lesson. Both are false for a read-only probe: grep reports
 * "no match" as exit 1, ls reports a missing path as exit 2, test reports
 * false as 1. Recording those as failures filled the episodic store with
 * salience-0.9 log lines and taught Guard to warn on every later command
 * that merely looked similar.
 *
 * Two questions are answered here, both from the command text alone:
 *
 *   - Can this command have side effects at all? Decided fail-closed: a
 *     command is read-only only when every segment is positively recognised
 *     as such. Command substitution, a redirect to anything but /dev/null,
 *     `sudo`, `xargs`, `eval`, an unknown verb, a git subcommand outside the
 *     read-only list, an option outside the list of a program that has
 *     dangerous ones — any of these keeps today's behaviour.
 *   - What does it do? A verb signature ("git status", "npm run deploy",
 *     "node -e") lets a remembered failure be compared with a proposed
 *     action by what they run, not by embedding similarity of their text.
 *     Two commands that share a `cd` prefix and a repo path look nearly
 *     identical to a sentence embedder while doing unrelated things.
 */

export interface ShellCommandProfile {
  /** True only when every segment is positively recognised as read-only. */
  readOnly: boolean;
  /** Sorted, de-duplicated verb signatures such as "git status" or "npm run deploy". */
  signatures: string[];
}

interface Word {
  text: string;
  /** Some part of the word was quoted or escaped, so it is never a keyword. */
  quoted: boolean;
  /**
   * An unquoted `$` expansion or glob: the shell may turn this one word into
   * several, so it can carry a flag or a positional the text does not show.
   */
  expands: boolean;
  /**
   * The word as the shell passes it on, without the backslashes `text` keeps,
   * and with EXPANSION_MARK for each `$` that expands inside double quotes. In
   * the target of a redirect it stands for every `$` that expands.
   */
  passed: string;
}

type Token =
  | { kind: 'word'; word: Word }
  | { kind: 'sep'; pipe: boolean }
  | { kind: 'redirect'; op: string }
  | { kind: 'subst' };

// Longest operators first so `&&` is not read as `&` twice.
const SEPARATOR_OPS = ['&&', '||', ';;', '|&', ';', '|', '&', '(', ')'];

// An unquoted backslash escapes only these. Before anything else it stays
// literal, so a Windows path like `B:\projects` keeps its shape. Real bash
// would drop that backslash too; the difference can only make a signature
// less readable, never classify a command as safer than it is.
const ESCAPABLE = new Set([...' \t\n"\'$`\\|&;()<>#*?[]~!{}']);

// A private-use character for a `$` that expands inside double quotes. In an
// awk or sed program it stands for text the check cannot see.
const EXPANSION_MARK = '\uE002';
// The same for a `$'...'`, whose escapes are not decoded.
const ANSI_MARK = '\uE003';

// `${name}` and the forms that only default, slice or trim it. The others
// assign (`${x:=y}`, `${x:y++}`), look up another name (`${!x}`) or run what x holds
// (`${x@P}`, zsh's `${(e)x}`), and quotes or braces inside one move the end of
// the word.
const PLAIN_PARAMETER =
  /\$\{#?(?:\w+|[@*#?$-])(?:\[[\w@*$]+\])?(?::?[-+?][^{}'"\\`()]*|:(?:[\w\s:$*]|\+(?!\+)|-(?!-))+|[#%/^,][^{}'"\\`()]*)?\}/y;

function plainParameterAt(command: string, at: number): string | undefined {
  PLAIN_PARAMETER.lastIndex = at;
  return PLAIN_PARAMETER.exec(command)?.[0];
}

// Whether the `$` at `at` starts anything but a plain parameter: a command
// substitution, arithmetic, or zsh's `$~x`, which expands x as a pattern.
// `$_` is the last argument of the command before, whatever that was.
function expansionRuns(command: string, at: number): boolean {
  const next = command.charAt(at + 1);
  if (next === '{') return LAST_ARGUMENT.test(plainParameterAt(command, at) ?? '_');
  if (/[([~]/.test(next) || (next === '_' && !/\w/.test(command.charAt(at + 2)))) return true;
  // zsh's `$=x` splits x into words even in quotes, and its subscript in
  // `$x[...]` is arithmetic, which assigns and runs what it holds.
  if (/[=^+]/.test(next)) return /[\w{]/.test(command.charAt(at + 2));
  SUBSCRIPT_START.lastIndex = PLAIN_SUBSCRIPT.lastIndex = at;
  if (!SUBSCRIPT_START.test(command)) return false;
  return LAST_ARGUMENT.test(PLAIN_SUBSCRIPT.exec(command)?.[0] ?? '_');
}

const SUBSCRIPT_START = /\$(?:#?\w+|[@*#?$!-])\[/y;
const PLAIN_SUBSCRIPT =
  /\$(?:#?\w+|[@*#?$!-])\[\^?(?:\[:\w+:\]|\$\w+|\$\{\w+\}|-(?!-)|[\w.,*@:/])*\]/y;

function startsParameter(command: string, at: number): boolean {
  return /[\w{@*#?$!-]/.test(command.charAt(at + 1));
}

const LAST_ARGUMENT = /(?<!\w)_(?!\w)/;

// The closing quote of a `$'...'` whose text starts at `from`. There, unlike
// in '...', a backslash escapes the quote.
function ansiQuoteEnd(command: string, from: number): number {
  let i = from;
  while (i < command.length && command[i] !== "'") i += command[i] === '\\' ? 2 : 1;
  return Math.min(i, command.length);
}

const QUOTED_EXPANSION = /\uE002(?:\{[^}]*\}|\w+|[@*#?$!-])/;
const LEADING_EXPANSIONS = new RegExp(`^(?:${QUOTED_EXPANSION.source})+`);

// Whether a quoted expansion can make an option of a word that does not read
// as one. A plain `"$f"` cannot: valuesFit judges what the command puts in f.
// But `"$@"` is several words, `"${x:--o}"` and `"$unset-o"` are both `-o`, and
// `"-$x"` is any short option. In zsh so are `"$x[3,4]"`, which cuts a piece
// out of x, and `"$unset:t-o"`.
function quotedExpansionHidesOption(passed: string): boolean {
  if (/\uE002(?:[@*]|\{[@*]|\{\w+\[[@*])/.test(passed)) return true;
  if (/^-(?!-[\w-]+=)/.test(passed)) return passed.includes(EXPANSION_MARK);
  const leading = passed.match(LEADING_EXPANSIONS)?.[0];
  if (leading === undefined) return false;
  const rest = passed.slice(leading.length);
  if (/\{\w+[^\w}]/.test(leading) || /^[-+]/.test(rest)) return true;
  return !leading.endsWith('}') && /^(?:\[|:.*[-+])/s.test(rest);
}

const EMPTY_OR_ARITHMETIC = /\((?:\(|\s*\))/y;

function tokenize(command: string): Token[] {
  const tokens: Token[] = [];
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean; expands: boolean }> = [];
  let buffer = '';
  let passed = '';
  let quoted = false;
  let expands = false;
  let hasWord = false;
  let inCase = false;
  let i = 0;

  // Whether the next word would be a command, keywords such as `then` aside.
  function atCommandStart(): boolean {
    let last = tokens.length - 1;
    for (; last >= 0; last--) {
      const token = tokens[last]!;
      if (token.kind !== 'word') return token.kind === 'sep';
      const { text, quoted: isQuoted } = token.word;
      if (isQuoted || !(KEYWORDS.has(text) || text === 'time')) return false;
    }
    return true;
  }

  function append(text: string, asPassed = text): void {
    buffer += text;
    passed += asPassed;
    hasWord = true;
  }

  function flush(): void {
    if (hasWord) {
      if (quotedExpansionHidesOption(passed)) expands = true;
      if (!quoted && buffer === 'case' && atCommandStart()) inCase = true;
      // PowerShell's `where {Remove-Item x}` runs what is in the braces.
      if (!quoted && /^\{[^}]*$/.test(buffer)) tokens.push({ kind: 'subst' });
      tokens.push({ kind: 'word', word: { text: buffer, quoted, expands, passed } });
    }
    buffer = '';
    passed = '';
    quoted = false;
    expands = false;
    hasWord = false;
  }

  function skipBalanced(open: string, close: string): void {
    let depth = 0;
    while (i < command.length) {
      if (command[i] === open) depth++;
      else if (command[i] === close && --depth === 0) {
        i++;
        return;
      }
      i++;
    }
  }

  // Reads one word (a redirect target or heredoc delimiter) honouring quotes.
  // A substitution inside it still runs a command, so it is flagged here too.
  function readWord(): Word | undefined {
    while (i < command.length && (command[i] === ' ' || command[i] === '\t')) i++;
    let text = '';
    let marked = '';
    let wasQuoted = false;
    let wordExpands = false;
    let found = false;
    while (i < command.length) {
      const ch = command.charAt(i);
      if (ch === "'" || command.startsWith("$'", i)) {
        const start = ch === "'" ? i + 1 : i + 2;
        const end = ch === "'" ? indexOrEnd(command, "'", start) : ansiQuoteEnd(command, start);
        text += command.slice(start, end);
        marked += (ch === '$' ? ANSI_MARK : '') + command.slice(start, end);
        if (end >= command.length) tokens.push({ kind: 'subst' });
        i = Math.min(end + 1, command.length);
        wasQuoted = found = true;
        // What the escapes in `$'...'` spell is not decoded.
        if (ch === '$') wordExpands = true;
        if (ch === '$' && text.includes("\\'")) tokens.push({ kind: 'subst' });
        continue;
      }
      if (ch === '"') {
        i++;
        while (i < command.length && command[i] !== '"') {
          const c = command.charAt(i);
          if (c === '\\' && i + 1 < command.length) {
            text += command.charAt(i + 1);
            marked += command.charAt(i + 1);
            i += 2;
            continue;
          }
          if (c === '`' || (c === '$' && expansionRuns(command, i))) {
            tokens.push({ kind: 'subst' });
          }
          text += c;
          marked += c === '$' && startsParameter(command, i) ? EXPANSION_MARK : c;
          i++;
        }
        if (i >= command.length) tokens.push({ kind: 'subst' });
        i++;
        wasQuoted = found = true;
        continue;
      }
      if (ch === '\\' && i + 1 < command.length) {
        text += command.charAt(i + 1);
        marked += command.charAt(i + 1);
        i += 2;
        wasQuoted = found = true;
        continue;
      }
      if (/[ \t\n;&|<>()]/.test(ch)) break;
      if (ch === '\r' && command[i + 1] !== '\n') tokens.push({ kind: 'subst' });
      if (ch === '`' || (ch === '$' && expansionRuns(command, i))) tokens.push({ kind: 'subst' });
      if (ch === '$' || ch === '*' || ch === '?' || ch === '[') wordExpands = true;
      text += ch;
      marked += ch === '$' && startsParameter(command, i) ? EXPANSION_MARK : ch;
      found = true;
      i++;
    }
    return found ? { text, quoted: wasQuoted, expands: wordExpands, passed: marked } : undefined;
  }

  function lineRuns(line: string): boolean {
    if (line.includes('`')) return true;
    return [...line.matchAll(/\$/g)].some(({ index }) => expansionRuns(line, index));
  }

  // A heredoc body starts on the line after its operator and ends at a line
  // that is exactly the delimiter. Everything between is data, not commands,
  // except that an unquoted delimiter leaves the body subject to expansion,
  // so a `$(...)` or backtick in it runs.
  function skipHeredocBodies(): void {
    for (const heredoc of pendingHeredocs) {
      while (i < command.length) {
        let end = command.indexOf('\n', i);
        if (end === -1) end = command.length;
        let line = command.slice(i, end).replace(/\r$/, '');
        if (heredoc.stripTabs) line = line.replace(/^\t+/, '');
        i = Math.min(end + 1, command.length);
        if (line === heredoc.delimiter) break;
        if (heredoc.expands && lineRuns(line)) tokens.push({ kind: 'subst' });
      }
    }
    pendingHeredocs.length = 0;
  }

  while (i < command.length) {
    const ch = command.charAt(i);
    const next = i + 1 < command.length ? command.charAt(i + 1) : undefined;

    if (ch === "'") {
      const end = indexOrEnd(command, "'", i + 1);
      append(command.slice(i + 1, end));
      if (end >= command.length) tokens.push({ kind: 'subst' });
      i = Math.min(end + 1, command.length);
      quoted = true;
      continue;
    }

    if (ch === '$' && next === "'") {
      const end = ansiQuoteEnd(command, i + 2);
      // An escaped quote inside ends the word somewhere else in shells that
      // have no `$'...'`.
      if (end >= command.length || command.slice(i + 2, end).includes("\\'")) {
        tokens.push({ kind: 'subst' });
      }
      const inside = command.slice(i + 2, end);
      append(`$${inside}`, `${ANSI_MARK}${inside}`);
      i = Math.min(end + 1, command.length);
      quoted = expands = true;
      continue;
    }

    // `$$` is the process id, so a quote after it is an ordinary one.
    if (ch === '$' && next === '$') {
      append('$$');
      expands = true;
      i += 2;
      continue;
    }

    // Taken whole: in `${x- # }` the `#` starts no comment.
    const parameter = ch === '$' && next === '{' ? plainParameterAt(command, i) : undefined;
    if (parameter && !/.\$[[~]/.test(parameter)) {
      if (/[\s;&|<>]/.test(parameter)) tokens.push({ kind: 'subst' });
      append(parameter);
      i += parameter.length;
      expands = true;
      continue;
    }

    if (ch === '"') {
      i++;
      while (i < command.length && command[i] !== '"') {
        const c = command.charAt(i);
        if (c === '\\' && i + 1 < command.length && '$`"\\\n'.includes(command.charAt(i + 1))) {
          append(command.charAt(i + 1));
          i += 2;
          continue;
        }
        // Command substitution still expands inside double quotes.
        if (c === '`' || (c === '$' && expansionRuns(command, i))) tokens.push({ kind: 'subst' });
        append(c, c === '$' && startsParameter(command, i) ? EXPANSION_MARK : c);
        i++;
      }
      // Nothing says where a quote that is never closed was meant to end.
      if (i >= command.length) tokens.push({ kind: 'subst' });
      i++;
      quoted = hasWord = true;
      continue;
    }

    if (ch === '\\') {
      if (next === '\n') {
        i += 2;
        continue;
      }
      if (next !== undefined && ESCAPABLE.has(next)) {
        append(next);
        i += 2;
        quoted = true;
        continue;
      }
      append(ch, '');
      i++;
      continue;
    }

    if (ch === '\n' || ch === '\r') {
      // Alone, a carriage return is one more character of the word, so a `#`
      // after it starts no comment.
      if (ch === '\r' && next !== '\n' && next !== undefined) tokens.push({ kind: 'subst' });
      flush();
      i++;
      if (ch === '\r' && next === '\n') i++;
      if (pendingHeredocs.length > 0) skipHeredocBodies();
      tokens.push({ kind: 'sep', pipe: false });
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      flush();
      i++;
      continue;
    }

    if (ch === '#' && !hasWord) {
      const end = command.indexOf('\n', i);
      i = end === -1 ? command.length : end;
      continue;
    }

    if (ch === '`') {
      flush();
      tokens.push({ kind: 'subst' });
      const end = command.indexOf('`', i + 1);
      i = end === -1 ? command.length : end + 1;
      continue;
    }

    if ((ch === '$' && next === '(') || ((ch === '<' || ch === '>') && next === '(')) {
      flush();
      tokens.push({ kind: 'subst' });
      i++;
      skipBalanced('(', ')');
      continue;
    }

    const fdPrefix = !hasWord && /\d/.test(ch) && (next === '>' || next === '<');
    if (fdPrefix || ch === '<' || ch === '>' || (ch === '&' && next === '>')) {
      flush();
      if (fdPrefix) i++;
      const rest = command.slice(i);
      const heredoc = rest.match(/^<<(-?)(?!<)/);
      if (heredoc) {
        i += heredoc[0].length;
        const start = i;
        const delimiter = readWord();
        // Where the body ends is only certain for a plainly written delimiter
        // and for lines without a carriage return, which bash compares too.
        if (!PLAIN_HEREDOC_DELIMITER.test(command.slice(start, i)) || command.includes('\r')) {
          tokens.push({ kind: 'subst' });
        }
        pendingHeredocs.push({
          delimiter: delimiter?.text ?? '',
          stripTabs: heredoc[1] === '-',
          expands: !delimiter?.quoted,
        });
        continue;
      }
      const op = rest.match(/^(?:<<<|&>>|&>|>>|>\||>&|<&|<>|>|<)/)?.[0] ?? ch;
      i += op.length;
      if (op === '>&' || op === '<&') {
        // Descriptor duplication (`2>&1`, `>&2`) touches no file. JavaScript's
        // `\s` also covers a carriage return and a no-break space, which are
        // part of a file name to the shell.
        const dup = command.slice(i).match(/^[ \t]*(?:\d+|-)(?![^ \t\n;&|<>()])/);
        if (dup) {
          i += dup[0].length;
          continue;
        }
      }
      tokens.push({ kind: 'redirect', op: op === '>&' ? '>' : op === '<&' ? '<' : op });
      const target = readWord();
      if (target) tokens.push({ kind: 'word', word: target });
      continue;
    }

    // Only where a command may start does `(` open a subshell. After a word it
    // is a function definition, the list of zsh's `for x (a b)`, or a pattern,
    // and in a `case` it is a pattern too. What a pattern holds is no command,
    // a `#` in it starts no comment, and a zsh glob qualifier such as
    // `*(e:'rm x':)` runs code. `()` is a function and `((...))` arithmetic.
    if (ch === '(') {
      EMPTY_OR_ARITHMETIC.lastIndex = i;
      if (hasWord || inCase || !atCommandStart() || EMPTY_OR_ARITHMETIC.test(command)) {
        tokens.push({ kind: 'subst' });
      }
    }

    const separator = SEPARATOR_OPS.find(op => command.startsWith(op, i));
    if (separator) {
      flush();
      tokens.push({ kind: 'sep', pipe: separator === '|' || separator === '|&' });
      i += separator.length;
      continue;
    }

    if (
      (ch === '{' || ch === '}') &&
      !hasWord &&
      (next === undefined || /[ \t\r\n;&|]/.test(next))
    ) {
      tokens.push({ kind: 'sep', pipe: false });
      i++;
      continue;
    }

    if (ch === '$' && expansionRuns(command, i)) tokens.push({ kind: 'subst' });

    // `$?`, `$$`, `$#` and `$!` expand to exactly one word; anything else
    // the shell may split into several, and a brace inside a word
    // (`f{1,2}.txt`) expands without any glob character at all.
    if (ch === '$' && !/[?$#!]/.test(next ?? '')) expands = true;
    if (ch === '*' || ch === '?' || ch === '[' || ch === '{') expands = true;
    append(ch);
    i++;
  }
  flush();
  return tokens;
}

interface Segment {
  words: Word[];
  /** A redirect sends output somewhere other than a discard device. */
  writes: boolean;
  /** The files those redirects name. */
  targets: string[];
  /** The files its input is read from. */
  sources: Word[];
  /** The segment reads another segment's output through a pipe. */
  consumer: boolean;
}

function splitSegments(tokens: Token[]): { segments: Segment[]; substitution: boolean } {
  const result: Segment[] = [];
  let current: Segment = {
    words: [],
    writes: false,
    targets: [],
    sources: [],
    consumer: false,
  };
  let substitution = false;
  let pendingRedirect: string | undefined;

  function finishSegment(): void {
    settleRedirect();
    if (current.words.length > 0 || current.writes || current.sources.length > 0) {
      result.push(current);
    }
  }

  function settleRedirect(): void {
    // A redirect that never got a target is treated as a write.
    if (pendingRedirect?.includes('>')) current.writes = true;
    pendingRedirect = undefined;
  }

  for (const token of tokens) {
    if (token.kind === 'subst') {
      substitution = true;
    } else if (token.kind === 'sep') {
      finishSegment();
      current = {
        words: [],
        writes: false,
        targets: [],
        sources: [],
        consumer: token.pipe,
      };
    } else if (token.kind === 'redirect') {
      settleRedirect();
      pendingRedirect = token.op;
    } else if (pendingRedirect) {
      // This parser models shell commands, including Bash on Windows. DOS
      // device names and differently cased paths can be ordinary output files.
      const target = token.word.text;
      if (pendingRedirect.includes('>') && target !== '/dev/null') {
        current.writes = true;
        current.targets.push(target);
      }
      if (pendingRedirect === '<') current.sources.push(token.word);
      pendingRedirect = undefined;
    } else {
      current.words.push(token.word);
    }
  }
  finishSegment();
  return { segments: result, substitution };
}

const KEYWORDS = new Set([
  '!',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'while',
  'until',
  'do',
  'done',
  'esac',
]);

// Wrappers that run another command.
const TRANSPARENT_PREFIXES = new Set(['time', 'nice', 'nohup', 'builtin', 'command', 'env']);
const WRAPPER_VALUE_OPTIONS = new Set(['-C', '--chdir', '-u', '--unset', '-n', '--adjustment']);
const WRAPPER_BARE_OPTIONS = new Set(['-i', '--ignore-environment', '-0', '--null', '-']);

// Wrappers that run arbitrary or privileged commands: never read-only.
const OPAQUE_PREFIXES = new Set([
  'sudo',
  'doas',
  'runas',
  'exec',
  'eval',
  'xargs',
  'parallel',
  'source',
  '.',
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

// Verbs that say nothing about what a command does.
const TRIVIAL_VERBS = new Set([
  'cd',
  'pushd',
  'popd',
  'echo',
  'printf',
  'true',
  'false',
  ':',
  'pwd',
  'set',
  'shopt',
  'export',
  'unset',
  'local',
  'declare',
  'typeset',
  'readonly',
  'let',
  'sleep',
  'exit',
  'return',
  'break',
  'continue',
  'shift',
  'wait',
  'test',
  '[',
  '[[',
  'clear',
]);

const SIMPLE_READ_ONLY = new Set([
  ...TRIVIAL_VERBS,
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'findstr',
  'ls',
  'dir',
  'tree',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'stat',
  'file',
  'which',
  'where',
  'whereis',
  'type',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'du',
  'df',
  'md5sum',
  'sha1sum',
  'sha256sum',
  'sha512sum',
  'cksum',
  'cut',
  'tr',
  'column',
  'nl',
  'tac',
  'rev',
  'fold',
  'paste',
  'join',
  'comm',
  'strings',
  'hexdump',
  'xxd',
  'od',
  'jq',
  'diff',
  'cmp',
  'seq',
  'expr',
  'bc',
  'uname',
  'whoami',
  'id',
  'groups',
  'printenv',
  'nproc',
  'free',
  'uptime',
  'ps',
  'pgrep',
  'lsof',
  'netstat',
  'ss',
  'tasklist',
  'systeminfo',
  'ver',
  'getconf',
  'locale',
  'tty',
  'dirs',
  'jobs',
  'history',
  'help',
]);

const FIND_WRITE_FLAGS = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-rm',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

const GIT_READ_ONLY = new Set([
  'status',
  'log',
  'diff',
  'show',
  'ls-files',
  'ls-tree',
  'rev-parse',
  'rev-list',
  'describe',
  'blame',
  'annotate',
  'cat-file',
  'shortlog',
  'name-rev',
  'merge-base',
  'for-each-ref',
  'count-objects',
  'check-ignore',
  'check-attr',
  'check-ref-format',
  'var',
  'version',
  '--version',
  'diff-tree',
  'diff-index',
  'diff-files',
  'show-ref',
  'show-branch',
  'whatchanged',
  'cherry',
  'range-diff',
  'verify-pack',
  'verify-commit',
  'verify-tag',
]);

const GIT_BARE_OPTIONS = new Set([
  '--no-pager',
  '-P',
  '--no-optional-locks',
  '--literal-pathspecs',
]);

const GIT_BRANCH_LIST_FLAGS = new Set([
  '-l',
  '--list',
  '--show-current',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
]);

const GIT_TAG_LIST_FLAGS = new Set(['-l', '--list', '--contains', '--points-at', '-n']);

const NPM_READ_ONLY = new Set([
  'ls',
  'list',
  'll',
  'la',
  'view',
  'info',
  'show',
  'v',
  'outdated',
  'explain',
  'why',
  'ping',
  'prefix',
  'root',
  'bin',
  'search',
  's',
  'se',
  'find',
  '--version',
  '-v',
  'whoami',
  'query',
  'sbom',
]);
// yarn and pnpm run a package.json script for a word that is not one of their
// own commands, so each has only the commands it is known to define. yarn's
// two major versions share very few.
const PNPM_READ_ONLY = new Set([
  'ls',
  'list',
  'll',
  'la',
  'view',
  'info',
  'show',
  'v',
  'outdated',
  'why',
  'ping',
  'prefix',
  'root',
  'bin',
  'search',
  's',
  'se',
  'find',
  '--version',
  '-v',
  'whoami',
]);
const YARN_READ_ONLY = new Set(['info', 'why', '--version', '-v']);

const NPM_RUN_ALIASES = new Set(['run', 'run-script', 'rum', 'urn']);
const NPM_TEST_ALIASES = new Set(['test', 't', 'tst']);
const NPX_BARE_FLAGS = new Set(['-y', '--yes', '--no-install', '--no']);
const NPX_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call']);

const DOCKER_READ_ONLY = new Set([
  'ps',
  'images',
  'inspect',
  'logs',
  'version',
  'info',
  'top',
  'port',
  'diff',
  'history',
  'search',
  '--version',
]);
const DOCKER_GROUPS = new Set([
  'compose',
  'container',
  'image',
  'volume',
  'network',
  'system',
  'context',
  'buildx',
  'manifest',
]);
const DOCKER_COMPOSE_VALUE_OPTIONS = new Set([
  '-f',
  '--file',
  '-p',
  '--project-name',
  '--project-directory',
  '--env-file',
  '--profile',
  '--progress',
  '--ansi',
  '--parallel',
]);
const DOCKER_GROUP_READ_ONLY = new Set([
  'ls',
  'list',
  'inspect',
  'logs',
  'ps',
  'top',
  'port',
  'df',
  'config',
  'version',
  'images',
  'info',
  'show',
]);

const KUBECTL_READ_ONLY = new Set([
  'get',
  'describe',
  'logs',
  'version',
  'explain',
  'api-resources',
  'api-versions',
  'top',
  'cluster-info',
  'diff',
  'events',
]);
const KUBECTL_CONFIG_READ_ONLY = new Set([
  'view',
  'current-context',
  'get-contexts',
  'get-clusters',
  'get-users',
]);

const GH_READ_ONLY = new Set([
  'pr view',
  'pr list',
  'pr status',
  'pr checks',
  'pr diff',
  'issue view',
  'issue list',
  'issue status',
  'repo view',
  'repo list',
  'run view',
  'run list',
  'run watch',
  'release view',
  'release list',
  'auth status',
  'workflow list',
  'workflow view',
  'label list',
  'cache list',
  'gist list',
  'gist view',
  'config get',
  'config list',
  'extension list',
  'secret list',
  'variable list',
  'ssh-key list',
  'gpg-key list',
  'codespace list',
  'search repos',
  'search issues',
  'search prs',
  'search code',
  'search commits',
]);

const PIP_READ_ONLY = new Set([
  'list',
  'show',
  'freeze',
  'check',
  '--version',
  '-V',
  'debug',
  'index',
]);
const CARGO_READ_ONLY = new Set([
  '--version',
  '-V',
  'metadata',
  'tree',
  'search',
  'pkgid',
  'locate-project',
  'read-manifest',
  'verify-project',
]);
const GO_READ_ONLY = new Set(['version', 'env', 'list', 'doc']);
const DOTNET_READ_ONLY = new Set(['--version', '--list-sdks', '--list-runtimes', '--info']);

const INTERPRETERS = new Set([
  'node',
  'nodejs',
  'python',
  'python3',
  'py',
  'deno',
  'bun',
  'ruby',
  'perl',
  'php',
  'bash',
  'sh',
  'zsh',
  'pwsh',
  'powershell',
  'tsx',
  'ts-node',
]);
const INTERPRETER_EVAL_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-c',
  '-C',
  '-r',
  '-Command',
  '-command',
]);

const VERSION_FLAGS = new Set(['--version', '-v', '-V', '-version', '--help', '-h']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'pwsh', 'powershell']);
// Another flag may start the program on its standard input instead.
const INTERPRETER_VERSION_FLAGS = new Set(['--version', '-v', '--help', '-h']);
const SHELL_VERSION_FLAGS = new Set(['--version', '-Version', '--help']);
const PYTHONS = new Set(['python', 'python3', 'py']);
const PYTHON_VERSION_FLAGS = new Set(['--version', '-V', '--help', '-h']);

// Verbs that a collapsed newline could hide inside another command's
// argument list. Used only when the caller says the text was flattened.
const HIDDEN_SIDE_EFFECT_VERBS = new Set([
  'rm',
  'rmdir',
  'mv',
  'cp',
  'dd',
  'tee',
  'xargs',
  'sudo',
  'git',
  'npm',
  'npx',
  'yarn',
  'pnpm',
  'node',
  'python',
  'python3',
  'py',
  'pip',
  'pip3',
  'docker',
  'kubectl',
  'gh',
  'curl',
  'wget',
  'ssh',
  'scp',
  'rsync',
  'chmod',
  'chown',
  'kill',
  'killall',
  'taskkill',
  'mkdir',
  'touch',
  'ln',
  'truncate',
  'install',
  'sed',
  'awk',
  'bash',
  'sh',
  'zsh',
  'pwsh',
  'powershell',
  'cmd',
  'eval',
  'exec',
  'source',
  'alias',
  'hash',
  'enable',
  'trap',
  'export',
  'declare',
  'typeset',
  'let',
  'readonly',
  'read',
  'mapfile',
  'readarray',
  'printf',
  'env',
  // Windows-native tools with the same standing as the POSIX ones above.
  'del',
  'erase',
  'rd',
  'md',
  'move',
  'xcopy',
  'robocopy',
  'attrib',
  'icacls',
  'cacls',
  'takeown',
  'cipher',
  'reg',
  'regsvr32',
  'rundll32',
  'mshta',
  'wmic',
  'sc',
  'net',
  'schtasks',
  'vssadmin',
  'wevtutil',
  'diskpart',
  'bcdedit',
  'certutil',
  'bitsadmin',
  'powercfg',
  'format',
  'wbadmin',
  'netsh',
  'at',
  'taskkill',
  'cmd',
  'powershell',
  'pwsh',
  'msiexec',
  'forfiles',
]);

export interface ShellProfileOptions {
  /**
   * The text had its newlines collapsed to spaces before it was stored
   * (Autopilot compacts failure records). A verb that began a later line
   * now looks like an argument, so any unquoted argument naming a
   * side-effecting verb disqualifies the command.
   */
  flattened?: boolean;
  /**
   * The tool that runs the command. PowerShell reads quotes, braces and
   * comments by rules of its own, so nothing it runs is taken as read-only.
   */
  tool?: string;
}

function normalizeVerb(word: Word): string {
  const base = word.text.split(/[\\/]/).pop() ?? word.text;
  return base.replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
}

function isFlag(arg: string): boolean {
  return arg.startsWith('-');
}

function positional(args: string[]): string[] {
  return args.filter(arg => !isFlag(arg));
}

// What a program that counts its operands sees: a lone `-` is one of them,
// and after `--` so is everything else.
function operands(args: string[]): string[] {
  const end = args.indexOf('--');
  if (end === -1) return args.filter(arg => !isFlag(arg) || arg === '-');
  return [...operands(args.slice(0, end)), ...args.slice(end + 1)];
}

// The words left once each of these options has taken the word after it.
function withoutValues(args: string[], options: Set<string>): string[] {
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (options.has(args[i]!)) i++;
    else rest.push(args[i]!);
  }
  return rest;
}

function scriptName(arg: string): string {
  return (arg.split(/[\\/]/).pop() ?? arg).toLowerCase();
}

// `audrey@1.2.1` -> `audrey`, `@scope/pkg@1.0.0` -> `@scope/pkg`.
function stripPackageVersion(arg: string): string {
  const at = arg.lastIndexOf('@');
  return at > 0 ? arg.slice(0, at) : arg;
}

// Only a directory change and pager/lock suppression are accepted before
// the subcommand. `-c diff.external=./x` or `--exec-path=/x` would make a
// read-only subcommand run a program, so any other leading option fails
// closed.
function gitArgs(args: string[]): string[] | undefined {
  const rest = [...args];
  for (;;) {
    const arg = rest[0];
    if (arg === undefined) break;
    if (arg === '-C') rest.splice(0, 2);
    else if (GIT_BARE_OPTIONS.has(arg)) rest.shift();
    else if (arg.startsWith('-')) return undefined;
    else break;
  }
  return rest;
}

// A flag that is not here either writes (`--delete`, `--set-upstream-to=x`) or
// takes the command out of list mode (`--no-list`), after which a name is a
// branch or a tag to create.
const GIT_BRANCH_OPTIONS: OptionList = {
  short: /^-[ailrv]+$/,
  long: wordSet(`
    --abbrev --all --color --column --contains --format --ignore-case --list --merged --no-abbrev
    --no-color --no-column --no-contains --no-merged --omit-empty --points-at --remotes
    --show-current --sort --verbose
  `),
};
const GIT_TAG_OPTIONS: OptionList = {
  short: /^-[il]*(?:n\d*)?$/,
  long: wordSet(`
    --color --column --contains --format --ignore-case --list --merged --no-color --no-column
    --no-contains --no-merged --omit-empty --points-at --sort
  `),
};
const GIT_LIST_VALUE_OPTIONS = new Set(['--format', '--sort']);

const GIT_CONFIG_OPTIONS: OptionList = {
  short: /^-[flz]+$/,
  long: wordSet(`
    --all --blob --bool --bool-or-int --default --expiry-date --file --fixed-value --get --get-all
    --get-color --get-colorbool --get-regexp --get-urlmatch --global --includes --int --list
    --local --name-only --no-includes --null --path --regexp --show-names --show-origin
    --show-scope --system --type --url --value --worktree
  `),
};
const GIT_CONFIG_VALUE_OPTIONS = new Set([
  '-f',
  '--file',
  '--blob',
  '--type',
  '--default',
  '--get-regexp',
]);

const GIT_SYMBOLIC_REF_OPTIONS: OptionList = {
  short: /^-q$/,
  long: wordSet('--no-recurse --quiet --recurse --short'),
};

const GIT_LS_REMOTE_OPTIONS: OptionList = {
  short: /^-[bhtq]+$/,
  long: wordSet('--branches --exit-code --get-url --heads --quiet --refs --sort --symref --tags'),
};

// With an operand, `git branch` and `git tag` create unless a flag asks for
// the list. The word after `--format` or `--sort` is a value, not that flag.
function gitListsRefs(rest: string[], allowed: OptionList, listFlags: Set<string>): boolean {
  if (!allowsOptions(rest, allowed)) return false;
  const flags = withoutValues(rest, GIT_LIST_VALUE_OPTIONS);
  return (
    operands(rest).length === 0 || flags.some(arg => listFlags.has(arg) || /^-n\d*$/.test(arg))
  );
}

function gitIsReadOnly(sub: string, rest: string[]): boolean {
  // Output and program-selection options defeat the read-only subcommand
  // allowlist.
  if (
    usesLongOption(rest, '--output', '--upload-pack', '--exec', '--ext-diff', '--textconv') ||
    // `cat-file --filters` runs the configured smudge filter.
    (sub === 'cat-file' && usesLongOption(rest, '--filters'))
  ) {
    return false;
  }
  if (sub === 'ls-remote') {
    // A URL names a host, and `ext::` or any other `name::` a program to run.
    return allowsOptions(rest, GIT_LS_REMOTE_OPTIONS) && /^[\w./-]*$/.test(operands(rest)[0] ?? '');
  }
  if (GIT_READ_ONLY.has(sub)) return true;
  switch (sub) {
    case 'grep':
      // `-O` opens the matches in a pager or editor.
      return !usesShortFlag(rest, 'O') && !usesLongOption(rest, '--open-files-in-pager');
    case 'fsck':
      // `--lost-found` writes recovered objects under .git/lost-found.
      return !usesLongOption(rest, '--lost-found');
    case 'reflog':
      return rest.length === 0 || rest[0] === 'show';
    case 'stash':
      return rest[0] === 'list' || rest[0] === 'show';
    case 'worktree':
      return rest[0] === 'list';
    case 'submodule':
      return rest[0] === 'status' || rest[0] === 'summary';
    case 'notes':
      return rest[0] === 'list' || rest[0] === 'show';
    case 'symbolic-ref':
      return allowsOptions(rest, GIT_SYMBOLIC_REF_OPTIONS) && operands(rest).length <= 1;
    case 'branch':
      return gitListsRefs(rest, GIT_BRANCH_OPTIONS, GIT_BRANCH_LIST_FLAGS);
    case 'remote': {
      // Verbose is a global option, not a read-only operation: it may precede
      // `add`, `remove`, `set-url`, or any other mutating subcommand.
      const args = [...rest];
      while (args[0] === '-v' || args[0] === '--verbose') args.shift();
      if (args.length === 0) return true;
      // `show` also takes a URL, and contacts it.
      return (
        (args[0] === 'show' || args[0] === 'get-url') &&
        operands(args.slice(1)).every(name => /^(?:[\w./-]*|\$(?:\w+|\{\w+\}))$/.test(name))
      );
    }
    case 'tag':
      return gitListsRefs(rest, GIT_TAG_OPTIONS, GIT_TAG_LIST_FLAGS);
    case 'config': {
      if (!allowsOptions(rest, GIT_CONFIG_OPTIONS)) return false;
      // `git config user.name` reads; `git config user.name Tyler` writes. A
      // word without a dot is not a key but a subcommand: `git config edit`.
      const keys = operands(withoutValues(rest, GIT_CONFIG_VALUE_OPTIONS));
      return (
        operands(rest).length <= 1 &&
        keys.every(key => key === 'list' || key === 'get' || key.includes('.'))
      );
    }
    default:
      return false;
  }
}

interface VerbProfile {
  readOnly: boolean;
  signature?: string;
}

// Not listed: `--registry` and `--userconfig`, which send the request (and
// perhaps a token) somewhere else, `pnpm audit --fix` and
// `yarn version --patch`, which edit package.json.
const NPM_OPTIONS: OptionList = {
  short: /^-(?:[aglprsv]+|\d+|[Fw].*)$/,
  long: wordSet(`
    --all --audit-level --color --depth --dev --filter --global --include --include-workspace-root
    --json --link --location --loglevel --long --no-color --offline --omit --only
    --package-lock-only --parseable --prefer-offline --prefix --prod --production --recursive
    --sbom-format --sbom-type --searchlimit --silent --unicode --version --workspace --workspaces
    --ws
  `),
};

const NPM_AUDIT_VALUE_OPTIONS = wordSet(
  '--audit-level --include --loglevel --omit --only --prefix --userconfig --workspace -w',
);
const NPM_PATH_OPTIONS = new Set(['--prefix', '--userconfig', '--workspace', '-w']);

function npmProfile(verb: string, args: string[]): VerbProfile {
  const profile = npmCommandProfile(verb, args);
  // An empty user configuration names no registry.
  const checked = args.filter(
    (arg, index) =>
      arg !== '--userconfig=/dev/null' &&
      !(arg === '--userconfig' && args[index + 1] === '/dev/null'),
  );
  return { ...profile, readOnly: profile.readOnly && allowsOptions(checked, NPM_OPTIONS) };
}

function npmCommandProfile(verb: string, args: string[]): VerbProfile {
  const sub = args[0];
  // Bare `npm` prints usage; bare `yarn` and `pnpm` install.
  if (sub === undefined) return { readOnly: verb === 'npm', signature: verb };
  if (NPM_RUN_ALIASES.has(sub)) {
    const script = positional(args.slice(1))[0];
    return { readOnly: false, signature: script ? `${verb} run ${script}` : `${verb} run` };
  }
  if (NPM_TEST_ALIASES.has(sub)) return { readOnly: false, signature: `${verb} test` };
  if (sub === 'config') {
    return {
      readOnly: args[1] === 'get' || args[1] === 'list' || args[1] === 'ls',
      signature: `${verb} config`,
    };
  }
  if (sub === 'audit') {
    const named = positional(withoutValues(args.slice(1), NPM_AUDIT_VALUE_OPTIONS));
    return {
      readOnly:
        verb !== 'yarn' && !args.includes('fix') && named.every(arg => arg === 'signatures'),
      signature: `${verb} audit`,
    };
  }
  // A dry run still executes package lifecycle scripts.
  if (sub === 'pack') return { readOnly: false, signature: `${verb} pack` };
  if (sub === 'version') {
    // `yarn version` asks for the new version and writes it.
    return {
      readOnly: verb !== 'yarn' && positional(args).length === 1,
      signature: `${verb} version`,
    };
  }
  if (sub === 'dist-tag' || sub === 'owner') {
    return { readOnly: verb !== 'yarn' && args[1] === 'ls', signature: `${verb} ${sub}` };
  }
  const commands =
    verb === 'yarn' ? YARN_READ_ONLY : verb === 'pnpm' ? PNPM_READ_ONLY : NPM_READ_ONLY;
  // A package can also be named by a URL, which npm fetches or clones.
  const fetches =
    ['view', 'info', 'show', 'v'].includes(sub) &&
    withoutValues(args, NPM_PATH_OPTIONS).some(
      arg => !isFlag(arg) && /:|^[^@].*\/|\/.*\//.test(arg),
    );
  return { readOnly: commands.has(sub) && !fetches, signature: `${verb} ${sub}` };
}

function npxProfile(args: string[]): VerbProfile {
  if (args.length === 1 && INTERPRETER_VERSION_FLAGS.has(args[0] ?? ''))
    return { readOnly: true, signature: 'npx' };
  const rest = [...args];
  for (;;) {
    const arg = rest[0];
    if (arg === undefined) break;
    if (NPX_VALUE_FLAGS.has(arg)) rest.splice(0, 2);
    else if (NPX_BARE_FLAGS.has(arg)) rest.shift();
    else break;
  }
  const target = positional(rest)[0];
  return {
    readOnly: false,
    signature: target ? `npx ${stripPackageVersion(target).toLowerCase()}` : 'npx',
  };
}

// An interpreter is read-only only when asked for its version or help. A
// syntax-check flag is not enough: `node --check -r ./x.js file` still loads
// x.js, and bun ignores `--check` altogether and runs the file.
function interpreterProfile(verb: string, args: string[]): VerbProfile {
  if (args.length === 0) return { readOnly: false, signature: verb };
  // For a shell, `-v` and `-h` are runtime options, not version queries, and
  // `python -v` runs the program on its standard input.
  const versionFlags = SHELLS.has(verb)
    ? SHELL_VERSION_FLAGS
    : PYTHONS.has(verb)
      ? PYTHON_VERSION_FLAGS
      : INTERPRETER_VERSION_FLAGS;
  if (args.length === 1 && versionFlags.has(args[0] ?? '')) {
    return { readOnly: true, signature: verb };
  }
  const isNode = verb === 'node' || verb === 'nodejs';
  if (args.includes('--check') || (isNode && args.includes('-c'))) {
    return { readOnly: false, signature: `${verb} --check` };
  }
  if (args.some(arg => INTERPRETER_EVAL_FLAGS.has(arg) && !(isNode && arg === '-c'))) {
    return { readOnly: false, signature: `${verb} -e` };
  }
  const moduleIndex = args.indexOf('-m');
  const moduleName = moduleIndex === -1 ? undefined : args[moduleIndex + 1];
  if (moduleName) return { readOnly: false, signature: `${verb} -m ${moduleName.toLowerCase()}` };
  const script = positional(args)[0];
  return { readOnly: false, signature: script ? `${verb} ${scriptName(script)}` : verb };
}

// `registry.example.com/app` and `localhost:5000/app`, but not `library/node`.
function namesRegistry(image: string): boolean {
  return /^[^/]*[.:$][^/]*\/|^\$/.test(image);
}

function dockerProfile(args: string[]): VerbProfile {
  const sub = args[0];
  if (!sub) return { readOnly: false, signature: 'docker' };
  if (DOCKER_GROUPS.has(sub)) {
    // `compose` takes its own options before the nested subcommand. Only
    // the options known to take a value are skipped with their value, since
    // `--progress ps down` makes docker read "ps" as the value and run
    // `down`; any option this table does not know fails closed.
    const rest = args.slice(1);
    while (sub === 'compose' && rest[0]?.startsWith('-')) {
      const option = rest[0];
      if (DOCKER_COMPOSE_VALUE_OPTIONS.has(option)) rest.splice(0, 2);
      else if (
        /^--(?:file|project-name|project-directory|env-file|profile|progress|ansi|parallel)=/.test(
          option,
        )
      )
        rest.shift();
      else if (option === '--dry-run' || option === '--compatibility') rest.shift();
      else return { readOnly: false, signature: 'docker compose' };
    }
    const nested = rest[0];
    // `compose config -o <file>` writes the resolved manifest, and
    // `buildx inspect --bootstrap` starts the builder.
    const acts = usesShortFlag(rest, 'o') || usesLongOption(rest, '--output', '--bootstrap');
    // A compose file can be a URL, and a manifest is read from its registry.
    // An image can be named by its digest: `repo@sha256:...`.
    const images = sub === 'image' ? args.filter(arg => !/^[\w.-]+@sha256:\w+$/.test(arg)) : args;
    const reachesOut =
      images.some(arg => /:\/\/|^[\w.-]+@|^github\.com\//.test(arg)) ||
      (sub === 'manifest' && args.some(namesRegistry));
    return {
      readOnly: nested !== undefined && DOCKER_GROUP_READ_ONLY.has(nested) && !acts && !reachesOut,
      signature: nested ? `docker ${sub} ${nested}` : `docker ${sub}`,
    };
  }
  if (sub === 'stats') return { readOnly: args.includes('--no-stream'), signature: 'docker stats' };
  return {
    readOnly: DOCKER_READ_ONLY.has(sub) && !(sub === 'search' && args.some(namesRegistry)),
    signature: `docker ${sub}`,
  };
}

// kubectl's global options choose the cluster and the credentials: another
// `--kubeconfig` or `--context` can name an exec plugin that kubectl runs to
// log in, and `--server`, `--token` and `--as` act elsewhere or as somebody
// else. `-s` is `--server` and `-k` builds a kustomization, which can fetch
// remote bases. None of them, nor the options that write a dump or a profile
// to a file, is listed. A `--raw` path can reach any endpoint behind the API
// server.
const KUBECTL_OPTIONS: OptionList = {
  short: /^-[AfhpRw]*(?:[cLlno].*)?$/,
  long: wordSet(`
    --all-containers --all-namespaces --allow-missing-template-keys --api-group --api-version
    --chunk-size --client --container --containers --field-selector --filename --flatten --follow
    --for --help --ignore-not-found --label-columns --limit-bytes --list --max-log-requests --merge
    --minify --namespace --namespaced --no-headers --output --prefix --previous --recursive
    --request-timeout --selector --show-events --show-kind --show-labels --show-managed-fields --since --since-time
    --sort-by --subresource --sum --tail --template --timestamps --types --verbs --watch
    --watch-only
  `),
};

function kubectlProfile(args: string[]): VerbProfile {
  const sub = args[0];
  if (!sub) return { readOnly: false, signature: 'kubectl' };
  // `-f` takes a URL as well as a file.
  const allowed = allowsOptions(args, KUBECTL_OPTIONS) && !args.some(arg => arg.includes('://'));
  if (sub === 'config') {
    return {
      readOnly: allowed && KUBECTL_CONFIG_READ_ONLY.has(args[1] ?? ''),
      signature: 'kubectl config',
    };
  }
  if (sub === 'auth') {
    return { readOnly: allowed && args[1] === 'can-i', signature: 'kubectl auth' };
  }
  return { readOnly: allowed && KUBECTL_READ_ONLY.has(sub), signature: `kubectl ${sub}` };
}

const GITHUB_URL = /^https:\/\/(?:www\.|gist\.)?github\.com\//;

// Options of `gh repo view` whose value is not a repository.
const GH_TEXT_OPTIONS = new Set(['-b', '--branch', '--json', '-q', '--jq', '-t', '--template']);

const GH_API_OPTIONS: OptionList = {
  short: /^-(?:i|[Hpqt].*)$/,
  long: wordSet(`
    --cache --header --include --jq --paginate --preview --silent --slurp --template --verbose
  `),
};

// The values given to an option, however it is spelled: `-R x`, `-Rx`,
// `--repo x` or `--repo=x`.
function optionValues(args: string[], short: string, long: string): string[] {
  return args.flatMap((arg, index) => {
    if (arg === short || arg === long) return [args[index + 1] ?? ''];
    if (arg.startsWith(`${long}=`)) return [arg.slice(long.length + 1)];
    return arg.startsWith(short) ? [arg.slice(short.length)] : [];
  });
}

function ghProfile(args: string[]): VerbProfile {
  const sub = args[0];
  if (!sub) return { readOnly: false, signature: 'gh' };
  if (sub === '--version' || sub === 'status') return { readOnly: true, signature: `gh ${sub}` };
  if (sub === 'api') {
    // Only a plain GET with no request body: `-X`, `--method`, `-f`, `-F`,
    // `--input` in any spelling, glued or clustered, means a write. A header
    // can override the method, and a full URL or `--hostname` goes elsewhere.
    const readOnly =
      allowsOptions(args, GH_API_OPTIONS) &&
      !usesShortFlag(args, 'XfF') &&
      !args.some(arg => arg.includes('://')) &&
      optionValues(args, '-H', '--header').every(header =>
        /^(?:accept|x-github-api-version)\s*:/i.test(header),
      );
    return { readOnly, signature: 'gh api' };
  }
  const pair = `${sub} ${args[1] ?? ''}`.trim();
  // `--web` opens a browser; `--hostname` sends the token somewhere else.
  const opensBrowser = usesShortFlag(args, 'w') || usesLongOption(args, '--web');
  const otherHost =
    usesLongOption(args, '--hostname') ||
    (sub === 'auth' && usesShortFlag(args, 'h')) ||
    args.some(arg => arg.includes('://') && !GITHUB_URL.test(arg)) ||
    // `-R host/owner/repo`, and the same as `gh repo view`'s operand.
    args.some(arg => /^-[^-R][^-]*R/.test(arg)) ||
    ![
      ...optionValues(args, '-R', '--repo'),
      ...(pair === 'repo view' ? positional(withoutValues(args.slice(2), GH_TEXT_OPTIONS)) : []),
    ].every(repo => GITHUB_URL.test(repo) || /^[\w.,-]+(?:\/[\w.-]+)?$/.test(repo));
  return {
    readOnly: !opensBrowser && !otherHost && GH_READ_ONLY.has(pair),
    signature: `gh ${pair}`,
  };
}

// Variables whose assignment cannot change what a later command does. The
// list is short on purpose: PATH, HOME, GIT_EXTERNAL_DIFF, GIT_CONFIG_*,
// NODE_OPTIONS, LD_PRELOAD, LESSOPEN and their kind all make a read-only
// verb run something else, and enumerating them is a losing game.
const HARMLESS_VARIABLES = new Set([
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_COLLATE',
  'LC_MESSAGES',
  'LC_NUMERIC',
  'LC_TIME',
  'TZ',
  'TERM',
  'COLUMNS',
  'LINES',
  'NO_COLOR',
  'FORCE_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'CI',
  'MSYS_NO_PATHCONV',
  'MSYS2_ARG_CONV_EXCL',
  'GIT_TERMINAL_PROMPT',
  'GIT_OPTIONAL_LOCKS',
  'NODE_NO_WARNINGS',
  'PYTHONIOENCODING',
  'PYTHONUTF8',
  'PYTHONDONTWRITEBYTECODE',
]);

// Arithmetic runs a `$(...)` it finds in a subscript or in a variable, even
// one that was quoted, so an array element or an unusual value is not harmless.
function assignmentIsHarmless(text: string): boolean {
  // `x+=y` is left out: neither half shows what the two make together.
  const name = text.match(/^([A-Za-z_][A-Za-z0-9_]*)=[\w.:@/+,%*;-]*$/)?.[1];
  return name !== undefined && HARMLESS_VARIABLES.has(name);
}

// A loop variable, or a name given to `unset` or `declare`. An upper-case
// name may be one that programs read (PATH, PAGER). zsh ties `path` and its
// kin to the upper-case ones, and tools read a few lower-case names too.
const SPECIAL_LOWERCASE_VARIABLE =
  /^(?:(?:cd|f|mail|man|module_)?path|argv|histchars|prompt\d?|psvar|.*_proxy|(?:npm|pnpm|yarn|git)_.*)$/;

function variableIsInert(name: string): boolean {
  if (HARMLESS_VARIABLES.has(name) || /^[A-Z]$/.test(name)) return true;
  return /^[a-z_][a-z0-9_]*$/.test(name) && !SPECIAL_LOWERCASE_VARIABLE.test(name);
}

// Text that a shell builtin doing arithmetic would run, though quotes kept
// the shell from running it where it stands.
function asPassed(word: Word): string {
  return word.passed.replace(/[\uE002\uE003]/g, '$');
}

function holdsSubstitution(text: string): boolean {
  return /\$\(|`/.test(text);
}

/** What a command puts in its own variables, whichever of them it is. */
interface Values {
  texts: string[];
  /**
   * One of them may be an option, a URL or a network file, or is not in the
   * text at all. Later commands take it as `"$x"`, where none of that shows.
   */
  loaded: boolean;
  /**
   * All of them are words, numbers and paths, which mean nothing to arithmetic
   * and cannot be put together to name a host.
   */
  plain: boolean;
}

const PLAIN_EXPANSION = /\uE002(?:\w+|\{\w+\}|[@*]|\{\w+\[[@*]\]\})/g;
const ANY_EXPANSION = /\uE002(?:\{([^}]*)\}|\d|[A-Za-z_]\w*|[@*#?$!-])/g;

// What a pattern match, `select` and the shell itself leave in a variable.
const SHELL_NAMES = String.raw`REPLY|reply|BASH_\w+|ZSH_\w+|MATCH|MBEGIN|MEND|match|mbegin|mend`;
const SHELL_VALUE = new RegExp(String.raw`\b(?:${SHELL_NAMES})\b(?<=\$[^'"\n]*)`);
const SHELL_VARIABLE = new RegExp(`^(?:_|${SHELL_NAMES})$`);

function usesExpansion({ passed, expands }: Word): boolean {
  return passed.includes(EXPANSION_MARK) || (expands && passed.includes('$'));
}

// `passed` with the unquoted expansions marked as well.
function markedExpansions({ passed, expands }: Word): string {
  return expands ? passed.replaceAll('$', EXPANSION_MARK) : passed;
}

function valueIsLoaded(marked: string): boolean {
  if (marked.includes(ANSI_MARK) || /^[-+]/.test(marked)) return true;
  if (/:\/\/|\/(?:dev|inet[46]?)\/(?:tcp|udp|raw)/.test(marked)) return true;
  // An expansion that comes first may be empty, and a brace list may start with
  // an empty word, so an option can begin further on.
  const leading = marked.match(LEADING_EXPANSIONS)?.[0];
  if (leading) {
    if (/\{\w+(?!\[[@*]\]\})[^\w}]/.test(leading)) return true;
    return !/^(?:$|[\w/.,=@%*? ])/.test(marked.slice(leading.length));
  }
  // zsh's `{!..~}` runs through every character between the two.
  return marked.startsWith('{') && /[-+\uE002]|\W\.\.|\.\.\W/.test(marked);
}

function valueIsPlain(marked: string): boolean {
  if (/:\uE002/.test(marked)) return false;
  const text = marked.replace(PLAIN_EXPANSION, 'x').replace(/\{\d+(?:\.\.\d+)+\}/g, '1');
  return (
    /^[\w.,:@%*?~^/ -]*$/.test(text) &&
    !/--|:\/|:$|\/\/|\/(?:dev|inet[46]?|tcp|udp|raw)(?:\/|$)|^(?:tcp|udp|raw)\//.test(text)
  );
}

// Every value counts for every variable, so nothing depends on which name a
// loop, a nested loop or `shift` moves it to.
function commandValues(command: string, segments: Segment[]): Values {
  const words = segments.flatMap(segment => segment.words);
  const given = segments.flatMap(({ words: own }) => {
    const find = (text: string) => own.findIndex(word => word.text === text);
    const loop = find('for');
    const listed = loop !== -1 && own[loop + 2]?.text === 'in' ? own.slice(loop + 3) : [];
    const end = find('--');
    const positionals = find('set') !== -1 && end !== -1 ? own.slice(end + 1) : [];
    const assigned = own.flatMap(word => {
      const name = word.text.match(/^(\w+)=/)?.[1];
      if (!name || !HARMLESS_VARIABLES.has(name)) return [];
      return [{ ...word, passed: word.passed.slice(name.length + 1) }];
    });
    return [...listed, ...positionals, ...assigned];
  });
  let texts = given.map(markedExpansions);
  // Unquoted, `$x` is split into words, and each of them can be an option.
  if (words.some(word => word.expands && word.passed.includes('$'))) {
    texts = texts.flatMap(text => [text, ...text.split(/\s+/)]);
  }
  texts = [...new Set(texts)];
  const loaded = texts.some(valueIsLoaded) || SHELL_VALUE.test(command);
  return { texts, loaded, plain: !loaded && texts.every(valueIsPlain) };
}

// What the word is once its expansions hold `value`. An empty one leaves the
// default that `${x:-default}` gives.
function withValue(marked: string, value: string): string {
  return marked.replace(ANY_EXPANSION, (_expansion, body: string | undefined) =>
    value === '' ? (body?.match(/^\w+:?[-+](.*)$/s)?.[1] ?? '') : value,
  );
}

// Judging every value in every command takes too long past this many words.
const MAX_VALUE_READINGS = 50_000;

// Subscripts and offsets are arithmetic wherever they stand, a heredoc
// included: `${a[$i]}`, `${x:n}` and zsh's `$a[i]`.
const ARITHMETIC_EXPANSION =
  /\$\{#?\w+(?:\[(?!(?:\d+|[@*])\])|:(?![-+?=]| -)[^}]*[A-Za-z_$])|\$(?:#?\w+|[@*])\[[^\]]*[A-Za-z_$]/;

// `for x in words` and `case word in pattern`, up to the first separator. A
// loop over the positional parameters may put its body right after the name
// (`for f do rm "$f"`). A function can take the name of a command that reads,
// and `select` puts whatever is typed into REPLY.
function headerIsReadOnly([keyword, name, next, ...rest]: Word[]): boolean {
  if (keyword!.text === 'case') return true;
  if (keyword!.text !== 'for') return false;
  return (
    name !== undefined &&
    variableIsInert(name.text) &&
    (next === undefined || next.text === 'in') &&
    !rest.some(word => holdsSubstitution(asPassed(word)))
  );
}

const SHELL_OPTION_NAMES = wordSet(`
  errexit errtrace functrace noclobber noexec noglob nounset pipefail verbose xtrace
  dotglob extglob failglob globstar inherit_errexit lastpipe nocaseglob nocasematch nullglob
`);

// `set -k` turns later `NAME=value` arguments into environment variables,
// `set -a` exports whatever is assigned, and zsh's `set -A path /x` assigns.
function setIsReadOnly(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return !args.slice(i + 1).some(holdsSubstitution);
    if (!/^[-+][CEefnuvx]*o?$/.test(arg)) return false;
    if (arg.endsWith('o') && i + 1 < args.length && !SHELL_OPTION_NAMES.has(args[++i]!)) {
      return false;
    }
  }
  return true;
}

function declarationIsReadOnly(verb: string, args: string[]): boolean {
  const prints = args.some(arg => /^-[fp]+$/.test(arg));
  const exports = verb === 'export' || verb === 'readonly';
  // `local PATH` hides the real one, and `export -n PATH` keeps it from the
  // programs that follow.
  const namesAnything = prints || (exports && !args.some(arg => /^-\w*n/.test(arg)));
  // Not listed: `-i`, `-n`, `-l` and `-u`, and zsh's `-F` with a name, which
  // turn what is assigned later into a number, another name or other letters.
  const flags = exports ? /^-[Aafnp]+$/ : /^[-+][Aafgprtx]+$/;
  if (args.length === 1 && args[0] === '-F') return true;
  return args.every(arg => {
    if (flags.test(arg)) return true;
    if (ASSIGNMENT.test(arg)) return assignmentIsHarmless(arg);
    return namesAnything ? /^[A-Za-z_]\w*$/.test(arg) : variableIsInert(arg);
  });
}

// zsh takes a command straight after the condition: `if [[ -n x ]] rm y`.
const CONDITION_END: Record<string, string> = { '[': ']', '[[': ']]' };

function conditionIsReadOnly(verb: string, args: string[]): boolean {
  const end = CONDITION_END[verb];
  if (end && (args.at(-1) !== end || args.indexOf(end) !== args.length - 1)) return false;
  if (args.some(arg => holdsSubstitution(arg) || LAST_ARGUMENT.test(arg))) return false;
  // `[[ PATH=5 -eq 5 ]]` evaluates its operands, assignment included, a bare
  // name stands for whatever that variable holds, and `"$a$b"` can spell either.
  return args.every((arg, index) => {
    const [before = '', after = ''] = [args[index - 1], args[index + 1]];
    if (/^[=!]?=$/.test(before)) return true;
    if (arg === '-v') return /^\w+$/.test(after);
    if (arg === '-t') return NUMBER_OPERAND.test(after);
    return !NUMERIC_TEST.test(arg) || [before, after].every(side => NUMBER_OPERAND.test(side));
  });
}

const NUMERIC_TEST = /^-(?:eq|ne|lt|le|gt|ge)$/;
const NUMBER_OPERAND = /^(?:[-+]?\d+|\$(?:\w+|[#?]|\{#?\w+(?:\[(?:\d+|[@*])\])?(?::?-\d*)?\}))$/;

const DATE_LONG_OPTIONS = wordSet(`
  --date --debug --file --help --iso-8601 --reference --resolution --rfc-2822 --rfc-3339
  --rfc-email --universal --utc --version
`);
const DATE_LONG_VALUE_OPTIONS = new Set(['--date', '--file', '--reference']);

// `date 0101` sets the clock. A command that only prints has no operand but a
// `+FORMAT`, unless BSD's `-j` says to parse the date and leave the clock.
function dateIsReadOnly(args: string[]): boolean {
  if (usesShortFlag(args, 's') || usesLongOption(args, '--set')) return false;
  let parsesOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith('+')) continue;
    if (!isFlag(arg)) {
      if (!parsesOnly) return false;
    } else if (arg.startsWith('--')) {
      if (!DATE_LONG_OPTIONS.has(arg.split('=')[0]!)) return false;
      if (DATE_LONG_VALUE_OPTIONS.has(arg)) i++;
    } else {
      const option = arg.match(/^-(?=.)([jnRu]*)(?:([dfrv])(.*)|I.*)?$/);
      if (!option) return false;
      if (option[1]!.includes('j')) parsesOnly = true;
      if (option[2] && !option[3]) i++;
    }
  }
  return true;
}

// `-F file` and `-b` set the name.
const HOSTNAME_OPTIONS: OptionList = {
  short: /^-[AIdfis]+$/,
  long: wordSet(`
    --all-fqdns --all-ip-addresses --domain --fqdn --help --ip-address --long --short --version
  `),
};

// A verb given by path runs whatever sits at that path. An allow-list of
// system directories was tried and dropped: `..` segments, case folding, and
// a Windows install whose Program Files is writable to the running user each
// turned it into a hole, and agents almost never invoke a read-only tool by
// path. A bare name resolves through PATH, which the assignment rule keeps
// out of the command's own hands.
function isPathQualified(text: string): boolean {
  return /[\\/]/.test(text);
}

// sed is read-only only for scripts built from addresses and printing,
// deleting, holding, substituting and transliterating commands. `w`
// writes a file, `e` runs a command, `r` and `-f` read files the check
// cannot see, and `-i` edits in place; none of those pass.
const SED_FLAGS = new Set([
  '-n',
  '--quiet',
  '--silent',
  '-E',
  '-r',
  '--regexp-extended',
  '-z',
  '--null-data',
  '-u',
  '--unbuffered',
  '-s',
  '--separate',
  '--posix',
  '--debug',
  '--sandbox',
  '--version',
  '--help',
]);
// Inside `[...]` sed takes the delimiter for an ordinary character, so the end
// of a pattern is only certain when every bracket closes before it. A `]` that
// comes first is an ordinary character too, and `\\]` ends the bracket for some
// versions of sed and not for others.
function sedBracket(delimiter: string): string {
  const shared = String.raw`\[:\w+:\]|\\[^\]\\]|`;
  const first = `(?:${shared}[^[\\\\${delimiter}])`;
  return `\\[(?:\\^|(?!\\^))${first}(?:${shared}[^\\][\\\\${delimiter}])*\\]`;
}
const SED_BRACKET = new RegExp(sedBracket(''), 'y');
const SED_ADDRESS = String.raw`(?:\d+|\$|\/(?:\\.|${sedBracket('/')}|[^/\\[])*\/)`;
const SED_RANGE = `${SED_ADDRESS}(?:,(?:${SED_ADDRESS}|\\+\\d+|~\\d+))?`;
// Braces group commands (`/x/{p;q}`); a `{` may follow the address and a
// `}` may end a command. Inside a regex address they are ordinary text.
const SED_SIMPLE = new RegExp(
  `^(?:${SED_RANGE})?!?\\s*\\{?\\s*(?:[pPl=DdnNhHgGx]|[qQ]\\d*|l\\s*\\d+)?\\s*\\}?$`,
);
const SED_TRANSFORM = new RegExp(`^(?:${SED_RANGE})?!?\\s*\\{?\\s*([sy])(.)`);

function sedScriptIsReadOnly(script: string): boolean {
  if (script.includes(EXPANSION_MARK)) return false;
  return script.split(/[;\n]/).every(command => {
    const text = command.trim();
    if (SED_SIMPLE.test(text)) return true;
    const transform = text.match(SED_TRANSFORM);
    if (!transform) return false;
    const [prefix, kind, delimiter] = [transform[0], transform[1], transform[2] ?? ''];
    let body = text.slice(prefix.length);
    // Consume the pattern and the replacement, each closed by the delimiter.
    for (let closed = 0; closed < 2;) {
      if (body.length === 0) return false;
      if (closed === 0 && body.startsWith('[')) {
        SED_BRACKET.lastIndex = 0;
        const bracket = SED_BRACKET.exec(body)?.[0];
        if (!bracket || bracket.replace(/\\./g, '').includes(delimiter)) return false;
        body = body.slice(bracket.length);
      } else if (body.startsWith('\\')) body = body.slice(2);
      else if (body.startsWith(delimiter)) {
        body = body.slice(1);
        closed++;
      } else body = body.slice(1);
    }
    return kind === 'y' ? /^\s*\}?$/.test(body) : /^[gpImM0-9]*\s*\}?$/.test(body);
  });
}

function sedIsReadOnly(args: string[]): boolean {
  const scripts: string[] = [];
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--') {
      files.push(...args.slice(i + 1));
      break;
    }
    if (arg === '-e' || arg === '--expression' || /^-[nErzus]*e$/.test(arg)) {
      const script = args[++i];
      if (script === undefined) return false;
      scripts.push(script);
      continue;
    }
    if (arg.startsWith('--expression=')) {
      scripts.push(arg.slice('--expression='.length));
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      if (SED_FLAGS.has(arg) || /^-[nErzus]+$/.test(arg)) continue;
      // Without `=`, the next word is its value and not the script.
      if (/^--line-length=\d+$/.test(arg)) continue;
      // BSD's `-l` takes no value, and there the next word is the script.
      if (arg === '-l' && /^\d+$/.test(args[i + 1] ?? '')) {
        i++;
        continue;
      }
      return false;
    }
    files.push(arg);
  }
  if (scripts.length === 0) {
    const first = files.shift();
    if (first === undefined) return args.length > 0;
    scripts.push(first);
  }
  return scripts.every(sedScriptIsReadOnly);
}

// GNU-style short options cluster and glue their values: `-o file`,
// `-ofile` and `-nofile` all set `o`. A single-dash argument containing one
// of the letters anywhere is treated as setting it; over-matching (`-k2o`)
// only fails closed.
function usesShortFlag(args: string[], letters: string): boolean {
  const pattern = new RegExp(`^-[^-]*[${letters}]`);
  return args.some(arg => pattern.test(arg));
}

// GNU tools and git accept any unambiguous abbreviation of a long option, so
// `--outp=x` is `--output=x`. A word counts as the option when either name is
// a prefix of the other, whatever value it carries.
function usesLongOption(args: string[], ...options: string[]): boolean {
  return args.some(arg => {
    const name = arg.split('=')[0]!;
    return (
      name.startsWith('--') &&
      name.length > 2 &&
      options.some(option => option.startsWith(name) || name.startsWith(option))
    );
  });
}

interface OptionList {
  /** Matches one whole single-dash word: an option, a cluster, a glued value. */
  short: RegExp;
  long: Set<string>;
}

function wordSet(text: string): Set<string> {
  return new Set(text.trim().split(/\s+/));
}

// For a program with options that write, run code or reach another host, only
// the listed ones pass. An abbreviation is not on a list, and neither is an
// option a later version adds. Every word with a leading dash is checked,
// even one that is really the value of the option before it.
function allowsOptions(args: string[], { short, long }: OptionList): boolean {
  return args.every(arg => {
    if (!isFlag(arg) || arg === '-' || arg === '--') return true;
    return arg.startsWith('--') ? long.has(arg.split('=')[0]!) : short.test(arg);
  });
}

// `"${x:---pager}"`, `"$unset--pager"` and `$'\x2d-pager'`.
const HIDDEN_LONG_OPTION =
  /^\$(?:-|\{\w+:?[-+]-|\\(?:x2d|0?55|u0*2d))|^(?:\$\w+|\$\{\w+\})+(?:[:[]\S*)?--/i;

// GNU and BSD grep only read. ugrep, which some setups install as grep, can
// filter its input through a command and save its options to a file. A search
// for such an option (`grep -- "--filter"`, `grep -e "--filter"`) is fine.
function grepIsReadOnly(args: string[]): boolean {
  const words = withoutValues(args, new Set(['-e']));
  // After an option that may take a value, `--` can be that value.
  const end = words.findIndex(
    (word, index) =>
      word === '--' && !/^-(?:-[^=]+|[^-]*[ABCDJKMNOdefgmt])$/.test(words[index - 1] ?? ''),
  );
  const options = end === -1 ? words : words.slice(0, end);
  return (
    !usesLongOption(options, '--filter', '--pager', '--view', '--save-config', '--config') &&
    !options.some(word => /^---./.test(word) || HIDDEN_LONG_OPTION.test(word))
  );
}

const SORT_OPTIONS: OptionList = {
  short: /^-[bcCdfghiMmnrRsuVz]*(?:[kStT].*)?$/,
  long: wordSet(`
    --batch-size --buffer-size --check --debug --dictionary-order --field-separator --files0-from
    --general-numeric-sort --help --human-numeric-sort --ignore-case --ignore-leading-blanks
    --ignore-nonprinting --key --merge --month-sort --numeric-sort --parallel --random-sort
    --random-source --reverse --sort --stable --unique --version --version-sort --zero-terminated
  `),
};

// `-C` and `--compile` write a compiled magic file.
const FILE_OPTIONS: OptionList = {
  short: /^-[bhiIkLlnNrsSvzZ0]*(?:[eFfmP].*)?$/,
  long: wordSet(`
    --brief --checking-printout --dereference --exclude --extension --files-from --help --keep-going
    --list --magic-file --mime --mime-encoding --mime-type --no-buffer --no-dereference --no-pad
    --parameter --print0 --raw --separator --special-files --uncompress --version
  `),
};

// `-o` logs the input to a file, and a `-k` key file can name a program that
// less runs on every file it opens. less ends a glued string value at a `$`
// and goes on reading options, so only numbers may be glued.
const PAGER_OPTIONS: OptionList = {
  short: /^-(?:[aABcCdeEfFgGiIJKlLmMnNqQrRsSuUVwWX~]|\d+)*(?:[bhjxyz][\d.,]*)?$/,
  long: wordSet(`
    --IGNORE-CASE --LINE-NUMBERS --QUIT-AT-EOF --RAW-CONTROL-CHARS --chop-long-lines --help
    --ignore-case --line-numbers --no-init --quit-at-eof --quit-if-one-screen --raw-control-chars
    --squeeze-blank-lines --tabs --use-color --version
  `),
};

// Two programs are called yq. One edits in place with `-i` and writes a file
// per document with `-s`; the other spells the first `--in-place`.
const YQ_OPTIONS: OptionList = {
  short: /^-(?:[0cCeIjMnNPrSvVyY]*\d*|[op]=?[a-z]*)$/,
  long: wordSet(`
    --arg --colors --exit-status --expression --from-file --help --indent --input-format
    --no-colors --no-doc --null-input --output-format --prettyPrint --raw-output --slurp
    --tojson --unwrapScalar --version --yaml-output --yaml-roundtrip
  `),
};

// `--pager` runs a command in both programs, and ack's `--output` is Perl.
const CODE_SEARCH_OPTIONS: OptionList = {
  short: /^-(?:[ABCcHhilLnoQqRrSsuvw\d]+|G)$/,
  long: wordSet(`
    --after --after-context --before --before-context --case-sensitive --color --column --context
    --count --depth --files-with-matches --files-without-matches --fixed-strings --group --heading
    --help --hidden --ignore --ignore-case --ignore-dir --literal --no-color --no-filename
    --no-group --nocolor --nogroup --noheading --nonumbers --numbers --only-matching --smart-case
    --stats --type --version --with-filename --word-regexp
    --cc --cpp --csharp --css --go --html --java --js --json --markdown --php --python --ruby
    --rust --shell --sql --ts --xml --yaml
  `),
};

// `-K` closes sockets and `-D` dumps them to a file.
const SS_OPTIONS: OptionList = {
  short: /^-[0146ABEHMOSTVZabdefhilmnoprstuvwx]+$/,
  long: wordSet(`
    --all --dccp --extended --family --help --info --ipv4 --ipv6 --listening --memory --no-header
    --numeric --oneline --options --packet --processes --query --raw --resolve --sctp --summary
    --tcp --udp --unix --version --vsock
  `),
};

// Go's flags take one dash or two. `-toolexec` runs a program, `-export` and
// `-compiled` build, `-mod=mod` edits go.mod and `go doc -http` starts a
// server.
const GO_OPTIONS =
  /^--?(?:C|all|c|changed|cmd|deps|e|f|find|json|m|mod=(?:readonly|vendor)|retracted|short|src|tags|test|u|v|versions)(?:=.*)?$/;

// `--config` sets any configuration key, including the compiler to run.
const CARGO_OPTIONS: OptionList = {
  short: /^-(?:[Vdhqv]+|[Feip].*)$/,
  long: wordSet(`
    --all-features --charset --color --depth --duplicates --edges --exclude --features
    --filter-platform --format --format-version --frozen --help --invert --limit --locked
    --manifest-path --message-format --no-dedupe --no-default-features --no-deps --offline
    --package --prefix --prune --quiet --target --verbose --version --workspace
  `),
};
const CARGO_KEEPS_LOCKFILE = ['--locked', '--frozen', '--no-deps'];

// `--python` runs pip under another program, `--log` writes a file and the
// index options send the request to another host.
const PIP_OPTIONS: OptionList = {
  short: /^-(?:[Vehloquv]+|r.*)$/,
  long: wordSet(`
    --all --disable-pip-version-check --editable --exclude --exclude-editable --files --format
    --help --include-editable --isolated --local --no-cache-dir --not-required --outdated --path
    --pre --quiet --requirement --uptodate --user --verbose --version
  `),
};

// Not listed: `--build`, `--init`, the options that name an output, and the
// ones that write beside `--noEmit` (`--incremental`, `--generateTrace`).
const TSC_OPTIONS: OptionList = {
  short: /^-[hpvw]$/,
  long: wordSet(`
    --allowImportingTsExtensions --allowJs --allowSyntheticDefaultImports --checkJs --diagnostics
    --esModuleInterop --exactOptionalPropertyTypes --explainFiles --extendedDiagnostics
    --forceConsistentCasingInFileNames --isolatedModules --jsx --jsxImportSource --lib --listFiles
    --listFilesOnly --module --moduleDetection --moduleResolution --noEmit --noErrorTruncation
    --noFallthroughCasesInSwitch --noImplicitAny --noImplicitOverride --noImplicitReturns
    --noPropertyAccessFromIndexSignature --noUncheckedIndexedAccess --noUnusedLocals
    --noUnusedParameters --pretty --project --resolveJsonModule --showConfig --skipDefaultLibCheck
    --skipLibCheck --strict --strictNullChecks --target --traceResolution --types --typeRoots
    --verbatimModuleSyntax --watch
  `),
};

function tscIsReadOnly(args: string[]): boolean {
  if (args.length === 1 && VERSION_FLAGS.has(args[0]!)) return true;
  // `--noEmit false` emits after all, and `@file` reads more options.
  return (
    args.includes('--noEmit') &&
    allowsOptions(args, TSC_OPTIONS) &&
    !args.some(
      (arg, index) =>
        /^[@$]/.test(arg) || (args[index - 1] === '--noEmit' && /^(?:false|null)$/i.test(arg)),
    )
  );
}

const AWK_VALUE_OPTIONS = new Set(['-F', '-v', '--field-separator', '--assign']);

// Output, a pipe, system(), a gawk directive that loads source or a library,
// gawk's indirect call (`f = "sys" "tem"; @f("...")`), a file name the program
// puts together itself, and gawk's network files.
const AWK_UNSAFE =
  />|\||system|getline|SYMTAB|\bARG[CV]\b|\/inet[46]?\/(?:tcp|udp|raw)|@[\s\\]*(?:(?:include|load|namespace)\b|[\w:]+[\s\\]*\()/;

// awk takes a field separator and variables before its program. Every other
// option is refused: `-f` and `-E` name a program file that cannot be
// inspected, `-i inplace` edits the input files, `-l` loads a library, and
// `-o`, `-p` and `-d` write files.
function awkIsReadOnly(args: string[]): boolean {
  if (args.length === 1 && args[0] === '--version') return true;
  if (usesShortFlag(args, 'fE') || usesLongOption(args, '--file', '--exec')) return false;
  if (args.some(arg => AWK_UNSAFE.test(arg.replace(/\\\r?\n/g, '')))) return false;
  let program = 0;
  for (;;) {
    const arg = args[program];
    if (arg === undefined || !isFlag(arg)) break;
    if (AWK_VALUE_OPTIONS.has(arg)) program += 2;
    else if (/^(?:-[Fv][\s\S]|--(?:field-separator|assign)=)/.test(arg)) program++;
    else if (arg === '--') {
      program++;
      break;
    } else return false;
  }
  // `awk "$x"` runs a program that is not in the command.
  if (args[program]?.includes(EXPANSION_MARK)) return false;
  return args.slice(program).every(arg => arg === '-' || !isFlag(arg));
}

function subcommandProfile(verb: string, args: string[], readOnlySet: Set<string>): VerbProfile {
  const sub = args[0];
  return {
    readOnly: sub !== undefined && readOnlySet.has(sub),
    signature: sub ? `${verb} ${sub}` : verb,
  };
}

function profileVerb(verb: string, args: string[]): VerbProfile {
  switch (verb) {
    case 'sed':
      return { readOnly: sedIsReadOnly(args), signature: 'sed' };
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk':
      return { readOnly: awkIsReadOnly(args), signature: 'awk' };
    case 'rg':
      // `--pre <command>` runs a preprocessor over every file, and
      // `--hostname-bin <command>` runs one to name the host in links.
      return { readOnly: !usesLongOption(args, '--pre', '--hostname-bin'), signature: 'rg' };
    case 'ag':
    case 'ack':
      return { readOnly: allowsOptions(args, CODE_SEARCH_OPTIONS), signature: verb };
    case 'grep':
    case 'egrep':
    case 'fgrep':
      return { readOnly: grepIsReadOnly(args), signature: verb };
    case 'find':
      return { readOnly: !args.some(arg => FIND_WRITE_FLAGS.has(arg)), signature: 'find' };
    case 'sort':
      return {
        readOnly:
          allowsOptions(args, SORT_OPTIONS) &&
          !usesShortFlag(args, 'o') &&
          // Windows' own sort.exe spells its output switch /O.
          !args.some(arg => /^\/[oO]/.test(arg)),
        signature: 'sort',
      };
    case 'file':
      return {
        readOnly: allowsOptions(args, FILE_OPTIONS) && !usesShortFlag(args, 'C'),
        signature: 'file',
      };
    case 'tree':
      // `-R` writes a 00Tree.html in each directory it stops at.
      return { readOnly: !usesShortFlag(args, 'oR'), signature: 'tree' };
    case 'xxd':
      // A second operand is an output file.
      return { readOnly: operands(args).length <= 1, signature: 'xxd' };
    case 'less':
    case 'more':
      // A `+` command can run anything.
      return {
        readOnly: allowsOptions(args, PAGER_OPTIONS) && !args.some(arg => arg.startsWith('+')),
        signature: verb,
      };
    case 'printf':
      // `printf -v PATH ...` assigns a variable later commands resolve through,
      // and so does `%n`. zsh evaluates a number as arithmetic.
      return {
        readOnly:
          !usesShortFlag(args, 'v') &&
          !args.some(arg => holdsSubstitution(arg) || /%[-+ #0-9.*'hlLjzt]*n/.test(arg)),
        signature: undefined,
      };
    case 'history':
      // Only a count is safe: `-c` and `-d` clear entries, `-w` and `-a` write
      // the history file, `-r`, `-n` and `-s` add to the list.
      return {
        readOnly: args.length === 0 || (args.length === 1 && /^-?\d+$/.test(args[0]!)),
        signature: undefined,
      };
    case 'jobs':
      // `jobs -x command` runs the command with job ids substituted.
      return { readOnly: args.every(arg => /^(?:-[lnprs]+|%.*)$/.test(arg)), signature: undefined };
    case 'dirs':
      return {
        readOnly: args.every(arg => /^(?:-[lpv]+|[-+]\d+)$/.test(arg)),
        signature: undefined,
      };
    case 'set':
      return { readOnly: setIsReadOnly(args), signature: undefined };
    case 'shopt':
      return {
        readOnly: args.every(arg => /^-[opqsu]+$/.test(arg) || SHELL_OPTION_NAMES.has(arg)),
        signature: undefined,
      };
    case 'unset':
      // Without PATH the shell looks for commands in the current directory.
      return {
        readOnly: args.every(arg => /^-[fv]$/.test(arg) || variableIsInert(arg)),
        signature: undefined,
      };
    case 'test':
    case '[':
    case '[[':
      return { readOnly: conditionIsReadOnly(verb, args), signature: undefined };
    case 'exit':
    case 'return':
    case 'break':
    case 'continue':
    case 'shift':
    case 'wait':
      // Some shells evaluate the operand as arithmetic; `wait -p` assigns.
      return {
        readOnly: args.every(arg =>
          /^(?:-[fn]|-?\d+|%?[-+]|%[\w?]+|\$[?!#$]|\$\w+|\$\{#?\w+\})$/.test(arg),
        ),
        signature: undefined,
      };
    case 'alias':
      // Defining an alias rewrites what a later line's verb means.
      return { readOnly: args.every(arg => arg === '-p'), signature: undefined };
    case 'export':
    case 'declare':
    case 'typeset':
    case 'readonly':
    case 'local':
      return { readOnly: declarationIsReadOnly(verb, args), signature: undefined };
    case 'let':
      return { readOnly: false, signature: undefined };
    case 'uniq':
      return { readOnly: operands(args).length <= 1, signature: 'uniq' };
    case 'yq':
      return {
        readOnly: allowsOptions(args, YQ_OPTIONS) && !usesShortFlag(args, 'i'),
        signature: 'yq',
      };
    case 'date':
      return { readOnly: dateIsReadOnly(args), signature: 'date' };
    case 'hostname':
      return {
        readOnly: allowsOptions(args, HOSTNAME_OPTIONS) && operands(args).length === 0,
        signature: 'hostname',
      };
    case 'ss':
      return { readOnly: allowsOptions(args, SS_OPTIONS), signature: 'ss' };
    case 'lsof':
      // `-Db` and `-Du` write lsof's device cache.
      return {
        readOnly: !args.some(arg => /^-[CEHKMNOPRTUVXabhlnotvw]*D/.test(arg)),
        signature: 'lsof',
      };
    case 'netstat':
      // BSD's `-z` resets the counters it prints.
      return { readOnly: !usesShortFlag(args, 'z'), signature: 'netstat' };
    case 'tasklist':
    case 'systeminfo':
      // `/S host /U user /P password` asks another machine.
      return { readOnly: !args.some(arg => /^(?:-|\/\/?)[sup]$/i.test(arg)), signature: verb };
    case 'env':
      return { readOnly: args.every(isFlag), signature: 'env' };
    case 'git': {
      const rest = gitArgs(args);
      const sub = rest?.[0];
      if (!rest || !sub) return { readOnly: false, signature: 'git' };
      return { readOnly: gitIsReadOnly(sub, rest.slice(1)), signature: `git ${sub.toLowerCase()}` };
    }
    case 'npm':
    case 'pnpm':
    case 'yarn':
      return npmProfile(verb, args);
    case 'npx':
      return npxProfile(args);
    case 'tsc':
      return { readOnly: tscIsReadOnly(args), signature: 'tsc' };
    case 'docker':
      return dockerProfile(args);
    case 'kubectl':
      return kubectlProfile(args);
    case 'gh':
      return ghProfile(args);
    case 'cargo': {
      const profile = subcommandProfile(verb, args, CARGO_READ_ONLY);
      // Resolving dependencies downloads the index and writes Cargo.lock
      // unless the command says to keep the one there is.
      const resolves = args[0] === 'metadata' || args[0] === 'tree';
      const readOnly =
        profile.readOnly &&
        allowsOptions(args, CARGO_OPTIONS) &&
        (!resolves || args.some(arg => CARGO_KEEPS_LOCKFILE.includes(arg)));
      return { ...profile, readOnly };
    }
    case 'go': {
      const profile = subcommandProfile(verb, args, GO_READ_ONLY);
      // `go env -w` and `-u` write the user's Go configuration.
      const allowed = args[0] === 'env' ? /^--?(?:changed|json)$/ : GO_OPTIONS;
      return {
        ...profile,
        readOnly: profile.readOnly && args.every(arg => !isFlag(arg) || allowed.test(arg)),
      };
    }
    case 'pip':
    case 'pip3': {
      const profile = subcommandProfile('pip', args, PIP_READ_ONLY);
      // `-f` lists files for `pip show` and names a download page elsewhere.
      const checked = args[0] === 'show' ? args.filter(arg => arg !== '-f') : args;
      return { ...profile, readOnly: profile.readOnly && allowsOptions(checked, PIP_OPTIONS) };
    }
    case 'dotnet': {
      const profile = subcommandProfile(verb, args, DOTNET_READ_ONLY);
      return { ...profile, readOnly: profile.readOnly && args.length === 1 };
    }
    case 'java':
      return { readOnly: args.length === 1 && VERSION_FLAGS.has(args[0] ?? ''), signature: 'java' };
    case 'vitest':
    case 'jest':
    case 'mocha':
    case 'pytest': {
      const target = positional(args)[0];
      return { readOnly: false, signature: target ? `${verb} ${target.toLowerCase()}` : verb };
    }
    default:
      if (INTERPRETERS.has(verb)) return interpreterProfile(verb, args);
      if (SIMPLE_READ_ONLY.has(verb)) {
        return { readOnly: true, signature: TRIVIAL_VERBS.has(verb) ? undefined : verb };
      }
      // A flag left in verb position (a wrapper option the peeling does not
      // model) is not a verb and must not become a signature that unrelated
      // commands would share.
      return { readOnly: false, signature: verb.startsWith('-') ? undefined : verb };
  }
}

// On Windows //host/share, with either slash, is a folder on that host.
function namesNetworkShare(text: string): boolean {
  return /^(?:\/\/|\\\\)[^\s\\/]+[\\/]+[^\s\\/]/.test(text);
}

// bash opens a connection for /dev/tcp/host/port.
function sourceIsFile(source: Word, values: Values): boolean {
  const { passed } = source;
  if (passed.includes(ANSI_MARK) || /[{}]/.test(passed.replace(ANY_EXPANSION, ''))) return false;
  const readings = [asPassed(source), ...values.texts.map(value => withValue(passed, value))];
  if (readings.some(text => /\/(?:tcp|udp)\//.test(text) || namesNetworkShare(text))) return false;
  if (/\uE002.*\uE002|^\/dev\/.*\uE002/s.test(passed)) return false;
  if (!passed.includes(EXPANSION_MARK)) return true;
  if (values.texts.length === 0) return !values.loaded;
  // Of `${x#a}` and zsh's `$x:t` the check cannot tell what is left.
  return values.plain && !/^\uE002\w+[:[]|\uE002\{\w+[^\w}]/.test(passed);
}

// Verbs that take a host, a package or a subcommand as an operand, or do
// arithmetic on one. For them a value has to be plain.
const PLAIN_VALUE_VERBS = new Set([
  ...['npm', 'pnpm', 'yarn', 'gh', 'kubectl', 'docker', 'awk', 'gawk', 'mawk', 'nawk'],
  ...['exit', 'return', 'break', 'continue', 'shift', 'wait'],
]);

function needsPlainValues(verb: string, args: string[]): boolean {
  if (PLAIN_VALUE_VERBS.has(verb)) return true;
  if (verb === 'printf') return printsNumbers(args) || !args[0]?.includes('%');
  return CONDITIONS.has(verb) && args.some(arg => NUMERIC_TEST.test(arg) || /^-[tv]$/.test(arg));
}

const CONDITIONS = new Set(['test', '[', '[[']);

function printsNumbers(args: string[]): boolean {
  return args.some(arg => /%[-+ #$0-9.'hlLjzt]*[*diouxXeEfFgGaA]/.test(arg));
}

// Where printf wants a number zsh takes an expression, which may assign or
// name a variable that holds another expression.
function printedNumbersFit(args: Word[], values: Values): boolean {
  const [format = '', ...rest] = args.map(asPassed);
  // `"%$f"` may be `%d`.
  if (!format.includes('$') && !printsNumbers([format, ...rest])) return true;
  const named = rest.flatMap(text => text.match(/[A-Za-z_]\w*/g) ?? []);
  return (
    !rest.some(text => /[=[]|\+\+|--/.test(text)) &&
    (values.plain || named.length === 0) &&
    !named.some(name => SHELL_VARIABLE.test(name))
  );
}

// Whether the verb still only reads with what the command itself put in the
// variables among its arguments.
function valuesFit(verb: string, args: Word[], values: Values): boolean {
  if (verb === 'printf' && !printedNumbersFit(args, values)) return false;
  if (!args.some(usesExpansion)) return true;
  const marked = args.map(markedExpansions);
  // Whatever it is, echo prints it, and `[[ "$x" = y ]]` compares it. Unlike
  // `[`, `[[` never takes a value for an operator.
  if (verb === 'echo' || (verb === '[[' && !needsPlainValues(verb, marked))) return true;
  if (values.loaded) return false;
  if (values.texts.length > 0) {
    if (needsPlainValues(verb, marked)) {
      if (!values.plain) return false;
      // Two values side by side, or one after a colon, can make up a URL.
      const rooted = values.texts.some(value => value.startsWith('/'));
      if (marked.some(arg => /\uE002(?:\w+|\{\w+\})\uE002/.test(arg))) return false;
      if (rooted && marked.some(arg => /:.*\uE002/s.test(arg))) return false;
    }
    // zsh's `$x:t` and `$x[3,9]` keep only a part of x.
    if (
      marked.some(arg => /^(?:\uE002\w+)+[:[]/.test(arg)) &&
      values.texts.some(value => /[-+]/.test(value))
    ) {
      return false;
    }
  }
  return ['', ...values.texts].every(value => {
    // A word that is nothing but an empty variable is no option and no host.
    const read = marked.map(arg => (withValue(arg, value) || arg).replaceAll(EXPANSION_MARK, '$'));
    return profileVerb(verb, read).readOnly && !read.some(namesNetworkShare);
  });
}

function profileSegment(
  segment: Segment,
  values: Values,
  options: ShellProfileOptions,
): VerbProfile {
  const words = [...segment.words];
  let readOnly = !segment.writes && segment.sources.every(source => sourceIsFile(source, values));
  if (
    options.flattened &&
    words
      .slice(1)
      .some(
        word =>
          !word.quoted &&
          (HIDDEN_SIDE_EFFECT_VERBS.has(normalizeVerb(word)) ||
            (ASSIGNMENT.test(word.text) && !assignmentIsHarmless(word.text))),
      )
  ) {
    readOnly = false;
  }

  // Peel shell keywords, leading assignments, and transparent wrappers until
  // the verb that actually runs is at the front. An assignment is peeled
  // for signature purposes but keeps its verdict: `PATH=/x grep` and
  // `GIT_EXTERNAL_DIFF=./x git diff` both run something other than the verb.
  const peelAssignment = (word: Word): void => {
    if (!assignmentIsHarmless(word.text)) readOnly = false;
    words.shift();
  };
  for (;;) {
    const first = words[0];
    if (!first) return { readOnly };
    if (!first.quoted && KEYWORDS.has(first.text)) {
      words.shift();
      continue;
    }
    // `for f in a b c`, `case $x in`: the remaining words are data.
    if (!first.quoted && ['for', 'case', 'select', 'function'].includes(first.text)) {
      return { readOnly: readOnly && headerIsReadOnly(words) };
    }
    if (!first.quoted && ASSIGNMENT.test(first.text)) {
      peelAssignment(first);
      continue;
    }
    // A word given by path runs whatever sits at that path, whether it is
    // the verb or a wrapper in front of it.
    if (isPathQualified(first.text)) readOnly = false;
    const verb = normalizeVerb(first);
    if (OPAQUE_PREFIXES.has(verb)) return { readOnly: false, signature: verb };
    if (verb === 'command' && (words[1]?.text === '-v' || words[1]?.text === '-V')) {
      return { readOnly, signature: 'command -v' };
    }
    if (verb === 'timeout') {
      // An unquoted variable may hold the duration and a command after it.
      if (words[1] && !/^[\d.]+[smhd]?$/.test(words[1].text)) readOnly = false;
      words.splice(0, 2);
      continue;
    }
    if (TRANSPARENT_PREFIXES.has(verb) && words.length > 1) {
      words.shift();
      // Run from a terminal, nohup writes the output to nohup.out.
      if (verb === 'nohup') readOnly = false;
      // `env -C dir`, `env -u VAR`, `env -i`, `nice -n 5`: options that
      // only reshape the environment the real verb runs in. Anything else
      // (`env -S 'cmd'`) is left in verb position and fails closed.
      if (verb === 'env' || verb === 'nice') {
        for (;;) {
          const option = words[0];
          if (!option || option.quoted || !option.text.startsWith('-')) break;
          if (option.expands) readOnly = false;
          // Without PATH some systems look in the current directory first.
          const dropped = /^(?:-u|--unset)$/.test(option.text)
            ? (words[1]?.text ?? '')
            : option.text.match(/^--unset=(.*)$/s)?.[1];
          if (dropped !== undefined && /^PATH$|\$/i.test(dropped)) readOnly = false;
          if (WRAPPER_VALUE_OPTIONS.has(option.text)) {
            if (words[1]?.expands) readOnly = false;
            words.splice(0, 2);
          } else if (
            WRAPPER_BARE_OPTIONS.has(option.text) ||
            /^--(?:chdir|unset|adjustment)=/.test(option.text) ||
            /^-\d+$/.test(option.text)
          )
            words.shift();
          else break;
        }
      }
      while (words[0] && !words[0].quoted && ASSIGNMENT.test(words[0].text)) {
        peelAssignment(words[0]);
      }
      continue;
    }
    break;
  }

  const head = words[0];
  if (!head) return { readOnly };
  const verb = normalizeVerb(head);
  // For a verb whose verdict depends on its flags or how many operands it
  // gets, an argument the shell may expand into several words (`$OPTS`,
  // `*.txt`) could supply the flag or the second operand the text does not
  // show: `sort $OPTS f`, `uniq *.txt`, `git config $ARGS`. Pure readers
  // such as grep, cat and ls keep their globs.
  if (FLAG_SENSITIVE_VERBS.has(verb) && words.slice(1).some(word => word.expands)) {
    readOnly = false;
  }
  const profile = profileVerb(
    verb,
    words.slice(1).map(word => word.text),
  );
  const passed = words
    .slice(1)
    .map(word => (PROGRAM_VERBS.has(verb) ? word.passed : asPassed(word)));
  return {
    readOnly:
      readOnly &&
      profile.readOnly &&
      profileVerb(verb, passed).readOnly &&
      (verb === 'echo' || !passed.some(namesNetworkShare)) &&
      valuesFit(verb, words.slice(1), values),
    signature: profile.signature,
  };
}

// Verbs whose program must be readable in the command itself.
const PROGRAM_VERBS = new Set(['sed', 'awk', 'gawk', 'mawk', 'nawk']);

const FLAG_SENSITIVE_VERBS = new Set([
  'sort',
  'sed',
  'awk',
  'gawk',
  'mawk',
  'nawk',
  'tree',
  'ag',
  'ack',
  'lsof',
  'netstat',
  'ss',
  'systeminfo',
  'tasklist',
  'file',
  'less',
  'more',
  'xxd',
  'uniq',
  'find',
  'rg',
  'git',
  'gh',
  'docker',
  'kubectl',
  'npm',
  'pnpm',
  'yarn',
  'npx',
  'go',
  'cargo',
  'pip',
  'pip3',
  'dotnet',
  'tsc',
  'date',
  'dirs',
  'history',
  'hostname',
  'jobs',
  'set',
  'shopt',
  'unset',
  'yq',
  'printf',
  'alias',
  'export',
  'declare',
  'typeset',
  'readonly',
  'local',
  'let',
]);

// Read-only verbs that, after a pipe, only shape another command's output.
// `npm test | grep FAIL` is about npm test; the grep is not what it does.
const OUTPUT_FILTERS = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'findstr',
  'head',
  'tail',
  'sort',
  'uniq',
  'wc',
  'cut',
  'tr',
  'sed',
  'awk',
  'cat',
  'less',
  'more',
  'column',
  'nl',
  'tac',
  'rev',
  'fold',
  'jq',
  'strings',
  'xxd',
  'hexdump',
  'od',
]);

const MAX_COMMAND_CHARS = 20_000;

/**
 * Classifies a shell command. Empty or over-long input counts as an unknown,
 * side-effecting command.
 */
export function profileShellCommand(
  command: string,
  options: ShellProfileOptions = {},
): ShellCommandProfile {
  if (
    typeof command !== 'string' ||
    command.trim().length === 0 ||
    command.length > MAX_COMMAND_CHARS
  ) {
    return { readOnly: false, signatures: [] };
  }
  const joined = joinContinuedLines(command);
  const profile = profileJoinedCommand(joined, options);
  // Where a backslash ends a line in a comment or a heredoc, joining every
  // line reads the command differently. It has to look read-only both ways.
  const flat = command.replace(/\\\r?\n/g, '');
  if (profile.readOnly && flat !== joined) {
    profile.readOnly = profileJoinedCommand(flat, options).readOnly;
  }
  if (/^(?:powershell|pwsh)(?:\.exe)?$/i.test(options.tool ?? '')) profile.readOnly = false;
  return profile;
}

function profileJoinedCommand(command: string, options: ShellProfileOptions): ShellCommandProfile {
  const parsed = splitSegments(tokenize(command));
  const values = commandValues(command, parsed.segments);
  const readings =
    values.texts.length *
    parsed.segments
      .filter(({ words, sources }) => sources.length > 0 || words.some(usesExpansion))
      .reduce((total, { words, sources }) => total + words.length + sources.length, 0);
  let readOnly =
    !parsed.substitution &&
    parsed.segments.some(({ words, writes }) => words.length > 0 || writes) &&
    readings <= MAX_VALUE_READINGS &&
    (values.plain || !ARITHMETIC_EXPANSION.test(command));
  const judged = readOnly ? values : { texts: [], loaded: true, plain: false };
  const signatures = new Set<string>();
  for (const segment of parsed.segments) {
    const profile = profileSegment(segment, judged, options);
    if (!profile.readOnly) readOnly = false;
    if (!profile.signature) continue;
    if (segment.consumer && OUTPUT_FILTERS.has(profile.signature)) continue;
    signatures.add(profile.signature);
  }
  return { readOnly, signatures: [...signatures].sort() };
}

export interface ShellWord {
  text: string;
  quoted: boolean;
}

export interface ShellCommandSegment {
  words: ShellWord[];
  /** Files its redirects write to, /dev/null aside. */
  targets: string[];
}

interface Substitution {
  start: number;
  bodyStart: number;
  bodyEnd: number;
}

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
  expands: boolean;
}

const MAX_SUBSTITUTION_DEPTH = 8;
const PLAIN_HEREDOC_DELIMITER = /^[ \t]*(?:'[^'\n]*'|"[^"\\$`\n]*"|\\?[\w.+-]+)$/;
const HEREDOC_OPERATOR = /<<(-?)[ \t]*(?:(['"])(.*?)\2|(\\?)([^\s;&|<>()'"]+))/y;

function heredocFrom(operator: RegExpExecArray): Heredoc {
  return {
    delimiter: operator[3] ?? operator[5] ?? '',
    stripTabs: operator[1] === '-',
    expands: operator[4] === '',
  };
}

function indexOrEnd(text: string, needle: string, from: number): number {
  const index = text.indexOf(needle, from);
  return index === -1 ? text.length : index;
}

// Bash drops a backslash-newline before it reads anything else, so `$\`
// followed by a newline and `(` is a substitution. It does not in a comment, in
// single quotes or in a heredoc with a quoted delimiter: the backslash stays
// there, and the next line is a line of its own.
function joinContinuedLines(command: string): string {
  if (!command.includes('\\\n')) return command;
  const heredocs: Heredoc[] = [];
  let joined = '';
  let inQuotes = false;
  let i = 0;

  function copyTo(end: number): void {
    joined += command.slice(i, end);
    i = Math.min(end, command.length);
  }

  function copyHeredocs(): void {
    for (const { delimiter, stripTabs, expands } of heredocs) {
      while (i < command.length) {
        let line = '';
        for (;;) {
          const end = indexOrEnd(command, '\n', i);
          line += command.slice(i, end);
          i = Math.min(end + 1, command.length);
          if (!expands || i >= command.length || !/(?:^|[^\\])(?:\\\\)*\\$/.test(line)) break;
          line = line.slice(0, -1);
        }
        joined += `${line}\n`;
        if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
      }
    }
    heredocs.length = 0;
  }

  while (i < command.length) {
    const ch = command[i]!;
    if (command.startsWith('\\\n', i)) i += 2;
    else if (ch === '\\') copyTo(i + 2);
    else if (ch === '"') {
      inQuotes = !inQuotes;
      copyTo(i + 1);
    } else if (inQuotes) copyTo(i + 1);
    else if (ch === "'") copyTo(indexOrEnd(command, "'", i + 1) + 1);
    else if (command.startsWith("$'", i)) copyTo(ansiQuoteEnd(command, i + 2) + 1);
    else if (command.startsWith('$$', i)) copyTo(i + 2);
    else if (ch === '#' && /[ \t\n;&|()]/.test(joined.at(-1) ?? ' ')) {
      copyTo(indexOrEnd(command, '\n', i));
    } else if (command.startsWith('<<<', i)) copyTo(i + 3);
    else if (command.startsWith('<<', i)) {
      HEREDOC_OPERATOR.lastIndex = i;
      const operator = HEREDOC_OPERATOR.exec(command);
      if (operator) heredocs.push(heredocFrom(operator));
      copyTo(i + (operator?.[0].length ?? 2));
    } else {
      copyTo(i + 1);
      if (ch === '\n') copyHeredocs();
    }
  }
  return joined;
}

/**
 * Walks shell text from `at` to the unquoted `close`, or to the end, and
 * returns the index it stopped at. Reports the outermost substitutions it
 * passes. Unlike the classifier above, which only has to notice that there is
 * one, this has to find where each ends, whatever quotes it holds.
 */
function scanShell(
  text: string,
  at: number,
  close: '' | ')' | '"' | '`',
  found?: (substitution: Substitution) => void,
  depth = 0,
): number {
  if (depth > MAX_SUBSTITUTION_DEPTH) return text.length;
  const heredocs: Heredoc[] = [];
  let i = at;

  function pastSubstitution(bodyStart: number, end: ')' | '`'): number {
    const bodyEnd = scanShell(text, bodyStart, end, undefined, depth + 1);
    found?.({ start: i, bodyStart, bodyEnd });
    return bodyEnd + 1;
  }

  function skipHeredocs(): void {
    for (const { delimiter, stripTabs, expands } of heredocs) {
      while (i < text.length) {
        const lineEnd = indexOrEnd(text, '\n', i);
        const line = text.slice(i, lineEnd).replace(/\r$/, '');
        const ends = (stripTabs ? line.replace(/^\t+/, '') : line) === delimiter;
        while (expands && !ends && i < lineEnd) {
          if (text[i] === '`') i = pastSubstitution(i + 1, '`');
          else if (text.startsWith('$(', i)) i = pastSubstitution(i + 2, ')');
          else i += text[i] === '\\' ? 2 : 1;
        }
        i = Math.max(i, lineEnd + 1);
        if (ends) break;
      }
    }
    heredocs.length = 0;
  }

  while (i < text.length) {
    const ch = text[i]!;
    if (ch === close) return i;
    if (ch === '\\') i += 2;
    else if (close === '`') i++;
    else if (ch === '`') i = pastSubstitution(i + 1, '`');
    else if (text.startsWith('$(', i)) i = pastSubstitution(i + 2, ')');
    else if (close === '"') i++;
    else if (text.startsWith('<(', i) || text.startsWith('>(', i)) i = pastSubstitution(i + 2, ')');
    else if (text.startsWith("$'", i)) i = ansiQuoteEnd(text, i + 2) + 1;
    else if (text.startsWith('$$', i)) i += 2;
    else if (ch === "'") i = indexOrEnd(text, "'", i + 1) + 1;
    else if (ch === '"') i = scanShell(text, i + 1, '"', found, depth + 1) + 1;
    else if (ch === '(') i = scanShell(text, i + 1, ')', found, depth + 1) + 1;
    else if (ch === '#' && /[ \t\n;&|(]/.test(text[i - 1] ?? ' ')) i = indexOrEnd(text, '\n', i);
    else if (text.startsWith('<<<', i)) i += 3;
    else if (text.startsWith('<<', i)) {
      HEREDOC_OPERATOR.lastIndex = i;
      const operator = HEREDOC_OPERATOR.exec(text);
      if (operator) heredocs.push(heredocFrom(operator));
      i += operator?.[0].length ?? 2;
    } else {
      i++;
      if (ch === '\n') skipHeredocs();
    }
  }
  return text.length;
}

// Private-use characters mark where a substitution stood while the command
// around it is parsed.
const SUBSTITUTION_MARK = /\uE000(\d+)\uE001/g;

/**
 * The simple commands of a compound one, in the order they run. A command
 * substitution is a command too, and comes before the one that uses its
 * output. Heredoc bodies and comments are left out.
 */
export function shellCommandSegments(command: string, depth = 0): ShellCommandSegment[] {
  if (command.length > MAX_COMMAND_CHARS || depth > MAX_SUBSTITUTION_DEPTH) return [];
  const source = joinContinuedLines(command).replace(/[\uE000-\uE003]/g, '');
  const nested: ShellCommandSegment[][] = [];
  let outer = '';
  let copied = 0;
  scanShell(source, 0, '', ({ start, bodyStart, bodyEnd }) => {
    const body = source.slice(bodyStart, bodyEnd);
    outer += `${source.slice(copied, start)}\uE000${nested.length}\uE001`;
    copied = bodyEnd + 1;
    // `$((1 + 2))` is arithmetic.
    nested.push(body.startsWith('(') ? [] : shellCommandSegments(body, depth + 1));
  });
  outer += source.slice(copied);

  const parsed = splitSegments(tokenize(outer)).segments;
  const segments = parsed.flatMap(({ words, writes, targets }) => {
    if (words.length === 0 && !writes) return [];
    const used = [...words.map(word => word.text), ...targets].flatMap(text =>
      [...text.matchAll(SUBSTITUTION_MARK)].map(match => Number(match[1])),
    );
    const plain = (text: string) => text.replace(SUBSTITUTION_MARK, '$()');
    return [
      ...used.flatMap(index => nested.splice(index, 1, [])[0]!),
      {
        words: words.map(({ text, quoted }) => ({ text: plain(text), quoted })),
        targets: targets.map(plain),
      },
    ];
  });
  // What is left was substituted into a heredoc.
  return [...nested.flat(), ...segments];
}

/**
 * Recovers the command from one of Autopilot's failure records, whose
 * content reads "Tool failure: Bash failed while attempting: input_chars=N
 * command=<command>. Error: <summary>". Undefined when the record is not
 * shaped that way (a non-shell tool, or a hand-written memory).
 */
export function commandFromFailureRecord(content: string): string | undefined {
  return content.match(/\bcommand=([\s\S]*?)(?:\. Error: |$)/)?.[1];
}

export function signaturesOverlap(a: Iterable<string>, b: Iterable<string>): boolean {
  const left = new Set(a);
  for (const signature of b) if (left.has(signature)) return true;
  return false;
}
