#!/usr/bin/env bash
# Usage: tools/has-branch.sh <remote url> <branch>
# Exit 0 when the remote has exactly refs/heads/<branch>, 1 when it does not,
# 2 when the remote cannot be listed. `git ls-remote --heads <url> <branch>`
# matches by tail, so refs/heads/claude/<branch> would count as <branch>.
set -u
url=$1 name=$2
refs=$(git ls-remote --heads "$url") || exit 2
printf '%s\n' "$refs" | awk -v r="refs/heads/$name" '$2 == r { found = 1 } END { exit found ? 0 : 1 }'
