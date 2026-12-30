# Input 3: Per-workflow Actions split

Break each billed repository's Actions minutes down by workflow for `<start>` through `<end>` (UTC days), rank workflows by cost, and propose concrete simplifications for costly ones.

## Command

Run `actions.ts` (which collects Input 2 and Input 3 together):

```sh
node <skill-dir>/actions.ts <start> <end>
```

Pass `--limit <n>` to adjust the hourly call budget (defaults to `4500`, safely below GitHub's 5,000/hour limit).

## How the split works

- **One day at a time:** fetches `/repos/<owner>/<repo>/actions/runs?created=YYYY-MM-DD&per_page=100` (paginated) for each UTC day in the window so busy repos do not hit GitHub's 1,000-result cap on range queries.
- **Skipped runs:** runs with `conclusion: "skipped"` bill nothing and trigger no job API call. Their count is still reported alongside active runs.
- **Billed-minute math:** for each non-skipped job with valid timestamps, billed minutes are `ceil((completed_at - started_at) / 60)` (minimum 1 minute). Jobs finishing in under 20 seconds are counted so minute-rounding waste is visible.
- **Bill-minus-the-rest under the hourly limit:** when total API calls needed would exceed the hourly limit, `actions.ts` skips job calls for the highest-count workflow and computes its minutes as `repo billed minutes - sum of the other workflows`, marking it `[bill minus rest]`.
- **Deleted repos (404):** a repo that appears on the bill but returns HTTP 404 for runs is tolerated and noted as having no workflow split.
- **HTTP 403:** on any 403, `actions.ts` stops immediately with a plain message instead of trusting `gh api rate_limit` (which can report thousands remaining while calls return 403).

## Investigating a slow check

Job names from the jobs endpoint often come back as the workflow name rather than individual check names. If one workflow's minutes per run jumped, inspect `steps` on a single representative run to identify which check grew slower.

## Failure handling

If the split stops on HTTP 403 or exceeds the hourly budget even after bill-minus-the-rest, re-run with `--bill-only` if you do not yet have Input 2, record **Per-workflow Actions split** and the reason under **Missing inputs**, and continue with the rest of the report.
