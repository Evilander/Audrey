import { expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve('dist/src');

const importsOf = file =>
  [...readFileSync(file, 'utf8').matchAll(/^(?:import|export)\b[^;]*?from '(\.[^']+)'/gm)]
    .map(([, path]) => resolve(dirname(file), path))
    .filter(path => path.startsWith(root));

// A cycle loads only as long as nobody uses the other module at the top level.
it('has no import cycle between the modules in src', () => {
  const cycles = [];
  const done = new Set();
  const visit = (file, path) => {
    if (path.includes(file)) {
      cycles.push([...path.slice(path.indexOf(file)), file].map(entry => relative(root, entry)));
    } else if (!done.has(file)) {
      for (const next of importsOf(file)) visit(next, [...path, file]);
      done.add(file);
    }
  };
  const modules = readdirSync(root).filter(name => name.endsWith('.js'));
  for (const name of modules) visit(join(root, name), []);
  expect(done.size).toBe(modules.length);
  expect(cycles).toEqual([]);
});
