/**
 * What code handed to an interpreter on the command line can do.
 *
 * `python3 -c` and `node -e` are everyday tools for looking at data, and a way
 * to run any command under another name. The code is read only as far as that
 * question goes: it passes when it holds no construct that could start a program
 * or reach a module that does. What it loads from outside the language is taken
 * for a library like any other, unless its name or the code speaks of running
 * something. Everything else counts as unread, which is what the caller has to
 * act on.
 */

import { builtinModules } from 'node:module';
import { UNKNOWN } from './action-path.js';

const words = (value: string): Set<string> => new Set(value.split(' '));

const NODE_MODULES = words(
  'assert buffer crypto dns events fs fs/promises http https net os path path/posix perf_hooks ' +
    'punycode querystring readline stream stream/promises string_decoder timers timers/promises ' +
    'tls url util zlib sqlite',
);
// Python's own modules that run what they are given, or load code by its name.
const PYTHON_RUNNERS = words(
  'subprocess pty ctypes runpy code codeop timeit pdb bdb cmd multiprocessing concurrent asyncio ' +
    'importlib imp zipimport pkgutil pickle marshal shelve builtins inspect gc doctest unittest ' +
    'trace cProfile profile sched threading webbrowser venv ensurepip distutils posix nt test ' +
    'idlelib turtledemo lib2to3 popen2 commands antigravity xmlrpc socketserver wsgiref',
);
const PYTHON_MODULES = words(
  'abc argparse array ast base64 binascii bisect calendar cmath codecs collections colorsys ' +
    'configparser contextlib copy csv dataclasses datetime decimal difflib email enum errno ' +
    'filecmp fileinput fnmatch fractions functools getpass glob gzip hashlib heapq hmac html http ' +
    'io ipaddress itertools json keyword locale logging lzma math mimetypes numbers operator os ' +
    'pathlib platform plistlib pprint queue random re reprlib resource secrets shlex shutil signal ' +
    'socket sqlite3 ssl stat statistics string struct sys mmap compression tarfile tempfile ' +
    'textwrap time token tokenize tomllib traceback types typing unicodedata urllib uuid warnings ' +
    'weakref xml zipfile zlib zoneinfo __future__ yaml numpy pandas toml requests httpx pydantic',
);
const NODE_BUILTINS = new Set(builtinModules);
const RUBY_LIBRARIES = words('json yaml time date set pathname digest csv erb uri net/http pp');

const PYTHON_TEXT =
  /([a-z]{0,2})("""(?:\\[^]|[^\\])*?"""|'''(?:\\[^]|[^\\])*?'''|"(?:\\[^]|[^"\\\n])*"|'(?:\\[^]|[^'\\\n])*')|#[^\n]*/gi;
const PYTHON_REACH =
  /\b(?:system|popen\w*|exec[lv]?[pe]{0,2}|p?spawn\w*|posix_spawn\w*|fork\w*|startfile|subprocess|pty|ctypes|importlib|builtins|eval|getattr|setattr|globals|locals|vars|breakpoint|modules|attrgetter|methodcaller|settrace|Formatter|get_field|get_type_hints|ForwardRef|dictConfig|fileConfig|unsafe_load|full_load|\w*Loader|\w*frame|f_(?:globals|builtins|locals|back))\b|(?<!\.)\bcompile\s*\(/;
const PYTHON_DUNDER =
  /__(?!(?:name|main|file|future|doc|version|init|str|repr|len|iter|next|enter|exit|eq|hash|call|getitem|contains|post_init)__)\w+__/;

const JS_TEXT =
  /\/\/[^\n]*|\/\*[^]*?\*\/|(["'])(?:\\[^]|(?!\1)[^\\\n])*\1|(?<=(?:^|[(,=:[!&|?{};]|\breturn)\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/g;
// Packages that are there to start programs, by what their names have in common.
const RUNS_PROGRAMS =
  /exec|spawn|shell|subprocess|process|(?:^|[-_/])(?:pty|cmd|command|run|runner|invoke|fabric2?|sh|zx|bash|plumbum|pexpect|paramiko|ansible\w*|delegator|envoy|sarge|nox|tox|dill|cloudpickle|joblib|celery|jsdom|vm2)(?:$|[-_/])/i;
// In code that uses a library nobody here knows, a call named like this may.
const NAMES_RUNNING =
  /\b(?:run|call|shell|bash|sh|cmd|command|execute|invoke|launch|popen)(?:_?(?:command|cmd|shell|sync|script|process))?\s*\(/i;

const JS_LOADS =
  /\b(?:require(?:\.resolve)?|import)\s*\(\s*(["'`])([^"'`\n]+)\1\s*\)|\b(?:(?:import|export)\b[^"'`;()]*?\bfrom|import)\s*(["'])([^"'\n]+)\3/g;
const JS_REACH =
  /\b(?:child_process|cluster|worker_threads|vm|v8|inspector|repl|spawn\w*|fork|execa?Sync|execFile\w*|eval|Function|constructor|binding|dlopen|mainModule|getBuiltinModule|createRequire|globalThis|global|Reflect|Proxy|Worker|WebAssembly|Bun|Deno|_load|__proto__)\b|\\u|\bmodule\b|\bthis\s*\[|\bprocess\s*\[|\]\s*\(|\[[^\]]*(?:""\s*\+|\+\s*""|`)/;

const RUBY_REACH =
  /[`]|%x|\b(?:system|exec|spawn|fork|popen\w*|open|eval|\w+_eval|\w*send|__\w+__|Kernel|Process|const_get|define_method|method|load|autoload|ObjectSpace|PTY|Open3|Fiddle)\b/;
const PERL_REACH =
  /[`]|\b(?:system|exec|qx|open|fork|eval|require|syscall|pipe|dofile|readpipe|do|can)\b|\buse\b(?!\s+(?:strict|warnings|utf8|JSON|Data::Dumper|List::Util|POSIX)\b)|&\s*[{$]|->\s*[$&]|\*\{|\(\?\??\{/;
// With one `e` the replacement is code like the rest, with two what it comes to is.
const PERL_EVALS_TWICE = /[^\w\s][gimsxpaern]*e[gimsxpaern]*e[gimsxpaern]*\s*(?:[;})]|$)/m;
const PHP_REACH =
  /[`]|\b(?:exec|shell_exec|system|passthru|popen|proc_open|pcntl\w*|eval|assert|include\w*|require\w*|call_user_func\w*|create_function|Reflection\w*|dl|mail)\b|\$\w+\s*\(/;
const AWK_REACH = /\bsystem\b|(?<!\|)\|(?!\|)/;
const APPLE_REACH =
  /\b(?:do shell script|do script|run script|load script|keystroke|key code|write text)\b|doShellScript|doScript|\bObjC\b|\$\./i;

/** A string that holds code of its own, and so has to be read with the rest. */
const isFormatted = (prefix: string): boolean => /f/i.test(prefix);

function pythonReaches(source: string): boolean {
  // Python folds identifiers, so a full-width `system` names the same thing.
  const code = source
    .normalize('NFKC')
    .replace(PYTHON_TEXT, (match, prefix?: string) =>
      prefix !== undefined && isFormatted(prefix) ? match.replace(/["']/g, ' ') : '""',
    );
  // A quote left over means the strings were not told apart from the code.
  if (/["']/.test(code.replaceAll('""', ''))) return true;
  if (PYTHON_REACH.test(code) || PYTHON_DUNDER.test(code)) return true;
  const from = [...code.matchAll(/\bfrom\s+([\w.]+)\s+import\b/g)];
  const whole = [...code.matchAll(/(?:^|[;:\n])\s*import\s+([^;\n]+)/g)];
  if ((code.match(/\bimport\b/g) ?? []).length > from.length + whole.length) return true;
  const loaded = [
    ...from.map(match => match[1]!),
    ...whole.flatMap(match => match[1]!.split(',').map(name => name.trim().split(/\s/)[0]!)),
  ];
  const roots = loaded.map(name => name.split('.')[0]!);
  if (
    roots.some(
      name => PYTHON_RUNNERS.has(name) || /^(?:_|$)/.test(name.replace(/^__future__$/, 'x')),
    )
  )
    return true;
  const libraries = roots.filter(name => !PYTHON_MODULES.has(name));
  if (libraries.some(name => RUNS_PROGRAMS.test(name))) return true;
  return libraries.length > 0 && NAMES_RUNNING.test(code);
}

const jsLoads = (code: string): string[] =>
  [...code.matchAll(JS_LOADS)].map(match => (match[2] ?? match[4]!).replace(/^node:/, ''));
const isLocalModule = (name: string): boolean => /^(?:\.{0,2}\/|file:)/.test(name);

// Data and no code, wherever it lies.
const JS_LOADS_JSON = /\brequire\s*\(\s*[\w$.]+\s*\+\s*(["'])[^"'\\\n]*\.json\1\s*\)/g;

// What the global object is asked for by a name that is written out.
const HARMLESS_GLOBALS =
  /\bglobalThis\s*\??\.\s*(?:crypto|performance|fetch|console|structuredClone|URL|URLSearchParams|TextEncoder|TextDecoder|Buffer|JSON|Math|Date|Intl|navigator)\b/g;

function jsReaches(text: string): boolean {
  const source = text.replace(JS_LOADS_JSON, '{}');
  const loads = jsLoads(source);
  const others = loads.filter(name => !NODE_MODULES.has(name) && !isLocalModule(name));
  if (others.some(name => NODE_BUILTINS.has(name) || RUNS_PROGRAMS.test(name))) return true;
  if (others.some(name => /^[a-z]+:/i.test(name))) return true;
  const code = source
    .replace(JS_TEXT, match => (/^["']/.test(match) ? '""' : ' '))
    .replace(HARMLESS_GLOBALS, 'x');
  if (others.length > 0 && NAMES_RUNNING.test(code)) return true;
  if (/["']/.test(code.replaceAll('""', '')) || JS_REACH.test(code)) return true;
  // Every way to load a module has to be one of those read above.
  return (code.match(/\brequire\b|\bimport\b(?!\s*\.\s*meta)/g) ?? []).length > loads.length;
}

// The patterns above may look at a long string many times over.
const MAX_CODE_CHARS = 20_000;

/** Whether the code could start another program, or load something that could. */
export function canStartPrograms(interpreter: string, code: string): boolean {
  if (code.includes(UNKNOWN) || code.length > MAX_CODE_CHARS) return true;
  if (/^python/.test(interpreter)) return pythonReaches(code);
  if (/^(?:node|nodejs|bun|deno|tsx|ts-node)$/.test(interpreter)) return jsReaches(code);
  if (interpreter === 'perl') return PERL_REACH.test(code) || PERL_EVALS_TWICE.test(code);
  if (interpreter === 'php') return PHP_REACH.test(code);
  if (interpreter === 'osascript') return APPLE_REACH.test(code);
  if (/awk$/.test(interpreter)) {
    const plain = code.replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/\/(?:\\.|[^/\\\n])+\//g, '');
    return AWK_REACH.test(plain);
  }
  if (interpreter === 'ruby') {
    const libraries = [...code.matchAll(/\brequire\b\s*\(?\s*(["'])([^"']*)\1/g)];
    const requires = code.match(/\brequire\w*\b/g) ?? [];
    return (
      RUBY_REACH.test(code) ||
      requires.length > libraries.length ||
      !libraries.every(match => RUBY_LIBRARIES.has(match[2]!))
    );
  }
  return true;
}

const CHANGES_FILES =
  /\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?["'][^"']*[wax+]|(?<!\bstd(?:out|err))\.write(?:_text|_bytes|lines)?\s*\(|\b(?:write|append)File\w*|\bcreateWriteStream\b|\b(?:rm|rmdir|rmtree|unlink|remove|rename|replace|copy\w*|cp|move|mkdir\w*|makedirs|truncate|symlink|touch|chmod|chown)(?:Sync)?\s*\(|\bFileUtils\b|\bfile_put_contents\b|\bfopen\b|\bFile\.(?:write|delete|rename|open)\b|\bprint\w*\b[^;}]*>\s*"/;

/** Whether the code has a call in it that writes, moves or removes files. */
export function mayChangeFiles(code: string): boolean {
  return CHANGES_FILES.test(code);
}

/** The strings in the code, which is where a path it works on would stand. */
export function quotedStrings(code: string): string[] {
  return [...code.matchAll(/(["'`])((?:\\[^]|(?!\1)[^\\])*)\1/g)]
    .map(match => match[2]!)
    .filter(text => text.length > 0 && text.length < 1000 && !/\s/.test(text));
}

/** Every module that JavaScript code loads by a name that is written out. */
export const loadedModules = (code: string): string[] => jsLoads(code);

/** Files of this project the code loads as modules, which run as scripts do. */
export function localModules(code: string): string[] {
  return jsLoads(code).filter(isLocalModule);
}
