#!/usr/bin/env bash
# Offline checks for auto-release.sh's registry version guard (stubbed registry).
set -uo pipefail
S="$(dirname "$0")/auto-release.sh"
fail=0
check() { # <expected> <registry versions> <registry repo> <type> <name> <new> <level>
  local exp="$1" got
  got=$(REGISTRY_VERSIONS="$2" REGISTRY_REPO="$3" bash "$S" guard "${@:4}" 2>/dev/null) || got=FAIL
  if [ "$got" = "$exp" ]; then echo "ok   $exp <- ${*:4}"; else echo "FAIL want $exp got $got <- ${*:4}"; fail=1; fi
}
OLD=git+https://github.com/apsoai/sdk.git
HERE=git+https://github.com/apsoai/apso-packages.git
V=$'1.0.2\n1.1.1\n1.2.1\n1.3.0\n1.3.1'
check 1.4.0 "$V" "$OLD"  npm @apso/sdk 1.4.0 manual  # pinned above registry
check 1.4.0 "$V" "$OLD"  npm @apso/sdk 1.2.0 minor   # tag-derived bump rebased onto 1.3.1
check 1.3.2 "$V" "$OLD"  npm @apso/sdk 1.1.2 patch
check 2.0.0 "$V" "$OLD"  npm @apso/sdk 1.2.0 major
check 1.4.0 "$V" "$OLD"  npm @apso/sdk 1.3.1 minor   # equal, published elsewhere: collision
check 1.3.1 "$V" "$HERE" npm @apso/sdk 1.3.1 minor   # equal, published here: self-heal
check FAIL  "$V" "$OLD"  npm @apso/sdk 1.2.0 manual  # pinned below registry: fail loudly
check FAIL  "$V" "$OLD"  npm @apso/sdk 1.3.1 initial
check 0.1.0 ""   ""      npm @apso/new 0.1.0 initial # never published
check 0.2.0 "0.1.0" ""   pypi apso-domain-events 0.2.0 minor
check 0.1.0 "0.1.0" ""   pypi apso-domain-events 0.1.0 patch # equal on PyPI: self-heal (skip-existing)
check 0.1.0 ""   ""      go x 0.1.0 initial

# pin-siblings: a release requires the sibling versions it was built with.
T=$(mktemp -d)
mkdir -p "$T/crud" "$T/crud-core" "$T/postgrest-request"
echo '{"name":"@apso/crud-core","version":"1.2.0"}' >"$T/crud-core/package.json"
echo '{"name":"@apso/postgrest-request","version":"1.1.4"}' >"$T/postgrest-request/package.json"
echo '{"name":"@apso/crud","version":"1.0.3","dependencies":{"@apso/crud-core":"^1.0.0","@apso/postgrest-request":"^1.0.0","@apso/elsewhere":"^1.0.0","rxjs":"^7.8.1"}}' >"$T/crud/package.json"
bash "$S" pin-siblings "$T/crud"
got=$(node -p 'JSON.stringify(require(process.argv[1]).dependencies)' "$T/crud/package.json")
exp='{"@apso/crud-core":"^1.2.0","@apso/postgrest-request":"^1.1.4","@apso/elsewhere":"^1.0.0","rxjs":"^7.8.1"}'
if [ "$got" = "$exp" ]; then echo "ok   pin-siblings"; else echo "FAIL pin-siblings got $got"; fail=1; fi

# check-order: PKGS lists every workspace dependency before its dependents.
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if (cd "$REPO_ROOT" && bash "$S" check-order); then
  echo "ok   check-order"
else
  echo "FAIL check-order"
  fail=1
fi

# Retired package checks: auto-release.sh and RELEASING.md exclude @apso/crud-request,
# and check-order rejects a release configuration that restores the retired package.
if grep -qE "CRUDREQ|crud-request" "$S"; then
  echo "FAIL auto-release.sh must not list retired CRUDREQ/crud-request"
  fail=1
else
  echo "ok   auto-release.sh excludes retired crud-request"
fi

RESTORED="$T/auto-release-restored.sh"
node -e '
  const fs = require("fs");
  const src = fs.readFileSync(process.argv[1], "utf8");
  const target = "  \"CRUDCORE|typescript/packages/crud-core|ts-crud-core-v|npm|@apso/crud-core\"";
  if (!src.includes(target)) process.exit(2);
  const restored = src.replace(
    target,
    target + "\n  \"CRUDREQ|typescript/packages/crud-request|ts-crud-request-v|npm|@apso/crud-request\""
  );
  fs.writeFileSync(process.argv[2], restored);
' "$S" "$RESTORED"
if (cd "$REPO_ROOT" && bash "$RESTORED" check-order >/dev/null 2>&1); then
  echo "FAIL check-order should reject a release configuration that restores crud-request"
  fail=1
else
  echo "ok   check-order rejects restored retired crud-request"
fi

if grep -Fq "| \`@apso/crud-request\` |" "$REPO_ROOT/RELEASING.md"; then
  echo "FAIL RELEASING.md package table must exclude @apso/crud-request"
  fail=1
elif grep -Fq "\`@apso/crud-core\`, \`@apso/crud-request\`" "$REPO_ROOT/RELEASING.md"; then
  echo "FAIL RELEASING.md Trusted Publisher list must exclude @apso/crud-request"
  fail=1
elif ! grep -Fq "\`@apso/crud-request\` is deprecated on npm and \`@apso/postgrest-request\` replaces it." "$REPO_ROOT/RELEASING.md"; then
  echo "FAIL RELEASING.md must state that @apso/crud-request is deprecated on npm and @apso/postgrest-request replaces it"
  fail=1
else
  echo "ok   RELEASING.md excludes retired crud-request and notes replacement"
fi

# check-deps: gate publishing when a workspace dependency failed or is unpublished.
mkdir -p "$T/fakebin" "$T/dep-check"
cat >"$T/fakebin/npm" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "view" ] && [ "$2" = "@apso/crud-core@^1.2.0" ] && [ "$3" = "version" ]; then
  echo "1.2.0"; exit 0
fi
exit 1
EOF
chmod +x "$T/fakebin/npm"
echo '{"name":"@apso/crud","version":"1.3.0","dependencies":{"@apso/crud-core":"^1.2.0","@apso/crud-typeorm":"^1.3.0"}}' >"$T/dep-check/package.json"

if PATH="$T/fakebin:$PATH" PUBLISHED_NPM_VERSIONS="@apso/crud-typeorm=1.3.0" bash "$S" check-deps "$T/dep-check" CRUD @apso/crud 1.3.0 2>/dev/null; then
  echo "ok   check-deps (published in this run + registry)"
else
  echo "FAIL check-deps should pass when deps are published"
  fail=1
fi

if PATH="$T/fakebin:$PATH" FAILED_NPM_PKGS="@apso/crud-typeorm" PUBLISHED_NPM_VERSIONS="@apso/crud-typeorm=1.3.0" bash "$S" check-deps "$T/dep-check" CRUD @apso/crud 1.3.0 2>/dev/null; then
  echo "FAIL check-deps should fail when a workspace dep failed in this run"
  fail=1
else
  echo "ok   check-deps (blocked by failed sibling)"
fi

if PATH="$T/fakebin:$PATH" PUBLISHED_NPM_VERSIONS="" bash "$S" check-deps "$T/dep-check" CRUD @apso/crud 1.3.0 2>/dev/null; then
  echo "FAIL check-deps should fail when a dep range is not published on npm"
  fail=1
else
  echo "ok   check-deps (blocked by unpublished npm version)"
fi

# End-to-end prepare simulation: if @apso/crud-typeorm publish fails, @apso/crud MUST NOT publish,
# while independent packages (@apso/mcp, @apso/logging) still publish and RELEASE_FAILED=1.
SIM="$T/sim-repo"
mkdir -p "$SIM/typescript/packages/domain-events" \
         "$SIM/typescript/packages/crud-core" \
         "$SIM/typescript/packages/postgrest-request" \
         "$SIM/typescript/packages/crud-typeorm" \
         "$SIM/typescript/packages/crud" \
         "$SIM/typescript/packages/sdk" \
         "$SIM/typescript/packages/schema-tools" \
         "$SIM/typescript/packages/mcp" \
         "$SIM/typescript/packages/logging" \
         "$SIM/python/packages/domain-events" \
         "$SIM/go/domainevents"
cat >"$SIM/typescript/packages/domain-events/package.json" <<'EOF'
{"name":"@apso/domain-events","version":"0.2.0"}
EOF
cat >"$SIM/typescript/packages/crud-core/package.json" <<'EOF'
{"name":"@apso/crud-core","version":"1.2.0"}
EOF
cat >"$SIM/typescript/packages/postgrest-request/package.json" <<'EOF'
{"name":"@apso/postgrest-request","version":"1.1.0","dependencies":{"@apso/crud-core":"^1.2.0"}}
EOF
cat >"$SIM/typescript/packages/crud-typeorm/package.json" <<'EOF'
{"name":"@apso/crud-typeorm","version":"1.2.1","dependencies":{"@apso/crud-core":"^1.2.0"}}
EOF
cat >"$SIM/typescript/packages/crud/package.json" <<'EOF'
{"name":"@apso/crud","version":"1.2.0","dependencies":{"@apso/crud-core":"^1.2.0","@apso/crud-typeorm":"^1.2.1","@apso/postgrest-request":"^1.1.0"}}
EOF
cat >"$SIM/typescript/packages/sdk/package.json" <<'EOF'
{"name":"@apso/sdk","version":"2.0.0"}
EOF
cat >"$SIM/typescript/packages/schema-tools/package.json" <<'EOF'
{"name":"@apso/schema-tools","version":"0.2.3"}
EOF
cat >"$SIM/typescript/packages/mcp/package.json" <<'EOF'
{"name":"@apso/mcp","version":"0.3.0"}
EOF
cat >"$SIM/typescript/packages/logging/package.json" <<'EOF'
{"name":"@apso/logging","version":"0.1.0"}
EOF
printf '[project]\nversion = "0.1.0"\n' >"$SIM/python/packages/domain-events/pyproject.toml"
touch "$SIM/go/domainevents/go.mod"

(
  cd "$SIM"
  git init -q
  git config user.name test
  git config user.email test@example.com
  git add -A
  git commit -qm "chore: initial"
  git tag ts-domain-events-v0.2.0
  git tag ts-crud-core-v1.2.0
  git tag ts-postgrest-request-v1.1.0
  git tag ts-crud-typeorm-v1.2.1
  git tag ts-crud-v1.2.0
  git tag ts-sdk-v2.0.0
  git tag ts-schema-tools-v0.2.3
  git tag ts-mcp-v0.3.0
  git tag ts-logging-v0.1.0
  git tag py-domain-events-v0.1.0
  git tag go/domainevents/v0.1.0
  cat >typescript/packages/crud-typeorm/package.json <<'EOF'
{"name":"@apso/crud-typeorm","version":"1.3.0","dependencies":{"@apso/crud-core":"^1.2.0"}}
EOF
  cat >typescript/packages/crud/package.json <<'EOF'
{"name":"@apso/crud","version":"1.3.0","dependencies":{"@apso/crud-core":"^1.2.0","@apso/crud-typeorm":"^1.3.0","@apso/postgrest-request":"^1.1.0"}}
EOF
  cat >typescript/packages/mcp/package.json <<'EOF'
{"name":"@apso/mcp","version":"0.4.0"}
EOF
  cat >typescript/packages/logging/package.json <<'EOF'
{"name":"@apso/logging","version":"0.2.0"}
EOF
  git add -A
  git commit -qm "feat(nestjs): widen peer ranges"
)

PUB_LOG="$T/published.log"
GH_ENV="$T/github.env"
: >"$PUB_LOG"
: >"$GH_ENV"

mkdir -p "$T/simbin"
cat >"$T/simbin/npm" <<EOF
#!/usr/bin/env bash
case "\$1" in
  ci|run|test) exit 0 ;;
  version) exit 0 ;;
  view)
    if [ "\$3" = "versions" ]; then
      case "\$2" in
        @apso/crud-typeorm) echo '["1.2.1"]'; exit 0 ;;
        @apso/crud) echo '["1.2.0"]'; exit 0 ;;
        @apso/mcp) echo '["0.3.0"]'; exit 0 ;;
        @apso/logging) echo '["0.1.0"]'; exit 0 ;;
        *) echo '["1.0.0"]'; exit 0 ;;
      esac
    fi
    if [ "\$3" = "version" ]; then
      case "\$2" in
        @apso/crud-core@^1.2.0|@apso/postgrest-request@^1.1.0)
          echo "1.0.0"; exit 0 ;;
        *) exit 1 ;;
      esac
    fi
    exit 1 ;;
  publish)
    pkg=\$(node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));console.log(p.name+"@"+p.version)')
    echo "ATTEMPT:\$pkg" >>"$PUB_LOG"
    if [ "\$pkg" = "@apso/crud-typeorm@1.3.0" ]; then
      echo "simulated publish failure for \$pkg" >&2
      exit 1
    fi
    echo "PUBLISHED:\$pkg" >>"$PUB_LOG"
    exit 0 ;;
esac
exit 0
EOF
chmod +x "$T/simbin/npm"

(cd "$SIM" && PATH="$T/simbin:$PATH" GITHUB_ENV="$GH_ENV" bash "$REPO_ROOT/.github/scripts/auto-release.sh" prepare >/dev/null 2>&1)

sim_ok=1
grep -Fqx "ATTEMPT:@apso/crud-typeorm@1.3.0" "$PUB_LOG" || { echo "FAIL sim: crud-typeorm publish not attempted"; sim_ok=0; }
if grep -Fq "@apso/crud@" "$PUB_LOG"; then
  echo "FAIL sim: @apso/crud was published despite @apso/crud-typeorm failure!"
  sim_ok=0
fi
grep -Fqx "PUBLISHED:@apso/mcp@0.4.0" "$PUB_LOG" || { echo "FAIL sim: @apso/mcp should still publish"; sim_ok=0; }
grep -Fqx "PUBLISHED:@apso/logging@0.2.0" "$PUB_LOG" || { echo "FAIL sim: @apso/logging should still publish"; sim_ok=0; }
grep -Fqx "CRUDTORM_RELEASE=false" "$GH_ENV" || { echo "FAIL sim: CRUDTORM_RELEASE should be false"; sim_ok=0; }
grep -Fqx "CRUD_RELEASE=false" "$GH_ENV" || { echo "FAIL sim: CRUD_RELEASE should be false"; sim_ok=0; }
grep -Fqx "MCP_RELEASE=true" "$GH_ENV" || { echo "FAIL sim: MCP_RELEASE should be true"; sim_ok=0; }
grep -Fqx "LOGGING_RELEASE=true" "$GH_ENV" || { echo "FAIL sim: LOGGING_RELEASE should be true"; sim_ok=0; }
grep -Fqx "RELEASE_FAILED=1" "$GH_ENV" || { echo "FAIL sim: RELEASE_FAILED should be 1"; sim_ok=0; }

if [ "$sim_ok" = 1 ]; then
  echo "ok   prepare failure-gating simulation (failed crud-typeorm blocks crud, independent pkgs still ship)"
else
  echo "PUB_LOG:"
  cat "$PUB_LOG"
  echo "GH_ENV:"
  cat "$GH_ENV"
  fail=1
fi

# Happy-path simulation: when @apso/crud-typeorm@1.3.0 succeeds, @apso/crud@1.3.0 publishes immediately after it.
: >"$PUB_LOG"
: >"$GH_ENV"
cat >"$T/simbin/npm" <<EOF
#!/usr/bin/env bash
case "\$1" in
  ci|run|test|version) exit 0 ;;
  view)
    if [ "\$3" = "versions" ]; then
      case "\$2" in
        @apso/crud-typeorm) echo '["1.2.1"]'; exit 0 ;;
        @apso/crud) echo '["1.2.0"]'; exit 0 ;;
        @apso/mcp) echo '["0.3.0"]'; exit 0 ;;
        @apso/logging) echo '["0.1.0"]'; exit 0 ;;
        *) echo '["1.0.0"]'; exit 0 ;;
      esac
    fi
    if [ "\$3" = "version" ]; then
      case "\$2" in
        @apso/crud-core@^1.2.0|@apso/postgrest-request@^1.1.0)
          echo "1.0.0"; exit 0 ;;
        *) exit 1 ;;
      esac
    fi
    exit 1 ;;
  publish)
    pkg=\$(node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));console.log(p.name+"@"+p.version)')
    echo "PUBLISHED:\$pkg" >>"$PUB_LOG"
    exit 0 ;;
esac
exit 0
EOF
chmod +x "$T/simbin/npm"

(cd "$SIM" && PATH="$T/simbin:$PATH" GITHUB_ENV="$GH_ENV" bash "$REPO_ROOT/.github/scripts/auto-release.sh" prepare >/dev/null 2>&1)

happy_ok=1
exp_pub=$'PUBLISHED:@apso/crud-typeorm@1.3.0\nPUBLISHED:@apso/crud@1.3.0\nPUBLISHED:@apso/mcp@0.4.0\nPUBLISHED:@apso/logging@0.2.0'
got_pub=$(cat "$PUB_LOG")
if [ "$got_pub" != "$exp_pub" ]; then
  echo "FAIL happy sim order mismatch:"
  echo "$got_pub"
  happy_ok=0
fi
grep -Fqx "CRUDTORM_RELEASE=true" "$GH_ENV" || { echo "FAIL happy sim: CRUDTORM_RELEASE"; happy_ok=0; }
grep -Fqx "CRUD_RELEASE=true" "$GH_ENV" || { echo "FAIL happy sim: CRUD_RELEASE"; happy_ok=0; }
grep -Fqx "RELEASE_FAILED=0" "$GH_ENV" || { echo "FAIL happy sim: RELEASE_FAILED"; happy_ok=0; }
if [ "$happy_ok" = 1 ]; then
  echo "ok   prepare happy-path simulation (crud-typeorm publishes before crud, all ship)"
else
  fail=1
fi

rm -rf "$T"
exit $fail
