# Input 2: GitHub Actions bill per repo

Measure billed GitHub Actions minutes, gross dollars, and net dollars per repository for `<start>` through `<end>` (UTC days) across the signed-in account and every organization it belongs to.

## Discovery and command

Never hard-code personal usernames or organization names. `actions.ts` discovers the signed-in account from `gh api /user` and every organization from `/user/orgs` (paginated under the hourly call budget), then fetches `/settings/billing/usage` for each account and each calendar month covered by `<start>` through `<end>`.

If you run Inputs 2 and 3 together (the default), one command collects both:

```sh
node <skill-dir>/actions.ts <start> <end>
```

To collect only the per-repo bill (a handful of API calls, useful if Input 3 hits the hourly limit):

```sh
node <skill-dir>/actions.ts <start> <end> --bill-only
```

Add `--json` when you want structured output.

## What to report

- Total billed minutes, gross dollars, net dollars, and storage cost across all discovered accounts.
- Spend per repo ranked by billed minutes, noting public repos (net `$0`), free-tier offset when gross differs from net, and any deleted repo that still appears on the bill.
- Note that GitHub billing days are UTC, so late-evening local runs on `<end>` may fall on the next UTC date.

## Failure handling

Reading `/users/<login>/settings/billing/usage` requires the `user` scope on `gh` (and org billing access for organizations). If `gh` is not signed in or returns HTTP 403, record **GitHub Actions bill** (and the reason, such as missing `user` scope — fixable with `gh auth refresh -s user`) under **Missing inputs** and continue with the rest of the run.
