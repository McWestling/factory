---
name: Factory
pitch: The Factory turns ideas into finished software changes, with coding agents doing the building and a human making the decisions.
url: https://github.com/mcwestling/factory
created: 2026-11-30
updated: 2027-01-01
---

At McWestling we build most of our software with coding agents. The Factory is the set of steps and rules we follow when we work with them.

## Why we built it

We wanted to be able to choose a problem, go make dinner, and come back to a change we could try.

The Factory splits the work to make that possible. Humans decide what's worth building, agents do the building, and humans decide whether the work solves the problem. Trying a change gives us another chance to think. Now that we've used it, would we ask for something different?

<figure>
<img src="images/sorting.svg" width="392" alt="Sorting the work: a line of plain squares runs along a belt into a station and comes out as solid blocks. One square marked with a question mark, a decision, is still on the belt; another has been lifted off to a human standing beside a lit lamp. A square with a check mark, a decision already settled, is back on the belt.">
<figcaption>Most of the work runs straight through to the agents and comes out built. The pieces that are really decisions are lifted off for a human to settle, then go back on the line.</figcaption>
</figure>

While an agent builds, our attention is free. If two products need us, we can talk through a tradeoff on one and then turn to the other.

We don't think work has to mean eight hours a day at a desk. We want ours to fit around our lives. The human part of it comes in small pieces: an answer to a question, a new idea, a yes or a no. Those fit into a subway ride or a waiting room. Often the answer to a question we were stuck on comes on a walk, once we've stepped away. We send it from wherever we are, and the agent carries on.

The Factory has become how we run McWestling. Every product we make goes through it, and so does work that isn't code, like writing and design. It's also where we decide what to do next. That's how a company as small as ours keeps several products moving at once.

## How an idea becomes a finished change

Imagine we run Shed, an app for neighbors who lend each other tools.

<figure>
<img src="images/example.svg" width="392" alt="Shed, the made-up product used as the example: a small shed as its logo, the name Shed, and the line tools on loan, up and down the block.">
</figure>

Each tool in Shed is marked in or out. On Saturday we wanted the ladder. Shed said it was out, and it took three texts to learn that Sam had it. Before we forget, we write "can't quickly tell who has the ladder" on a sticky note <img src="images/sym-sticky.svg" alt="" width="20" height="20">.

<figure>
<img src="images/sticky.svg" width="392" alt="The sticky note, in handwriting: can't quickly tell who has the ladder, underlined.">
</figure>

That note goes through six steps on its way into the app, and each step hands something to the next. Agents carry it the whole way, and a human weighs in at three of the steps. You can also skip ahead to [the checks](#how-the-work-gets-checked), [the tools](#what-its-made-of), or [what we're working on next](#where-its-going).

<figure>
<picture data-live>
<source media="(max-width: 40rem)" srcset="images/journey-tall.svg">
<img src="images/journey-wide.svg" width="790" alt="An idea's journey: a handwritten sticky note travels along a belt through six stations, each marked with its icon. It leaves them in turn as a filed note, a folded map, two task cards, a solid block, a block with a check mark, and a smiling face, a happy user. A lamp is lit on the second, third and fifth stations, where a human decides.">
</picture>
<figcaption>The six steps, in order: Capture, Triage, Refine, Implement, Review and Closeout. A lamp marks the three steps where a human weighs in.</figcaption>
</figure>

### <img src="images/icon-capture.svg" alt="" width="26" height="20">Capture

An idea starts wherever we are when we have it. Ours is a sticky note written in the driveway, and a photo of it will do. We could also leave a voice note, send a message or an email, or type the idea straight into our task tracker. Then we can go find Sam.

<figure>
<img src="images/inputs.svg" width="480" alt="Where ideas come from: five things in a loose row. A handwritten sticky note, a voice note, a task card, a chat message and an email.">
<figcaption>An idea can reach us as a sticky note, a voice note, a task typed into the tracker, a message or an email.</figcaption>
</figure>

An agent files the idea in <img src="images/logo-linear.svg" alt="" width="20" height="20"> [Linear](https://linear.app), where we keep track of the work. It creates a task <img src="images/sym-note.svg" alt="" width="20" height="20"> for the idea and gives it a number and a title, "Show who has a borrowed tool." An idea typed straight into Linear is already filed, so it skips this step.

<figure>
<img src="images/step-capture.svg" width="352" alt="Capture: a handwritten sticky note, tilted and scribbled, enters the station and leaves as a filed note, square with straight lines.">
<figcaption>The sticky note goes in, and a filed task, SHED-101, comes out.</figcaption>
</figure>

### <img src="images/icon-triage.svg" alt="" width="26" height="20">Triage

When we go through the pile, an agent recommends which ideas to build now, which need some planning first, and which to drop. A human makes the call. We want this one. The note names the problem, though, and we haven't worked out what Shed should show about a tool that's out.

So the agent opens a Linear project called "Who has what?" and puts the task in it. We call that project a map <img src="images/sym-map.svg" alt="" width="20" height="20">. It keeps the goal, the open questions, and later the build tasks in one place. We borrowed the idea from Matt Pocock's [wayfinder skill](https://github.com/mattpocock/skills/tree/main/skills/engineering/wayfinder).

An idea that fits a map we already have joins that one instead. When we ask, the agent also goes back through open tasks that have no map and suggests where they belong. We choose which ones move.

<figure>
<img src="images/step-triage.svg" width="352" alt="Triage: a filed note enters the station and leaves as a folded map with a dashed route across it. A lit lamp and a speech bubble with a question mark show that a human decides here.">
<figcaption>A human decides to build it, and SHED-101 gets a map of its own, "Who has what?"</figcaption>
</figure>

### <img src="images/icon-refine.svg" alt="" width="26" height="20">Refine

The agent asks a human one question at a time and offers the answer it would pick. Its first question is who gets to see the borrower's name. We say everyone on the block. Any of them might be the one looking for the ladder. Next it asks where the name should appear. We want it on the list of tools, so nobody has to open the ladder's page to find out.

Then it asks something we hadn't thought of: what should the list say when a tool is overdue? Shed doesn't ask when a tool is coming back, so today it couldn't say. We decide it should start asking.

This conversation follows Matt Pocock's [grilling skill](https://github.com/mattpocock/skills/tree/main/skills/productivity/grilling). The agent records each answer on the map as a decision, such as "Decide who can see the borrower," so whoever builds the feature can find it.

Now the agent can write two tasks <img src="images/sym-tasks.svg" alt="" width="20" height="20">. The first has Shed record who borrowed a tool and when it's due back. The second shows that on the list, and it can't start until the first is done.

<figure>
<img src="images/step-refine.svg" width="352" alt="Refine: a folded map enters the station and leaves as two task cards. A lit lamp and a speech bubble with a question mark show that a human decides here.">
<figcaption>The human's three answers turn the map into two build tasks, SHED-103 and SHED-104.</figcaption>
</figure>

### <img src="images/icon-implement.svg" alt="" width="26" height="20">Implement

An agent picks up SHED-103, the task that records who borrowed a tool and when it's due back. It writes the code, runs the checks, and opens a pull request <img src="images/sym-change.svg" alt="" width="20" height="20"> on <img src="images/logo-github.svg" alt="" width="20" height="20"> [GitHub](https://github.com). A pull request is a proposed change to the code, and it's where the review happens. Once that change is merged, another agent can pick up SHED-104 and put the borrower on the list. We can spend that time on our other product.

<figure>
<img src="images/step-implement.svg" width="352" alt="Implement: a task card enters the station and leaves as a solid block, a built change.">
<figcaption>An agent turns SHED-103 into a pull request.</figcaption>
</figure>

### <img src="images/icon-review.svg" alt="" width="26" height="20">Review

Once a change passes its checks, the Factory asks a second agent to read it with fresh eyes. Nobody has to remember to ask. If it spots a problem, the first agent gets another turn. Once the reviewer is satisfied, a human takes a look.

When the list change comes up for review, we open Shed the way a neighbor would on a Saturday morning. Can we tell at a glance that Sam has the ladder, and when it's due back? If the line reads strangely, we send it back. When we're happy with it, we merge the change <img src="images/sym-done.svg" alt="" width="20" height="20"> into Shed.

<figure>
<img src="images/step-review.svg" width="352" alt="Review: a solid block enters the station and leaves with a check mark on it. A lit lamp and a speech bubble with a question mark show that a human decides here.">
<figcaption>A second agent reviews the pull request, then a human reviews it and merges it.</figcaption>
</figure>

### <img src="images/icon-closeout.svg" alt="" width="26" height="20">Closeout

As soon as a change is merged, an agent starts cleaning up. It checks what we delivered, runs anything that had to wait for the merge, and gives us a verdict of "Good to close" or "Not yet." It also suggests what to pick up next. Once both changes are in and accounted for, we close the original sticky-note idea. The next time we want the ladder, the list tells us who has it <img src="images/sym-happy.svg" alt="" width="20" height="20">.

<figure>
<img src="images/step-closeout.svg" width="352" alt="Closeout: a block with a check mark enters the station and leaves as a round smiling face, a happy user.">
<figcaption>With both changes merged, the idea is closed and a neighbor can find the ladder.</figcaption>
</figure>

## How the work gets checked

Each product has a set of tests and other checks we expect a change to pass. Verifier, the piece of the Factory that runs them, does so while the agent works. Before the agent can open a pull request, it has to show that they passed.

In a product set up for it, Verifier also checks the screens a change touches with Impeccable's design detector. A real design problem blocks the change the same way a failing test does, whichever agent made it. The agent also reviews its own screens with Impeccable and fixes what it finds before opening the pull request.

The checks run again on the pull request. If they fail or the change conflicts with another change, Hopper can send an agent back to fix it. Once they pass, the Factory starts the review by itself. After we merge, Verifier runs the checks once more and files a task if something breaks.

By the time we open the list in Shed, the checks have passed and a second agent has read the change. That leaves the human's review time for questions the checks can't answer, like whether a neighbor would mind seeing their name on the list.

## What it's made of

We built three pieces to connect tools we already use.

<figure>
<picture>
<source media="(max-width: 40rem)" srcset="images/map-tall.svg">
<img src="images/map-wide.svg" width="600" alt="What the Factory is made of, as a loop: a human puts an idea into Linear, and a task there goes to Hopper, which starts coding agents in Orca. The agents follow the Factory's skills. Verifier runs the checks, and the change goes up to GitHub as a pull request. A human beside a lit lamp reviews and merges it there. The Factory's own parts, Skills, Hopper and Verifier, are filled shapes marked with McWestling's castle; the tools are outlines marked with their own logos.">
</picture>
</figure>

**What we built**

- [Skills](https://github.com/mcwestling/factory#skills) give an agent written instructions for each step. You can use them on their own. Setup also installs a pinned version of [Impeccable](https://github.com/pbakaus/impeccable), a design skill, for each agent. You can also call a design pass on a finished pull request, where the agent offers five options for each change to the layout or look and you pick one. If you approve a clone, Impeccable also gives the agent design feedback on its UI edits, in every worktree of that clone and nowhere else.
- [Hopper](https://github.com/mcwestling/factory/tree/main/packages/hopper#readme) starts an agent in its own Orca workspace when a Linear task is ready. A hosted service keeps the queue of tasks, and a small macOS app on the machine that runs Orca takes the next one. It picks each launch's model by how much of each subscription is left and which resets soonest. It saves its strongest model for deep work that a quick check says needs it.
- [Verifier](https://github.com/mcwestling/factory/tree/main/packages/verifier#readme) runs the product's checks. Factory’s repo setup installs Verifier and offers Autopilot, which marks a pull request ready when checks and review pass and there are no conflicts. Teams can also let it merge low-risk changes. Autopilot runs in the repo's GitHub Actions or, to save Actions minutes, in Hopper's hosted service, which never merges.

**What we use**

- <img src="images/logo-linear.svg" alt="" width="20" height="20"> [Linear](https://linear.app) holds the ideas, decisions, and tasks.
- <img src="images/logo-orca.svg" alt="" width="20" height="20"> [Orca](https://onorca.dev) lets agents work side by side in separate copies of the code. We run it on one M1 iMac and connect from our other devices to steer the agents.
- <img src="images/logo-github.svg" alt="" width="20" height="20"> [GitHub](https://github.com) holds the code and the pull requests where a human reviews and merges changes. Each pull request links to a preview of the change, which is the human's evidence that it works. A preview might be a running copy of the product, a screenshot, or a recording.

## Where it's going

Right now we're teaching the Factory to file a task against itself when a problem gets past the checks. We'd like the checks to catch it the next time.

To spot larger patterns, we also run a weekly Factory Fridays review (`do-factory-fridays`): an agent scans recent agent transcripts, GitHub Actions bills and Linear history for repeated prompts, wasted spend and process friction, writes one report, and files only the improvements we pick.

We also want a human to be able to review a change from anywhere, on a phone as easily as at a desk.

Each project can now choose to let small, low-risk changes merge on their own after checks and review pass. Everything else waits for a human.

## Learn more

You can [look around the Factory on GitHub](https://github.com/mcwestling/factory) or fork it and follow the README to try it yourself. We built it for our own use, so expect things to change. We don't offer support.

You can also explore [Matt Pocock's skills](https://github.com/mattpocock/skills) or [read about McWestling](https://mcwestling.com/about/).
