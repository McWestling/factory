# AGENTS.md

## Issue tracker

The workspace values the skills read are in [`docs/issue-tracker.md`](docs/issue-tracker.md).

## Principles

Read the design rules every repo follows in [`docs/principles.md`](docs/principles.md) before designing a change.

## Pull requests

- **Review:** no PR autopilot in this repo. PRs open as drafts; the maintainer marks them ready and merges.

## Scripts

Write scripts in TypeScript by default, run directly with Node (no build step). Use Python 3 with only the standard library for tools that ship into repos regardless of their stack, like [Factory Verifier](https://linear.app/mcwestling/project/factory-verify-00114d9892fe/overview), or when Python's standard library makes the script much simpler, like parsing TOML. Don't add Ruby, or shell scripts longer than a few lines.

## Checks

`npm test` is the full check. Run it before every push.

## Public page

mcwestling.com republishes [`docs/public-page/`](docs/public-page/README.md). Update it when a change alters what Factory does or who it's for.
