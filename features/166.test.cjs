const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'typescript', 'scripts', 'no-server-imports.sh');

function runGuard(args, env = {}) {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `${result.stdout}${result.stderr}`);
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: `${result.stdout}${result.stderr}`,
  };
}

function withFixtures(packages, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apso-packages-166-'));
  try {
    const pkgsDir = path.join(tmp, 'packages');
    fs.mkdirSync(pkgsDir, { recursive: true });
    for (const [pkgName, files] of Object.entries(packages)) {
      const pkgDir = path.join(pkgsDir, pkgName);
      fs.mkdirSync(pkgDir, { recursive: true });
      for (const [relPath, content] of Object.entries(files)) {
        const full = path.join(pkgDir, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }
    }
    return fn(pkgsDir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('[166.1] Accept clean workspace packages and wire guard into lint and CI', () => {
  const allRes = runGuard(['--all']);
  assert.equal(allRes.status, 0, allRes.output);
  assert.match(allRes.output, /all \d+ packages clean \(no @apso\/crud-request references\)/);

  const defaultRes = runGuard([]);
  assert.equal(defaultRes.status, 0, defaultRes.output);

  for (const pkg of ['crud-core', 'postgrest-request']) {
    const res = runGuard([pkg]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, new RegExp(`no-server-imports: ${pkg} clean`));
  }

  const tsPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'typescript', 'package.json'), 'utf8'));
  assert.match(tsPkg.scripts.lint, /no-server-imports\.sh --all/);

  const tsWorkflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ts.yml'), 'utf8');
  assert.match(tsWorkflow, /npm run lint/);
});

test('[166.2] Reject source references and test imports of @apso/crud-request while allowing negative test assertions', () => {
  const cases = [
    ["import { RequestQueryParser } from '@apso/crud-request';\n", 'src/index.ts'],
    ['const parser = require("@apso/crud-request");\n', 'src/index.ts'],
    ["export async function load() { return import('@apso/crud-request/lib'); }\n", 'src/index.ts'],
    ["// See @apso/crud-request for legacy behavior\nexport const x = 1;\n", 'src/index.ts'],
    ["import { RequestQueryParser } from '@apso/crud-request';\n", 'src/index.spec.ts'],
    ["const p = require('@apso/crud-request');\n", 'test/check.spec.ts'],
    ["jest.mock('@apso/crud-request', () => ({}));\n", 'src/mock.spec.ts'],
  ];

  for (const [source, file] of cases) {
    withFixtures(
      {
        sample: {
          'package.json': '{"name":"@apso/sample","version":"1.0.0"}\n',
          [file]: source,
        },
      },
      (pkgsDir) => {
        const allRes = runGuard(['--all'], { PACKAGES_DIR: pkgsDir });
        assert.notEqual(allRes.status, 0, `expected failure for ${file}: ${source}`);
        assert.match(allRes.output, /@apso\/crud-request/);
        assert.match(allRes.output, new RegExp(`sample/${file.replace('.', '\\.')}`));

        const singleRes = runGuard(['sample'], { PACKAGES_DIR: pkgsDir });
        assert.notEqual(singleRes.status, 0, `expected single-package failure for ${file}`);
        assert.match(singleRes.output, /@apso\/crud-request/);
      }
    );
  }

  // Negative assertion in a spec file (like crud.decorator.spec.ts) must pass.
  withFixtures(
    {
      sample: {
        'package.json': '{"name":"@apso/sample","version":"1.0.0"}\n',
        'src/index.ts': 'export const ok = true;\n',
        'src/index.spec.ts':
          "test('omits @apso/crud-request', () => { expect(deps).not.toHaveProperty('@apso/crud-request'); });\n",
      },
    },
    (pkgsDir) => {
      const res = runGuard(['--all'], { PACKAGES_DIR: pkgsDir });
      assert.equal(res.status, 0, res.output);
    }
  );
});

test('[166.3] Reject @apso/crud-request in every manifest dependency section and fail closed on invalid JSON', () => {
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    withFixtures(
      {
        sample: {
          'package.json': JSON.stringify({
            name: '@apso/sample',
            version: '1.0.0',
            [section]: { '@apso/crud-request': '^1.0.4' },
          }),
          'src/index.ts': 'export const ok = true;\n',
        },
      },
      (pkgsDir) => {
        const allRes = runGuard(['--all'], { PACKAGES_DIR: pkgsDir });
        assert.notEqual(allRes.status, 0, `expected failure for ${section}`);
        assert.match(allRes.output, new RegExp(section));
        assert.match(allRes.output, /@apso\/crud-request/);

        const singleRes = runGuard(['sample'], { PACKAGES_DIR: pkgsDir });
        assert.notEqual(singleRes.status, 0, `expected single-package failure for ${section}`);
      }
    );
  }

  // Alias specifier referencing @apso/crud-request must fail.
  withFixtures(
    {
      sample: {
        'package.json': JSON.stringify({
          name: '@apso/sample',
          version: '1.0.0',
          dependencies: { 'legacy-parser': 'npm:@apso/crud-request@^1.0.4' },
        }),
      },
    },
    (pkgsDir) => {
      const res = runGuard(['--all'], { PACKAGES_DIR: pkgsDir });
      assert.notEqual(res.status, 0, res.output);
      assert.match(res.output, /@apso\/crud-request/);
    }
  );

  // Invalid package.json must fail closed.
  withFixtures(
    {
      sample: {
        'package.json': '{not valid json',
      },
    },
    (pkgsDir) => {
      const allRes = runGuard(['--all'], { PACKAGES_DIR: pkgsDir });
      assert.notEqual(allRes.status, 0, allRes.output);
      assert.match(allRes.output, /failed to parse JSON/);

      const singleRes = runGuard(['sample'], { PACKAGES_DIR: pkgsDir });
      assert.notEqual(singleRes.status, 0, singleRes.output);
    }
  );
});

test('[166.4] Refuse restoring the retired crud-request package directory, name, or config mapping', () => {
  // Restored directory
  withFixtures(
    {
      'crud-request': {
        'package.json': '{"name":"@apso/crud-request","version":"1.0.4"}\n',
        'src/index.ts': 'export const x = 1;\n',
      },
    },
    (pkgsDir) => {
      const res = runGuard(['--all'], { PACKAGES_DIR: pkgsDir });
      assert.notEqual(res.status, 0, res.output);
      assert.match(res.output, /retired package/);
    }
  );

  // Renamed dir declaring @apso/crud-request as package name
  withFixtures(
    {
      'restored-pkg': {
        'package.json': '{"name":"@apso/crud-request","version":"1.0.4"}\n',
      },
    },
    (pkgsDir) => {
      const res = runGuard(['--all'], { PACKAGES_DIR: pkgsDir });
      assert.notEqual(res.status, 0, res.output);
      assert.match(res.output, /declares retired package name @apso\/crud-request/);
    }
  );

  // Jest or tsconfig path mapping referencing @apso/crud-request
  for (const [file, content] of [
    ['jest.config.js', "module.exports = { moduleNameMapper: { '^@apso/crud-request$': '../crud-request' } };\n"],
    ['tsconfig.json', '{"compilerOptions":{"paths":{"@apso/crud-request":["../crud-request/src/index.ts"]}}}\n'],
  ]) {
    withFixtures(
      {
        sample: {
          'package.json': '{"name":"@apso/sample","version":"1.0.0"}\n',
          [file]: content,
        },
      },
      (pkgsDir) => {
        const res = runGuard(['--all'], { PACKAGES_DIR: pkgsDir });
        assert.notEqual(res.status, 0, res.output);
        assert.match(res.output, new RegExp(`sample/${file.replace('.', '\\.')}`));
      }
    );
  }
});

test('[166.5] Keep existing server-dependency checks in single-package mode', () => {
  for (const [label, files] of [
    [
      'manifest dependency on @nestjs/common',
      {
        'package.json': '{"name":"@apso/client-pkg","version":"1.0.0","dependencies":{"@nestjs/common":"^10.0.0"}}\n',
        'src/index.ts': 'export const ok = true;\n',
      },
    ],
    [
      'manifest peerDependency on typeorm',
      {
        'package.json': '{"name":"@apso/client-pkg","version":"1.0.0","peerDependencies":{"typeorm":"^0.3.0"}}\n',
        'src/index.ts': 'export const ok = true;\n',
      },
    ],
    [
      'source import from rxjs',
      {
        'package.json': '{"name":"@apso/client-pkg","version":"1.0.0"}\n',
        'src/index.ts': "import { of } from 'rxjs';\nexport const x = of(1);\n",
      },
    ],
  ]) {
    withFixtures({ 'client-pkg': files }, (pkgsDir) => {
      const res = runGuard(['client-pkg'], { PACKAGES_DIR: pkgsDir });
      assert.notEqual(res.status, 0, `expected server-import failure for ${label}`);
      assert.match(res.output, /must stay client-safe/);
    });
  }

  withFixtures(
    {
      'client-pkg': {
        'package.json': '{"name":"@apso/client-pkg","version":"1.0.0","dependencies":{"@apso/crud-core":"^2.0.0"}}\n',
        'src/index.ts': "import { ParsedRequest } from '@apso/crud-core';\nexport type R = ParsedRequest;\n",
      },
    },
    (pkgsDir) => {
      const res = runGuard(['client-pkg'], { PACKAGES_DIR: pkgsDir });
      assert.equal(res.status, 0, res.output);
      assert.match(res.output, /no-server-imports: client-pkg clean/);
    }
  );
});
