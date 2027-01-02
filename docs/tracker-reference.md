# Issue tracker reference

Workspace values linked from [issue-tracker.md](issue-tracker.md) that only some skills need.

## Project statuses

| Status | Meaning |
| --- | --- |
| `Uncharted` | Stub map from triage, not yet charted |
| `Idea` | Charted with a Destination; decisions still open, nothing sliced |
| `Planned` | Enough decisions made that implementation issues are sliced or ready to slice |
| `Ongoing` | Work has started |
| `Done` | Destination reached |
| `Won't Do` | Abandoned |

## Tool stack

A Linear document lists the services McWestling uses. **(default)** marks the one new products use when a row offers a choice. A linked service has its own page with setup details. Read it before choosing infrastructure for a product.

- **Document:** [Tool Stack](https://linear.app/mcwestling/document/tool-stack-aefb0d3bca48).

## Views

The factory expects the shared Factory views below and one work view per active product on the `DO` team. Keep them, and find them by exact name with `ListIssueViews` and `ListProjectViews`.

| View | Kind | Filters |
| --- | --- | --- |
| `Factory: Maps` | Projects | Project status not `Done` or `Won't Do`; grouped by initiative (product), sub-grouped and ordered by project status |
| `Factory: Uncharted` | Projects | Project status `Uncharted`; grouped by initiative |
| `Factory: Decisions` | Issues | Status `Todo`, no assignee, not blocked, a `wayfinder:` label, in a project |
| `Factory: Ready` | Issues | Status `Todo`, no assignee, not blocked, no `wayfinder:` label; grouped by Product, then project |
| `Factory: Agent Work` | Issues | Status `🗺️ Refining`, `🛠️ Implementing`, `🔍 In Review` or `🧹 Closing Out`, and either delegated to an agent or carrying a `Dispatch target` label; grouped by Product, then project |
| `Factory: All Work` | Issues | Status `🗺️ Refining`, `🛠️ Implementing`, `🔍 In Review` or `🧹 Closing Out`, or `Todo` with an assignee or a delegate |

Each active product (an initiative with status `Active`) has one shared work view named `Work: <Product>` on the same team. It includes issues with that Product label and either (`Todo` and not blocked), `🗺️ Refining`, `🛠️ Implementing`, `🔍 In Review` or `🧹 Closing Out`, including decision tickets. Group it by status, with Project and Labels as row properties.

## Triage

- **Queue:** every `DO` issue in `Triage`, across all products.
- **Look-back:** survey Done and Canceled issues from the last 90 days.

## Factory Fridays

- **Reports initiative:** `Factory` (documents titled `Factory Fridays: <start> to <end>`)
- **First window start:** `2026-12-30` (used when no prior report document exists on the initiative)
