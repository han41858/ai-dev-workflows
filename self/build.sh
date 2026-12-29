#!/bin/sh
# Run from a clean checkout. Keep the registry cache out of the image.
set -eu
cache=$(mktemp -d)
trap 'rm -rf "$cache"' EXIT
npm ci --ignore-scripts --cache="$cache" --no-audit --no-fund
docker build --build-context npmcache="$cache" -f self/validation/Dockerfile -t self-validation:local .
node self/smoke.mjs self-validation:local
