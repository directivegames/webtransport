#!/usr/bin/env bash
# WITH_GENESYS
# Merges an upstream release tag (for example v1.6.12) into the checked-out branch and commits it.
#
# Upstream bumps its version files and submodules on every release, so they always conflict with ours. Those take
# upstream's side, then apply-fork-packaging.mjs re-applies the fork's package.json changes and npm rewrites the lock
# file. Any other conflict (the WITH_GENESYS code, for example) aborts the merge, lists the files and exits 3.
set -euo pipefail

tag="$1"
version="${tag#v}"
script_dir="$(cd "$(dirname "$0")" && pwd)"

git merge --no-ff --no-commit "$tag" > /dev/null 2>&1 || true

hard=()
while IFS= read -r file; do
  [ -z "$file" ] && continue
  case "$file" in
    package.json | package-lock.json | main/package.json | test/package.json | transports/http3-quiche/package.json)
      git checkout --theirs -- "$file"
      git add -- "$file"
      ;;
    transports/http3-quiche/third_party/*)
      git update-index --cacheinfo "160000,$(git rev-parse "$tag:$file"),$file"
      ;;
    *)
      hard+=("$file")
      ;;
  esac
done < <(git diff --name-only --diff-filter=U)

if [ "${#hard[@]}" -gt 0 ]; then
  git merge --abort
  echo "Conflicts that need a person:"
  printf '%s\n' "${hard[@]}"
  exit 3
fi

node "$script_dir/apply-fork-packaging.mjs" "$version-gnsx.0"
npm install --package-lock-only --ignore-scripts --no-audit --no-fund > /dev/null
git add package.json package-lock.json test/package.json transports/http3-quiche/package.json
git commit -q -m "Merge upstream $tag into directive" -m "Version $version-gnsx.0. Upstream's version files and submodules taken as they are, the fork's package.json changes re-applied."
echo "Merged $tag as $version-gnsx.0"
# !WITH_GENESYS
