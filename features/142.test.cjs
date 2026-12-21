const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, '.github', 'scripts', 'auto-release.sh');
const GUARD = path.join(ROOT, '.github', 'scripts', 'test-version-guard.sh');
const TP_LINE =
  '::error::[LOGGING] npm publish of @apso/logging@0.2.0 failed with ENEEDAUTH: add the npm Trusted Publisher for @apso/logging on npmjs.com (Settings > Trusted Publisher > GitHub Actions: organization apsoai, repository apso-packages, workflow auto-release.yml, no environment, npm publish allowed). See RELEASING.md.';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 300000,
    ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stdout + result.stderr);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
}

// A stub npm that records each "npm publish" call (with its cwd) and then runs
// the given shell body for "publish". Every other npm command exits 0.
function makeStub(dir, publishBody, viewBody = 'exit 1') {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(dir, 'npm-calls.log');
  fs.writeFileSync(log, '');
  fs.writeFileSync(
    path.join(bin, 'npm'),
    '#!/usr/bin/env bash\n' +
      'case "$1" in\n' +
      '  publish)\n' +
      '    echo "publish $(pwd -P)" >>' + JSON.stringify(log) + '\n' +
      '    ' + publishBody + '\n' +
      '    ;;\n' +
      '  view)\n' +
      '    ' + viewBody + '\n' +
      '    ;;\n' +
      'esac\n' +
      'exit 0\n',
    { mode: 0o755 }
  );
  return { bin, log };
}

function withPackageDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apso-packages-142-'));
  try {
    const pkgDir = path.join(tmp, 'pkg');
    fs.mkdirSync(pkgDir);
    fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"name":"@apso/logging","version":"0.2.0"}\n');
    return fn(tmp, pkgDir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function publishNpm(bin, pkgDir) {
  return run('bash', [SCRIPT, 'publish-npm', pkgDir, '@apso/logging', 'LOGGING', '0.2.0'], {
    cwd: ROOT,
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
  });
}

test('[142.1] Print one error that names the npm Trusted Publisher setting when npm publish fails with ENEEDAUTH', () => {
  withPackageDir((tmp, pkgDir) => {
    const { bin } = makeStub(tmp, 'echo "npm error code ENEEDAUTH" >&2; exit 42');
    const result = publishNpm(bin, pkgDir);
    assert.equal(result.status, 42, result.output);
    assert.match(result.output, /npm error code ENEEDAUTH/);
    const lines = result.stderr
      .split('\n')
      .filter((line) => line.startsWith('::error::') && line.includes('Trusted Publisher'));
    assert.equal(lines.length, 1, result.stderr);
    assert.equal(lines[0], TP_LINE);
  });
});

test('[142.2] Publish a package with no auth error when npm publish succeeds', () => {
  withPackageDir((tmp, pkgDir) => {
    const { bin, log } = makeStub(tmp, 'exit 0');
    const result = publishNpm(bin, pkgDir);
    assert.equal(result.status, 0, result.output);
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(calls, ['publish ' + fs.realpathSync(pkgDir)]);
    assert.doesNotMatch(result.output, /Trusted Publisher/);
  });
});

test('[142.3] Print no Trusted Publisher error when npm publish fails for a different cause', () => {
  withPackageDir((tmp, pkgDir) => {
    const { bin } = makeStub(tmp, 'echo "npm error code E403" >&2; exit 1');
    const result = publishNpm(bin, pkgDir);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /npm error code E403/);
    assert.doesNotMatch(result.output, /Trusted Publisher/);
  });
});

test('[142.4] Keep the release version guard checks green', () => {
  const result = run('bash', [GUARD], { cwd: ROOT });
  assert.equal(result.status, 0, result.output);
  assert.equal(
    result.output.split('\n').some((line) => line.startsWith('FAIL')),
    false,
    result.output
  );
});

// The package layout of the prepare simulation in test-version-guard.sh.
const SIM_PACKAGES = {
  'domain-events': '{"name":"@apso/domain-events","version":"0.2.0"}',
  'crud-core': '{"name":"@apso/crud-core","version":"1.2.0"}',
  'crud-request': '{"name":"@apso/crud-request","version":"1.0.2","dependencies":{"@apso/crud-core":"^1.2.0"}}',
  'postgrest-request': '{"name":"@apso/postgrest-request","version":"1.1.0","dependencies":{"@apso/crud-core":"^1.2.0"}}',
  'crud-typeorm': '{"name":"@apso/crud-typeorm","version":"1.2.1","dependencies":{"@apso/crud-core":"^1.2.0"}}',
  crud: '{"name":"@apso/crud","version":"1.2.0","dependencies":{"@apso/crud-core":"^1.2.0","@apso/crud-request":"^1.0.2","@apso/crud-typeorm":"^1.2.1","@apso/postgrest-request":"^1.1.0"}}',
  sdk: '{"name":"@apso/sdk","version":"2.0.0"}',
  'schema-tools': '{"name":"@apso/schema-tools","version":"0.2.3"}',
  mcp: '{"name":"@apso/mcp","version":"0.3.0"}',
  logging: '{"name":"@apso/logging","version":"0.1.0"}',
};
const SIM_TAGS = [
  'ts-domain-events-v0.2.0',
  'ts-crud-core-v1.2.0',
  'ts-crud-request-v1.0.2',
  'ts-postgrest-request-v1.1.0',
  'ts-crud-typeorm-v1.2.1',
  'ts-crud-v1.2.0',
  'ts-sdk-v2.0.0',
  'ts-schema-tools-v0.2.3',
  'ts-mcp-v0.3.0',
  'ts-logging-v0.1.0',
  'py-domain-events-v0.1.0',
  'go/domainevents/v0.1.0',
];

function git(cwd, ...args) {
  const result = run('git', args, { cwd });
  assert.equal(result.status, 0, result.output);
}

test('[142.5] Fail only @apso/logging in prepare when its npm publish fails with ENEEDAUTH', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apso-packages-142-sim-'));
  try {
    const sim = path.join(tmp, 'sim-repo');
    for (const [dir, json] of Object.entries(SIM_PACKAGES)) {
      fs.mkdirSync(path.join(sim, 'typescript', 'packages', dir), { recursive: true });
      fs.writeFileSync(path.join(sim, 'typescript', 'packages', dir, 'package.json'), json + '\n');
    }
    fs.mkdirSync(path.join(sim, 'python', 'packages', 'domain-events'), { recursive: true });
    fs.writeFileSync(path.join(sim, 'python', 'packages', 'domain-events', 'pyproject.toml'), '[project]\nversion = "0.1.0"\n');
    fs.mkdirSync(path.join(sim, 'go', 'domainevents'), { recursive: true });
    fs.writeFileSync(path.join(sim, 'go', 'domainevents', 'go.mod'), '');

    git(sim, 'init', '-q');
    git(sim, 'config', 'user.name', 'test');
    git(sim, 'config', 'user.email', 'test@example.com');
    git(sim, 'add', '-A');
    git(sim, 'commit', '-qm', 'chore: initial');
    for (const tag of SIM_TAGS) git(sim, 'tag', tag);
    const loggingJson = path.join(sim, 'typescript', 'packages', 'logging', 'package.json');
    fs.writeFileSync(path.join(sim, 'typescript', 'packages', 'mcp', 'package.json'), '{"name":"@apso/mcp","version":"0.4.0"}\n');
    fs.writeFileSync(loggingJson, '{"name":"@apso/logging","version":"0.2.0"}\n');
    git(sim, 'add', '-A');
    git(sim, 'commit', '-qm', 'feat: change mcp and logging');
    const loggingBefore = fs.readFileSync(loggingJson, 'utf8');

    const { bin } = makeStub(
      tmp,
      'pkg=$(node -p \'const p=require("./package.json");p.name+"@"+p.version\'); ' +
        'if [ "$pkg" = "@apso/logging@0.2.0" ]; then echo "npm error code ENEEDAUTH" >&2; exit 1; fi; exit 0',
      'if [ "$3" = "versions" ]; then case "$2" in @apso/mcp) echo \'["0.3.0"]\';; @apso/logging) echo \'["0.1.0"]\';; *) echo \'["1.0.0"]\';; esac; exit 0; fi; exit 1'
    );
    const ghEnv = path.join(tmp, 'github.env');
    fs.writeFileSync(ghEnv, '');

    const result = run('bash', [SCRIPT, 'prepare'], {
      cwd: sim,
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, GITHUB_ENV: ghEnv },
    });

    const tpLines = result.output
      .split('\n')
      .filter((line) =>
        line.startsWith('::error::[LOGGING] npm publish of @apso/logging@0.2.0 failed with ENEEDAUTH')
      );
    assert.equal(tpLines.length, 1, result.output);
    assert.ok(result.output.includes('::error::[LOGGING] release prep failed'), result.output);
    const env = fs.readFileSync(ghEnv, 'utf8').split('\n');
    assert.ok(env.includes('LOGGING_RELEASE=false'), env.join('\n'));
    assert.ok(env.includes('RELEASE_FAILED=1'), env.join('\n'));
    assert.ok(env.includes('MCP_RELEASE=true'), env.join('\n'));
    assert.equal(fs.readFileSync(loggingJson, 'utf8'), loggingBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
