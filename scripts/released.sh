#!/usr/bin/env bash
# The releases that are out, oldest first, one per line: asked of the tags (on a release's own pull request the
# version in this tree isn't published yet), less any whose image was never pushed (a release its scan stopped, left
# a draft), since nobody can run or update from it.
set -euo pipefail
tags=$(git ls-remote --tags --refs https://github.com/escalay/yardhand.git 'v*' | sed 's|.*refs/tags/v||' \
  | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -V)
for tag in $tags; do
  if docker manifest inspect "ghcr.io/escalay/yardhand:$tag" >/dev/null 2>&1; then echo "$tag"; fi
done
