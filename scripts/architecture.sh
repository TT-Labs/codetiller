#!/bin/sh
# Rebuilds the architecture pages in docs/architecture/ from their candidate.json, with the Archify
# skill pinned in .claude/skills/archify (see skills-lock.json): for each diagram the interactive
# HTML (the site) and light and dark SVG (the README), then the code analysis with its Atlas 3D
# from a clean checkout of HEAD. Needs Node and Chrome. Nothing reaches the network: update checks
# are off, and the receipts (which name local paths) stay in a temporary directory.
set -eu

root=$(git rev-parse --show-toplevel)
cd "$root"
archify="$root/.claude/skills/archify/bin/archify.mjs"
export ARCHIFY_UPDATE_CHECK_DISABLED=1

work=$(mktemp -d)
cleanup() {
  git worktree remove --force "$work/src" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

build() {
  name=$1
  type=$2
  dir="docs/architecture/$name"
  if ! node "$archify" finalize "$type" "$dir/candidate.json" "$dir/$name.html" \
    --repo-root . --quality showcase --no-update-notice --out-dir "$work/$name" --json >"$work/$name.json"; then
    cat "$work/$name.json" >&2
    echo "architecture: $name did not pass finalize" >&2
    exit 1
  fi
  rm -f "$dir/$name.delivery.json" "$dir/$name-light.svg" "$dir/$name-dark.svg"
  node "$archify" export-svg "$type" "$dir/candidate.json" "$dir/$name" \
    --theme both --quality showcase --repo-root . >/dev/null
  echo "architecture: $name"
}

build architecture architecture
build pipeline workflow
build states lifecycle

# The analysis reads a checkout of HEAD, so local caches and uncommitted files stay out of it.
git worktree add --quiet --detach "$work/src" HEAD
node "$archify" code-analysis prepare "$work/src" --out "$work/atlas" --language ts --locale en \
  --config docs/architecture/code-analysis.json \
  --ir docs/architecture/architecture/candidate.json >"$work/atlas.json"
# The page carries the command that made it; keep this machine's paths out of it.
node -e '
  const fs = require("node:fs")
  const [from, to, ...pairs] = process.argv.slice(1)
  let html = fs.readFileSync(from, "utf8")
  for (let i = 0; i < pairs.length; i += 2) html = html.split(pairs[i]).join(pairs[i + 1])
  fs.writeFileSync(to, html)
' "$work/atlas/analysis/repo.analysis.html" docs/architecture/atlas.html \
  "$work/atlas" "out/analysis" "$work/src" "." "$root/" "" "$root" "." "$work" "tmp"
if grep -q "$HOME" docs/architecture/atlas.html; then
  echo "architecture: atlas.html still names a local path" >&2
  exit 1
fi
echo "architecture: atlas"
