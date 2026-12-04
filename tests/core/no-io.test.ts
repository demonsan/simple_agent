import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// src/core must stay free of I/O. Rather than scanning text with regexes (which comments, strings, template
// literals and unusual extensions can fool), the compiler itself checks it: src/core is compiled alone with
//   - `types: []` and `lib: ES2023` only, so `process`, `require`, `fetch`, `Buffer`, ... do not exist;
//   - `module: ES2015`, so any dynamic `import()` (literal or computed) is an error;
//   - `allowJs`, so a JavaScript file that core imports (e.g. `import '../register.js'`) joins the program and
//     shows up in the file list instead of slipping past it, and `noUncheckedSideEffectImports`, so a bare
//     `import 'node:fs'` is resolved (and fails) like any other import;
//   - the resulting file list must contain nothing but src/core, zod and the compiler's own lib files,
//     which catches every static import form, `export ... from`, `/// <reference>` and `.mts/.cts` files
//     that resolve outside src/core (including paths like `./../store/sqlite`).

const projectRoot = resolve(import.meta.dirname, '../..');
const coreDir = join(projectRoot, 'src/core');
const tsc = join(projectRoot, 'node_modules/typescript/lib/tsc.js');
const norm = (p: string): string => resolve(p).replaceAll('\\', '/');

/** Source extensions the compiler picks up for `include` without `allowJs`. */
const COMPILED_EXT = /\.(ts|mts|cts|tsx)$/;
/** Source files the compiler would silently ignore here: they would escape the check, so they are forbidden. */
const IGNORED_SOURCE_EXT = /\.(js|mjs|cjs|jsx)$/;

interface Verdict {
  diagnostics: string;
  outside: string[];
}

function check(tsconfig: string, root: string): Verdict {
  const run = (...extra: string[]) => spawnSync(process.execPath, [tsc, '-p', tsconfig, ...extra], { encoding: 'utf8' });
  const diag = run('--noEmit');
  const listing = run('--listFilesOnly');
  const rootN = norm(root);
  const outside = listing.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(norm)
    .filter((f) => {
      if (f.startsWith(`${rootN}/`)) return false;
      if (/\/lib\.[^/]*\.d\.ts$/.test(f)) return false; // the compiler's own standard library declarations
      if (f.includes('/node_modules/zod/')) return false;
      return true;
    });
  return { diagnostics: diag.status === 0 ? '' : `${diag.stdout}${diag.stderr}`.trim() || `tsc exited ${diag.status}`, outside };
}

describe('src/core stays free of I/O', () => {
  it('has only source files the compiler checks (no .js/.mjs/.cjs/.jsx slipping past it)', () => {
    const all = readdirSync(coreDir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => join(d.parentPath, d.name));
    expect(all.filter((f) => IGNORED_SOURCE_EXT.test(f))).toEqual([]);
    const compiled = all.filter((f) => COMPILED_EXT.test(f)).map((f) => relative(coreDir, f).replaceAll('\\', '/'));
    expect(compiled).toEqual(expect.arrayContaining(['model.ts', 'policy.ts', 'gpu-leases.ts', 'campaigns.ts', 'immutable.ts']));
    expect(all.filter((f) => !COMPILED_EXT.test(f))).toEqual([]); // nothing else lives in core either
  });

  it('compiles alone, with no Node/DOM globals, no dynamic import, and imports nothing outside src/core + zod', () => {
    const v = check(join(import.meta.dirname, 'tsconfig.core.json'), coreDir);
    expect(v.diagnostics).toBe('');
    expect(v.outside).toEqual([]);
  }, 60_000);
});

describe('the boundary check itself (fixtures it must catch)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sa-boundary-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  let n = 0;

  // the very options the real check uses, so the fixtures prove the real configuration
  const compilerOptions = (JSON.parse(readFileSync(join(import.meta.dirname, 'tsconfig.core.json'), 'utf8')) as {
    compilerOptions: Record<string, unknown>;
  }).compilerOptions;

  /**
   * Builds `case/core/<files>` plus a sibling `case/store/sqlite.ts` and any `outside` files (paths relative to
   * `case/`), then runs the checker on it.
   */
  function fixture(files: Record<string, string>, outside: Record<string, string> = {}): Verdict {
    const dir = join(tmp, `case-${++n}`);
    const write = (rel: string, text: string) => {
      const p = join(dir, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    };
    write('store/sqlite.ts', 'export const x = 1;\n');
    for (const [rel, text] of Object.entries(outside)) write(rel, text);
    for (const [rel, text] of Object.entries(files)) write(`core/${rel}`, text);
    write('tsconfig.json', JSON.stringify({ compilerOptions, include: ['core'] }));
    return check(join(dir, 'tsconfig.json'), join(dir, 'core'));
  }
  const bad = (v: Verdict) => v.diagnostics !== '' || v.outside.length > 0;

  it('accepts clean core code, including look-alike text in comments, strings and templates', () => {
    const v = fixture({
      'ok.ts': [
        "import { b } from './sub/b';",
        "// import fs from 'node:fs'; import('node:fs'); require('fs')",
        "/* import { x } from '../store/sqlite' */",
        "export const s = \"import('node:fs') and from '../store/sqlite'\";",
        'export const t = `require("fs") ${b} process.env`;',
        'export const re = /import\\(.*\\)/;',
      ].join('\n'),
      'sub/b.ts': 'export const b = 1;\n',
    });
    expect(v).toEqual({ diagnostics: '', outside: [] });
  }, 60_000);

  it('accepts a harmless side-effect import of a sibling core module', () => {
    expect(fixture({ 'a.ts': "import './b';\nexport const a = 1;\n", 'b.ts': 'export const b = 1;\n' })).toEqual({ diagnostics: '', outside: [] });
  }, 60_000);

  it.each<[string, Record<string, string>, Record<string, string>]>([
    ['a side-effect import of a JavaScript file outside core', { 'a.ts': "import '../register.js';\nexport const f = 1;\n" }, { 'register.js': "globalThis.registered = true;\n" }],
    ['a side-effect import of an .mjs file outside core', { 'a.ts': "import '../register.mjs';\nexport const f = 1;\n" }, { 'register.mjs': 'globalThis.registered = true;\n' }],
    ['a side-effect import of a .cjs file outside core', { 'a.ts': "import '../register.cjs';\nexport const f = 1;\n" }, { 'register.cjs': 'globalThis.registered = true;\n' }],
    ['a value import of a JavaScript file outside core', { 'a.ts': "import { r } from '../register.js';\nexport const f = r;\n" }, { 'register.js': 'export const r = 1;\n' }],
    ['a re-export of a JavaScript file outside core', { 'a.ts': "export * from '../register.js';\n" }, { 'register.js': 'export const r = 1;\n' }],
    ['a JavaScript file inside core that reaches outside', { 'a.ts': "import './inner.js';\nexport const f = 1;\n", 'inner.js': "import '../register.js';\n" }, { 'register.js': 'globalThis.x = 1;\n' }],
    ['a side-effect import of a node: builtin', { 'a.ts': "import 'node:fs';\nexport const f = 1;\n" }, {}],
    ['a side-effect import of a missing file', { 'a.ts': "import '../does-not-exist.js';\nexport const f = 1;\n" }, {}],
  ])('catches %s', (_name, files, outside) => {
    const v = fixture(files, outside);
    expect(v.diagnostics !== '' || v.outside.length > 0, JSON.stringify(v)).toBe(true);
  }, 60_000);

  it.each<[string, Record<string, string>]>([
    ['a node: builtin import', { 'a.ts': "import fs from 'node:fs';\nexport const f = fs;\n" }],
    ['a bare package import', { 'a.ts': "import { z } from 'not-zod';\nexport const f = z;\n" }],
    ['a sibling-escaping path written as ./../', { 'a.ts': "import { x } from './../store/sqlite';\nexport const f = x;\n" }],
    ['a plain ../ escape', { 'a.ts': "import { x } from '../store/sqlite';\nexport const f = x;\n" }],
    ['an escape from a nested directory', { 'sub/a.ts': "import { x } from '../../store/sqlite';\nexport const f = x;\n" }],
    ['export * from outside', { 'a.ts': "export * from '../store/sqlite';\n" }],
    ['export { } from outside', { 'a.ts': "export { x } from '../store/sqlite';\n" }],
    ['a type-only import of outside', { 'a.ts': "import type { x } from '../store/sqlite';\nexport type T = typeof x;\n" }],
    ['a triple-slash reference to outside', { 'a.ts': '/// <reference path="../store/sqlite.ts" />\nexport const f = 1;\n' }],
    ['an .mts file importing outside', { 'a.mts': "import { x } from '../store/sqlite';\nexport const f = x;\n" }],
    ['a .cts file importing outside', { 'a.cts': "import x = require('../store/sqlite');\nexport const f = x;\n" }],
    ['a literal dynamic import', { 'a.ts': "export const f = () => import('./b');\n", 'b.ts': 'export const b = 1;\n' }],
    ['a computed dynamic import', { 'a.ts': 'export const f = (name: string) => import(name);\n' }],
    ['require()', { 'a.ts': "export const f = require('fs');\n" }],
    ['process', { 'a.ts': 'export const f = process.env.HOME;\n' }],
    ['fetch', { 'a.ts': "export const f = () => fetch('http://x');\n" }],
    ['Buffer', { 'a.ts': 'export const f = Buffer.from("x");\n' }],
  ])('catches %s', (_name, files) => {
    const v = fixture(files);
    expect(bad(v), JSON.stringify(v)).toBe(true);
  }, 60_000);

  it('also catches an offending file that the compiler would silently skip (.js beside the sources)', () => {
    // mirrors the first real test: a stray .js file in core is itself a failure, since tsc does not read it
    const dir = join(tmp, 'js-case');
    mkdirSync(join(dir, 'core'), { recursive: true });
    writeFileSync(join(dir, 'core', 'sneaky.js'), "import fs from 'node:fs';\nexport default fs;\n");
    const all = readdirSync(join(dir, 'core'));
    expect(all.filter((f) => IGNORED_SOURCE_EXT.test(f))).toEqual(['sneaky.js']);
    expect(basename(all[0]!)).toBe('sneaky.js');
  });
});
