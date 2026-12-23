import { describe, expect, it } from 'vitest';
import { UNKNOWN } from '../dist/src/action-path.js';
import { filesOfCode, settingsInCode } from '../dist/src/code-files.js';

const files = (interpreter, code, args) => {
  const { read, changed, removed } = filesOfCode(interpreter, code, { args });
  const sorted = paths => [...new Set(paths)].sort();
  return { read: sorted(read), changed: sorted(changed), removed: sorted(removed) };
};
const nothing = { read: [], changed: [], removed: [] };

describe('the files inline code works on', () => {
  it.each([
    ['a literal', `open('a.txt').read()`, { read: ['a.txt'] }],
    ['a literal put together', `open('a.' + 'txt', 'w').write('x')`, { changed: ['a.txt'] }],
    ['a variable', `p = 'a.txt'\nopen(p, mode='a').write('x')`, { changed: ['a.txt'] }],
    ['a mode it cannot tell', `open('a', 'WW'.lower())`, { read: ['a'], changed: ['a'] }],
    ['two variables', `a, b = 'x', 'y'\nopen(b, 'w')`, { changed: ['y'] }],
    ['a loop', `for p in ['a', 'b']:\n    open(p, 'w')`, { changed: ['a', 'b'] }],
    ['a comprehension', `[open(p).read() for p in ('a', 'b')]`, { read: ['a', 'b'] }],
    [
      'a function',
      `def edit(path, text):\n    open(path, 'w').write(text)\nedit('a', 'x')\nedit('b', 'y')`,
      { changed: ['a', 'b'] },
    ],
    [
      'a path',
      `from pathlib import Path\nroot = Path('.')\n(root / 'src' / 'a').write_text('x')`,
      { changed: ['./src/a'] },
    ],
    [
      'the folder of a path',
      `import pathlib\npathlib.Path('src/a').parent.rmdir()`,
      { removed: ['src'] },
    ],
    [
      'a glob',
      `import glob\nfor p in sorted(glob.glob('src/*.ts')):\n    open(p, 'w')`,
      { changed: ['src/*.ts'] },
    ],
    [
      'home',
      `import os, shutil\nshutil.rmtree(os.path.join(os.path.expanduser('~'), 'x'))`,
      { removed: ['~/x'] },
    ],
    [
      'an f-string',
      `import os\nname = 'a'\nos.rename(f"{name}.txt", f"b/{name}")`,
      { removed: ['a.txt'], changed: ['b/a'] },
    ],
    ['another folder', `import os\nos.chdir('sub')\nos.remove('a')`, { removed: ['a', 'sub/a'] }],
    [
      'a database',
      `import sqlite3\nsqlite3.connect('a.db').execute("attach 'b.db' as b")`,
      { changed: ['a.db', 'b.db'] },
    ],
    [
      'a database opened to be read',
      `import sqlite3\nsqlite3.connect('file:a.db?mode=ro', uri=True).execute('select 1')`,
      { read: ['file:a.db?mode=ro'] },
    ],
    ['nothing', `s = 'a'.replace('a', 'b'); items = []; items.remove(s); print(s)`, {}],
  ])('follows %s in Python', (_name, code, expected) => {
    expect(files('python3', code)).toEqual({ ...nothing, ...expected });
  });

  it.each([
    [
      'a constant',
      `const fs = require('fs'); const p = 'a.json'; fs.writeFileSync(p, fs.readFileSync(p))`,
      { read: ['a.json', 'fs'], changed: ['a.json'] },
    ],
    [
      'an import',
      `import { rmSync } from 'node:fs'; rmSync('dist', { recursive: true })`,
      { removed: ['dist'] },
    ],
    [
      'a loop',
      `import fs from 'node:fs'; for (const f of ['a', 'b']) fs.unlinkSync(\`x/\${f}\`)`,
      { removed: ['x/a', 'x/b'] },
    ],
    [
      'a callback',
      `import fs from 'node:fs'; ['a', 'b'].forEach(f => fs.unlinkSync(f))`,
      { removed: ['a', 'b'] },
    ],
    [
      'a joined path',
      `import { join } from 'node:path'; import path from 'node:path'; import os from 'node:os'; import fs from 'node:fs'; fs.rmSync(path.join(os.homedir(), 'x'))`,
      { removed: ['~/x'] },
    ],
    [
      'a database',
      `import { DatabaseSync } from 'node:sqlite'; new DatabaseSync('a.db'); new DatabaseSync('b.db', { readOnly: true })`,
      { read: ['b.db'], changed: ['a.db'] },
    ],
    ['nothing', `const rm = {}; console.log(Object.keys(rm), 'a'.replace(/a/, 'b'))`, {}],
  ])('follows %s in JavaScript', (_name, code, expected) => {
    expect(files('node', code)).toEqual({ ...nothing, ...expected });
  });

  it.each([
    ['python3', `import os\nos.remove(input())`],
    ['python3', `import os\nos.remove('txet'[::-1])`],
    ['python3', `import os\nos.remove('x'.join(['a', 'b']))`],
    ['python3', `import os\nos.remove(chr(97))`],
    ['python3', `import os\nf = os.remove\nf('a')`],
    ['python3', `from shutil import rmtree as gone\ngone('a')`],
    ['python3', `import os\nlist(map(os.remove, ['a']))`],
    ['python3', `import os\ndef go(p):\n    os.remove(p)\n[go][0]('a')`],
    ['python3', `import sqlite3\nsqlite3.connect('a').execute(chr(97) + 'ttach x')`],
    ['node', `import fs from 'node:fs'; const gone = fs.rmSync; gone('a')`],
    ['node', `const { rmSync: gone } = require('fs'); gone('a')`],
    ['node', `import fs from 'node:fs'; fs.rmSync(process.env.TARGET)`],
    ['perl', `unlink glob("a*")`],
    ['ruby', `File.delete(Dir.home + "/x")`],
    ['osascript', `tell application "Finder" to delete file x of home`],
  ])('says that it cannot tell in %s: %s', (interpreter, code) => {
    const { changed, removed } = files(interpreter, code);
    expect([...changed, ...removed]).toContain(UNKNOWN);
  });

  it('takes arguments and known variables of the environment into account', () => {
    expect(files('python3', `import sys\nopen(sys.argv[1], 'w')`, ['a.txt'])).toMatchObject({
      changed: ['a.txt'],
    });
    const environment = name => (name === 'TARGET' ? ['b'] : undefined);
    const code = `import os\nos.remove(os.environ['TARGET'])`;
    expect(filesOfCode('python3', code, { environment }).removed).toEqual(['b']);
  });

  it('reads the value that stands behind a name', () => {
    const settings = code => settingsInCode(code, /\bdataDir\s*:/g);
    expect(settings(`x({ dataDir: '/a' + '/b' }); y({ dataDir: process.env.X })`)).toEqual([
      ['/a/b'],
      [UNKNOWN],
    ]);
  });
});
