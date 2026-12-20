const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const GO_MOD_REL = 'go/domainevents/go.mod';
const GO_DIR = path.join(ROOT, 'go', 'domainevents');
const GO_WORKFLOW_REL = '.github/workflows/go.yml';
const RELEASE_WORKFLOW_REL = '.github/workflows/auto-release.yml';
const WORKFLOWS = [GO_WORKFLOW_REL, RELEASE_WORKFLOW_REL];

function parseWorkflow(relPath) {
  const fullPath = path.join(ROOT, relPath);
  const script = 'require "yaml"; require "json"; puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))';
  const result = spawnSync('ruby', ['-e', script, fullPath], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  return JSON.parse(result.stdout);
}

function getAllSteps(workflow) {
  const entries = [];
  for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
    for (const step of job.steps || []) {
      entries.push({ jobName, job, step });
    }
  }
  return entries;
}

function getSetupGoSteps(workflow, relPath) {
  const steps = getAllSteps(workflow).filter(({ step }) => step.uses === 'actions/setup-go@v5');
  assert.ok(steps.length >= 1, `${relPath} must contain at least one actions/setup-go@v5 step`);
  return steps;
}

function hasLocalToolchain(env) {
  return Boolean(
    env &&
      Object.prototype.hasOwnProperty.call(env, 'GOTOOLCHAIN') &&
      String(env.GOTOOLCHAIN).trim().toLowerCase() === 'local'
  );
}

function parseVersion(raw, label) {
  const match = String(raw).trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?$/);
  assert.ok(match, `${label}: invalid Go version "${raw}"`);
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return 0;
}

function readGoDirective(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const match = content.match(/^go\s+(\d+(?:\.\d+){1,2})(?:\s|$)/m);
  assert.ok(match, `Missing go directive in ${filePath}`);
  return match[1];
}

function resolveSetupGoVersion(step, relPath) {
  const withBlock = step.with || {};
  if (Object.prototype.hasOwnProperty.call(withBlock, 'go-version')) {
    return parseVersion(withBlock['go-version'], `${relPath} go-version`);
  }
  if (Object.prototype.hasOwnProperty.call(withBlock, 'go-version-file')) {
    const modPath = path.join(ROOT, String(withBlock['go-version-file']));
    return parseVersion(readGoDirective(modPath), `${relPath} go-version-file`);
  }
  assert.fail(`${relPath}: actions/setup-go@v5 step sets neither go-version nor go-version-file`);
}

function runCommand(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 300000,
    ...options,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  assert.ifError(result.error);
  assert.equal(result.signal, null, output);
  return { status: result.status, output };
}

test('[141.1] Configure both workflows to read the Go version from go/domainevents/go.mod', () => {
  for (const relPath of WORKFLOWS) {
    const workflow = parseWorkflow(relPath);
    const setupGoSteps = getSetupGoSteps(workflow, relPath);
    for (const { jobName, step } of setupGoSteps) {
      const withBlock = step.with || {};
      assert.equal(
        withBlock['go-version-file'],
        GO_MOD_REL,
        `${relPath} job "${jobName}" must set go-version-file to ${GO_MOD_REL}`
      );
      assert.equal(
        Object.prototype.hasOwnProperty.call(withBlock, 'go-version'),
        false,
        `${relPath} job "${jobName}" must not set go-version`
      );
    }
  }

  const goWorkflow = parseWorkflow(GO_WORKFLOW_REL);
  assert.equal(
    goWorkflow.jobs?.['build-test']?.env?.GOTOOLCHAIN,
    'local',
    `${GO_WORKFLOW_REL} job "build-test" must set env GOTOOLCHAIN to "local"`
  );

  const releaseWorkflow = parseWorkflow(RELEASE_WORKFLOW_REL);
  assert.equal(
    hasLocalToolchain(releaseWorkflow.env),
    false,
    `${RELEASE_WORKFLOW_REL} must not set workflow env GOTOOLCHAIN to "local"`
  );
  for (const [jobName, job] of Object.entries(releaseWorkflow.jobs || {})) {
    assert.equal(
      hasLocalToolchain(job.env),
      false,
      `${RELEASE_WORKFLOW_REL} job "${jobName}" must not set env GOTOOLCHAIN to "local"`
    );
    for (const step of job.steps || []) {
      assert.equal(
        hasLocalToolchain(step.env),
        false,
        `${RELEASE_WORKFLOW_REL} job "${jobName}" step "${step.name || step.uses || 'unnamed'}" must not set env GOTOOLCHAIN to "local"`
      );
    }
  }
});

test('[141.2] Pass go.yml vet, build, and test with GOTOOLCHAIN=local', () => {
  const goWorkflow = parseWorkflow(GO_WORKFLOW_REL);
  for (const { jobName, step } of getAllSteps(goWorkflow)) {
    const stepName = String(step.name || '').trim().toLowerCase();
    assert.notEqual(
      stepName,
      'resolve dependencies',
      `${GO_WORKFLOW_REL} job "${jobName}" must not have a "Resolve dependencies" step`
    );
    const runScript = String(step.run || '');
    assert.doesNotMatch(
      runScript,
      /\bgo\s+get\b/,
      `${GO_WORKFLOW_REL} job "${jobName}" must not run "go get"`
    );
    assert.doesNotMatch(
      runScript,
      /\bgo\s+mod\s+tidy\b/,
      `${GO_WORKFLOW_REL} job "${jobName}" must not run "go mod tidy"`
    );
  }

  const goModPath = path.join(GO_DIR, 'go.mod');
  const goSumPath = path.join(GO_DIR, 'go.sum');
  const goModBefore = fs.readFileSync(goModPath);
  const goSumBefore = fs.readFileSync(goSumPath);

  const result = runCommand('sh', ['-c', 'go vet ./... && go build ./... && go test ./...'], {
    cwd: GO_DIR,
    env: { ...process.env, GOTOOLCHAIN: 'local' },
  });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(fs.readFileSync(goModPath), goModBefore, 'go/domainevents/go.mod changed');
  assert.deepEqual(fs.readFileSync(goSumPath), goSumBefore, 'go/domainevents/go.sum changed');
});

test('[141.3] Fail the go.yml Go check when go.mod requires a newer Go version than the local toolchain', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apso-packages-141-'));
  try {
    fs.cpSync(GO_DIR, tempDir, { recursive: true });
    const tempGoMod = path.join(tempDir, 'go.mod');
    const original = fs.readFileSync(tempGoMod, 'utf8');
    const updated = original.replace(/^go\s+\S+/m, 'go 1.99');
    assert.notEqual(updated, original, 'Failed to replace go directive in temporary go.mod');
    fs.writeFileSync(tempGoMod, updated);

    const result = runCommand('go', ['vet', './...'], {
      cwd: tempDir,
      env: { ...process.env, GOTOOLCHAIN: 'local' },
    });
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /GOTOOLCHAIN=local/);
    assert.match(result.output, /requires go >= 1\.99/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('[141.4] Satisfy the go directive in every tracked go.mod file across both workflows', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((file) => file && path.posix.basename(file) === 'go.mod');
  assert.ok(tracked.length >= 1, 'Expected at least one tracked go.mod file');

  const directives = tracked.map((relPath) => ({
    relPath,
    version: parseVersion(readGoDirective(path.join(ROOT, relPath)), relPath),
  }));
  const minimumRequired = parseVersion('1.24', 'minimum');

  for (const relPath of WORKFLOWS) {
    const workflow = parseWorkflow(relPath);
    const setupGoSteps = getSetupGoSteps(workflow, relPath);
    for (const { jobName, step } of setupGoSteps) {
      const resolved = resolveSetupGoVersion(step, relPath);
      assert.ok(
        compareVersions(resolved, minimumRequired) >= 0,
        `${relPath} job "${jobName}" resolved Go ${resolved.join('.')} < 1.24`
      );
      for (const directive of directives) {
        assert.ok(
          compareVersions(resolved, directive.version) >= 0,
          `${relPath} job "${jobName}" resolved Go ${resolved.join('.')} < ${directive.version.join('.')} (${directive.relPath})`
        );
      }
    }
  }
});
