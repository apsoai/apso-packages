const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const TYPESCRIPT = path.join(ROOT, 'typescript');
const PACKAGE_JSON = path.join(TYPESCRIPT, 'packages', 'crud-typeorm', 'package.json');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const ENV_AND_EXEC_ARGV_STUB = [
  'process.stdout.write(JSON.stringify({',
  '  execArgv: process.execArgv,',
  '  nodeOptions: process.env.NODE_OPTIONS === undefined ? null : process.env.NODE_OPTIONS,',
  '}) + "\\n");',
  'process.exit(0);',
  '',
].join('\n');

function readTestScript() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  assert.equal(typeof pkg.scripts?.test, 'string', 'crud-typeorm scripts.test must be a string');
  return pkg.scripts.test;
}

function withTempPackage(stubSource, fn) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apso-packages-179-'));
  try {
    const pkg = {
      name: 'apso-packages-179-temp',
      version: '0.0.0',
      private: true,
      scripts: {
        test: readTestScript(),
      },
    };
    fs.writeFileSync(path.join(tempDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);

    const jestDir = path.join(tempDir, 'node_modules', 'jest');
    const jestBinDir = path.join(jestDir, 'bin');
    fs.mkdirSync(jestBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(jestDir, 'package.json'),
      `${JSON.stringify({ name: 'jest', version: '0.0.0', bin: { jest: 'bin/jest.js' } }, null, 2)}\n`
    );
    fs.writeFileSync(path.join(jestBinDir, 'jest.js'), stubSource);

    return fn(tempDir);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function envWithNodeOptions(value) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'NODE_OPTIONS') {
      delete env[key];
    }
  }
  if (value !== undefined) {
    env.NODE_OPTIONS = value;
  }
  return env;
}

function runCommand(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 180000,
    ...options,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  return { result, output };
}

function parseJsonLines(stdout) {
  const values = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      values.push(JSON.parse(trimmed));
    } catch {
      // Ignore npm lifecycle banner lines.
    }
  }
  return values;
}

function tokenizeRespectingDoubleQuotes(command) {
  const tokens = [];
  let current = '';
  let inToken = false;
  let inDoubleQuotes = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === '"') {
      inDoubleQuotes = !inDoubleQuotes;
      inToken = true;
      continue;
    }
    if (!inDoubleQuotes && /\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  assert.equal(inDoubleQuotes, false, `Unclosed double quote in scripts.test: ${command}`);
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function stripDoubleQuotedSegments(command) {
  let outside = '';
  let inDoubleQuotes = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (inDoubleQuotes && ch === '\\' && i + 1 < command.length) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDoubleQuotes = !inDoubleQuotes;
      continue;
    }
    if (!inDoubleQuotes) {
      outside += ch;
    }
  }

  assert.equal(inDoubleQuotes, false, `Unclosed double quote in scripts.test: ${command}`);
  return outside;
}

test('[179.1] Run the crud-typeorm test command with experimental VM modules enabled', () => {
  withTempPackage(ENV_AND_EXEC_ARGV_STUB, (tempDir) => {
    const { result, output } = runCommand(NPM, ['test'], {
      cwd: tempDir,
      env: envWithNodeOptions('--trace-warnings'),
      timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, output);
    assert.equal(result.status, 0, output);

    const reports = parseJsonLines(result.stdout).filter(
      (entry) => entry && typeof entry === 'object' && Array.isArray(entry.execArgv)
    );
    assert.equal(reports.length, 1, `Expected one stub JSON report, got: ${output}`);
    assert.ok(
      reports[0].execArgv.includes('--experimental-vm-modules'),
      `Expected --experimental-vm-modules in execArgv, got: ${JSON.stringify(reports[0])}`
    );
    assert.equal(
      reports[0].nodeOptions,
      '--trace-warnings',
      `Expected NODE_OPTIONS to remain "--trace-warnings", got: ${JSON.stringify(reports[0])}`
    );
  });

  const { result, output } = runCommand(NPM, ['test', '-w', '@apso/crud-typeorm'], {
    cwd: TYPESCRIPT,
    env: envWithNodeOptions(undefined),
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, output);
  assert.equal(result.status, 0, output);
  assert.match(output, /postgrest-projection\.spec\.ts/);
});

test('[179.2] Return the runner exit status when Jest fails', () => {
  withTempPackage('process.exit(7);\n', (tempDir) => {
    const { result, output } = runCommand(NPM, ['test'], {
      cwd: tempDir,
      env: envWithNodeOptions(undefined),
      timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, output);
    assert.equal(result.status, 7, output);
  });
});

test('[179.3] Forward extra test arguments to Jest', () => {
  const args = [
    '--runInBand',
    '--help',
    '--testNamePattern=embeds root fields',
    'src/a file.spec.ts',
  ];
  const argvStub = 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.exit(0);\n';

  withTempPackage(argvStub, (tempDir) => {
    const { result, output } = runCommand(NPM, ['test', '--', ...args], {
      cwd: tempDir,
      env: envWithNodeOptions(undefined),
      timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, output);
    assert.equal(result.status, 0, output);

    const reports = parseJsonLines(result.stdout).filter((entry) => Array.isArray(entry));
    assert.equal(reports.length, 1, `Expected one stub argv report, got: ${output}`);
    assert.deepEqual(reports[0], args);
  });
});

test('[179.4] Execute the crud-typeorm test script without POSIX environment syntax', () => {
  const testScript = readTestScript();
  const outsideQuotes = stripDoubleQuotedSegments(testScript);

  assert.doesNotMatch(
    testScript,
    /\bNODE_OPTIONS=/,
    `scripts.test must not assign NODE_OPTIONS: ${testScript}`
  );
  assert.doesNotMatch(
    outsideQuotes,
    /\b[A-Za-z_][A-Za-z0-9_]*=/,
    `scripts.test must not contain POSIX environment assignments: ${testScript}`
  );
  assert.doesNotMatch(
    outsideQuotes,
    /'/,
    `scripts.test must not contain single quotes outside double quotes: ${testScript}`
  );
  assert.doesNotMatch(
    testScript,
    /[$%!`]/,
    `scripts.test must not contain shell expansion tokens ($, %, !, backtick): ${testScript}`
  );

  const tokens = tokenizeRespectingDoubleQuotes(testScript);
  assert.ok(tokens.length >= 1, `Expected non-empty tokenized command from: ${testScript}`);

  withTempPackage(ENV_AND_EXEC_ARGV_STUB, (tempDir) => {
    const { result, output } = runCommand(tokens[0], tokens.slice(1), {
      cwd: tempDir,
      env: envWithNodeOptions(undefined),
      shell: false,
      timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, output);
    assert.equal(result.status, 0, output);

    const reports = parseJsonLines(result.stdout).filter(
      (entry) => entry && typeof entry === 'object' && Array.isArray(entry.execArgv)
    );
    assert.equal(reports.length, 1, `Expected one stub JSON report, got: ${output}`);
    assert.ok(
      reports[0].execArgv.includes('--experimental-vm-modules'),
      `Expected --experimental-vm-modules in execArgv, got: ${JSON.stringify(reports[0])}`
    );
    assert.equal(
      reports[0].nodeOptions,
      null,
      `Expected NODE_OPTIONS to be unset, got: ${JSON.stringify(reports[0])}`
    );
  });
});
