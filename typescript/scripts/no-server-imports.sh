#!/usr/bin/env bash
# Enforce two package guards under typescript/packages:
#   1. Client-safe guard (single-package mode: `no-server-imports.sh <pkg>`):
#      Fail if a package that must stay client-safe pulls in a server/ORM
#      framework in source (`@nestjs/*`, `typeorm`, `rxjs`) or in `package.json`
#      `dependencies` / `peerDependencies` (#37).
#   2. Retired package guard (single-package mode and `--all` / no-arg mode):
#      Reject any reference to the retired `@apso/crud-request` package in
#      package directories, `package.json` manifests, configs, or source files
#      under `typescript/packages` (#166).
#
# @apso/postgrest-request and its dependency @apso/crud-core stay client-safe
# for browser and SDK consumers, so both leaks break client usage (#37).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PACKAGES_DIR="${PACKAGES_DIR:-$SCRIPT_DIR/../packages}"

if [ ! -d "$PACKAGES_DIR" ]; then
  echo "::error::packages directory not found: $PACKAGES_DIR"
  exit 1
fi

check_retired_pkg() { # <pkg-dir> <pkg-name>
  local root="$1" pkg="$2"
  node - "$root" "$pkg" <<'NODE'
const fs = require('fs');
const path = require('path');

const pkgDir = process.argv[2];
const pkgName = process.argv[3];
const errors = [];

if (pkgName === 'crud-request') {
  errors.push(`${pkgName}: retired package directory crud-request must not exist`);
}

const manifestPath = path.join(pkgDir, 'package.json');
if (fs.existsSync(manifestPath)) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    errors.push(`${pkgName}/package.json: failed to parse JSON (${err.message})`);
    pkg = null;
  }
  if (pkg && typeof pkg === 'object') {
    if (pkg.name === '@apso/crud-request') {
      errors.push(`${pkgName}/package.json: declares retired package name @apso/crud-request`);
    }
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const entries = pkg[section];
      if (!entries || typeof entries !== 'object') continue;
      for (const [dep, spec] of Object.entries(entries)) {
        const specStr = typeof spec === 'string' ? spec : '';
        if (
          dep === '@apso/crud-request' ||
          specStr.includes('@apso/crud-request') ||
          /(?:^|\/)crud-request(?:$|\/)/.test(specStr)
        ) {
          errors.push(`${pkgName}/package.json: ${section} references retired package (${dep}: ${specStr})`);
        }
      }
    }
    for (const section of ['bundledDependencies', 'bundleDependencies']) {
      if (Array.isArray(pkg[section]) && pkg[section].includes('@apso/crud-request')) {
        errors.push(`${pkgName}/package.json: ${section} references retired package @apso/crud-request`);
      }
    }
    if (pkg.overrides && JSON.stringify(pkg.overrides).includes('@apso/crud-request')) {
      errors.push(`${pkgName}/package.json: overrides references retired package @apso/crud-request`);
    }
  }
}

for (const cfg of [
  'jest.config.js',
  'jest.config.cjs',
  'jest.config.mjs',
  'jest.config.ts',
  'tsconfig.json',
  'tsconfig.build.json',
]) {
  const cfgPath = path.join(pkgDir, cfg);
  if (!fs.existsSync(cfgPath)) continue;
  const text = fs.readFileSync(cfgPath, 'utf8');
  if (text.includes('@apso/crud-request')) {
    errors.push(`${pkgName}/${cfg}: references retired package @apso/crud-request`);
  }
}

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);
const SOURCE_EXT_RE = /\.[cm]?[jt]sx?$/;
const TEST_FILE_RE = /\.(?:spec|test)\.[cm]?[jt]sx?$/;
const TEST_IMPORT_RE =
  /(?:\bfrom\s*|\bimport\s+|\brequire(?:\.resolve)?\s*\(\s*|\bimport\s*\(\s*|\bjest\.mock\s*\(\s*)['"`]@apso\/crud-request(?:\/[^'"`]*)?['"`]/g;

function lineNumberAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

function walk(dir, inTestRoot) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) walk(full, inTestRoot);
      continue;
    }
    if (!entry.isFile() || !SOURCE_EXT_RE.test(entry.name)) continue;
    const rel = path.relative(pkgDir, full).split(path.sep).join('/');
    const text = fs.readFileSync(full, 'utf8');
    const isTestFile = inTestRoot || TEST_FILE_RE.test(entry.name);
    if (isTestFile) {
      TEST_IMPORT_RE.lastIndex = 0;
      let match;
      while ((match = TEST_IMPORT_RE.exec(text)) !== null) {
        const line = lineNumberAt(text, match.index);
        errors.push(`${pkgName}/${rel}:${line}: imports retired package @apso/crud-request`);
      }
    } else {
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].includes('@apso/crud-request')) {
          errors.push(`${pkgName}/${rel}:${i + 1}: references retired package @apso/crud-request`);
        }
      }
    }
  }
}

for (const [sub, isTestRoot] of [
  ['src', false],
  ['test', true],
  ['__tests__', true],
]) {
  const subDir = path.join(pkgDir, sub);
  if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
    walk(subDir, isTestRoot);
  }
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(`::error::${err}`);
  }
  process.exit(1);
}
NODE
}

check_server_imports() { # <pkg-dir> <pkg-name>
  local root="$1" pkg="$2" manifest="$1/package.json" fail=0 bad hits

  # --- 1. manifest: runtime + peer deps must be free of server frameworks -----
  if [ -f "$manifest" ]; then
    # Pass the absolute manifest path as argv; fail CLOSED if node errors.
    bad=$(node - "$manifest" <<'NODE'
const fs = require('fs');
const p = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const names = [...Object.keys(p.dependencies || {}), ...Object.keys(p.peerDependencies || {})];
const bad = names.filter((d) => /^@nestjs\//.test(d) || d === 'typeorm' || d === 'rxjs');
process.stdout.write(bad.join(' '));
NODE
    ) || { echo "::error::$pkg guard could not read $manifest"; return 1; }
    if [ -n "$bad" ]; then
      echo "::error::$pkg must stay client-safe but its package.json declares server deps/peers: $bad"
      echo "Remove them (client-safe packages use none) or move the server code to @apso/crud."
      fail=1
    fi
  fi

  # --- 2. source: no server-framework imports ---------------------------------
  if [ -d "$root/src" ]; then
    hits=$(grep -rnE "from ['\"](@nestjs/[^'\"]+|typeorm|rxjs)['\"]" "$root/src" 2>/dev/null | grep -v '\.spec\.ts:' || true)
    if [ -n "$hits" ]; then
      echo "::error::$pkg must stay client-safe but imports a server framework:"
      echo "$hits"
      echo "Move the NestJS/ORM code to @apso/crud (server) or @apso/crud-core (agnostic)."
      fail=1
    fi
  fi

  return "$fail"
}

pkg="${1:---all}"

if [ "$pkg" = "--all" ]; then
  fail=0
  count=0
  for dir in "$PACKAGES_DIR"/*; do
    [ -d "$dir" ] || continue
    name="$(basename "$dir")"
    count=$((count + 1))
    check_retired_pkg "$dir" "$name" || fail=1
  done
  if [ "$count" -eq 0 ]; then
    echo "::error::no package directories found under $PACKAGES_DIR"
    exit 1
  fi
  if [ "$fail" -ne 0 ]; then exit 1; fi
  echo "no-server-imports: all $count packages clean (no @apso/crud-request references)"
  exit 0
fi

root="$(cd "$PACKAGES_DIR/$pkg" 2>/dev/null && pwd || true)"
if [ -z "$root" ]; then echo "no package dir for $pkg"; exit 0; fi

fail=0
check_server_imports "$root" "$pkg" || fail=1
check_retired_pkg "$root" "$pkg" || fail=1
if [ "$fail" -ne 0 ]; then exit 1; fi
echo "no-server-imports: $pkg clean (source + manifest)"
