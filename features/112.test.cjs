const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { before, test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const TYPESCRIPT = path.join(ROOT, 'typescript');
const PACKAGES = path.join(TYPESCRIPT, 'packages');
const RESULTS = path.join(ROOT, 'node_modules', '.issue-112');
const SUITES = ['crud-request', 'crud-typeorm', 'postgrest-request', 'crud'];
const results = [];

// Keep this command suite outside Jest to prevent recursive npm test calls.
// Each command uses this checkout. Each test removes its temporary specs.
function run(id, command, args) {
  fs.mkdirSync(RESULTS, { recursive: true });
  process.stdout.write(`${id}: ${[command, ...args].join(' ')}\n`);
  const result = spawnSync(command, args, {
    cwd: TYPESCRIPT,
    encoding: 'utf8',
    env: { ...process.env, npm_config_cache: path.join(RESULTS, 'npm-cache') },
    maxBuffer: 20 * 1024 * 1024,
    timeout: 600000,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  const log = path.join(RESULTS, `${results.length}-${id}.log`);
  fs.writeFileSync(log, output);
  results.push({ id, command: [command, ...args], exitCode: result.status, signal: result.signal, log });
  fs.writeFileSync(path.join(RESULTS, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  process.stdout.write(`${id}: exit ${result.status}\n`);
  assert.ifError(result.error);
  assert.equal(result.signal, null, output);
  return { status: result.status, output };
}

function removeDist(id) {
  const result = run(id, 'bash', ['-c', 'rm -rf packages/*/dist']);
  assert.equal(result.status, 0, result.output);
  for (const name of fs.readdirSync(PACKAGES)) {
    assert.equal(fs.existsSync(path.join(PACKAGES, name, 'dist')), false, name);
  }
}

function withSpec(name, source, check) {
  const file = path.join(PACKAGES, name, 'src', 'issue-112-temporary.spec.ts');
  fs.writeFileSync(file, source, { flag: 'wx' });
  try {
    check();
  } finally {
    fs.unlinkSync(file);
  }
}

before(() => {
  const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(status, '', 'Run these tests from a clean checkout.');
  const result = run('install', 'npm', ['ci']);
  assert.equal(result.status, 0, result.output);
});

test('[112.1] Pass npm test with no dist directories', () => {
  removeDist('112.1');
  const result = run('112.1', 'npm', ['test']);
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, /TS2307/);
});

test('[112.2] Pass npm test after a build', () => {
  const build = run('112.2', 'npm', ['run', 'build']);
  assert.equal(build.status, 0, build.output);
  const result = run('112.2', 'npm', ['test']);
  assert.equal(result.status, 0, result.output);
});

test('[112.3] Fail npm test when one spec assertion fails', () => {
  withSpec('crud-request', "test('[112.3] temporary assertion', () => { expect(1).toBe(2); });\n", () => {
    const result = run('112.3', 'npm', ['test']);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /1 failed/);
    assert.match(result.output, /Expected: 2/);
    assert.match(result.output, /Received: 1/);
  });
});

for (const name of ['crud', 'crud-request', 'crud-typeorm', 'postgrest-request']) {
  test(`[112.4] Fail ${name} when a spec misuses a type from @apso/crud-core`, () => {
    removeDist(`112.4-${name}`);
    const source = "import { DEFAULT_PAGE_SIZE } from '@apso/crud-core';\nconst s: string = DEFAULT_PAGE_SIZE;\n";
    withSpec(name, source, () => {
      const result = run(`112.4-${name}`, 'npm', ['test', '-w', `@apso/${name}`]);
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /TS2322/);
    });
  });
}

for (const name of SUITES) {
  test(`[112.5] Pass ${name} alone with no dist directories`, () => {
    removeDist(`112.5-${name}`);
    const result = run(`112.5-${name}`, 'npm', ['test', '-w', `@apso/${name}`]);
    assert.equal(result.status, 0, result.output);
  });
}
