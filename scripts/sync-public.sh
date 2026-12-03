#!/bin/sh
# shellcheck disable=SC2016 # backticks below are literal Markdown
# Publishes main to the public repository as ONE new commit "Fleetmind <version>", tags it and
# makes a release. The public main is protected, so this never rewrites it: each release is a
# new commit on top. Public-only changes: the workflows in scripts/public (GitHub-hosted runners),
# no website deploy or dependabot, and the CI line of CLAUDE.md.
#
#   scripts/sync-public.sh v1.9.1 notes.md        # DRY_RUN=1 stops before the push
set -eu
version=${1:?usage: scripts/sync-public.sh <version> <release-notes-file>}
notes=${2:?usage: scripts/sync-public.sh <version> <release-notes-file>}
public=fleetmind-dev/fleetmind
here=$(git rev-parse --show-toplevel)
notes=$(cd "$(dirname "$notes")" && pwd)/$(basename "$notes")
work=$(mktemp -d)
[ "${DRY_RUN:-}" = 1 ] || trap 'rm -rf "$work"' EXIT

git -C "$here" fetch -q origin main
git clone -q "https://github.com/$public.git" "$work"
cd "$work"
git rm -rq .
git -C "$here" archive origin/main | tar -x -C "$work"

cp scripts/public/*.yml .github/workflows/
rm .github/workflows/site.yml .github/dependabot.yml
old='- CI: `runs-on: [self-hosted, mac]` only.'
new='- CI: GitHub-hosted runners (`ubuntu-latest`) only. Never add self-hosted runners to this public repository.'
awk -v old="$old" -v new="$new" '$0 == old { print new; found = 1; next } { print } END { exit !found }' \
  CLAUDE.md >CLAUDE.md.new
mv CLAUDE.md.new CLAUDE.md
# The public repository must never run anything on the maintainers' machines.
if grep -rnE 'runs-on:.*self-hosted' .github/workflows; then echo 'self-hosted runner in the public workflows' >&2; exit 1; fi

git add -A
git commit -qm "Fleetmind $version"
git tag "$version"
git show --stat --oneline HEAD | tail -5
if [ "${DRY_RUN:-}" = 1 ]; then echo "dry run: $work"; exit 0; fi
git push -q origin main "$version"
gh release create "$version" -R "$public" --title "Fleetmind $version" --notes-file "$notes"
