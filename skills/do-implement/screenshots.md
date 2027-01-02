# PR screenshots

For a change a person can see, run this once the draft PR exists and its head is pushed (and again after any later push from [step 8](SKILL.md#8-verify-and-push) that changes what a person sees).

- **Capture:** take one screenshot per visible **Test plan** step, writing PNGs with unique basenames outside the checkout or to a gitignored folder so the tree stays clean.
  - With a configured `.factory/screenshots.ts`, run `node scripts/factory-verifier-screenshots/shot.ts`: one `--page` per visible step, each followed by a distinct `--out <file.png>` with a unique basename across the upload, plus `--as`, `--click`, `--wait`, and `--viewport` as needed.
  - Without `.factory/screenshots.ts`, use PNGs with unique basenames from your own browser walk of the pushed head.
- **Upload and post:** run `node scripts/factory-verifier-screenshots/upload.ts --issue <ID> --pr <number> [--page <path>] [--as <person>] <file.png> ...`, save stdout to a file, and post it as a new PR comment (`gh pr comment <number> --body-file <path>`).
- **Rules:** never edit or delete an older Evidence comment, never embed images in the PR body, and never post screenshots to the tracker issue.
- **PR body pointer:** once posted, include `Screenshots are in the latest Evidence comment.` in the PR body's **Evidence** section (updating from the live body with `gh pr edit --body-file <path>` if needed; never rewrite it on later refreshes).
- **Off or unavailable:** if `upload` reports screenshots are off (or `scripts/factory-verifier-screenshots/upload.ts` isn't installed in the repo), write one line in **Evidence** saying screenshots weren't taken and why, and carry on — never a stop.
