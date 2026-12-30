# Input 4: Linear friction sweep

Scan every issue updated from `<start>` through `<end>` in the workspace's team for recurring process friction, using Linear MCP only.

## Query

Page `ListIssues` over the `All` view, 50 issues per page (`skip`: 0, 50, 100, ...) until `page.hasMore` is `false`:

```json
{
  "view": { "type": "All" },
  "filter": { "updatedAt": { "$within": ["<start>", "<end>"] } },
  "orderBy": "createdAt",
  "orderDirection": "ASC",
  "limit": 50,
  "skip": 0,
  "select": {
    "identifier": true,
    "title": true,
    "status": true,
    "createdAt": true,
    "labels": { "select": { "name": true } },
    "project": { "select": { "name": true } },
    "stateHistory": {
      "select": {
        "state": { "select": { "name": true } },
        "startedAt": true
      }
    },
    "comments": {
      "select": {
        "createdAt": true,
        "body": {
          "grep": {
            "pattern": "Back to Triage|Review: |Needs you|follow-up|cancel|👉 Merge:|Tell managers",
            "context": 12
          }
        }
      }
    }
  }
}
```

Notes on the query:

- **`$within` bounds both ends** of `updatedAt`. Remember timestamps in Linear data are UTC while comment datelines are local time, so day-boundary events can shift by one day.
- **`context: 12`** captures full **Needs you** lists without truncating after one or two items. If a matched comment still appears cut off, fetch that issue's full comment body with `RetrieveEntities`.
- **`👉 Merge:` and `Tell managers`** sit outside **Needs you** headings and are matched explicitly.

## Fan-out by page

Fan out to subagents in parallel by page slices (for example 200 issues per subagent: `skip` 0, 200, 400, ... — probe page 0 first or step in chunks until a slice reaches `hasMore: false`). Have each subagent inspect its slice and return one compact line per hit:

`<issue-id> | <product> | <signal> | <date> | <short gist>`

## Signals to classify

1. **Back to Triage:** `stateHistory` enters `Triage` when it is not the first status, or a `"Back to Triage:"` dateline.
2. **👎 review:** a `"Review: 👎"` dateline (or legacy `"Review: not happy"`).
3. **Needs you:** each item under a `"Needs you"` heading, tagged by kind (design choice, Merge Danger correction, sign-in/manual check, preview slot, etc.).
4. **Redo:** `stateHistory` enters the implementing status (`🛠️ Implementing` or `In Progress`) more than once, or leaves a started status for `Todo`, `Backlog`, or `Triage`.
5. **Canceled after dispatch:** enters `Canceled` or `Duplicate` after any started status.
6. **Follow-up:** a comment line naming a follow-up.
7. **👉 Merge:** lines matching `"👉 Merge:"` outside **Needs you**.
8. **Tell managers:** lines matching `"Tell managers"` or Relearning notices outside **Needs you**.

Aggregate all subagent hits, rank patterns by count with example issue ids, note any one-offs worth knowing, and give each pattern a proposed fix (`Skill edit`, `New skill`, or `Nothing`).

## Failure handling

If Linear MCP is unavailable (`GetCurrentUser` fails) or `ListIssues` cannot be read, record **Linear friction sweep** and the reason under **Missing inputs** and continue with the rest of the run.
