# Design review

Run while the app from [step 5](SKILL.md#5-see-it-work) is still running and signed in, before reviewing your diff, only when the repo root has `.impeccable/config.json` and the change touches UI files a person can see. Otherwise skip this step and leave no design-review line in **Evidence**.

- **What runs:** one `impeccable` critique of the branch's changed screens through the skill, in critique's delegated no-questions mode. Skip critique's own closing questions; handle judgment calls below.
- **One round:** critique once, fix once. Never re-critique to compare scores, on this push or a later one for the same PR.
- **Fixing and declining:** fix in one batch every plain defect you agree with (contrast, tap targets, missing states, focus, etc.) without asking. Decline findings beyond the brief or its **Out of scope**, faulting planned tracker work, or contradicting `DESIGN.md`, `PRODUCT.md`, or `AGENTS.md`. No finding blocks the push.
- **Judgment calls:** findings that change structure or flow, make a product or scope choice, reword a claim, or have two or more reasonable options.
- **Judgment calls you apply:** when one has a clear recommended option, is easy to undo, and doesn't change a claim or scope, fix it in the same batch as plain defects, without asking, whether or not someone is in the session. List each under **Questions along the way** in the PR body (question, choice, why) so the maintainer can overturn it.
- **Judgment calls you hold back:** leave unfixed when there is no clear winner, it is hard to undo (a one-way door), or it changes a claim or scope. For these only, this overrides `do-implement`'s no-design-questions default:
  - **Someone in the session:** ask before fixing, in one batch.
  - **Nobody in the session:** leave unfixed and list under **Needs you** in the PR body as a numbered choice with lettered options, the recommended one first, per [pr-template.md](pr-template.md)'s **Choices** rule. The PR still opens and everything else carries on.
- **Record:** add one line in the PR body's **Evidence** section, like `Design review: 24/40, 14 of 17 findings fixed.` Put declined findings and their reasons in the issue's detail comment per **Comment shape**.
- **Can't run:** without the `impeccable` skill or a browser (for example a cloud session), write `Design review not run: <reason>.` in **Evidence** and carry on. It is never a stop.
