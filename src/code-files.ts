/**
 * The files that inline code works on.
 *
 * `python3 -c` and `node -e` edit files all day, and could edit one that a rule
 * or Audrey itself keeps closed. Looking for that file's name in the code is
 * no answer: `'.e' + 'nv'` does not hold it. So the calls that open, write and
 * remove files are looked up, and what each is given is worked out from the
 * literals, variables, loops and path functions the code uses. Whatever does
 * not come out as a path is UNKNOWN, which may be any file.
 */

import { basename, dirname } from 'node:path';
import { UNKNOWN } from './action-path.js';

export interface CodeFiles {
  read: string[];
  changed: string[];
  removed: string[];
}

export interface CodeSurroundings {
  /** The arguments the code is given. */
  args?: string[];
  /** What a variable of the environment holds, where that is known. */
  environment?: (name: string) => string[] | undefined;
}

const words = (value: string): Set<string> => new Set(value.split(' '));

const MAX_CODE_CHARS = 20_000;
const MAX_VALUES = 24;
const MAX_DEPTH = 40;
const MAX_STEPS = 60_000;
const TEMPORARY = '/tmp/x';

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\n': '' };

/** A quoted text as the language reads it. */
const unescaped = (body: string): string =>
  body.replace(
    /\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|([0-7]{1,3})|([^]))/g,
    (_, hex?: string, braced?: string, short?: string, octal?: string, sign?: string) => {
      const code = hex ?? braced ?? short;
      if (code !== undefined) return String.fromCodePoint(Math.min(parseInt(code, 16), 0x10ffff));
      if (octal !== undefined) return String.fromCharCode(parseInt(octal, 8));
      return ESCAPES[sign!] ?? sign!;
    },
  );

const PYTHON_TEXT =
  /([A-Za-z]{0,2})("""(?:\\[^]|[^\\])*?"""|'''(?:\\[^]|[^\\])*?'''|"(?:\\[^]|[^"\\\n])*"|'(?:\\[^]|[^'\\\n])*')|#[^\n]*/g;
const JS_TEXT =
  /\/\/[^\n]*|\/\*[^]*?\*\/|"(?:\\[^]|[^"\\\n])*"|'(?:\\[^]|[^'\\\n])*'|`(?:\\[^]|[^`\\])*`|(?<=(?:^|[(,=:[!&|?{};]|\breturn)\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/g;

function closingBrace(text: string, from: number): number {
  let depth = 1;
  for (let at = from; at < text.length; at++) {
    if (text[at] === '{') depth += 1;
    else if (text[at] === '}' && --depth === 0) return at;
  }
  return text.length;
}

/** The code with a mark in place of every literal, and without its comments. */
class Source {
  readonly text: string;
  readonly literals: string[] = [];

  constructor(isPython: boolean, code: string) {
    this.text = isPython
      ? code.normalize('NFKC').replace(PYTHON_TEXT, (_, prefix?: string, quoted?: string) => {
          if (quoted === undefined || prefix === undefined) return ' ';
          const size = /^(?:"""|''')/.test(quoted) ? 3 : 1;
          const body = quoted.slice(size, -size);
          const read = /r/i.test(prefix) ? (text: string): string => text : unescaped;
          return /f/i.test(prefix) ? this.template(body, '{', read) : this.mark(read(body));
        })
      : code.replace(JS_TEXT, found => {
          if (/^["']/.test(found)) return this.mark(unescaped(found.slice(1, -1)));
          if (found[0] === '`') return this.template(found.slice(1, -1), '${', unescaped);
          // A regular expression is a value as well, if none that names a file.
          return /^\/[/*]/.test(found) ? ' ' : this.mark('');
        });
  }

  private mark(text: string): string {
    return `\uE010${this.literals.push(text) - 1}\uE011`;
  }

  /** Takes a text with parts to fill in apart: `f"a{b}"` is `("a"+(b))`. */
  private template(body: string, opens: string, read: (text: string) => string): string {
    const parts: string[] = [];
    let copied = 0;
    for (;;) {
      const start = body.replaceAll('{{', '\uE012\uE012').indexOf(opens, copied);
      parts.push(this.mark(read(body.slice(copied, start === -1 ? undefined : start))));
      if (start === -1) return `(${parts.join('+')})`;
      const from = start + opens.length;
      const end = closingBrace(body, from);
      const filled = body.slice(from, end);
      // Behind a colon or an exclamation mark stands how to print the value.
      parts.push(`(${opens === '{' ? filled.replace(/[!:=][^()[\]]*$/, '') : filled})`);
      copied = end + 1;
    }
  }
}

/** What an expression may come to. */
interface Value {
  values: string[];
  /** The values are its elements. */
  isList?: boolean;
  /** The name it goes by, `os.path` for one, while nothing has been called. */
  name?: string;
  /** What stands in front of the last dot. */
  base?: Value;
}

interface Argument extends Value {
  key?: string;
}

const unknown = (): Value => ({ values: [UNKNOWN] });
const nothing = (): Value => ({ values: [] });
const NUMBER: Value = { values: ['0'] };

const limited = (values: string[]): string[] => {
  const distinct = [...new Set(values)];
  return distinct.length > MAX_VALUES ? [UNKNOWN] : distinct;
};

const union = (parts: Value[]): Value => ({
  values: limited(parts.flatMap(part => part.values)),
  isList: true,
});

const combined = (parts: string[][], join: (a: string, b: string) => string): string[] =>
  parts.reduce((before, next) => limited(before.flatMap(a => next.map(b => join(a, b)))));

const joinPaths = (parts: string[][]): string[] =>
  parts.length === 0
    ? ['.']
    : combined(parts, (a, b) => (/^(?:[/~]|[A-Za-z]:|\uE002$)/.test(b) ? b : `${a}/${b}`));

const TOKEN =
  /\uE010\d+\uE011|[A-Za-z_$][\w$]*|\d[\w.]*|\*\*|\/\/|=>|\?\?|\|\||&&|\?\.(?=[A-Za-z_$[(])|[^\s]/y;
const NAME = /^[A-Za-z_$][\w$]*$/;
const PREFIXES = words('await new ! - * ** typeof not ~ yield async delete void .');
const COMPARES = words('< > = ! in is not instanceof');
const OPENS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

// Names whose value the code need not set.
const KNOWN_NAMES: Record<string, string[]> = {
  __dirname: ['.'],
  __file__: ['./x'],
  __filename: ['./x'],
  'import.meta.dirname': ['.'],
  'import.meta.filename': ['./x'],
  'import.meta.url': ['./x'],
  'os.curdir': ['.'],
  'os.sep': ['/'],
  'path.sep': ['/'],
  'sys.stdin': [],
  'process.stdin.fd': [],
  'os.devnull': [],
  None: [],
  True: [],
  False: [],
  null: [],
  undefined: [],
  true: [],
  false: [],
};

// Calls that give back the path they are given, whole or put together.
const KEEPS_PATH = words(
  'str fspath abspath realpath normpath normcase resolve absolute as_posix fileURLToPath toString ' +
    'String URL pathToFileURL expanduser realpathSync realpath normalize fsdecode open openSync ' +
    'File createReadStream createWriteStream',
);
const PATH_CLASSES = words('Path PurePath PosixPath PurePosixPath WindowsPath');
const KEEPS_ELEMENTS = words(
  'sorted list set tuple frozenset reversed iter enumerate filter map from slice concat reverse ' +
    'sort flat toSorted items keys values entries dict Set union chain copy deepcopy next pop at',
);
const COUNTS = words(
  'int len range float Number parseInt parseFloat now time getpid round abs min max sum count ' +
    'indexOf index',
);
const MAKES_TEMPORARY = words(
  'gettempdir tmpdir mkdtemp mkdtempSync mkstemp mktemp TemporaryDirectory NamedTemporaryFile',
);
const PATH_MODULE = /^(?:(?:os|node)\.)?(?:path|posixpath|posix|p)$/;

/** Reads the expressions of one piece of code. */
class CodeReader {
  readonly source: Source;
  readonly text: string;
  private readonly definitions = new Map<string, Array<() => Value>>();
  private readonly pending = new Set<string>();
  private at = 0;
  private end = 0;
  private depth = 0;
  private nesting = 0;
  private steps = 0;

  constructor(
    readonly isPython: boolean,
    code: string,
    private readonly around: CodeSurroundings,
  ) {
    this.source = new Source(isPython, code);
    this.text = this.source.text;
    this.end = this.text.length;
    this.collect();
  }

  /** Notes what each variable is set to, wherever that happens. */
  private collect(): void {
    const { text } = this;
    const define = (name: string, value: () => Value): void => {
      this.definitions.set(name, [...(this.definitions.get(name) ?? []), value]);
    };
    const inTuples = new Set<number>();
    const tuple = /(?:^|[;\n{])[ \t]*((?:[A-Za-z_]\w*[ \t]*,[ \t]*)+[A-Za-z_]\w*)[ \t]*=(?![=>])/g;
    for (const match of text.matchAll(tuple)) {
      const names = match[1]!.split(',').map(name => name.trim());
      const start = match.index + match[0].length;
      inTuples.add(start);
      for (const [place, name] of names.entries()) {
        define(name, () => {
          const items = this.evaluateList(start);
          return items.length === names.length ? items[place]! : union([...items, unknown()]);
        });
      }
    }
    for (const match of text.matchAll(
      /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?::[^=;\n(){}]*)?(\+?)=(?![=>])/g,
    )) {
      const start = match.index + match[0].length;
      if (inTuples.has(start)) continue;
      define(match[1]!, match[2] ? unknown : () => this.evaluate(start));
    }
    const loops =
      /\bfor\s+(?:await\s*)?\(?\s*(?:const|let|var)?\s*[([]?([\w$,\s]+?)[)\]]?\s+(?:in|of)\s+/g;
    for (const match of text.matchAll(loops)) {
      const start = match.index + match[0].length;
      for (const name of match[1]!.split(',')) define(name.trim(), () => this.evaluate(start));
    }
    for (const match of text.matchAll(/\bwith\s+/g)) {
      const start = match.index + match[0].length;
      const name = this.nameBehindAs(start);
      if (name) define(name, () => this.evaluate(start));
    }
    const callbacks =
      /\.(?:forEach|map|filter|flatMap|some|every|find)\s*\(\s*(?:async\s*)?\(?\s*([A-Za-z_$][\w$]*)[^()=]*\)?\s*=>/g;
    for (const match of text.matchAll(callbacks)) {
      define(match[1]!, () => this.receiver(match.index));
    }
    this.collectFunctions(define);
  }

  /** A parameter is whatever the calls of its function hand over. */
  private collectFunctions(define: (name: string, value: () => Value) => void): void {
    const functions =
      /\bdef\s+(\w+)\s*\(([^()]*)\)|\bfunction\s*\*?\s*([\w$]+)\s*\(([^()]*)\)|\b([\w$]+)\s*=\s*(?:async\s*)?(?:\(([^()]*)\)|([\w$]+))\s*=>|\b(\w+)\s*=\s*lambda\s+([^:]*):/g;
    for (const match of this.text.matchAll(functions)) {
      const name = (match[1] ?? match[3] ?? match[5] ?? match[8])!;
      const given = match[2] ?? match[4] ?? match[6] ?? match[7] ?? match[9] ?? '';
      const end = match.index + match[0].length;
      for (const [place, parameter] of given.split(',').entries()) {
        const parameterName = /[A-Za-z_$][\w$]*/.exec(parameter)?.[0];
        if (parameterName)
          define(parameterName, () => this.handedOver(name, place, match.index, end));
      }
    }
  }

  private handedOver(name: string, place: number, from: number, to: number): Value {
    const mentions = [
      ...this.text.matchAll(
        new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\b(?!\\s*=)`, 'g'),
      ),
    ].filter(mention => mention.index < from || mention.index >= to);
    const values = mentions.map(mention => {
      const open = /^\s*\(/.exec(this.text.slice(mention.index + name.length));
      if (!open) return unknown();
      const { args } = this.argumentsAt(mention.index + name.length + open[0].length);
      return args.filter(arg => arg.key === undefined)[place] ?? nothing();
    });
    return values.length > 0 ? { values: union(values).values } : unknown();
  }

  private nameBehindAs(start: number): string | undefined {
    return this.from(start, () => {
      this.skipExpression();
      return /^\s*as\s+([A-Za-z_]\w*)/.exec(this.text.slice(this.at))?.[1];
    });
  }

  /** Moves past an expression without working out what it is. */
  private skipExpression(): void {
    for (let token = this.peek(); token !== undefined; token = this.peek()) {
      if (/^(?:as|[:;,])$/.test(token)) return;
      this.next();
      const close = OPENS[token];
      if (close) this.skipTo(close);
    }
  }

  private skipTo(close: string): void {
    this.depth += 1;
    for (let token = this.next(); token !== undefined && token !== close; token = this.next()) {
      const inner = OPENS[token];
      if (inner) this.skipTo(inner);
    }
    this.depth -= 1;
  }

  private peek(): string | undefined {
    const { text } = this;
    let { at } = this;
    while (/\s/.test(text[at] ?? '')) {
      // A line ends the expression unless a bracket is open or the next goes on.
      if (
        text[at] === '\n' &&
        this.depth === 0 &&
        !/^\s*(?:[.?:+|&](?!\s*\n))/.test(text.slice(at, at + 200))
      )
        return undefined;
      at += 1;
    }
    if (++this.steps > MAX_STEPS) throw new RangeError('too much code to read');
    if (at >= this.end) return undefined;
    TOKEN.lastIndex = at;
    return TOKEN.exec(text)?.[0];
  }

  private next(): string | undefined {
    const token = this.peek();
    if (token !== undefined) this.at = TOKEN.lastIndex;
    return token;
  }

  /** What the expression at a place in the code comes to. */
  evaluate(start: number): Value {
    return this.from(start, () => this.expression());
  }

  /** The same for each of several with commas between them. */
  private evaluateList(start: number): Value[] {
    return this.from(start, () => {
      const items = [this.expression()];
      while (this.peek() === ',') {
        this.next();
        items.push(this.expression());
      }
      return items;
    });
  }

  /** The arguments of a call, read from behind its opening bracket, and where they end. */
  argumentsAt(start: number): { args: Argument[]; end: number } {
    return this.from(start, () => {
      this.depth = 1;
      const args = this.items(')');
      return { args, end: this.at };
    });
  }

  private from<T>(start: number, read: () => T, end = this.text.length): T {
    const saved = [this.at, this.depth, this.end] as const;
    [this.at, this.depth, this.end] = [start, 0, end];
    try {
      return read();
    } finally {
      [this.at, this.depth, this.end] = saved;
    }
  }

  private expression(): Value {
    if (++this.nesting > MAX_DEPTH) {
      this.nesting -= 1;
      return unknown();
    }
    try {
      return this.choice();
    } finally {
      this.nesting -= 1;
    }
  }

  private choice(): Value {
    let value = this.sum();
    for (;;) {
      const token = this.peek();
      if (token === undefined) return value;
      if (/^(?:or|and|\|\||\?\?|&&)$/.test(token)) {
        this.next();
        value = { ...union([value, this.sum()]), isList: value.isList };
      } else if (this.isPython && token === 'if') {
        this.next();
        this.choice();
        if (this.peek() === 'else') this.next();
        value = union([value, this.choice()]);
      } else if (!this.isPython && token === '?') {
        this.next();
        const first = this.choice();
        if (this.peek() === ':') this.next();
        value = union([first, this.choice()]);
      } else if (COMPARES.has(token)) {
        while (COMPARES.has(this.peek() ?? '')) this.next();
        this.sum();
        value = NUMBER;
      } else return value;
    }
  }

  private sum(): Value {
    let value = this.product();
    for (;;) {
      const token = this.peek();
      if (token !== '+' && token !== '-') return value;
      this.next();
      const [left, right] = [this.settled(value), this.settled(this.product())];
      if (token === '-') value = left[0] === '0' ? NUMBER : unknown();
      else if (value.isList) value = { values: limited([...left, ...right]), isList: true };
      else value = { values: combined([left, right], (a, b) => a + b) };
    }
  }

  private product(): Value {
    let value = this.operand();
    for (;;) {
      const token = this.peek() ?? '';
      if (!/^(?:\/|\/\/|\*|\*\*|%)$/.test(token)) return value;
      this.next();
      const [left, right] = [this.settled(value), this.settled(this.operand())];
      if (token === '/' && this.isPython) value = { values: joinPaths([left, right]) };
      else value = [...left, ...right].every(part => part === '0') ? NUMBER : unknown();
    }
  }

  private settled(value: Value): string[] {
    return this.resolve(value).values;
  }

  private operand(): Value {
    while (PREFIXES.has(this.peek() ?? '')) this.next();
    let value = this.primary();
    for (;;) {
      const token = this.peek();
      if (token === '.' || token === '?.') {
        this.next();
        const name = this.peek();
        if (name !== undefined && NAME.test(name)) {
          this.next();
          value = { values: [], name: `${value.name ?? ''}.${name}`, base: value };
        }
      } else if (token === '(') {
        this.next();
        this.depth += 1;
        const args = this.items(')');
        this.depth -= 1;
        value = this.call(value, args);
      } else if (token === '[') {
        this.next();
        this.depth += 1;
        const index = this.items(']');
        this.depth -= 1;
        value = this.element(value, index);
      } else if (token === '=>') {
        this.next();
        if (this.peek() === '{') {
          this.next();
          this.skipTo('}');
        } else this.expression();
        value = unknown();
      } else return value.name === undefined ? value : this.resolve(value);
    }
  }

  private primary(): Value {
    const token = this.next();
    if (token === undefined) return nothing();
    if (token.startsWith('\uE010')) {
      let values = [this.source.literals[Number(token.slice(1, -1))]!];
      while (this.isPython && this.peek()?.startsWith('\uE010')) {
        const more = this.source.literals[Number(this.next()!.slice(1, -1))]!;
        values = values.map(text => text + more);
      }
      return { values };
    }
    if (/^\d/.test(token)) return NUMBER;
    if (token === 'lambda' || token === 'function') return unknown();
    if (NAME.test(token)) return { values: [], name: token };
    const close = OPENS[token];
    if (!close) return unknown();
    this.depth += 1;
    const items = this.items(close);
    this.depth -= 1;
    if (token === '(' && items.length === 1) return { ...items[0]!, name: undefined };
    return union(items);
  }

  /** What stands between two brackets, up to and with the closing one. */
  private items(close: string): Argument[] {
    const items: Argument[] = [];
    let key: string | undefined;
    for (;;) {
      const token = this.peek();
      if (token === undefined) return items;
      if (token === close) {
        this.next();
        return items;
      }
      if (token === ',' || token === ':') {
        this.next();
        key = undefined;
      } else if (token === 'for' || token === 'if') {
        // The rest of a comprehension says what its variables are, which
        // `collect` has read already.
        this.skipTo(close);
        return items.map(item => ({ ...item, isList: true }));
      } else if (
        this.isPython &&
        /^\s*[A-Za-z_]\w*\s*=(?!=)/.test(this.text.slice(this.at, this.at + 80))
      ) {
        key = this.next();
        this.next();
      } else {
        const before = this.at;
        const value = this.resolve(this.expression());
        if (this.at === before) this.next();
        else items.push({ ...value, ...(key === undefined ? {} : { key }) });
      }
    }
  }

  private element(value: Value, index: Argument[]): Value {
    const name = value.name ?? '';
    if (/(?:^|\.)(?:environ|env)$/.test(name)) return this.variableOf(index[0]);
    const list = this.resolve(value);
    return list.isList ? { values: list.values } : unknown();
  }

  private variableOf(name: Argument | undefined, otherwise?: Argument): Value {
    const found = (name?.values ?? [UNKNOWN]).flatMap(
      key => (key.includes(UNKNOWN) ? undefined : this.environment(key)) ?? [UNKNOWN],
    );
    return { values: limited([...found, ...(otherwise?.values ?? [])]) };
  }

  private environment(name: string): string[] | undefined {
    const known = this.around.environment?.(name);
    if (known) return known;
    if (/^(?:HOME|USERPROFILE)$/.test(name)) return ['~'];
    return /^(?:PWD|INIT_CWD)$/.test(name) ? ['.'] : undefined;
  }

  /** What a name stands for. */
  private resolve(value: Value): Value {
    const { name, base } = value;
    if (name === undefined) return value;
    if (Object.hasOwn(KNOWN_NAMES, name)) return { values: KNOWN_NAMES[name]! };
    if (/^(?:sys|process)\.argv$/.test(name)) {
      return { values: limited(this.around.args ?? [UNKNOWN]), isList: true };
    }
    const variable = /^process\.env\.(\w+)$/.exec(name)?.[1];
    if (variable) return { values: this.environment(variable) ?? [UNKNOWN] };
    if (base) {
      const last = name.slice(name.lastIndexOf('.') + 1);
      const from = last === 'parent' || last === 'path' ? this.settled(base) : [];
      if (from.length === 0) return unknown();
      return { values: last === 'path' ? from : from.map(path => dirname(path)) };
    }
    const definitions = this.definitions.get(name);
    if (!definitions || this.pending.has(name)) return unknown();
    this.pending.add(name);
    try {
      const found = definitions.map(definition => definition());
      return { ...union(found), isList: found.every(one => one.isList) };
    } finally {
      this.pending.delete(name);
    }
  }

  private call(callee: Value, given: Argument[]): Value {
    const name = callee.name ?? '';
    const last = name.slice(name.lastIndexOf('.') + 1);
    const { base } = callee;
    const args = given.filter(arg => arg.key === undefined);
    const paths = args.map(arg => arg.values);
    const isModule = base === undefined || this.isModule(base);
    const own = isModule ? [] : this.settled(base);
    if (PATH_CLASSES.has(last)) return { values: joinPaths(paths) };
    if (last === 'join' || last === 'joinpath') {
      if (last === 'join' && !(base?.name && PATH_MODULE.test(base.name))) return unknown();
      return { values: joinPaths(isModule || last === 'join' ? paths : [own, ...paths]) };
    }
    if (last === 'home' || last === 'homedir') return { values: ['~'] };
    if (last === 'cwd' || last === 'getcwd') return { values: ['.'] };
    if (MAKES_TEMPORARY.has(last)) return { values: [TEMPORARY], isList: last === 'mkstemp' };
    if (last === 'dirname') return { values: (paths[0] ?? [UNKNOWN]).map(path => dirname(path)) };
    if (last === 'basename') return { values: (paths[0] ?? [UNKNOWN]).map(path => basename(path)) };
    if (last === 'getenv' || (last === 'get' && /environ$/.test(base?.name ?? ''))) {
      return this.variableOf(args[0], args[1]);
    }
    if (/^(?:i|r)?glob(?:Sync)?$/.test(last)) {
      const patterns = paths[0] ?? [UNKNOWN];
      const from = given.find(arg => arg.key === 'root_dir')?.values;
      const start = isModule ? from : last === 'rglob' ? joinPaths([own, ['**']]) : own;
      return { values: start ? joinPaths([start, patterns]) : patterns, isList: true };
    }
    if (/^(?:listdir|readdir|readdirSync)$/.test(last)) {
      return { values: ['*', '.*', '**/*'], isList: true };
    }
    if (/^(?:iterdir|scandir|walk)$/.test(last)) {
      const folder = isModule ? (paths[0] ?? ['.']) : own;
      const names = last === 'walk' ? ['**', '*', '.*'] : ['*', '.*'];
      return { values: [...joinPaths([folder, names]), ...names], isList: true };
    }
    if (last === 'with_suffix' && paths[0]) {
      return {
        values: combined([own.map(path => path.replace(/\.\w*$/, '')), paths[0]], (a, b) => a + b),
      };
    }
    if (last === 'format') return { values: own.map(text => text.replace(/\{[^}]*\}/g, UNKNOWN)) };
    if (/^replace(?:All)?$/.test(last) && paths.length === 2 && !isModule) {
      const [from, to] = [paths[0]!, paths[1]!];
      const isPlain = [...from, ...to].every(part => !part.includes(UNKNOWN)) && from.length === 1;
      if (isPlain)
        return { values: combined([own, to], (path, part) => path.replaceAll(from[0]!, part)) };
    }
    if (KEEPS_PATH.has(last)) {
      const from = isModule || paths.length > 0 ? paths : [own];
      return { values: last === 'resolve' && from.length > 1 ? joinPaths(from) : (from[0] ?? []) };
    }
    if (KEEPS_ELEMENTS.has(last)) return { ...union([{ values: own }, ...args]) };
    if (COUNTS.has(last)) return NUMBER;
    return unknown();
  }

  /** Whether the code sets a name itself. */
  defines(name: string): boolean {
    return this.definitions.has(name);
  }

  /** Whether a value is a module or a class, whose functions take the path as an argument. */
  isModule({ name, values }: Value): boolean {
    return name !== undefined && values.length === 0 && !this.definitions.has(name.split('.')[0]!)
      ? !/^(?:self|this)\b/.test(name)
      : false;
  }

  /** Where the expression in front of a dot begins. */
  receiverStart(dot: number): number {
    const { text } = this;
    let at = dot;
    for (;;) {
      while (/\s/.test(text[at - 1] ?? '')) at -= 1;
      const sign = text[at - 1] ?? '';
      if (/[)\]}]/.test(sign)) {
        let depth = 0;
        do {
          at -= 1;
          if (/[)\]}]/.test(text[at]!)) depth += 1;
          else if (/[([{]/.test(text[at]!)) depth -= 1;
        } while (depth > 0 && at > 0);
      } else if (sign === '\uE011') at = text.lastIndexOf('\uE010', at);
      else if (/[\w$]/.test(sign)) while (/[\w$]/.test(text[at - 1] ?? '')) at -= 1;
      else return at;
      const before = text.slice(0, at).trimEnd();
      const isNewLine = this.isPython && text.slice(before.length, at).includes('\n');
      if (isNewLine && !before.endsWith('.')) return at;
      if (before.endsWith('.')) at = before.length - (before.endsWith('?.') ? 2 : 1);
      else if (!/[\w$)\]]$/.test(before) || !/[([]/.test(text[at] ?? '')) return at;
      else if (/\b(?:in|of|return|and|or|not|if|else|await|new|print)$/.test(before)) return at;
    }
  }

  /** What stands in front of a dot. A module keeps its name, so that it can be told. */
  receiver(dot: number): Value {
    const start = this.receiverStart(dot);
    const plain = this.text.slice(start, dot).replace(/\s+/g, '');
    if (/^[A-Za-z_$][\w$.]*$/.test(plain) && !this.definitions.has(plain.split('.')[0]!)) {
      return { values: [], name: plain };
    }
    const read = (): Value => {
      this.depth = 1;
      return this.expression();
    };
    return this.from(start, read, dot);
  }
}

type Effect = [kind: keyof CodeFiles, paths: string[]];

interface Call {
  name: string;
  args: string[][];
  named: (key: string) => string[] | undefined;
  /** What stands in front of its dot, when that is a path and not a module. */
  on?: string[];
  /** The module or class it belongs to. */
  module: string;
  /** The call as it is written. */
  written: string;
  isPython: boolean;
}

const READS_FIRST = words(
  'readFile readFileSync createReadStream openAsBlob readJson readJsonSync read_csv read_json ' +
    'read_excel read_parquet read_table loadtxt genfromtxt imread getline getlines require',
);
const CHANGES_FIRST = words(
  'writeFile writeFileSync appendFile appendFileSync createWriteStream truncate truncateSync ' +
    'chmodSync chownSync lchown utimesSync outputFile outputFileSync writeJson writeJsonSync ' +
    'outputJson outputJsonSync make_archive save savefig to_csv to_json to_parquet to_excel ' +
    'to_pickle to_html to_feather savetxt savez savez_compressed tofile imwrite imsave ' +
    'write_image write_html',
);
const REMOVES_FIRST = words(
  'rm rmSync rmdirSync unlinkSync removeSync emptyDir emptyDirSync rmtree removedirs',
);
const MOVES = words('renameSync move moveSync renames');
const COPIES = words('cp cpSync copyFile copyFileSync copySync copy2 copyfile copytree');
const LINKS = words('symlink symlinkSync link linkSync');
// Methods of a path, or functions of `os` that take one.
const ON_PATHS = words(
  'unlink rmdir chmod chown utime utimes lchmod chflags touch write_text write_bytes read_text ' +
    'read_bytes symlink_to hardlink_to remove rename replace copy',
);
const PYTHON_ONLY = /_|^(?:replace|touch)$/;
const OPENS_DATABASE = /^(?:connect|Connection|Database|DatabaseSync)$/;
const RUNS_SQL = /^(?:execute|executescript|executemany|exec|prepare|run|all|query)$/;
const ONLY_READS = /mode=ro\b|immutable=1|read_?only["']?\s*[:=]\s*true/i;
const ONE_STATEMENT =
  /^\s*(?:select|with|pragma|insert|update|delete|create|drop|explain|begin|commit)\b/i;

/** Databases that SQL opens besides the one it is run in, or writes a copy to. */
function databasesInSql(sql: string): string[] {
  return [...sql.matchAll(/\b(?:attach(?:\s+database)?|vacuum\b[^;]*?\binto)\s+([^;]*)/gi)].map(
    match => /^(['"])([^'"]*)\1/.exec(match[1]!)?.[2] ?? UNKNOWN,
  );
}

/** What one call does to files, or nothing for a call that has no part in them. */
function effectsOf({ name, args, named, on, module, written, isPython }: Call): Effect[] {
  const [first, second] = args;
  const given = first ?? [UNKNOWN];
  if (name === 'open' || name === 'openSync' || name === 'fdopen') {
    const isFile = isPython ? module !== 'webbrowser' : /^fs|^promises$|^$/.test(module);
    if (!isFile) return [];
    const path = on ?? first ?? named('file') ?? named('name') ?? [UNKNOWN];
    const mode = (on ? first : second) ?? named('mode') ?? named('flags') ?? ['r'];
    const changes =
      module === 'os' || mode.some(one => /[wax+]/.test(one) || one.includes(UNKNOWN));
    const reads = !changes || mode.some(one => /[r+]/.test(one) || one.includes(UNKNOWN));
    return [
      ...(changes ? [['changed', path] as Effect] : []),
      ...(reads ? [['read', path] as Effect] : []),
    ];
  }
  if (OPENS_DATABASE.test(name)) {
    if (name === 'connect' && !/^$|sqlite|duckdb|apsw/i.test(module)) return [];
    const path = first ?? named('database') ?? [UNKNOWN];
    return [
      [
        ONLY_READS.test(written) || path.every(one => ONLY_READS.test(one)) ? 'read' : 'changed',
        path,
      ],
    ];
  }
  if (RUNS_SQL.test(name)) {
    const sql = first ?? [];
    const isOpen = (text: string): boolean =>
      text.includes(UNKNOWN) && !(name !== 'executescript' && ONE_STATEMENT.test(text));
    const others = sql.flatMap(databasesInSql);
    if (others.length > 0) return [['changed', others]];
    return /^execute/.test(name) && sql.some(isOpen) ? [['changed', [UNKNOWN]]] : [];
  }
  if (READS_FIRST.has(name)) return [['read', given]];
  if (CHANGES_FIRST.has(name)) return first ? [['changed', first]] : [];
  if (REMOVES_FIRST.has(name)) return [['removed', given]];
  if (MOVES.has(name))
    return [
      ['removed', given],
      ['changed', second ?? [UNKNOWN]],
    ];
  if (COPIES.has(name))
    return [
      ['read', given],
      ['changed', second ?? [UNKNOWN]],
    ];
  if (LINKS.has(name)) return [['changed', [...given, ...(second ?? [])]]];
  if (name === 'input' || name === 'FileInput') {
    return module === 'fileinput' ? [[/inplace/.test(written) ? 'changed' : 'read', given]] : [];
  }
  if (name === 'extractall' || name === 'extract' || name === 'unpack_archive') {
    const folder = name === 'extractall' ? first : second;
    return [['changed', folder ?? named('path') ?? named('extract_dir') ?? ['.']]];
  }
  if (name === 'ZipFile' || name === 'TarFile') {
    const mode = second ?? named('mode') ?? ['r'];
    return [[mode.every(one => one === 'r') ? 'read' : 'changed', given]];
  }
  if (!ON_PATHS.has(name) || (!isPython && PYTHON_ONLY.test(name))) return [];
  // `text.replace(a, b)`, `items.remove(x)` and `row.copy()` are about no file.
  if (on && ((name === 'replace' && args.length !== 1) || /^(?:remove|copy)$/.test(name)))
    return [];
  if (on && name === 'rename' && !first) return [];
  const path = on ?? given;
  const target = on ? first : second;
  if (/^read_/.test(name)) return [['read', path]];
  if (name === 'unlink' || name === 'rmdir' || name === 'remove') return [['removed', path]];
  if (name === 'rename' || name === 'replace') {
    return [
      ['removed', path],
      ['changed', target ?? [UNKNOWN]],
    ];
  }
  if (name === 'copy')
    return [
      ['read', path],
      ['changed', target ?? [UNKNOWN]],
    ];
  return [['changed', /_to$/.test(name) ? [...path, ...(first ?? [])] : path]];
}

const FILE_CALLS = [
  ...['open', 'openSync', 'fdopen', 'connect', 'Connection', 'Database', 'DatabaseSync'],
  ...['execute', 'executescript', 'executemany', 'exec', 'prepare', 'input', 'FileInput'],
  ...['extractall', 'extract', 'unpack_archive', 'ZipFile', 'TarFile'],
  ...[READS_FIRST, CHANGES_FIRST, REMOVES_FIRST, MOVES, COPIES, LINKS, ON_PATHS].flatMap(set => [
    ...set,
  ]),
];
const ANY_CALL = FILE_CALLS.join('|');
const FILE_CALL = new RegExp(String.raw`(?<![\w$])(${ANY_CALL})\s*(?:\?\.)?\(`, 'g');
// Those that change files and may stand without a module in front.
const BARE_CALLS = [
  ...['open', 'unlink', 'writeFile', 'writeFileSync', 'renameSync'],
  ...REMOVES_FIRST,
  ...COPIES,
].join('|');
const NOT_CALLED = String.raw`(?![ \t]*(?:\?\.)?[\w$(=]|\s*:)`;
const MODULE_CALL = new RegExp(
  String.raw`\b(?:os|shutil|io|fs|fsp|promises|pathlib|Path)\s*\.\s*(?:${ANY_CALL})\b${NOT_CALLED}`,
);
const BARE_CALL = new RegExp(String.raw`[=:(,]\s*(${BARE_CALLS})\b${NOT_CALLED}`, 'g');
const RENAMED_IMPORT = new RegExp(String.raw`\b(?:${ANY_CALL})\s+as\s`);
const RENAMED_PROPERTY = new RegExp(String.raw`\b(?:${ANY_CALL})\s*:\s*[A-Za-z_$]`);
const DESTRUCTURES = /\b(?:import|const|let|var)\s*\{[^{}]*\}/g;

/** Whether one of those calls gets another name, under which it is not looked up. */
function hidesCalls(reader: CodeReader): boolean {
  const rest = reader.text.replace(DESTRUCTURES, ' ');
  return (
    RENAMED_IMPORT.test(reader.text) ||
    MODULE_CALL.test(rest) ||
    [...rest.matchAll(BARE_CALL)].some(([, name]) => !reader.defines(name!)) ||
    (reader.text.match(DESTRUCTURES) ?? []).some(names => RENAMED_PROPERTY.test(names))
  );
}

// These open the `.env` of the folder unless they are told of another file.
const LOADS_SETTINGS = /\bdotenv\b|\bloadEnvFile\b/;

function readFiles(isPython: boolean, code: string, around: CodeSurroundings): CodeFiles {
  const files: CodeFiles = { read: [], changed: [], removed: [] };
  const reader = new CodeReader(isPython, code, around);
  const { text } = reader;
  if (hidesCalls(reader)) files.changed.push(UNKNOWN);
  if (LOADS_SETTINGS.test(code)) files.read.push('.env');
  const moved: string[] = [];
  for (const match of text.matchAll(/(?<![\w$])chdir\s*\(/g)) {
    const { args } = reader.argumentsAt(match.index + match[0].length);
    moved.push(...(args[0]?.values ?? [UNKNOWN]));
  }
  for (const match of text.matchAll(FILE_CALL)) {
    const before = text.slice(0, match.index).trimEnd();
    if (/\b(?:def|function|import)$/.test(before)) continue;
    const start = match.index + match[0].length;
    const { args: given, end } = reader.argumentsAt(start);
    const dot = before.endsWith('.') ? before.length - (before.endsWith('?.') ? 2 : 1) : -1;
    const receiver = dot === -1 ? undefined : reader.receiver(dot);
    const effects = effectsOf({
      name: match[1]!,
      args: given.filter(arg => arg.key === undefined).map(arg => arg.values),
      named: key => given.find(arg => arg.key === key)?.values,
      // In JavaScript every one of them takes the path as an argument.
      ...(isPython && receiver && receiver.name === undefined ? { on: receiver.values } : {}),
      module: receiver === undefined ? '' : /([\w$]*)$/.exec(text.slice(0, dot))![1]!,
      isPython,
      written: text.slice(match.index, end),
    });
    for (const [kind, paths] of effects) files[kind].push(...paths);
  }
  if (moved.length > 0) {
    for (const paths of Object.values(files) as string[][]) {
      paths.push(...paths.flatMap(path => moved.map(folder => `${folder}/${path}`)));
    }
  }
  return files;
}

const PLAIN_CHANGES =
  /\b(?:File(?:Utils)?\s*\.\s*(?:write|delete|unlink|rename|open|new|truncate|chmod|symlink|link|\w*rm\w*|cp\w*|mv|touch|copy\w*|remove\w*|install)|IO\s*\.\s*(?:write|binwrite)|Dir\s*\.\s*(?:rmdir|delete|unlink)|unlink|rename|rmdir|truncate|symlink|link|chmod|chown|utime|copy|file_put_contents|fopen|fwrite|move_uploaded_file|touch|move|delete|duplicate|set\s+eof|write|SQLite\w*|PDO|DBI|Database)\b|\bprint\w*\b[^;}]*>/i;
const PLAIN_READS =
  /\b(?:(?:File|IO)\s*\.\s*(?:read\w*|foreach|open|new)|file_get_contents|readfile|fopen|file|getline)\b|</i;
// Any of these can put a name together that the code does not hold.
const PUTS_TOGETHER =
  /[$@]\w|#\{|\.\s*["']|["']\s*[.+]|\+|\b(?:glob|Dir|ENV|chr|pack|join|home|reverse|tr)\b|<[^>\s]*\*/;

/** The same for a language this does not take apart: every text in the code may be a path. */
function filesByTexts(code: string, isAwk: boolean): CodeFiles {
  const literals = [...code.matchAll(/(["'])((?:\\[^]|(?!\1)[^\\])*)\1/g)].map(match => match[2]!);
  const paths = PUTS_TOGETHER.test(code) ? [...literals, UNKNOWN] : literals;
  const plain = code.replace(/(["'])(?:\\[^]|(?!\1)[^\\])*\1/g, '""');
  // In awk a `>` in brackets compares.
  const outside = isAwk ? plain.replace(/\([^()]*\)/g, '') : plain;
  const changes = PLAIN_CHANGES.test(outside);
  return {
    read: PLAIN_READS.test(plain) ? paths : [],
    changed: changes ? paths : [],
    removed: changes ? paths : [],
  };
}

/** What JavaScript code gives for a setting, once for each place that `pattern` finds in front of it. */
export function settingsInCode(code: string, pattern: RegExp): string[][] {
  try {
    const reader = new CodeReader(false, code.slice(0, MAX_CODE_CHARS), {});
    return [...reader.text.matchAll(pattern)].map(
      match => reader.evaluate(match.index + match[0].length).values,
    );
  } catch (error) {
    if (error instanceof RangeError) return [[UNKNOWN]];
    throw error;
  }
}

/** The files a piece of code reads, writes and removes. */
export function filesOfCode(
  interpreter: string,
  code: string,
  around: CodeSurroundings = {},
): CodeFiles {
  const isPython = /^python/.test(interpreter);
  const anywhere = { read: [UNKNOWN], changed: [UNKNOWN], removed: [UNKNOWN] };
  if (code.length > MAX_CODE_CHARS) return anywhere;
  if (!isPython && !/^(?:node|nodejs|bun|deno|tsx|ts-node)$/.test(interpreter)) {
    return filesByTexts(code, /awk$/.test(interpreter));
  }
  try {
    return readFiles(isPython, code, around);
  } catch (error) {
    if (error instanceof RangeError) return anywhere;
    throw error;
  }
}
