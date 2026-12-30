---
name: do-refine
description: Refine a big goal into dispatchable work in the issue tracker. Chart an idea or stub map as a project of decision tickets, settle them one per session, and slice settled build work into one-PR implementation issues.
disable-model-invocation: true
---

<!-- Derived from mattpocock/skills wayfinder (MIT, see LICENSE.upstream). -->

Some goals are too big, and too foggy, for one agent session: you can name where you want to end up, but not the way there. This skill finds the way. It keeps a **map** of the effort in the tracker, settles the map's open **decisions** one at a time with the user, and **slices** the build work those decisions settle into **implementation issues** that someone else can pick up.

Every map points at a **destination**: a feature to ship, a decision to lock in, a migration to finish. Naming it comes first, because it decides what is in scope. Maps fit any kind of work, not only code.

## Supporting skills

For upstream skill names below (`grilling`, `domain-modeling`, `research`, `prototype`), use the advertised `mattpocock-skills:<name>` when available, otherwise the advertised bare `<name>` from the skills CLI. Pass the resolved name and this rule to research subagents. If neither form is available, stop and ask the user to run `do-repo-setup`; do not substitute upstream `wayfinder` for this workflow.

## Rules for every session

- **Plan only.** A session settles decisions and writes implementation issues; it never builds the deliverable. When you feel the urge to start building, that is the cue to slice. A map's **Notes** may override this for its own effort. The one exception: when the user asks for it, a resolve session may make a small non-code artifact the decision itself names (a doc, a tracker setting) and link it from the ticket. Code, or anything bigger, is still an implementation issue.
- **Issues lead with their ID.** Whenever you link an issue for the user, write it as `[<ID>: <title>](<URL>)`: the ID first, then a colon and the title, all one link, so it reads like `ABC-123: Fix the login redirect bug`, linked. Never hand the user a list of bare ids. In Linear comments and the wrap-up report, follow **Comment shape**: name issues by id in prose and place only the act-on links plus at most one context link in the closing link list. PR bodies keep their own format.
- **One decision per session.** Resolve at most one decision ticket per session. Research tickets are the exception: they run in parallel subagents.
- **Others are editing too.** Several sessions may work one map at once. Re-read an issue before you change it if time has passed, and patch descriptions instead of rewriting them.
- **Real references only.** Write cross-references with real ids. A placeholder such as `ABC-<n>` links to some other issue or to nothing.

## Workspace values

Workspace values live in the **tracker doc**: the file `AGENTS.md` names, or `docs/issue-tracker.md`. A doc in another repo is read from that repo's checkout, found through `orca repo list --json`. Read it once, before you touch the tracker; "per X" cites a heading in it. If a value you need is missing, ask the user, then offer to add it to the doc or to run `do-repo-setup`. Reach the tracker only through the doc's **Tracker** access; if that is unavailable or unauthorized, stop and say so rather than fall back to a browser, desktop app or raw API.

## Maps and tickets

A **map** is a project in the tracker, and its tickets are flat issues in it: decision tickets and implementation issues. [maps.md](maps.md) holds the map's description shape, its project statuses and both ticket shapes. Read it once, before you read or write a map.

### Blocking and the frontier

Order tickets with the tracker's native issue relations (`blocks` / `blockedBy`). A ticket is **unblocked** when every ticket blocking it is closed.

- Implementation issues can be blocked by decision tickets and by other implementation issues.
- A decision ticket is never blocked by an implementation issue. If a decision needs something done first, make that a `wayfinder:task` ticket.
- A map that depends on another map links tickets across the two projects with ordinary relations and names the other map in its **Notes**. Don't use project-level dependencies.

The **frontier** is the set of decision tickets that are open, unblocked and unclaimed. To find it:

1. List the project's issues in the ready status with no assignee.
2. Keep those with a `wayfinder:` label.
3. Fetch each with its relations, and drop any that has an open blocker.

To **claim** a ticket, assign it to the person driving the map, move it to the refining status (the one claimed status, such as `In Progress`, where **Issue statuses** has no refining row) and set its dispatch target label per **Dispatch targets**, before any other work, so parallel sessions skip it and the claim shows up as work in progress. The assignee is the claim: an open ticket with no assignee is free.

## Ticket types

Each decision ticket is **HITL** (worked live with a person who answers for themselves) or **AFK** (the agent alone). A HITL ticket resolves only through that exchange: never answer the human's side yourself.

| Label                 | Mode        | Resolve it by                                                                                                                                                                                                                                                                                     |
| --------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wayfinder:research`  | AFK         | A subagent that calls the Skill tool with "research", to find a fact outside this checkout: docs, third-party APIs, knowledge bases. Tell it, and any agent it starts, to write its findings to a document on that ticket in the tracker (in Linear, `CreateDocument` with `parent` set to that `Issue`), never to files or a branch in the repo, even where the "research" skill says to. The resolution links that document and states every precondition the answer hangs on (a paid plan, a license, an account, a cost).                                                                                                                                                            |
| `wayfinder:prototype` | HITL        | Calling the Skill tool with "prototype" to make something rough and concrete to react to (an outline, a stub, a bit of UI or logic). Use it when the question is how something should look or behave. Link the prototype.                                                                         |
| `wayfinder:grilling`  | HITL        | Conversation, in rounds (see [Grilling](#grilling)). Call the Skill tool for "grilling", and also for "domain-modeling" when the decision introduces or changes domain terms. The default type.                                                                                                                                                              |
| `wayfinder:task`      | HITL or AFK | Doing the manual work a decision is waiting on: sign up for a service, get access, move data so its shape is visible. Do it yourself where you can; otherwise give the user an exact checklist. Record what was done and any facts later tickets need (where credentials live, new URLs, counts). |

Work that delivers the destination is an implementation issue, not a task.

## Grilling

Ask in **rounds**. Each round asks everything that no longer depends on an open answer. Number the questions and lead each with the answer you recommend, phrased so a plain "yes" takes it. The user may be on a phone, so a tap or a few words should answer any of them.

1. Read the ticket or map and what it links: code paths, decision records, earlier comments. Anything you can find out yourself, find out; the user only makes the calls.
2. Ask the round. Use the `AskUserQuestion` tool where the client has it, otherwise ask in chat. Ask in a tracker comment only when nobody is in the session.
3. Record the answers where they belong: the ticket's resolution comment, or the issue description.
4. Work out what can be asked now, and run the next round. Finish when no open forks remain.

Recommend the lightest option that meets the need the user stated, and offer heavier ones only as alternatives. "Don't do this" is always a possible answer: offer it when the cost looks out of proportion to the need.

## Fog

A map is incomplete on purpose. Past the live tickets is **fog**: decisions, investigations and build work you can tell are coming but can't pin down yet, because they hang on open questions. Each resolution clears some fog, and whatever becomes clear turns into new tickets, until the way to the destination is mapped and all of its build work is sliced.

Write the fog into **Not yet specified**, as loosely or as fully as you can see it. Everything there is in scope; it just isn't sharp enough to ticket.

Choose where a piece of work goes by whether you can **state** it precisely now, not whether you can answer it now:

- **Decision ticket:** the question is already sharp, even if it's blocked.
- **Implementation issue:** the build work passes every dispatch gate except open blockers. You could write its acceptance criteria today. See [Slicing](#slicing).
- **Not yet specified:** you can't phrase it that sharply yet. Don't chop fog into ticket-sized pieces in advance; one patch may become several tickets, or none.

**Not yet specified** never holds what's already decided, what's already a ticket, or what's out of scope.

## Out of scope

Fog only gathers on the way to the destination. Work past the destination is **out of scope**, a different thing: you've decided this effort won't do it. It goes in the **Out of scope** section, never in **Not yet specified**, and it never turns into tickets. It comes back only if someone redraws the destination, and then as a new effort.

When an existing ticket turns out to sit past the destination (because charting drew the line wrong, or a later answer moved it), set it to the canceled status and add one line to **Out of scope**: the gist, why it's out, and a link to the ticket. Keep it out of **Decisions so far**, which records the route actually taken.

## Slicing

Slicing turns settled build work into implementation issues, one PR each. Slice as soon as every decision a piece of work hangs on is closed, even while other tickets on the map stay open, so building can start early.

1. **Gather.** Read the map's Destination, Notes and Decisions so far, then the resolution comments of the decisions this work depends on. Survey the code it touches in its repo, briefly: the directories and files, and any prefactoring that would make the change easy. When that repo per **Repo routing** isn't the current one, find its checkout in `orca repo list --json` (the entry whose remote is that `owner/name`) and read its `AGENTS.md` first. Read only; never edit another repo's checkout. Use the repo's own vocabulary and respect its decision records.
2. **Draft.** Cut thin **vertical slices**: each a narrow path through every layer it needs (data, API, UI, tests), checkable on its own and sized to one PR. Prefactoring goes first, as its own slice. A wide mechanical change that no single slice can land green, such as a codebase-wide rename, goes **expand–contract**: add the new form beside the old, move callers over in batches, then delete the old form, each step a slice. Note each slice's blockers: other slices and any open decision tickets.
3. **Check with the user.** Show the slices as a numbered list: title, blocked by, what it delivers, what it touches. Ask whether the size is right, whether each blocker is real, and whether any slice should merge or split. Repeat until the user approves. Never publish a slice the user hasn't seen.
4. **Publish**, blockers first. Create each issue in the map's project, in the ready status, with no parent and with the labels the tracker doc requires. Write the body from [brief-template.md](brief-template.md), including its **Public page** line only when the issue completes a major, user-visible feature (most issues get none), and its **Help** line whenever the repo's `AGENTS.md` has a `## Help` heading and the issue changes what a person sees. Resolve its repo per **Repo routing** and write the repo tag into every issue. If routing leaves the product unresolved, ask the user once which repo it uses, write that onto the product's initiative in the form **Repo routing** gives, and publish none of that product's issues until it is set. Then wire `blocks` / `blockedBy` in a second pass, once every issue has a real id. Check each issue against [dispatch-gates.md](dispatch-gates.md). If it fails any gate other than open blockers, it isn't a slice yet: put it back in the fog, or turn the gap into a decision ticket.
5. **Record.** Remove each sliced patch from **Not yet specified**, so it lives only as its issues. Slices aren't decisions, so they stay out of **Decisions so far**. If the map's charted status says nothing is sliced yet, move it to the one that says work is sliced.

## Choosing a mode

The user names an idea or a map (by URL or name), and maybe a ticket. Pick the mode from the map's state, top row first, and tell the user which you picked. If the user asks for a mode outright ("slice this map"), use that.

An open [chart ticket](maps.md#chart-ticket) on a map that's no longer a stub is leftover: close it as done with a comment linking the map, then pick the mode as usual. An open [slice ticket](maps.md#slice-ticket) whose build work is already sliced is leftover too: close it as done with a comment linking the map, then pick the mode as usual.

| Map state                                                                                               | Mode                                           |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| No map yet, or a stub map from triage (even when a ticket is named)                                     | [Chart a map](#chart-a-map)                    |
| The user named a [slice ticket](maps.md#slice-ticket)                                                   | [Slice a map](#slice-a-map)                    |
| The user named a decision ticket, or the frontier has one (other than a slice ticket)                   | [Resolve a decision](#resolve-a-decision)      |
| Nothing else on the frontier, and settled build work not covered by a claimed slice ticket isn't sliced | [Slice a map](#slice-a-map)                    |
| Only work covered by another session's claimed ticket remains                                           | Report it in progress; [Wrap up](#wrap-up)     |
| No open decision tickets, **Not yet specified** empty, everything sliced                                | Report the map as refined; [Wrap up](#wrap-up) |

### Chart a map

When a stub map holds a [chart ticket](maps.md#chart-ticket), [claim](#blocking-and-the-frontier) it before any other work, whether the session started from the ticket or from the map URL. It's a decision ticket in shape only: don't turn it into a ticket or fog like a capture, and don't count it as the map's first claim, so the map still goes to a charted status. A stub without one charts as below.

1. **Name the destination.** Call the Skill tool for "grilling" (and for "domain-modeling" when the effort brings new domain terms) to settle what the map is heading for. Do this first; it fixes the scope.
2. **Survey the way.** Grill again, broad rather than deep: cover the whole space to surface the open decisions, the build work and the first steps that can be taken now. If nothing is left open, skip decision tickets: make the map with an empty frontier and go straight to [Slicing](#slicing) in this session.
3. **Make the map.** Create the project with its summary and description: Destination and Notes filled in, Decisions so far empty, fog sketched into **Not yet specified**, in the product's initiative, with a charted status.

   Given a stub map from triage, chart that project instead of making a new one. Keep its summary and links, confirm or rewrite its draft Destination, and turn its **Not yet specified** captures and any issues triage moved into it into decision tickets, implementation issues or fog. When you rewrite a captured issue, keep its original words at the bottom of the body under `## Origin`.

4. **Ticket what you can.** Create the decision tickets you can state now, flat in the project and in the ready status. Then, in a second pass, wire `blocks` / `blockedBy` and write any cross-references with the real ids. Wiring sorts tickets into the frontier and the blocked. Everything else stays fog. Build work that's already settled can be sliced now, or left in **Not yet specified** with a [slice ticket](maps.md#slice-ticket).
5. **Start the research.** For each `wayfinder:research` ticket you created, start a subagent that calls the Skill tool with "research" and resolves it in parallel, per the [research row](#ticket-types) above.
6. **Close the chart ticket**, if the map has one: post a short **Decision resolved** comment per **Comment shape** linking the charted map, and set the ticket to the done status. It gets no line in **Decisions so far**.
7. **Stop.** Charting is a whole session. It resolves nothing by hand.

### Resolve a decision

1. **Load the map:** the project summary and description, not every ticket.
2. **Choose and claim.** Take the ticket the user named, or else the first decision ticket on the frontier (skipping any slice ticket). Claim it before doing anything else. If it's the first claim on the map, set the project to a started status.
3. **Resolve it** the way its `wayfinder:` label says (see [Ticket types](#ticket-types)). Fetch other tickets' full bodies and resolutions only when you need them. Call the skills that **Notes** names; when unsure, call "grilling".
4. **Record it.** Post the answer as the **Decision resolved** comment per **Comment shape**, set the ticket to the done status, and patch one gist line into **Decisions so far**.
5. **Follow through.**
   - Add any new decision tickets the answer surfaced (create, then wire).
   - Turn fog that's now clear into tickets, and remove it from **Not yet specified**.
   - If the answer settles build work, offer to slice it now. If the user declines, leave it in **Not yet specified**, marked ready to slice, and create a [slice ticket](maps.md#slice-ticket) for it (or update an open, unclaimed slice ticket on the map to include it).
   - If the answer shows a ticket (this one or another) is past the destination, rule it [out of scope](#out-of-scope) instead of resolving it.
   - If the answer makes other tickets wrong, edit them, or cancel them with a one-line comment. Never delete issues.
   - If the answer makes the map's **Notes** wrong, patch them. If it changes the **Destination**, propose the edit and wait for a yes, since the Destination fixes scope.
   - If the answer is "don't do this", rule that work out of scope. If it was the whole destination, propose redrawing the Destination or setting the map to its abandoned status.

### Slice a map

When the session starts from an unclaimed [slice ticket](maps.md#slice-ticket) — or the map holds an open, unclaimed one for the settled build work being sliced — [claim](#blocking-and-the-frontier) it before any other work. If it's the first claim on the map, set the project to a started status. Like a chart ticket, it's a decision ticket in shape only: don't resolve it as a decision, and don't record it in **Decisions so far**. Skip work covered by a slice ticket another session has claimed, and report it in progress if nothing else is available.

1. Load the map and its open issues: which decision tickets are still open, and which implementation issues exist.
2. Find settled build work: patches in **Not yet specified**, and gaps on the way to the Destination, whose decisions are all closed and that no implementation issue or other session's claimed slice ticket covers yet (starting with what this session's slice ticket names, if it claimed one, and skipping work covered by another session's claimed slice ticket even when expanding beyond a named ticket).
3. Run [Slicing](#slicing) on it.
4. **Close or release the slice ticket**, if this session claimed one, before wrapping up:
   - If all of the slice ticket's build work is sliced, close it: post a short **Decision resolved** comment per **Comment shape** linking the map and the created implementation issues, and set the ticket to the done status. It gets no line in **Decisions so far**.
   - If only part of it was sliced, narrow the slice ticket to the remaining unsliced work and release it (ready status, no assignee), or close it for the issues created and create a ready, unassigned [slice ticket](maps.md#slice-ticket) for the remainder.
   - If no implementation issues were written (for example, slicing stopped before publishing), release the slice ticket unchanged (ready status, no assignee).

### Wrap up

When the map meets the **Finished** rule in [maps.md](maps.md#project-status), set it to its finished status. Open implementation issues keep a map open until their closeout finishes; closing those out belongs to whoever merges, not to this skill.

If this session claimed a [slice ticket](maps.md#slice-ticket) whose work stays unsliced, settle that claim first: release it unchanged (ready status, no assignee) when no implementation issues were written, or — when only part was sliced — narrow it to the remaining work and release it (ready status, no assignee), or close it for what was sliced and create a ready, unassigned successor. Then, if any remaining settled build work is unsliced and isn't covered by an open, unclaimed slice ticket or another session's claimed slice ticket, create a ready, unassigned [slice ticket](maps.md#slice-ticket) (or update an open, unclaimed one on the map to include it) so every next step the wrap-up names has an unclaimed ticket to delegate.

End every session with a short wrap-up report per **Comment shape**, as plain Markdown (never fenced), keeping links out of prose:

1. **Verdict first:** open with ✅ **Good to close.** or ❌ **Not yet.**
2. **Needs you** (omit when empty): under `👉 **Needs you:**`, list anything this session started that is unfinished and waits on the reader. A research subagent still running isn't listed, since it needs nothing from the reader.
3. **What you can do next:** under `👉 **What you can do next:**`, keep only the bullets that apply, opening each bullet with the first action and naming issues by id with no links inside the lines:
   - **Dispatch now:** list unblocked, ready implementation issues on the map to delegate in the tracker, opening with the first issue to delegate and continuing in do-order, with no command or level tag. Compare their **Touches:** lines and note any overlap after the order.
   - **Refine next:** open with the first unclaimed ticket to delegate in the tracker — a frontier decision ticket or an open, unclaimed [slice ticket](maps.md#slice-ticket) — by id, with no fenced paste command. Name any research tickets still running after it.
   - **Waiting on you:** ready HITL tickets and open questions to act on next.
4. **Links:** close with a bullet list of labeled links, one per line, per **Comment shape**: only the tickets to act on next (`[<ID>: <title>](<URL>)`), in the order of the actions above, plus at most one context link (the map).
5. **Next move:** end on the **Next move** line per **Comment shape**, with a research subagent still running as the agent when **Needs you** is empty. **What you can do next** never makes it `you`.

Every next step under **What you can do next** has a ticket to delegate in the tracker; don't emit a fenced `/do-refine` command.

The verdict is ✅ **Good to close** only when nothing this session started is unfinished; always write the emoji in front of the bold lead, so the verdict is easy to spot. Any of these makes it ❌ **Not yet**:

- A research subagent this session started is still running.
- A ticket this session claimed is neither resolved nor released.
- A question this session asked the user is unanswered.
- A tracker change failed or wasn't saved.
- The session left uncommitted or unpushed work in a checkout, such as a prototype.

Open tickets this session didn't claim, and **Waiting on you** items for later sessions, don't count: they belong to later sessions and are already under **What you can do next**. When an unfinished item finishes later in the same thread, give the verdict and the **Next move** line again. A refine thread doesn't need `do-closeout` to find out; this verdict is the answer.

**Orca mark.** On **Good to close**, when any `ORCA_*` environment variable is set, mark the workspace ✅ in Orca's sidebar. Run it from this thread's checkout, and only when its branch is the one the session started on; otherwise skip it. Do it after every other step, just before you print the report, so nothing renames the workspace after it and the report stays the session's last message. Ignore a failure: it never changes the verdict or reaches **Needs you**. A **Not yet** verdict leaves the name alone.

```sh
b=$(git branch --show-current) && [ -n "$b" ] && orca worktree set --worktree current --display-name "✅ ${b##*/}" --json >/dev/null 2>&1 || true
```
