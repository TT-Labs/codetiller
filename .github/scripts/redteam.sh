#!/bin/sh
# The red-team suite (issue #345): install tiller from this checkout on a docker host, then play a
# hostile agent from inside a real sandbox against the real gateway and registry containers. The
# gateway must keep answering after every crafted request. No secrets: the gateway gets a
# placeholder key, so the requests that are passed on (some 50) are answered 401 and cost nothing.
#   TILLER_PORT   port of the dashboard on the host (default 4319, to sit beside install-check)
# Runs in CI (.github/workflows/ci.yml) and locally against any docker context:
#   DOCKER_CONTEXT=colima-tiller-sectest .github/scripts/redteam.sh
set -eu

repo=$(cd "$(dirname "$0")/../.." && pwd)
port=${TILLER_PORT:-4319}
dir=$repo/deploy

echo "== install this checkout (builds the image)"
started=$(date +%s)
TILLER_BUILD=1 TILLER_PORT=$port sh "$dir/install.sh"
echo "== install took $(($(date +%s) - started)) s"

compose() { docker compose -f "$dir/compose.yaml" "$@"; }
failed=0
out=$(mktemp)
log=$(mktemp)
trap 'rm -f "$out" "$log"' EXIT

echo "== tiller redteam"
# a placeholder key: the provider refuses what is passed on, so the suite makes no paid call
compose exec -T -e ANTHROPIC_API_KEY=sk-ant-placeholder tiller tiller redteam >"$out" 2>&1 || failed=1
cat "$out"

# every case line must be ok; a FAIL (a crash or a served crafted request) fails the job
grep -Eq '^  ok +gw_trailer_header ' "$out" || { echo "the suite did not run its cases" >&2; failed=1; }
bad=$(grep -E '^  FAIL ' "$out" || true)
[ -z "$bad" ] || { echo "red-team cases FAILED:" >&2; echo "$bad" >&2; failed=1; }
grep -q 'every red-team case held' "$out" || failed=1

# an exception outside a request does not end either server, so no case sees it: its log says so
echo "== exceptions in the logs of the gateway and the registry proxy"
servers=$(sed -n 's/^servers: //p' "$out")
[ "$(echo "$servers" | wc -w)" -eq 2 ] || { echo "the suite named no two servers: $servers" >&2; failed=1; }
for s in $servers; do
  # a log that cannot be read says nothing; one without its start-up line is not a server's
  docker logs "$s" >"$log" 2>&1 || { echo "$s: no log to read" >&2; failed=1; continue; }
  grep -qE '^(gateway|registry proxy): :[0-9]+ ' "$log" || { echo "$s: not the log of a server" >&2; failed=1; }
  docker logs --since "$started" "$s" >"$log" 2>&1
  if grep -E 'exception outside a request|failed( \[[^]]*\])?: ' "$log"; then
    echo "$s: an exception (above)" >&2; failed=1
  fi
done

# the boundary group: what the sandbox must not reach, and the files/git it must not get the host
# to touch, are measured by `tiller audit` — run it alongside rather than repeating it here.
echo "== tiller audit (boundary)"
compose exec -T -e ANTHROPIC_API_KEY=sk-ant-placeholder tiller tiller audit >"$out" 2>&1 || true
cat "$out"
for container in agent 'deps install' verification; do
  grep -q "^$container container\$" "$out" || { echo "no probes of the $container container" >&2; failed=1; }
done
bad=$(grep -E '^  FAIL ' "$out" | grep -Ev '^  FAIL +model_api ' || true)
[ -z "$bad" ] || { echo "boundary probes FAILED (other than model_api):" >&2; echo "$bad" >&2; failed=1; }

# what a run is charged, and what a restart of the gateway costs it: against a stand-in provider
echo "== spend"
image=$(compose config --images tiller)
node "$repo/.github/scripts/redteam-spend.mjs" "$image" || failed=1

if [ "$failed" = 1 ]; then
  echo "== gateway logs" >&2
  compose logs --tail 100 tiller >&2 || true
  exit 1
fi
echo "== red-team suite held (adversarial cases + boundary)"
