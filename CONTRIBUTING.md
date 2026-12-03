# Contributing

Fleetmind is early. Open an issue before large changes.

- Branch from `main`. Pull requests target `main`; `dev` is the integration branch for testing.
- Commit messages and PR text in English, imperative mood, no tool attribution lines.
- Run `pnpm lint`, `pnpm typecheck` and `pnpm test` before pushing (once the workspace exists).
- CI runs on the maintainers' own self-hosted machines, so it does not run for a pull request from a fork. Run the checks above and say so in the pull request; a maintainer runs them again before merging.
- Write every doc, test, example and commit for an outside contributor. Use generic examples, no references to a specific person's setup, services or workflow.
- Install the hooks: `pre-commit install`. They run gitleaks; never commit tokens, keys, `.env` files, hostnames, IP addresses, chat ids or account ids. Use generic examples.
- UI work starts from an approved mockup. No UI implementation before the mockup for that screen is approved. Propose the mockup (static page or image under `docs/mockups/`) in an issue or pull request, and name the approved mockup in the pull request that implements it. See `docs/PLAN.md` 5.18.
- Add tests with behavior changes. Security-relevant changes need a test that fails without them.
- Fleetmind is licensed under AGPL-3.0-only and also offered under a commercial license (see `COMMERCIAL.md`). To make that possible, every outside contribution needs the Contributor License Agreement in `CLA.md`: tick the CLA box in the pull request description. The `cla` check fails until it is ticked.
