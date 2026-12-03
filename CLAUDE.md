# Fleetmind

Open-source multi-server agent conductor. Read `docs/PLAN.md` first; it is the build spec.

- Write every doc, test, example and commit for an outside contributor. Use generic examples, no references to a specific person's setup, services or workflow.
- Public-bound repo: no personal data (names, emails, hostnames, IPs, chat ids, account ids, home paths) in code, docs, fixtures, commits.
- No secrets in the repo. gitleaks runs in CI and pre-commit.
- Commits in English, no AI attribution or trailers. Branch from `main`, merge into `dev` to test, PR into `main`.
- UI work starts from an approved mockup. No UI implementation before the mockup for that screen is approved (`docs/PLAN.md` 5.18).
- CI: GitHub-hosted runners (`ubuntu-latest`) only. Never add self-hosted runners to this public repository.
- Public mirror `fleetmind-dev/fleetmind`: one commit per release, made from `main` by `scripts/sync-public.sh <version> <notes-file>` (`DRY_RUN=1` to inspect first). Its workflows are `scripts/public/*.yml` (GitHub-hosted, never self-hosted). Tests must pass on macOS and Linux.
