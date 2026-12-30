# AGENTS.md

## Issue tracker

The workspace values the skills read are in [`docs/issue-tracker.md`](docs/issue-tracker.md).

## Principles

Read the design rules every repo follows in [`docs/principles.md`](docs/principles.md) before designing a change.

## Pull requests

- **Review:** Open drafts. Hopper reviews the drafts its own runs open. Autopilot marks them ready after checks and review pass without conflicts. The maintainer merges.
- **Deploys:** Closeout may run production deploys.

## Scripts

Write scripts in TypeScript by default, run directly with Node (no build step). Use Python 3 with only the standard library for tools that ship into repos regardless of their stack, like [Factory Verifier](https://linear.app/mcwestling/project/factory-verify-00114d9892fe/overview), or when Python's standard library makes the script much simpler, like parsing TOML. Don't add Ruby, or shell scripts longer than a few lines.

## Checks

`npm test` is the full check.

Integrate the latest default branch and commit. Before every branch push run `scripts/factory-verifier preflight` on the clean tree. All local checks count regardless of paths. Identical trees reuse passing evidence. A tree that already passed preflight needs no second run. Checks with `local = false` are hosted only. Hooks can be bypassed. Autopilot neither receives nor validates local proof. Main advancing can change the merge result.

Only for a specific unverified push, use `FACTORY_VERIFIER_OVERRIDE="<reason>" git push`. Agents need explicit user authorization for that push. The reason goes in `<git-common-dir>/factory-verifier/overrides.jsonl`. Never persist the override or routinely bypass hooks.

## Public page

mcwestling.com republishes [`docs/public-page/`](docs/public-page/README.md). Update it when a change alters what Factory does or who it's for.
