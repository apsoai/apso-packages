#!/usr/bin/env bash
#
# Path-detected, per-package auto-release for the polyglot monorepo.
# Mirrors the CLI's push-to-main automation, independently per package.
#
#   prepare   detect, version-bump, build/test, publish npm, build PyPI dist, validate Go
#   finalize  commit bumps, push tags, create GitHub releases (only for succeeded pkgs)
#
# Design notes:
#  - NOT `set -e`: each package is isolated so one failure can't block the others.
#    A per-package failure sets RELEASE_FAILED=true (a final workflow step fails the job).
#  - IDEMPOTENT: publishing is skipped when that version already exists (npm view /
#    PyPI skip-existing / existing tag), so partial runs self-heal on re-run.
#  - REGISTRY GUARD: never release a version at or below the highest one already on
#    npm/PyPI (see guard_version). Tags alone are not trusted as the baseline.
#  - npm publishes via Trusted Publishing (GitHub OIDC), no NPM_TOKEN.
#  - State passes between phases via $GITHUB_ENV (<PKG>_RELEASE / _VERSION / _PREFIX).
set -uo pipefail

PHASE="${1:?usage: auto-release.sh prepare|finalize}"

# id | path | tag-prefix | type | registry name (npm / PyPI)
# npm entries are ordered by dependency: crud-core before crud-typeorm and
# postgrest-request, which come before crud (matters for a coherent first release).
# Publish TypeORM operator support before the PostgREST parser uses it.
PKGS=(
  "TS|typescript/packages/domain-events|ts-domain-events-v|npm|@apso/domain-events"
  "CRUDCORE|typescript/packages/crud-core|ts-crud-core-v|npm|@apso/crud-core"
  "CRUDTORM|typescript/packages/crud-typeorm|ts-crud-typeorm-v|npm|@apso/crud-typeorm"
  "PGREQ|typescript/packages/postgrest-request|ts-postgrest-request-v|npm|@apso/postgrest-request"
  "CRUD|typescript/packages/crud|ts-crud-v|npm|@apso/crud"
  "SDK|typescript/packages/sdk|ts-sdk-v|npm|@apso/sdk"
  "SCHEMATOOLS|typescript/packages/schema-tools|ts-schema-tools-v|npm|@apso/schema-tools"
  "MCP|typescript/packages/mcp|ts-mcp-v|npm|@apso/mcp"
  "LOGGING|typescript/packages/logging|ts-logging-v|npm|@apso/logging"
  "PY|python/packages/domain-events|py-domain-events-v|pypi|apso-domain-events"
  "GO|go/domainevents|go/domainevents/v|go|"
)
ALL_IDS="TS CRUDCORE CRUDTORM PGREQ CRUD SDK SCHEMATOOLS MCP LOGGING PY GO"

bump_semver() { # <x.y.z> <major|minor|patch>
  local IFS=.; read -r MA MI PA <<<"$1"
  case "$2" in
    major) echo "$((MA+1)).0.0";;
    minor) echo "$MA.$((MI+1)).0";;
    *)     echo "$MA.$MI.$((PA+1))";;
  esac
}
detect_level() { # <range> <path>
  local msgs; msgs=$(git log $1 --format=%B -- "$2" 2>/dev/null || true)
  if grep -qiE 'BREAKING CHANGE|^[a-z]+(\([^)]*\))?!:' <<<"$msgs"; then echo major
  elif grep -qiE '^feat(\([^)]*\))?:' <<<"$msgs"; then echo minor
  else echo patch; fi
}
last_tag() { git tag --list "$1*" --sort=-v:refname | head -1; }
manifest_version() {
  case "$1" in
    npm)  node -p "require('./$2/package.json').version";;
    pypi) python3 -c "import tomllib;print(tomllib.load(open('$2/pyproject.toml','rb'))['project']['version'])";;
    go)   echo "";;
  esac
}
set_state() { echo "$1=$2" >>"$GITHUB_ENV"; }

# Highest stable version on the registry ("" when the package was never published).
# Fails (non-zero) when the registry can't be read, so the guard never passes blind.
# REGISTRY_VERSIONS (newline-separated) replaces the lookup, for tests.
registry_max() { # <type> <name>
  local out code
  if [ -n "${REGISTRY_VERSIONS+x}" ]; then out="$REGISTRY_VERSIONS"
  else
    case "$1" in
      npm)
        if ! out=$(npm view "$2" versions --json 2>&1); then
          grep -q E404 <<<"$out" || return 1; out=""
        else
          out=$(node -e 'const v=JSON.parse(process.argv[1]);console.log([].concat(v).join("\n"))' "$out") || return 1
        fi;;
      pypi)
        out=$(curl -sS -w '\n%{http_code}' "https://pypi.org/pypi/$2/json") || return 1
        code=$(tail -1 <<<"$out")
        case "$code" in
          404) out="";;
          200) out=$(sed '$d' <<<"$out" | python3 -c 'import sys,json;print("\n".join(json.load(sys.stdin)["releases"]))') || return 1;;
          *) return 1;;
        esac;;
      *) out="";;
    esac
  fi
  grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' <<<"$out" | sort -V | tail -1
  return 0
}
# Was <name>@<version> published from this repo? (self-heal vs. collision with a
# version published elsewhere, e.g. @apso/sdk 1.3.1 from the old apsoai/sdk repo).
# REGISTRY_REPO replaces the lookup, for tests.
published_here() { # <type> <name> <version>
  [ "$1" = npm ] || return 0 # PyPI project has only ever been published from here
  local url="${REGISTRY_REPO-$(npm view "$2@$3" repository.url 2>/dev/null)}"
  grep -q 'apsoai/apso-packages' <<<"$url"
}
# Echo the version to release: <new> if it is above everything on the registry,
# else re-bump from the registry max (commit-derived bumps), else fail loudly
# (hand-pinned/initial versions). Equal to the registry max is allowed only when
# that version came from this repo (a partial earlier run; publish then skips).
guard_version() { # <type> <name> <new> <level>
  local type="$1" name="$2" new="$3" level="$4" max
  [ "$type" = go ] && { echo "$new"; return 0; } # Go: tags ARE the registry
  max=$(registry_max "$type" "$name") || { echo "::error::[$name] cannot read versions from $type" >&2; return 1; }
  if [ -z "$max" ] || { [ "$new" != "$max" ] && [ "$(printf '%s\n%s\n' "$max" "$new" | sort -V | tail -1)" = "$new" ]; }; then
    echo "$new"; return 0
  fi
  if [ "$new" = "$max" ] && published_here "$type" "$name" "$new"; then
    echo "$new"; return 0
  fi
  case "$level" in
    major|minor|patch)
      echo "[$name] $new is not above registry max $max; releasing from $max instead" >&2
      bump_semver "$max" "$level";;
    *)
      echo "::error::[$name] version $new ($level) is not above registry max $max; bump the manifest" >&2
      return 1;;
  esac
}

# Set every dependency on a package of this workspace to ^<that package's version>,
# so a release requires the sibling versions it was built and tested with. `npm
# version` bumps only the package's own version; without this, @apso/crud kept
# "^1.0.0" on its siblings and an old lockfile kept an old parser under a new crud.
# Siblings come earlier in PKGS, so their manifests already hold this run's versions.
pin_siblings() { # <package dir>
  ( cd "$1" && node -e '
    const fs = require("fs");
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    for (const dep of Object.keys(pkg.dependencies || {})) {
      const sibling = "../" + dep.replace(/^@apso\//, "") + "/package.json";
      if (!dep.startsWith("@apso/") || !fs.existsSync(sibling)) continue;
      pkg.dependencies[dep] = "^" + JSON.parse(fs.readFileSync(sibling, "utf8")).version;
    }
    fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
  ' )
}

# Track npm publish outcomes within a single prepare() run (newline-separated,
# bash 3.2+ compatible so local macOS tests match Linux CI).
FAILED_NPM_PKGS="${FAILED_NPM_PKGS:-}"
PUBLISHED_NPM_VERSIONS="${PUBLISHED_NPM_VERSIONS:-}"

record_failed_npm() { # <npm-name>
  [ -n "$1" ] || return 0
  if [ -z "$FAILED_NPM_PKGS" ]; then FAILED_NPM_PKGS="$1"
  elif ! grep -Fqx "$1" <<<"$FAILED_NPM_PKGS"; then FAILED_NPM_PKGS="${FAILED_NPM_PKGS}"$'\n'"$1"; fi
}
record_published_npm() { # <npm-name> <version>
  [ -n "$1" ] && [ -n "$2" ] || return 0
  if [ -z "$PUBLISHED_NPM_VERSIONS" ]; then PUBLISHED_NPM_VERSIONS="$1=$2"
  else PUBLISHED_NPM_VERSIONS="${PUBLISHED_NPM_VERSIONS}"$'\n'"$1=$2"; fi
}

# Verify PKGS lists every workspace npm package after all workspace @apso/*
# packages it depends on, so dependencies always build and publish first.
verify_pkg_order() {
  local all_names="" seen="" entry ID PATH_ PREFIX TYPE NPM_NAME dep
  for entry in "${PKGS[@]}"; do
    IFS='|' read -r ID PATH_ PREFIX TYPE NPM_NAME <<<"$entry"
    [ "$TYPE" = npm ] || continue
    all_names="${all_names}${NPM_NAME}"$'\n'
  done
  for entry in "${PKGS[@]}"; do
    IFS='|' read -r ID PATH_ PREFIX TYPE NPM_NAME <<<"$entry"
    [ "$TYPE" = npm ] || continue
    if [ ! -f "$PATH_/package.json" ]; then
      echo "::error::PKGS entry $NPM_NAME ($ID) is missing $PATH_/package.json" >&2
      return 1
    fi
    while IFS= read -r dep; do
      [ -n "$dep" ] || continue
      if grep -Fqx "$dep" <<<"$all_names" && ! grep -Fqx "$dep" <<<"$seen"; then
        echo "::error::PKGS order violation: $NPM_NAME depends on $dep, which does not appear earlier in PKGS" >&2
        return 1
      fi
    done < <(node -e '
      const fs = require("fs");
      const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      for (const dep of Object.keys(pkg.dependencies || {})) {
        if (dep.startsWith("@apso/")) console.log(dep);
      }
    ' "$PATH_/package.json")
    seen="${seen}${NPM_NAME}"$'\n'
  done
}

# Return 0 if exact semver <version> satisfies <range> (exact, ^, ~, or semver).
semver_satisfies() { # <version> <range>
  node -e '
    const [ver, range] = process.argv.slice(1);
    const parse = (s) => {
      const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(s.trim());
      return m ? m.slice(1).map(Number) : null;
    };
    const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    const v = parse(ver);
    if (!v) process.exit(1);
    const r = range.trim();
    if (parse(r)) process.exit(cmp(v, parse(r)) === 0 ? 0 : 1);
    if (r.startsWith("^") && parse(r.slice(1))) {
      const b = parse(r.slice(1));
      const upper = b[0] > 0 ? [b[0] + 1, 0, 0] : b[1] > 0 ? [0, b[1] + 1, 0] : [0, 0, b[2] + 1];
      process.exit(cmp(v, b) >= 0 && cmp(v, upper) < 0 ? 0 : 1);
    }
    if (r.startsWith("~") && parse(r.slice(1))) {
      const b = parse(r.slice(1));
      const upper = [b[0], b[1] + 1, 0];
      process.exit(cmp(v, b) >= 0 && cmp(v, upper) < 0 ? 0 : 1);
    }
    try {
      const semver = require("./typescript/node_modules/semver");
      process.exit(semver.satisfies(ver, r) ? 0 : 1);
    } catch {
      process.exit(1);
    }
  ' "$1" "$2"
}

# Fail fast if any @apso/* dependency in <path>/package.json failed earlier in this run.
check_failed_deps() { # <path> <id> <name> <version>
  local path="$1" id="$2" name="$3" v="$4" dep
  [ -n "$FAILED_NPM_PKGS" ] || return 0
  while IFS= read -r dep; do
    [ -n "$dep" ] || continue
    if grep -Fqx "$dep" <<<"$FAILED_NPM_PKGS"; then
      echo "::error::[$id] skipping publish of $name@$v: workspace dependency $dep failed earlier in this run" >&2
      return 1
    fi
  done < <(node -e '
    const fs = require("fs");
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    for (const dep of Object.keys(pkg.dependencies || {})) {
      if (dep.startsWith("@apso/")) console.log(dep);
    }
  ' "$path/package.json")
}

# Verify every @apso/* dependency declared in <path>/package.json did not fail
# in this run AND resolves to a published version (either published/verified in
# this run or already available on npm).
check_ts_deps() { # <path> <id> <name> <version>
  local path="$1" id="$2" name="$3" v="$4" dep range pub_ver matched p_name p_ver
  check_failed_deps "$path" "$id" "$name" "$v" || return 1
  while IFS='|' read -r dep range; do
    [ -n "$dep" ] || continue
    matched=0
    if [ -n "$PUBLISHED_NPM_VERSIONS" ]; then
      while IFS='=' read -r p_name p_ver; do
        if [ "$p_name" = "$dep" ] && semver_satisfies "$p_ver" "$range"; then
          matched=1; break
        fi
      done <<<"$PUBLISHED_NPM_VERSIONS"
    fi
    if [ "$matched" = 0 ]; then
      pub_ver=$(npm view "$dep@$range" version 2>/dev/null || true)
      [ -n "$pub_ver" ] && matched=1
    fi
    if [ "$matched" = 0 ]; then
      echo "::error::[$id] skipping publish of $name@$v: dependency $dep@$range is not published on npm" >&2
      return 1
    fi
  done < <(node -e '
    const fs = require("fs");
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    for (const [dep, range] of Object.entries(pkg.dependencies || {})) {
      if (dep.startsWith("@apso/")) console.log(dep + "|" + range);
    }
  ' "$path/package.json")
}

# --- per-package publish (return non-zero on failure) ---------------------------
# Publish <path> with Trusted Publishing (OIDC). Blank NODE_AUTH_TOKEN and an empty
# userconfig so no token placeholder from setup-node can shadow OIDC (that produced
# E404 in apsoai/cli). npm's output goes to stderr. On ENEEDAUTH, print one ::error::
# line that names the missing npm Trusted Publisher. Returns npm's exit status.
npm_publish() { # <path> <npm-name> <id> <version>
  local path="$1" name="$2" id="$3" v="$4" npmrc out status
  npmrc=$(mktemp) || return 1
  out=$(mktemp) || { rm -f "$npmrc"; return 1; }
  ( cd "$path" && NODE_AUTH_TOKEN='' NPM_CONFIG_USERCONFIG="$npmrc" npm publish --access public ) >"$out" 2>&1
  status=$?
  cat "$out" >&2
  if [ "$status" -ne 0 ] && grep -q ENEEDAUTH "$out"; then
    echo "::error::[$id] npm publish of $name@$v failed with ENEEDAUTH: add the npm Trusted Publisher for $name on npmjs.com (Settings > Trusted Publisher > GitHub Actions: organization apsoai, repository apso-packages, workflow auto-release.yml, no environment, npm publish allowed). See RELEASING.md." >&2
  fi
  rm -f "$npmrc" "$out"
  return "$status"
}
do_ts() { # <version> <path> <npm-name> <id>
  local v="$1" path="$2" name="$3" id="$4"
  # Never publish a dependent when a workspace dependency failed earlier in this run.
  check_failed_deps "$path" "$id" "$name" "$v" || return 1
  # Deps are built once, in dependency order, by prebuild_ts() before the loop —
  # so a package that depends on a *skipped* (unchanged) package still resolves
  # its types. Here we only re-verify this package and publish it.
  ( cd typescript && npm test -w "$name" ) || return 1
  local pkg_backup; pkg_backup=$(mktemp)
  cp "$path/package.json" "$pkg_backup"
  if ! pin_siblings "$path"; then # before npm version, which also rewrites the lockfile
    cp "$pkg_backup" "$path/package.json"; rm -f "$pkg_backup"; return 1
  fi
  if ! check_ts_deps "$path" "$id" "$name" "$v"; then
    cp "$pkg_backup" "$path/package.json"; rm -f "$pkg_backup"; return 1
  fi
  if ! ( cd "$path" && npm version "$v" --no-git-tag-version --allow-same-version ); then
    cp "$pkg_backup" "$path/package.json"; rm -f "$pkg_backup"; return 1
  fi
  if npm view "$name@$v" version >/dev/null 2>&1; then
    echo "[$id] $name@$v already on npm — skip publish"
  else
    if ! npm_publish "$path" "$name" "$id" "$v"; then
      cp "$pkg_backup" "$path/package.json"; rm -f "$pkg_backup"
      return 1
    fi
  fi
  rm -f "$pkg_backup"
}
do_py() { # <version>  (build only; the PyPI OIDC action publishes, with skip-existing)
  local v="$1" path=python/packages/domain-events
  python3 - "$path/pyproject.toml" "$v" <<'PY' || return 1
import re,sys
p,new=sys.argv[1],sys.argv[2]
s=open(p).read()
s=re.sub(r'(?m)^(version\s*=\s*)"[^"]*"', rf'\1"{new}"', s, count=1)
open(p,"w").write(s)
PY
  ( cd "$path" && python3 -m pip install --quiet --upgrade build && python3 -m build ) || return 1
}
do_go() { # validate; resolves deps + writes go.sum (committed in finalize)
  ( cd go/domainevents \
      && go get github.com/aws/aws-sdk-go-v2@latest \
                github.com/aws/aws-sdk-go-v2/config@latest \
                github.com/aws/aws-sdk-go-v2/service/sqs@latest \
                github.com/aws/aws-sdk-go-v2/service/eventbridge@latest \
                github.com/segmentio/kafka-go@latest \
                gorm.io/gorm@latest gorm.io/datatypes@latest \
                github.com/google/uuid@latest github.com/glebarez/sqlite@latest \
      && go mod tidy && go build ./... && go test ./... ) || return 1
}

# Build every TS package once, in dependency order, so each package's dist/
# (and thus its published types) exists before any dependent builds or publishes.
# The root `workspaces` array is NOT dependency-ordered, so `--workspaces` would
# build `crud` before `crud-core`; we build explicitly in the PKGS order instead.
# Without this, a changed package (e.g. crud) failed to resolve an unchanged,
# therefore-unbuilt dependency (crud-core) with TS2307 and aborted the release.
prebuild_ts() {
  ( cd typescript && npm ci ) || return 1
  local entry ID PATH_ PREFIX TYPE NPM_NAME
  for entry in "${PKGS[@]}"; do
    IFS='|' read -r ID PATH_ PREFIX TYPE NPM_NAME <<<"$entry"
    [ "$TYPE" = npm ] || continue
    ( cd typescript && npm run build -w "$NPM_NAME" ) || { echo "prebuild $NPM_NAME failed"; return 1; }
  done
}

prepare() {
  local failed=0
  verify_pkg_order || { echo "::error::PKGS dependency order invalid — aborting release"; set_state RELEASE_FAILED 1; exit 1; }
  prebuild_ts || { echo "::error::TS prebuild failed — aborting release"; set_state RELEASE_FAILED 1; exit 1; }
  for entry in "${PKGS[@]}"; do
    IFS='|' read -r ID PATH_ PREFIX TYPE NPM_NAME <<<"$entry"
    local tag; tag=$(last_tag "$PREFIX")

    if [ -n "$tag" ] && git diff --quiet "$tag" HEAD -- "$PATH_"; then
      echo "[$ID] no changes since $tag — skip"; set_state "${ID}_RELEASE" false; continue
    fi

    local level new
    if [ -z "$tag" ]; then
      level=initial
      if [ "$TYPE" = go ]; then new=0.1.0; else new=$(manifest_version "$TYPE" "$PATH_"); fi
    else
      local tagver mver
      tagver="${tag#"$PREFIX"}"
      mver=$([ "$TYPE" = go ] && echo "" || manifest_version "$TYPE" "$PATH_")
      if [ "$TYPE" != go ] && [ -n "$mver" ] && [ "$mver" != "$tagver" ] \
         && [ "$(printf '%s\n%s\n' "$tagver" "$mver" | sort -V | tail -1)" = "$mver" ]; then
        # The manifest version was bumped by hand ABOVE the last tag — honor it
        # verbatim instead of deriving from commit messages. Lets a release
        # pin an exact version (e.g. 1.0.1) regardless of feat/fix commit mix.
        level="manual"; new="$mver"
      else
        level=$(detect_level "$tag..HEAD" "$PATH_")
        if [ "$TYPE" = go ]; then new=$(bump_semver "$tagver" "$level")
        else new=$(bump_semver "$mver" "$level"); fi
      fi
    fi
    local ok=1
    new=$(guard_version "$TYPE" "$NPM_NAME" "$new" "$level") || ok=0
    if [ "$ok" = 0 ]; then
      echo "::error::[$ID] release prep failed"; failed=1; set_state "${ID}_RELEASE" false
      [ "$TYPE" = npm ] && record_failed_npm "$NPM_NAME"
      continue
    fi
    echo "[$ID] releasing $new (bump: $level)"

    case "$TYPE" in
      npm)  do_ts  "$new" "$PATH_" "$NPM_NAME" "$ID" || ok=0;;
      pypi) do_py  "$new" || ok=0;;
      go)   do_go         || ok=0;;
    esac

    if [ "$ok" = 1 ]; then
      set_state "${ID}_RELEASE" true
      set_state "${ID}_VERSION" "$new"
      set_state "${ID}_PREFIX" "$PREFIX"
      [ "$TYPE" = npm ] && record_published_npm "$NPM_NAME" "$new"
    else
      echo "::error::[$ID] release prep failed"; failed=1; set_state "${ID}_RELEASE" false
      [ "$TYPE" = npm ] && record_failed_npm "$NPM_NAME"
    fi
  done
  set_state RELEASE_FAILED "$failed"
}

finalize() {
  git config user.name "apso-release[bot]"
  git config user.email "github-actions[bot]@users.noreply.github.com"

  git add -A
  if ! git diff --cached --quiet; then
    local bumped=""
    for ID in $ALL_IDS; do
      local r="${ID}_RELEASE" v="${ID}_VERSION"
      [ "${!r:-false}" = true ] && bumped="$bumped $ID@${!v:-}"
    done
    git commit -m "chore(release):$bumped [skip ci]"
    git push origin "HEAD:${GITHUB_REF_NAME}"
  fi

  for ID in $ALL_IDS; do
    local r="${ID}_RELEASE"; [ "${!r:-false}" = true ] || continue
    local v="${ID}_VERSION" p="${ID}_PREFIX"; local tag="${!p}${!v}"
    if git ls-remote --tags origin | grep -q "refs/tags/${tag}$"; then
      echo "[$ID] tag $tag already exists — skip"; continue
    fi
    git tag -a "$tag" -m "$tag" && git push origin "$tag"
    gh release create "$tag" --title "$tag" --generate-notes || echo "release create failed for $tag (continuing)"
  done
}

case "$PHASE" in
  prepare) prepare;;
  guard) shift; guard_version "$@";; # dry run: guard <type> <name> <version> <level>
  pin-siblings) shift; pin_siblings "$@";; # pin-siblings <package dir>
  check-order) verify_pkg_order;;
  check-deps) shift; check_ts_deps "$@";; # check-deps <path> <id> <name> <version>
  publish-npm) shift; npm_publish "$@";; # publish-npm <path> <npm-name> <id> <version>
  finalize) finalize;;
  *) echo "unknown phase: $PHASE" >&2; exit 1;;
esac
