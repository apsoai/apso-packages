import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const root = path.resolve(__dirname, '..');
const script = path.join(root, 'scripts/check-matrix-imports.cjs');
const fixtures: string[] = [];

function fixture(file: string, source: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'crud-matrix-'));
  fixtures.push(dir);
  mkdirSync(path.join(dir, 'src'));
  mkdirSync(path.join(dir, 'test'));
  writeFileSync(path.join(dir, file), source);
  return dir;
}

function check(dir: string) {
  return spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
}

afterEach(() => {
  fixtures.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

it('[162.1] passes the remaining source and preserves the reference app', () => {
  expect(check(root).status).toBe(0);
  expect(existsSync(path.join(root, 'test/parity.spec.ts'))).toBe(false);
  expect(existsSync(path.join(root, 'src/matrix.ts'))).toBe(false);
  expect(existsSync(path.join(root, 'src/app-nestjsx.ts'))).toBe(true);
  const dir = fixture('test/example.spec.ts', "import { MATRIX } from '../src/postgrest-matrix';");
  expect(check(dir).status).toBe(0);
});

it.each([
  ['test/example.spec.ts', "import { MATRIX } from '../src/matrix';", '../src/matrix'],
  ['test/example.spec.ts', "import type { ParityCase } from '../src/matrix';", '../src/matrix'],
  ['test/example.spec.ts', "export { MATRIX } from '../src/matrix';", '../src/matrix'],
  ['test/example.spec.ts', "require('../src/matrix');", '../src/matrix'],
  ['test/example.spec.ts', "import('../src/matrix.js');", '../src/matrix.js'],
  ['src/example.ts', "import { MATRIX } from './matrix';", './matrix'],
])('[162.2] rejects a removed matrix import in %s using %s', (file, source, specifier) => {
  const result = check(fixture(file, source));
  expect(result.status).toBe(1);
  expect(result.stderr.trim()).toBe(`${file}: ${specifier}`);
});

it('[162.1] ignores comments and ordinary strings', () => {
  const dir = fixture('src/example.ts', "// import './matrix'\nconst text = \"require('./matrix')\";");
  expect(check(dir).status).toBe(0);
});

it('[162.2] fails when scan roots are missing or contain no source files', () => {
  const dir = fixture('src/empty.txt', '');
  expect(check(dir).status).toBe(1);
  expect(check(path.join(dir, 'missing')).status).toBe(1);
});

it('[171.1] accepts an external import-equals reference to a remaining module', () => {
  const result = check(fixture('test/example.spec.ts', "import matrix = require('../src/postgrest-matrix');"));
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
});

it('[171.2] rejects an external import-equals reference to the removed matrix', () => {
  const result = check(fixture('test/example.spec.ts', "import matrix = require('../src/matrix');"));
  expect(result.status).toBe(1);
  expect(result.stderr.trim()).toBe('test/example.spec.ts: ../src/matrix');
});

it('[171.3] accepts an internal import-equals alias', () => {
  const result = check(fixture('src/example.ts', 'namespace Local { export const value = 1; } import value = Local.value;'));
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
});

it('[171.4] rejects the removed matrix reference ./matrix', () => {
  const result = check(fixture('src/example.ts', "import matrix = require('./matrix');"));
  expect(result.status).toBe(1);
  expect(result.stderr.trim()).toBe('src/example.ts: ./matrix');
});

it('[171.5] rejects the removed matrix reference ../src/matrix.js', () => {
  const result = check(fixture('test/example.spec.ts', "import matrix = require('../src/matrix.js');"));
  expect(result.status).toBe(1);
  expect(result.stderr.trim()).toBe('test/example.spec.ts: ../src/matrix.js');
});
