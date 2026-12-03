#!/usr/bin/env bash
set -euo pipefail

version=${1:-}
[[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "usage: release.sh vX.Y.Z" >&2
  exit 2
}
cd "$(dirname "$0")"
[ -z "$(git status --porcelain)" ] || {
  echo "commit or stash your changes first" >&2
  exit 1
}
sed -i.bak -E \
  -e "s#(eugenlinde/factory/\.github/workflows/[a-z-]+\.yml@)v[0-9]+\.[0-9]+\.[0-9]+#\1$version#" \
  -e "s#^( +ref: )v[0-9]+\.[0-9]+\.[0-9]+\$#\1$version#" \
  .github/workflows/*.yml example/.github/workflows/*.yml
rm -f .github/workflows/*.yml.bak example/.github/workflows/*.yml.bak
bash pins.sh "$version"
git add .github/workflows example/.github/workflows
git commit -m "Release $version"
git tag -a "$version" -m "$version"
echo "Tagged $version. Publish it: git push origin main $version"
