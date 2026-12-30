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

- **`$within` bounds both ends** of `updatedAt` to select candidate issues that changed during the window. Because an issue updated in the window still returns older comments and `stateHistory` entries, **restrict every reported hit to the window**:
  - Only count a comment-based signal when that comment's `createdAt` falls within `<start>` through `<end>` (inclusive).
  - Only count a state-transition signal when that transition's `startedAt` falls within `<start>` through `<end>` (inclusive). Keep earlier `stateHistory` entries strictly as prior context to classify an in-window transition (for example, confirming an in-window `Triage` entry is not the issue's first status, or that an in-window `🛠️ Implementing` entry is a repeat).
- Remember timestamps in Linear data are UTC while comment datelines are local time, so day-boundary events can shift by one day.
- **`context: 12`** captures full **Needs you** lists without truncating after one or two items. If a matched comment still appears cut off, fetch that issue's full comment body with `RetrieveEntities`.
- **`👉 Merge:` and `Tell managers`** sit outside **Needs you** headings and are matched explicitly.

## Fan-out by page

Fan out to subagents in parallel by page slices (for example 200 issues per subagent: `skip` 0, 200, 400, ... — probe page 0 first or step in chunks until a slice reaches `hasMore: false`). Tell each subagent the `<start>`..`<end>` window so it filters hits by comment `createdAt` and transition `startedAt`, and returns one compact line per in-window hit:

`<issue-id> | <product> | <signal> | <date> | <short gist>`

## Signals to classify

Count each signal only when the triggering comment's `createdAt` or the triggering transition's `startedAt` falls within `<start>` through `<end>` (retaining earlier `stateHistory` entries only to classify in-window transitions):

1. **Back to Triage:** an in-window `stateHistory` transition into `Triage` when it is not the issue's first status, or an in-window comment with a `"Back to Triage:"` dateline.
2. **👎 review:** an in-window comment with a `"Review: 👎"` dateline (or legacy `"Review: not happy"`).
3. **Needs you:** each item under a `"Needs you"` heading in an in-window comment, tagged by kind (design choice, Merge Danger correction, sign-in/manual check, preview slot, etc.).
4. **Redo:** an in-window `stateHistory` transition into the implementing status (`🛠️ Implementing` or `In Progress`) when the issue had already entered it earlier, or an in-window transition leaving a started status for `Todo`, `Backlog`, or `Triage`.
5. **Canceled after dispatch:** an in-window transition into `Canceled` or `Duplicate` after any earlier started status.
6. **Follow-up:** an in-window comment line naming a follow-up.
7. **👉 Merge:** an in-window comment line matching `"👉 Merge:"` outside **Needs you**.
8. **Tell managers:** an in-window comment line matching `"Tell managers"` or Relearning notices outside **Needs you**.

Aggregate all subagent hits, rank patterns by count with example issue ids, note any one-offs worth knowing, and give each pattern a proposed fix (`Skill edit`, `New skill`, or `Nothing`).

## Failure handling

If Linear MCP is unavailable (`GetCurrentUser` fails) or `ListIssues` cannot be read, record **Linear friction sweep** and the reason under **Missing inputs** and continue with the rest of the run.
