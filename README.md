# Factory

Factory is the thing that makes our things.  It turns ideas into finished software changes, with coding agents doing the building and a human making the decisions.

## What it does

Factory has three parts:

- **Skills:** written instructions you give a coding agent. They tell it how to turn your notes into tasks, plan a change, and build it for you to review.
- **[Hopper](packages/hopper/README.md):** software for starting work in Orca on your computer from a task in Linear.
- **[Verifier](packages/verifier/README.md):** the tools that prove a change is good: each product's checks, run while the agent works and again on the pull request, and the independent review, so a change has passed everything an agent can check before you look at it. Its [screenshots](packages/verifier/screenshots/README.md) seed and start a project's app to take the images in its Help articles, or to show a pull request's change without you running it.

You can use the skills without the other parts. They help with six steps:

- **Capture:** turn photos of handwritten sticky notes, or dictated thoughts, into triage tickets in Linear.
- **Triage:** review new tickets in triage with you, the human, and route each one: build it, plan it further, or drop it.
- **Refine:** turn a big goal into a map of the decisions still open, settle them with you, the human, one at a time, then slice the settled work into small, clearly written tickets.
- **Implement:** hand a ticket to an agent, which builds it, checks its own work and opens a pull request for you to review.
- **Review:** an independent reviewer agent checks the pull request and works with the building agent until it's happy, before you look. Each commit it reviews gets a `review` status on GitHub, `success` only when it's happy and leaves you nothing to decide, and a later review covers only what changed since.
- **Closeout:** after the merge, an agent confirms everything the ticket asked for was delivered, and finishes the ticket.

Factory connects to and builds upon [Matt Pocock’s skills](https://github.com/mattpocock/skills) for research, design, prototyping and testing.

This repo is McWestling’s own setup and home repo, published openly. It holds the settings file, such as team names, labels and statuses, that every McWestling repo points to, and planning runs from here.

## Who it's for

People who plan their work in Linear and want coding agents to do more of the building without giving up control. You decide what gets built and review every change; the agents do the legwork in between.

## Learn more

- [Build your own](#build-your-own)
- [Hopper architecture and Cloud Inbox setup](packages/hopper/README.md#where-it-runs)
- [McWestling's settings file, a worked example](docs/issue-tracker.md)
- [How a product's public page is written](docs/public-page-contract.md)
- [License](LICENSE)

---

## Skills

| Skill           | What it does                                                                             |
| --------------- | ---------------------------------------------------------------------------------------- |
| `do-post-its`   | Turns photos of Post-its, or dictated notes, into Triage issues                          |
| `do-triage`     | Works the Triage queue with you and routes each item                                     |
| `do-refine`     | 🗺️ Charts maps, resolves decision tickets, and slices implementation issues              |
| `do-implement`  | 🛠️ Takes one implementation issue to a verified draft PR                                 |
| `do-design-review` | Runs a design pass with you on a finished PR branch, and always ends pushed with a Preview and screenshots |
| `do-review`     | 🔍 Has an independent reviewer check a draft PR and fixes what it finds until it's happy |
| `do-closeout`   | 🧹 Runs the after-merge steps it can, checks a thread is good to close, and lists what only you can do |
| `do-deep-dive`  | Researches one big question into a long HTML report you can flag and open anywhere       |
| `do-factory-fridays` | Reviews recent transcripts, Actions spend and Linear friction into one report, and files picked fixes to Triage |
| `do-repo-setup` | Connects the tracker, writes repo rules, installs dev ports and Verifier, and offers Autopilot |

Planning (`do-post-its`, `do-triage`, `do-refine`) runs from your home repo’s checkout and reads the other repos’ code. Build work (`do-implement`, `do-design-review`, `do-review`, `do-closeout`) runs in each product repo. `do-deep-dive` runs from any checkout and changes none of them, and `do-factory-fridays` runs by hand from your home repo’s checkout on the machine that holds your transcripts.

## Build your own

Factory is built for McWestling, not as a product: there is no support, and anything may change. To stand up the same thing for yourself, fork it and make the fork your home repo.

1. Fork this repo. GitHub forks of a public repo stay public; copy the repo instead if you want yours private.
2. Replace `docs/issue-tracker.md` with your own values.
3. Clone your fork and run setup from it:

   ```sh
   git clone https://github.com/<you>/factory.git && cd factory
   npm run setup
   ```

   It installs the Factory skills and the supporting skills for each agent CLI it finds (Claude Code, Codex and Antigravity), or only the ones you name (`npm run setup -- claude codex antigravity`), and lets them read the folders holding your checkouts. Add `--verify` (`npm run setup -- --verify`) to also check each agent can reach Linear and see them.

4. Run `/do-repo-setup` in each of your repos. It points the repo’s `AGENTS.md` at your fork’s tracker doc, moves its setup into `scripts/setup`, and installs Verifier’s pre-push hook and hosted workflow. It offers Autopilot, supporting skills, dev ports and your Tool Stack’s service commands ([example](skills/do-repo-setup/adding-a-repo.example.toml)).
5. Optionally, [deploy your own Cloud Inbox](packages/hopper/README.md#set-up-your-cloud-inbox) to delegate work from Linear.

You need Git, Node.js 22.20+ with npm, the [GitHub CLI](https://cli.github.com) signed in with `gh auth login`, and [Linear’s MCP server](https://linear.app/docs/mcp) connected to your agent. Python 3.11+ enables service setup; a POSIX shell and `nc` enable dev ports. [Orca](https://onorca.dev/download) is recommended for parallel agent workspaces. Hopper development requires Node.js 26.

## Software and where it runs

| Component | Runtime | Setup |
| --- | --- | --- |
| Cloud Inbox | Your Cloudflare account: Worker plus per-machine Durable Object storage and alarms | [Deploy and configure it](packages/hopper/README.md#set-up-your-cloud-inbox). |
| Runner | Your Mac, alongside Orca, as a LaunchAgent with a menu bar app | [Install and control it](packages/hopper/README.md#install-and-control-the-runner). |

Linear sends delegations to Cloud Inbox. The Runner claims them over HTTPS and launches Orca on your machine. Cloud Inbox can queue work while that machine sleeps.

## Set up or update

One command sets up or refreshes Factory on a Mac: `npm run setup`, from a clean checkout of your fork’s default branch that matches GitHub. Run it again after merging Factory changes.

- It checks Git, Node.js, the GitHub CLI and your agent CLIs before changing anything, and installs none of them.
- It installs or refreshes every Factory skill from the checkout’s `origin`, and the supporting skills in each agent’s existing form: the plugin for a new Claude Code or Codex install, the skills CLI otherwise. For Antigravity it only reports which supporting skills `agy` can’t see, and installs none. Agents you didn’t choose are left alone.
- It installs or updates one pinned copy of the [Impeccable](https://github.com/pbakaus/impeccable) design skill for each chosen agent, at `~/.claude/skills`, `~/.agents/skills` or `~/.gemini/config/skills`, plus its engine in `~/.impeccable`. It checks the release against a pinned digest before using it, and installs no hooks, settings or subagents. It updates only copies it installed that nobody has changed since. At a terminal, it offers to take over a matching copy you installed yourself. It leaves any other copy as it is, and prints how to move it aside so a rerun can install. An agent with an Impeccable plugin gets no second copy; setup says to remove the plugin instead. If the release can't be verified, the Impeccable step fails for every agent, changes nothing, and setup carries on. In any repo, `do-repo-setup` offers the same step for the agent you're using, and you can skip it. In repos set up for Impeccable, `do-implement` runs one design review on UI changes and fixes what it finds before opening the draft PR.
- Impeccable's design feedback is optional, and off until you approve a clone in `do-repo-setup`. One approval covers every agent app and every linked worktree of that clone; a separate clone asks again. The first approval adds hooks to each app's user settings (`~/.claude/settings.json`, `~/.codex/hooks.json`, `~/.gemini/config/hooks.json`), keeping everything else there. Each app runs them on every edit in every repo, but they start Impeccable only in an approved clone whose worktree has a valid `.impeccable/config.json` at its root, with hooks not disabled there, and only through the copy setup installed. Approvals live in Factory’s state folder (`~/.local/state/factory` by default), never in a repo. Once one is given, each setup run refreshes the hooks and adds apps you've configured since. It leaves a settings file alone, and says so, when it already runs Impeccable without Factory's check. Restart each app to load the hooks, and approve them in Codex with `/hooks`. To turn it off for a clone, ask `do-repo-setup`, or run `node skills/do-repo-setup/impeccable-hooks.ts revoke <repo>`. That covers every app at once.
- At a terminal, it asks which folders the agents may read, so a session in one checkout can read your others. When Claude already grants the suggested root, it skips the question; use `npm run setup -- --read-roots` to choose again. It suggests the folder holding this checkout; you can remove it, or add others, such as where Orca keeps worktrees. Agents can then read every file under those folders, including repos you add later, but get no write or shell access. For Claude Code, it adds `Read(//folder/**)` rules to `~/.claude/settings.json`, writing through a symlink if the file is one. It leaves existing rules alone, and refuses to change a malformed file or one whose rules block those reads. Codex can already read them. Setup never edits Antigravity’s settings: when `agy` can’t read a folder, `--verify` fails and names the `read_file(<folder>)` rule to add to `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`, or says to run `agy` in auto mode. With `--verify`, a fresh session must also read a new file in each folder before setup passes.
- At a terminal, it can optionally guide you through Cloud Inbox and install the Runner on this Mac; see [Install with setup](packages/hopper/README.md#install-with-setup). Once the Runner is installed, the same command safely refreshes it; see [what it checks](packages/hopper/README.md#update-after-merging-factory-changes).
- With `--verify`, it starts each agent fresh to confirm Linear’s MCP `GetCurrentUser` answers and every skill is discoverable. These live checks cost model usage, so setup skips them without the flag and says so; it then passes once the configuration is written. Antigravity’s check runs `agy` allowed only that one call, and skips the supporting skills.
- With Antigravity chosen, it reminds you to set Antigravity’s permission choice in Orca to Auto or Full access, so delegated runs don’t stop to ask. Setup can’t read that setting.

It exits non-zero until every step passes; at a terminal, it waits for each fix to a live check and checks again. Declining the Runner leaves it and Cloud Inbox untouched, and setup still passes. Setup relaunches the menu bar app after a successful Runner install or update. Once installed, the Runner also [updates itself](packages/hopper/README.md#the-runner-updates-itself) when Cloud Inbox moves to a newer contract version.

### Bumping Impeccable

The pinned skill version, engine version and bundle digest live together in `PIN` in [`skills/do-repo-setup/impeccable.ts`](skills/do-repo-setup/impeccable.ts). Change all three in one commit:

1. Take the skill version from the `skill-v<version>` release on [Impeccable's releases](https://github.com/pbakaus/impeccable/releases).
2. Download its `universal.zip` and take its SHA-256 (`shasum -a 256 universal.zip`). It must match the `sha256` in the release's `universal.zip.sig.json`.
3. Take the engine version from the zip's `.claude/skills/impeccable/scripts/VERSION`. Setup refuses a bundle whose skill or engine version doesn't match the pin, and takes the engine's digest from the bundle's `scripts/engine-checksums.txt`.

Bump [Verifier's engine pin](packages/verifier/README.md#impeccable) in the same commit.

The next setup run updates every copy Factory manages.


## Contributing

Contributions are accepted under this repo's [MIT license](LICENSE) (inbound=outbound). Run `scripts/setup` once in a new checkout (it's safe to rerun), then `npm test` from the root before every push; CI runs the same. [Verifier](packages/verifier/README.md) and [Hopper](packages/hopper/README.md) development notes live in their package READMEs.
