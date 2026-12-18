#!/bin/sh
# Install or upgrade tiller on a Linux docker host: pull the factory image, prepare its working
# dir, start it, pull the sandbox image, check the installation, remove the images of releases
# older than the one before. Safe to run again. Needs only compose.yaml next to it.
#   TILLER_VERSION  release to install, e.g. 0.1.0 (default: the latest)
#   TILLER_BUILD=1  build the images from this checkout instead of pulling them
#   TILLER_HOME   working dir on the host (default /var/lib/tiller)
#   TILLER_PORT   port on the host (default 4317)
#   TILLER_URL    address people open the UI at (default http://127.0.0.1:$TILLER_PORT)
#   TILLER_BIND   address the port is published on (default 127.0.0.1)
set -eu

here=$(cd "$(dirname "$0")" && pwd)
home=${TILLER_HOME:-/var/lib/tiller}
port=${TILLER_PORT:-4317}
url=${TILLER_URL:-http://127.0.0.1:$port}
bind=${TILLER_BIND:-127.0.0.1}
version=${TILLER_VERSION:-latest}

case "$home" in /*) ;; *) echo "TILLER_HOME must be an absolute path: $home" >&2; exit 1 ;; esac
docker version >/dev/null || { echo "docker does not answer" >&2; exit 1; }
docker compose version >/dev/null || { echo "docker compose (v2) is needed" >&2; exit 1; }

if [ "${TILLER_BUILD:-}" = 1 ]; then
  image=${TILLER_IMAGE:-codetiller/factory:dev}
  echo "== factory image ($image, built here)"
  docker build -t "$image" -f "$here/../images/factory/Dockerfile" "$here/.."
else
  image=${TILLER_IMAGE:-ghcr.io/tt-labs/codetiller-factory:$version}
  echo "== factory image ($image)"
  docker pull "$image"
fi

# Everything on the docker host is done through the daemon, so this also works against a remote
# one. The working dir belongs to uid 1000, the user of tiller and of every sandbox container.
as_root() { docker run --rm --user 0 --entrypoint sh "$@"; }
echo "== working dir ($home)"
as_root -v "$(dirname "$home"):/parent" "$image" -c '
  set -e
  dir="/parent/$1"
  mkdir -p "$dir"
  chown 1000:1000 "$dir"
  chmod 750 "$dir"
  if [ ! -e "$dir/.env" ]; then
    printf "%s\n" "# secrets of the factory; never given to an agent" "ANTHROPIC_API_KEY=" "TILLER_GITHUB_TOKEN=" > "$dir/.env"
    chown 1000:1000 "$dir/.env"
    chmod 600 "$dir/.env"
    echo "created $1/.env: put the model key and the GitHub token into it"
  fi' sh "$(basename "$home")"
gid=$(as_root -v /var/run/docker.sock:/docker.sock "$image" -c 'stat -c %g /docker.sock')

cat > "$here/.env" <<VARS
TILLER_HOME=$home
TILLER_PORT=$port
TILLER_URL=$url
TILLER_BIND=$bind
TILLER_IMAGE=$image
DOCKER_GID=$gid
VARS

# A release's images are ~3 GB on docker's disk, and every upgrade would leave its predecessor's
# behind. Removed: codetiller images of releases older than the one before this one (kept: a
# rollback then needs no pull), and only those no container uses (docker refuses the others).
prune_older_releases() {
  case "$1" in [0-9]*.[0-9]*.[0-9]*) ;; *) return 0 ;; esac
  for repo in ghcr.io/tt-labs/codetiller-base ghcr.io/tt-labs/codetiller-factory; do
    docker image ls --format '{{.Tag}}' "$repo" \
      | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' \
      | sort -u -t. -k1,1n -k2,2n -k3,3n \
      | awk -F. -v cur="$1" 'BEGIN { split(cur, c, ".") }
          $1 + 0 < c[1] + 0 || ($1 == c[1] && ($2 + 0 < c[2] + 0 || ($2 == c[2] && $3 + 0 < c[3] + 0)))' \
      | sed '$d' \
      | while read -r tag; do
          if [ -n "$(docker ps -aq --filter "ancestor=$repo:$tag")" ]; then
            echo "kept $repo:$tag: a container uses it"
          elif docker image rm "$repo:$tag" >/dev/null; then
            echo "removed $repo:$tag"
          fi
        done
  done
}

echo "== start"
docker compose -f "$here/compose.yaml" up -d --no-build
# before the new sandbox image is pulled: it needs the room, and doctor then sees what is left
if [ "${TILLER_BUILD:-}" != 1 ]; then
  echo "== images of older releases"
  release=$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$image" | sed -n 's/^TILLER_VERSION=//p')
  prune_older_releases "$release"
fi
echo "== sandbox image and checks"
docker compose -f "$here/compose.yaml" exec -T tiller tiller setup || true
echo
echo "secrets:  $home/.env on the docker host (then: docker compose -f $here/compose.yaml restart)"
echo "the link: docker compose -f $here/compose.yaml logs tiller | grep 'tiller ui'"
