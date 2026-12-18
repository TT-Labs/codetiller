#!/bin/sh
# Rebuilds docs/architecture/ from each diagram's candidate.json with the Archify skill pinned in
# .claude/skills/archify (see skills-lock.json). For each diagram, finalize checks it, its sources
# included; then layout.json gets the geometry the site draws from, and light and dark SVG are made
# for the README. Needs Node and Chrome. Nothing reaches the network: update checks are off, and
# the receipts and Archify's own HTML (which name local paths) stay in a temporary directory.
set -eu

root=$(git rev-parse --show-toplevel)
cd "$root"
archify="$root/.claude/skills/archify/bin/archify.mjs"
export ARCHIFY_UPDATE_CHECK_DISABLED=1

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

build() {
  name=$1
  type=$2
  dir="docs/architecture/$name"
  if ! node "$archify" finalize "$type" "$dir/candidate.json" "$work/$name.html" \
    --repo-root . --quality showcase --no-update-notice --out-dir "$work/$name" --json >"$work/$name.json"; then
    cat "$work/$name.json" >&2
    echo "architecture: $name did not pass finalize" >&2
    exit 1
  fi
  node "$archify" validate "$type" "$dir/candidate.json" --layout-json \
    --repo-root . --quality showcase >"$work/$name.layout.json"
  # the geometry only: Archify's own diagnostics carry nothing the site draws
  node -e '
    const fs = require("node:fs")
    const [from, to] = process.argv.slice(1)
    const { ok, diagnostics, routedPlacementCandidates, ...layout } = JSON.parse(fs.readFileSync(from, "utf8"))
    if (!ok) throw new Error(`${from}: layout not ok`)
    fs.writeFileSync(to, `${JSON.stringify(layout, null, 1)}\n`)
  ' "$work/$name.layout.json" "$dir/layout.json"
  rm -f "$dir/$name-light.svg" "$dir/$name-dark.svg"
  node "$archify" export-svg "$type" "$dir/candidate.json" "$dir/$name" \
    --theme both --quality showcase --repo-root . >/dev/null
  echo "architecture: $name"
}

build architecture architecture
build pipeline workflow
build states lifecycle
