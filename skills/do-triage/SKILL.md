---
name: do-triage
description: Work the issue tracker's Triage queue with the user. Survey related work, gather related captures into clusters, and route each cluster to a decline, a duplicate, an existing map, a ready implementation issue, or a new stub map for do-refine.
disable-model-invocation: true
---

Triage holds raw captures nobody has reviewed yet: muses, bugs and follow-ups, often one idea per issue from `do-post-its`. This skill works that queue **with the user**. You survey related work, gather related captures into clusters, propose a route for each, and do the bookkeeping; the user makes every routing call.

Triage **routes**; it doesn't plan. Wanted work leaves in one of two ways: into a **map** (a project, new or existing) or as a ready **implementation issue** with no project. **Prefer a map:** when an item relates to an open map's Destination, surface, component or idea, charted or stub, recommend that map, even if the item is clear enough to build today. Recommend no project only when the item is clearly standalone and unrelated to every open map. There is no "leave it in Backlog" route. Projects are maps only, so an accepted issue with no project is indistinguishable from an unreviewed muse and comes back next triage. Bugs take the same routes; the Bug label marks an item's type, not an exemption. A cluster that needs real planning leaves as a stub map for a later `do-refine` session. Only an item that one or two questions can settle is refined all the way to ready here.

This skill is one of the factory's `do-` skills and expects its siblings to be installed alongside it. It uses `do-refine`'s [brief-template.md](../do-refine/brief-template.md) and [dispatch-gates.md](../do-refine/dispatch-gates.md), and the map and ticket shapes in its [maps.md](../do-refine/maps.md).

## Workspace values

Workspace values live in the **tracker doc**: the file `AGENTS.md` names, or `docs/issue-tracker.md`. A doc in another repo is read from that repo's checkout, found through `orca repo list --json`. Read it once, before you touch the tracker; "per X" cites a heading in it. If a value you need is missing, ask the user, then offer to add it to the doc or to run `do-repo-setup`. Reach the tracker only through the doc's **Tracker** access; if that is unavailable or unauthorized, stop and say so rather than fall back to a browser, desktop app or raw API.

**Issues lead with their ID.** Whenever you link an issue for the user, write it as `[<ID>: <title>](<URL>)`: the ID first, then a colon and the title, all one link, so it reads like `ABC-123: Fix the login redirect bug`, linked. Never hand the user a list of bare ids. In Linear comments and the wrap-up report, follow **Comment shape**: refer to issues by id in prose and place only the act-on links plus at most one context link in the closing link list. PR bodies keep their own format. Link projects only with URLs the tracker returns when you create or fetch them; guessed project URLs break.

## 1. Load the queue

- **Triage:** the queue per **Triage**, in the triage status per **Issue statuses**.
- **Maps:** open projects with their summaries, and descriptions where a cluster might fit.
- **Backlog:** every issue in the backlog status (titles, labels, projects), for the survey.

**Scope.** If the user names a subset ("the Post-its from today"), list the other Triage items with a one-line gist each and ask which to include. Don't ask an abstract "whole queue or a subset?".

**Loose muses.** A Backlog issue with no project and no triage comment skipped this process, bugs included. List them, warn the user, and ask which go back to Triage. Move only the ones picked, post the **Back to Triage** comment per **Comment shape** on each (reason: a loose muse found during triage review), and add them to the queue.

**Parent links.** Issues are flat per **Team**. Sweep for parent links only when the user asks. Use `ListIssues` on the team's open issues with `filter: { parentIssue: { $is: true } }`, through every page, selecting `identifier`, `title` and `parentIssue`. If any turn up, list them with their parents and ask whether to clear all of them, pick which, or leave them. Clear only the ones the user picks (`UpdateIssue` with `parent: null`).

**Projectless issues.** Sweep open issues for a missing project only when the user asks.

1. **List them:** use `ListIssues` on the team with `filter: { project: { $is: "missing" }, statusType: { $is: ["backlog", "unstarted", "started"] } }`, through every page. Leave out loose muses, which are handled above.
2. **Match each one** against the open maps, stubs included, using the **Existing map** test in [step 4](#4-route-each-cluster).
3. **Propose:** show one list grouped by map, with a line of reasoning per issue, then the standalone issues you'd leave with no project. Ask whether to assign all of them, pick which, or leave them.
4. **Assign only the ones the user picks:** set the project with `UpdateIssue` and change nothing else. The status, body and labels stay, even when the map is a stub, so ready work stays ready. Post the **Triage route** comment per **Comment shape** on each, with **Existing map** as the route.

## 2. Survey

For each item, look for related work and current state:

- **Tracker:** related maps, Backlog issues, other Triage items, and issues in the done and canceled statuses from the look-back per **Triage** (a muse may already have shipped or been declined). Search on the item's key terms and filter by its Product label. Keep the sweep bounded: the look-back window, or the top 10 hits per query.
- **Projects:** search **all** projects by key terms, including finished and abandoned ones and other initiatives. The user may remember a map that never existed, or forget one that did; a distant map can still own the item.
- **Code:** a quick, bounded check of whether the behavior already exists and where it lives (routes, components, schema fields). Survey the item's repo. When that repo per **Repo routing** isn't the current one, find its checkout in `orca repo list --json` (the entry whose remote is that `owner/name`) and read its `AGENTS.md` first. Read only; never edit another repo's checkout. If it has no checkout there, say so and skip the code check. Say where you looked, and note the directories and files involved; ready briefs reuse them. This is for routing, not design.

## 3. Propose clusters

Group items that belong together: the same page or feature, one idea split across several captures, or a muse that is really a step on an existing map. A cluster can be one item. Show the clusters as a compact list: name, members, related existing work, what the code shows, and your recommended route with one line of reasoning. Check every cluster against the open maps, stubs included, before recommending **Todo now**; when you do recommend it, name the closest map and say why the item doesn't belong there, or say that no map is close. The user may regroup; follow their grouping.

## 4. Route each cluster

Ask the user, recommended route first, marked "(Recommended)", with context in the option descriptions. A multi-item cluster gets its own question; single-item clusters can share a call.

| Route            | When                                                                                                                | What you do                                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Decline**      | Not wanted, or already built                                                                                        | Set the canceled status. If it's already built, say where it lives.                                                                                                                                |
| **Duplicate**    | An open issue already covers it                                                                                     | Mark it a duplicate of that issue, and add any new detail to that issue as a comment.                                                                                                              |
| **Existing map** | It relates to an open map (Destination, surface, component or idea), charted or stub, even if clear enough to build | Move it into the project and [rewrite it as a map ticket](#rewrite-a-capture-as-a-map-ticket). Too vague for a ticket: add a line linking it to the map's **Not yet specified**, then cancel it.   |
| **Todo now**     | Clearly standalone, unrelated to any open map; one PR, and one or two questions settle it                           | Ask those questions, then [write it as an implementation issue](#write-an-implementation-issue) in the ready status, with no project. If it needs more questions, it needs a map: route it to one. |
| **New map**      | Wanted but not ready: open decisions, several issues, or more than one session                                      | Make a [stub map](#stub-maps) and move the cluster into it. A single item that needs real refinement still gets a map.                                                                             |

**Into a stub map.** When the map an item fits is still a stub (not yet charted), route it as **Existing map** but treat it like a new stub: move it in unchanged in the backlog status and add its line to **Not yet specified** if it isn't there yet. Charting will rewrite it.

**Merging.** When several captures in a cluster are one piece of work, keep the clearest, fold the others' quotes into it, and mark the rest duplicates of it.

**Captures that defer to triage.** Some captures leave their meaning open ("work this out in triage"). Ask the user what they meant before routing, and record the answer in the body as `<User>'s clarification: …`.

**Labels.** A routed issue keeps only its Product label, the Bug label if it describes a concrete defect, and a `wayfinder:<type>` label if it's a decision ticket, per **Labels**. Strip anything else left from older conventions, such as area labels or labels marked retired. Never create labels.

**Repo.** Every routed issue must resolve to one repo per **Repo routing**. If an item has no Product label, or its product doesn't resolve, ask the user and set the label or the repo tag before routing.

### Write an implementation issue

Write the body from [brief-template.md](../do-refine/brief-template.md): the front door, the level tag and reason (plus model pin and target only when needed), the repo tag, acceptance criteria, and the template's **Lifecycle** text. End the Context with the **Touches:** line, listing the directories and files from the code survey. Then check it against [dispatch-gates.md](../do-refine/dispatch-gates.md); if it fails a gate other than open blockers, it isn't ready: route it to a map instead.

**Items that already carry a full brief** (written to an older template): reshape them to the current template, drop dependencies that have since shipped, and keep the old body at the bottom under `## Origin`.

### Rewrite a capture as a map ticket

Keep the issue, so its history and the user's words come with it; change only its body and labels (see the labels rule above). Use the ticket shapes in [maps.md](../do-refine/maps.md):

- **Decision ticket:** one plain sentence, then `## Question`, with a `wayfinder:<type>` label, in the ready status.
- **Implementation issue:** the brief [above](#write-an-implementation-issue), no `wayfinder:` label, in the ready status.

Either way, read the map's current tickets and their order first, then wire `blocks` / `blockedBy` against them where the order is clear; ask when it isn't. Keep the original capture at the bottom under `## Origin`, quoted verbatim.

### Stub maps

Triage makes the map; a separate `do-refine` session charts it. Charting is a whole session, so don't start it here.

- Create the project with a one-sentence summary, an emoji icon that fits the subject, the product's initiative per **Initiatives**, the stub status per **Project statuses** (never a charted one), and the description shape from [maps.md](../do-refine/maps.md), Product line included.
- **Destination:** a one- or two-line draft, marked `Draft — confirm when charting`.
- **Notes:** `Stub from triage on YYYY-MM-DD; chart with do-refine.`, plus anything the user said while routing. Link related maps, and name any map you considered and ruled out, with the reason.
- **Not yet specified:** one line per absorbed capture, linking it.
- Move the cluster's issues into the project in the backlog status, unchanged. Charting turns each into a ticket or folds it into fog.
- Create the map's [chart ticket](../do-refine/maps.md#chart-ticket) in the project, in the shape `maps.md` gives, with the map's real URL. Delegating it charts the map.

### Record the decision

On every routed issue, post one **Triage route** comment per **Comment shape**: the **Triage route** dateline and a closing bullet list of labeled links to what the reader would open next (such as the map or duplicate issue), in action order, plus at most one context link.

## 5. Wrap up

When the queue is empty, or the user stops, list Triage again to confirm what's left. Then end the session per **Comment shape** (no table, no inline links):

1. **Verdict first:** open with ✅ **Triage done.** when Triage is empty, or ⚠️ **<N> left in Triage.** when items remain.
2. **What you can do next:** include `👉 **What you can do next:**` per [step 6](#6-what-you-can-do-next).
3. **Links:** close with a bullet list of labeled links, one per line, per **Comment shape**: only what the reader will open next (tickets to dispatch or chart as `[<ID>: <title>](<URL>)`, and any view to open), in the order of the actions above, plus at most one context link.
4. **Next move:** end on the **Next move** line per **Comment shape**. **What you can do next** never makes it `you`.

## 6. What you can do next

Group **What you can do next** by action per **Comment shape**, opening each bullet with the first action and naming issues, maps and views in prose without inline links (all links go in the closing link list):

- **Dispatch now:** list unblocked, ready implementation issues by id to delegate in the tracker, opening with the first issue to delegate and continuing in do-order, with no command or level tag. Compare **Touches:** lines and note any overlap after the order.
- **Chart next:** open with the first chart ticket id to delegate in the tracker and continue in do-order, naming each stub map after its ticket. Don't emit a fenced `/do-refine` command.
- **Waiting on you:** skipped items and open questions to act on next.
- **Where to see it:** include only when the reader needs a view per **Views** to open next or an item won't show in any view; find views by exact name.

## Boundaries

- Never route without the user's answer, however obvious the recommendation. A quick override is fine: if the user says "decline all three", do it.
- Never chart a map, resolve a decision ticket, or start implementation here.
- Never leave an accepted issue in Backlog without a project.
- Never set priority beyond what **Priority** says, and never create labels.
- Never delete issues; cancel them or mark them duplicates.
- Never clear a parent link or assign a project without the user's answer.
- The user may be editing the tracker at the same time; re-read an issue before you change it if time has passed.
