#!/bin/sh
# Install tiller on a docker host with nothing prepared, the way docs/install-docker.md says, then
# check it with `tiller doctor`, `tiller audit` and the dashboard. No secrets: the model key and the
# GitHub token are not configured, so their checks may fail or warn; every other check must be ok.
# The audit starts the model gateway, the registry proxy and the three kinds of sandbox; it gets a
# placeholder key, so only the probe that needs a real one (model_api) may fail.
#   TILLER_VERSION  release to install (0.1.1 or v0.1.1); empty = the latest
#   TILLER_BUILD=1  this checkout's deploy/ with the images built here, instead of a release
#   TILLER_FILES    a dir that holds a release's install.sh and compose.yaml, used in place of the
#                   published ones (a release checks itself before it is published); needs TILLER_VERSION
#   TILLER_PORT     port of the dashboard on the host (default 4317)
# Runs in CI (.github/workflows/install.yml); locally against any docker context:
#   DOCKER_CONTEXT=colima-tiller-clean .github/scripts/install-check.sh
set -eu

repo=$(cd "$(dirname "$0")/../.." && pwd)
port=${TILLER_PORT:-4317}

if [ "${TILLER_BUILD:-}" = 1 ]; then
  dir=$repo/deploy
  echo "== install from this checkout"
else
  dir=$(mktemp -d)
  version=${TILLER_VERSION:-}
  version=${version#v}
  if [ -n "$version" ]; then
    base=https://github.com/TT-Labs/codetiller/releases/download/v$version
    export TILLER_VERSION=$version
  else
    base=https://github.com/TT-Labs/codetiller/releases/latest/download
    unset TILLER_VERSION
  fi
  if [ -n "${TILLER_FILES:-}" ]; then
    [ -n "$version" ] || { echo "TILLER_FILES needs TILLER_VERSION" >&2; exit 1; }
    echo "== install $version with the files in $TILLER_FILES"
    cp "$TILLER_FILES/install.sh" "$TILLER_FILES/compose.yaml" "$dir/"
  else
    echo "== install from $base"
    # as the docs say: the two release files, then sh install.sh
    (cd "$dir" && curl -fsSLO "$base/install.sh" && curl -fsSLO "$base/compose.yaml")
  fi
fi

started=$(date +%s)
TILLER_PORT=$port sh "$dir/install.sh"
echo "== install took $(($(date +%s) - started)) s"

compose() { docker compose -f "$dir/compose.yaml" "$@"; }
out=$(mktemp)
trap 'rm -f "$out"' EXIT

echo "== tiller doctor"
# exit 1 is expected: no model key on a runner without secrets
compose exec -T tiller tiller doctor >"$out" 2>&1 || true
cat "$out"

failed=0
for check in docker git 'sandbox image' workspaces database; do
  grep -Eq "^ok +$check " "$out" || { echo "not ok: $check" >&2; failed=1; }
done
others=$(grep -E '^FAIL' "$out" | grep -Ev '^FAIL +model key ' || true)
[ -z "$others" ] || { echo "failed checks other than the model key:" >&2; echo "$others" >&2; failed=1; }

echo "== tiller audit"
# exit 1 is expected: model_api reaches the model API with a placeholder key and gets no 200
compose exec -T -e ANTHROPIC_API_KEY=sk-ant-placeholder tiller tiller audit >"$out" 2>&1 || true
cat "$out"

# probe lines: "  <status> <probe> <observed> <want>"
probes=$(grep -E '^  (ok|open|FAIL) +[a-z_]+ ' "$out" || true)
for container in agent 'deps install' verification; do
  grep -q "^$container container\$" "$out" || { echo "no probes of the $container container" >&2; failed=1; }
done
echo "$probes" | grep -Eq '^  ok +api_no_token ' || { echo "not ok: api_no_token" >&2; failed=1; }
others=$(echo "$probes" | grep -E '^  FAIL ' | grep -Ev '^  FAIL +model_api ' || true)
[ -z "$others" ] || { echo "failed probes other than model_api (needs a real key):" >&2; echo "$others" >&2; failed=1; }

echo "== dashboard"
if curl -fsS "http://127.0.0.1:$port/" | grep -q 'assets/'; then
  echo "answers at http://127.0.0.1:$port"
else
  echo "the dashboard does not answer at http://127.0.0.1:$port" >&2
  failed=1
fi

if [ "$failed" = 1 ]; then
  compose logs --tail 100 tiller >&2 || true
  exit 1
fi
echo "== installed and ready, apart from the secrets"
