---
name: Factory
pitch: The Factory turns ideas into finished software changes, with coding agents we can work with wherever we are.
url: https://github.com/mcwestling/factory
created: 2026-11-26
updated: 2026-11-29
---

At McWestling we build most of our software with coding agents. The Factory is the set of steps and rules we follow when we work with them.

## Why we built it

We wanted to be able to choose a problem, go make dinner, and come back to a change we could try.

The Factory splits the work to make that possible. Agents do the building. We decide what's worth building, and whether what comes back solves the problem. Trying a change gives us another chance to think. Now that we've used it, would we ask for something different?

<figure>
<img src="images/sorting.svg" width="392" alt="Sorting the work: a line of plain squares runs along a belt into a station and comes out as solid blocks. One square marked with a question mark, a decision, is still on the belt; another has been lifted off to a human standing beside a lit lamp. A square with a check mark, a decision already settled, is back on the belt.">
<figcaption>Most of the work runs straight through to the agents and comes out built. The pieces that are really decisions are lifted off for us to settle, then go back on the line.</figcaption>
</figure>

While an agent builds, our attention is free. If two products need us, we can talk through a tradeoff on one and then turn to the other.

We don't think work has to mean eight hours a day at a desk. We want ours to fit around our lives. Our part of it comes in small pieces: an answer to a question, a new idea, a yes or a no. Those fit into a subway ride or a waiting room. Often the answer to a question we were stuck on comes on a walk, once we've stepped away. We send it from wherever we are, and the agent carries on.

The Factory has become how we run McWestling. Every product we make goes through it, and so does work that isn't code, like writing and design. It's also where we decide what to do next. That's how a company as small as ours keeps several products moving at once.

## How an idea becomes a finished change

Imagine we run Shed, an app for neighbors who lend each other tools.

<figure>
<img src="images/example.svg" width="392" alt="Shed, the made-up product used as the example: a small shed as its logo, the name Shed, and the line tools on loan, up and down the block.">
</figure>

Each tool in Shed is marked in or out. On Saturday we wanted the ladder. Shed said it was out, and it took three texts to learn that Sam had it. Before we forget, we write "can't quickly tell who has the ladder" on a sticky note.

<figure>
<img src="images/sticky.svg" width="392" alt="The sticky note, in handwriting: can't quickly tell who has the ladder, underlined.">
</figure>

That note goes through six steps on its way into the app, and each step hands something to the next. Agents carry it the whole way, and we weigh in at three of the steps. You can also skip ahead to [the checks](#how-the-work-gets-checked), [the tools](#what-its-made-of), or [what we're working on next](#where-its-going).

<figure>
<picture data-live>
<source media="(max-width: 40rem)" srcset="images/journey-tall.svg">
<img src="images/journey-wide.svg" width="790" alt="An idea's journey: a handwritten sticky note travels along a belt through six stations, each marked with its icon. It leaves them in turn as a filed note, a folded map, two task cards, a solid block, a block with a check mark, and a smiling face, a happy user. A lamp is lit on the second, third and fifth stations, where a human decides.">
</picture>
<figcaption>

The six steps, and what comes out of each. A lamp marks the three where we weigh in.

1. Capture: a filed note.
2. Triage: a map of what's still to decide.
3. Refine: small tasks, ready to build.
4. Implement: a built change.
5. Review: a checked change.
6. Closeout: a happy user.

</figcaption>
</figure>

### <img src="images/icon-capture.svg" alt="" width="26" height="20">Capture

An idea starts wherever we are when we have it. Ours is a sticky note written in the driveway, and a photo of it will do. We could also leave a voice note, send a message or an email, or type the idea straight into our task tracker. Then we can go find Sam.

<figure>
<img src="images/inputs.svg" width="480" alt="Where ideas come from: five things in a loose row. A handwritten sticky note, a voice note, a task card, a chat message and an email.">
<figcaption>

Five ways an idea can reach us.

1. A sticky note.
2. A voice note.
3. A task typed straight into the tracker.
4. A question in a message.
5. An email.

</figcaption>
</figure>

An agent files the idea in [Linear](https://linear.app), where we keep track of the work. It creates a task for the idea and gives it a number and a title, *Show who has a borrowed tool*. An idea typed straight into Linear is already filed, so it skips this step.

<figure>
<img src="images/step-capture.svg" width="352" alt="Capture: a handwritten sticky note, tilted and scribbled, enters the station and leaves as a filed note, square with straight lines.">
<figcaption>

The sticky note becomes SHED-101.

1. Our sticky note.
2. An agent reads it.
3. The idea, filed in our task tracker as SHED-101.

</figcaption>
</figure>

### <img src="images/icon-triage.svg" alt="" width="26" height="20">Triage

When we go through the pile, an agent recommends which ideas to build now, which need some planning first, and which to drop. We make the call. We want this one. The note names the problem, though, and we haven't worked out what Shed should show about a tool that's out.

So the agent opens a Linear project called *Who has it* and puts the task in it. We call that project a map. It keeps the goal, the open questions, and later the build tasks in one place. We borrowed the idea from Matt Pocock's [wayfinder skill](https://github.com/mattpocock/skills/tree/main/skills/engineering/wayfinder).

<figure>
<img src="images/step-triage.svg" width="352" alt="Triage: a filed note enters the station and leaves as a folded map with a dashed route across it. A lit lamp and a speech bubble with a question mark show that a human decides here.">
<figcaption>

The idea gets its own map.

1. SHED-101, as it was captured.
2. We decide, with the agent, what happens to it.
3. A new map, <i>Who has it</i>. The idea is at one end and the goal at the other, with the way between still unknown.

</figcaption>
</figure>

### <img src="images/icon-refine.svg" alt="" width="26" height="20">Refine

The agent asks us one question at a time and offers the answer it would pick. Its first question is who gets to see the borrower's name. We say everyone on the block. Any of them might be the one looking for the ladder. Next it asks where the name should appear. We want it on the list of tools, so nobody has to open the ladder's page to find out.

Then it asks something we hadn't thought of: what should the list say when a tool is overdue? Shed doesn't ask when a tool is coming back, so today it couldn't say. We decide it should start asking.

This conversation follows Matt Pocock's [grilling skill](https://github.com/mattpocock/skills/tree/main/skills/productivity/grilling). The agent records each answer on the map as a decision, such as *Decide who can see the borrower*, so whoever builds the feature can find it.

Now the agent can write two tasks. The first has Shed record who borrowed a tool and when it's due back. The second shows that on the list, and it can't start until the first is done.

<figure>
<img src="images/step-refine.svg" width="352" alt="Refine: a folded map enters the station and leaves as two task cards. A lit lamp and a speech bubble with a question mark show that a human decides here.">
<figcaption>

Three answers give us two build tasks.

1. The map, with the way still unknown.
2. We settle its open questions with the agent.
3. Two small tasks, SHED-103 and SHED-104, ready to build.

</figcaption>
</figure>

### <img src="images/icon-implement.svg" alt="" width="26" height="20">Implement

An agent picks up SHED-103, the task that records who borrowed a tool and when it's due back. It writes the code, runs the checks, and opens a pull request on [GitHub](https://github.com). A pull request is a proposed change to the code, and it's where the review happens. Once that change is merged, another agent can pick up SHED-104 and put the borrower on the list. We can spend that time on our other product.

<figure>
<img src="images/step-implement.svg" width="352" alt="Implement: a task card enters the station and leaves as a solid block, a built change.">
<figcaption>

The first task comes back as a pull request.

1. SHED-103, a small, clear task.
2. An agent builds it.
3. A pull request (PR).

</figcaption>
</figure>

### <img src="images/icon-review.svg" alt="" width="26" height="20">Review

We ask a second agent to read the change with fresh eyes. If it spots a problem, the first agent gets another turn. Once the reviewer is satisfied, we take a look ourselves.

When the list change comes up for review, we open Shed the way a neighbor would on a Saturday morning. Can we tell at a glance that Sam has the ladder, and when it's due back? If the line reads strangely, we send it back. When we're happy with it, we merge the change into Shed.

<figure>
<img src="images/step-review.svg" width="352" alt="Review: a solid block enters the station and leaves with a check mark on it. A lit lamp and a speech bubble with a question mark show that a human decides here.">
<figcaption>

A second agent reviews the change before we do.

1. A pull request.
2. A reviewer agent goes through it, then we do.
3. A change that has been checked and merged.

</figcaption>
</figure>

### <img src="images/icon-closeout.svg" alt="" width="26" height="20">Closeout

As soon as a change is merged, an agent starts cleaning up. It checks what we delivered, runs anything that had to wait for the merge, and gives us a verdict of "Good to close" or "Not yet." It also suggests what to pick up next. Once both changes are in and accounted for, we close the original sticky-note idea. The next time we want the ladder, the list tells us who has it.

<figure>
<img src="images/step-closeout.svg" width="352" alt="Closeout: a block with a check mark enters the station and leaves as a round smiling face, a happy user.">
<figcaption>

Both changes are in. We can close the original idea.

1. A merged change.
2. An agent confirms everything was delivered.
3. A happy user.

</figcaption>
</figure>

## How the work gets checked

Each product has a set of tests and other checks we expect a change to pass. Verifier, the piece of the Factory that runs them, does so while the agent works. Before the agent can open a pull request, it has to show that they passed.

The checks run again on the pull request. Once they pass, we ask the reviewer agent to read the change. After we merge, Verifier runs the checks once more and files a task if something breaks.

By the time we open the list in Shed, the checks have passed and a second agent has read the change. That leaves our review time for questions the checks can't answer, like whether a neighbor would mind seeing their name on the list.

## What it's made of

We built three pieces to connect tools we already use.

<figure>
<picture>
<source media="(max-width: 40rem)" srcset="images/map-tall.svg">
<img src="images/map-wide.svg" width="824" alt="What the Factory is made of: a task in Linear goes to Delegator, which starts coding agents in Orca. The agents follow the Factory's skills. Verifier runs the checks, and the change goes up to GitHub as a pull request. A human beside a lit lamp reviews and merges it, and the result goes back to Linear. The Factory's own parts, Skills, Delegator and Verifier, are filled shapes; the tools are outlines.">
</picture>
<figcaption>Filled shapes belong to the Factory. Outlines are the tools we connect.</figcaption>
</figure>

**What we built**

- [Skills](https://github.com/mcwestling/factory#skills) give an agent written instructions for each step. You can use them on their own.
- [Delegator](https://github.com/mcwestling/factory/tree/main/packages/delegator#readme) starts an agent in its own Orca workspace when a Linear task is ready. A hosted service keeps the queue of tasks, and a small macOS app on the machine that runs Orca takes the next one.
- [Verifier](https://github.com/mcwestling/factory/tree/main/packages/verifier#readme) runs the product's checks.

**What we use**

- [Linear](https://linear.app) holds the ideas, decisions, and tasks.
- [Orca](https://onorca.dev) lets agents work side by side in separate copies of the code. We run it on one M1 iMac and connect from our other devices to steer the agents.
- [GitHub](https://github.com) holds the code and the pull requests where we review and merge changes.

## Where it's going

Right now we're teaching the Factory to file a task against itself when a problem gets past the checks. We'd like the checks to catch it the next time. After that, we want a passing check to start the review automatically. That's one less thing someone has to remember to ask for.

We also want to be able to review a change from anywhere. Each change would come with proof that it works, in a form we can check on a phone as easily as at a desk.

We're still deciding whether small, low-risk changes should be able to merge on their own. We built the Factory so we could choose where to spend our attention. Which changes do we want to see before they ship?

## Learn more

You can [look around the Factory on GitHub](https://github.com/mcwestling/factory) or fork it and follow the README to try it yourself. We built it for our own use, so expect things to change. We don't offer support.

You can also explore [Matt Pocock's skills](https://github.com/mattpocock/skills) or [read about McWestling](https://mcwestling.com/about/).
